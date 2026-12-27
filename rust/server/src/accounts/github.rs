//! Which repository each design goes to, and who lets 1sight enter there: an app of GitHub that an administrator makes for all the
//! server, or a token that an owner gives for their project. What enters is never given back to the browser.

use std::io;
use std::sync::PoisonError;

use axum::http::{HeaderValue, Method, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::store::Role;
use super::{Accounts, MINUTE, Who, denied, is_same, lock, now, secret};
use crate::github::changes::{Design, Place, Pull, name_for, publish};
use crate::github::{App, Client, Failure, is_branch, is_repository};
use crate::local::{Answer, Problem, Request, json_of, read_json, refused, send, send_json};

const APP: &str = "github.app";
/// Before the path of a project.
const TOKEN: &str = "github.token:";
/// Before the path of an app or a brand.
const PLACE: &str = "github.place:";
const APP_LASTS: i64 = 60 * MINUTE;

/// An app of GitHub that somebody is making there.
pub(super) struct Making {
    state: String,
    email: String,
    expires: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum With {
    App,
    Token,
}

#[derive(Serialize, Deserialize)]
struct SavedPlace {
    with: With,
    #[serde(flatten)]
    place: Place,
    pull: Option<Pull>,
}

#[derive(Deserialize)]
struct PlaceBody {
    with: With,
    #[serde(flatten)]
    place: Place,
    /// Without one, the project keeps the one that it has.
    #[serde(default)]
    token: String,
}

#[derive(Deserialize)]
struct MakeBody {
    /// Without one, the app is of the person.
    #[serde(default)]
    organization: String,
}

impl From<Failure> for Problem {
    fn from(failure: Failure) -> Self {
        refused(422, &failure.message)
    }
}

/// A design, its project, and who asks.
pub struct Asked<'a> {
    pub path: &'a str,
    pub project: &'a str,
    pub who: &'a Who,
}

impl Accounts {
    fn json_setting<T: serde::de::DeserializeOwned>(&self, name: &str) -> io::Result<Option<T>> {
        Ok(self.store.setting(name)?.map(|text| serde_json::from_str(&text)).transpose()?)
    }

    pub(super) fn github_app(&self) -> io::Result<Value> {
        Ok(self.json_setting::<App>(APP)?.map(|app| json!({ "name": app.name, "url": app.url })).unwrap_or_default())
    }

    /// What the browser has to send to GitHub for it to make the app.
    pub(super) fn make_app(&self, request: &Request, who: &Who) -> Answer {
        let MakeBody { organization } = read_json(request)?;
        let organization = organization.trim();
        if !organization.is_empty() && !is_repository(&format!("{organization}/a")) {
            return Err(refused(400, "That is not the name of an organization, as it is in its address."));
        }
        let state = secret();
        let place = if organization.is_empty() { String::new() } else { format!("organizations/{organization}/") };
        let host = self.address.split_once("://").map_or(self.address.as_str(), |(_, host)| host);
        let name: String = format!("1sight {host}").chars().take(34).collect();
        let manifest = json!({
            "name": name,
            "url": self.address,
            "description": "Opens pull requests with the code of the designs.",
            "redirect_url": format!("{}/api/accounts/github/made", self.address),
            "setup_url": self.address,
            "public": false,
            "default_permissions": { "contents": "write", "pull_requests": "write" },
        });
        let address = format!("https://github.com/{place}settings/apps/new?state={state}");
        *lock(&self.making) = Some(Making { state, email: who.email.clone(), expires: now() + APP_LASTS });
        send_json(200, &json!({ "address": address, "manifest": manifest.to_string() }))
    }

    /// Where GitHub sends the administrator back, with a code that is good once. Then it goes to choose its repositories.
    pub(super) fn take_app(&self, request: &Request, who: &Who) -> Answer {
        let given = request.query("state").unwrap_or_default();
        let made = lock(&self.making).take_if(|making| is_same(&making.state, &given) && making.email == who.email && making.expires > now());
        if made.is_none() {
            return Err(refused(403, "Nobody asked for that app here, or it took too long. Start again in Server."));
        }
        let app = App::take(&request.query("code").unwrap_or_default())?;
        self.store.set_setting(APP, &serde_json::to_string(&app).map_err(io::Error::from)?)?;
        let mut answer = send(303, "", "text/plain; charset=utf-8");
        let next = format!("{}/installations/new", app.url);
        answer.headers_mut().insert(header::LOCATION, HeaderValue::from_str(&next).map_err(io::Error::other)?);
        Ok(answer)
    }

    pub(super) fn forget_app(&self, request: &Request) -> Answer {
        json_of(request)?;
        self.store.forget_settings(APP)?;
        send_json(200, &json!({}))
    }

    /// A new project or design in the place of an old one does not go where that one did.
    pub fn forget_github(&self, path: &str) -> io::Result<()> {
        self.store.forget_settings(&format!("{TOKEN}{path}"))?;
        self.store.forget_settings(&format!("{PLACE}{path}"))
    }

    /// What is asked about GitHub for a design. `design` reads it as it is now.
    pub fn answer_github(&self, request: &Request, asked: &Asked<'_>, design: impl FnOnce() -> io::Result<Result<Design, String>>) -> Option<Answer> {
        let is_post = request.method == Method::POST;
        Some(match request.path() {
            "/api/github" if !is_post => self.show_github(asked),
            "/api/github/repositories" if !is_post => self.show_repositories(asked),
            "/api/github" if is_post => self.set_place(request, asked),
            "/api/github/forget" if is_post => self.forget_place(request, asked),
            "/api/github/publish" if is_post => self.publish_design(request, asked, design),
            _ => return None,
        })
    }

    fn place_of(&self, path: &str) -> io::Result<Option<SavedPlace>> {
        self.json_setting(&format!("{PLACE}{path}"))
    }

    fn save_place(&self, path: &str, place: &SavedPlace) -> io::Result<()> {
        self.store.set_setting(&format!("{PLACE}{path}"), &serde_json::to_string(place)?)
    }

    fn show_github(&self, asked: &Asked<'_>) -> Answer {
        let place = self.place_of(asked.path)?;
        let is_owner = asked.who.role(asked.project) >= Some(Role::Owner);
        let has_token = self.store.setting(&format!("{TOKEN}{}", asked.project))?.is_some();
        let has_app = self.store.setting(APP)?.is_some();
        send_json(200, &json!({ "place": place, "hasApp": has_app, "hasToken": has_token, "isOwner": is_owner, "isAdmin": asked.who.is_admin }))
    }

    /// The ones of the app are of every project, so only administrators see them.
    fn show_repositories(&self, asked: &Asked<'_>) -> Answer {
        if !asked.who.is_admin {
            return Err(denied());
        }
        let app: Option<App> = self.json_setting(APP)?;
        send_json(200, &app.map(|app| app.repositories()).transpose()?.unwrap_or_default())
    }

    fn client(&self, with: With, project: &str, repository: &str) -> Result<Client, Problem> {
        match with {
            With::App => {
                let app: App = self.json_setting(APP)?.ok_or_else(|| refused(422, "This server has no app of GitHub any more."))?;
                Ok(app.client_for(repository)?)
            }
            With::Token => {
                let token = self.store.setting(&format!("{TOKEN}{project}"))?.ok_or_else(|| refused(422, "The project has no token of GitHub."))?;
                Ok(Client::new(Some(token)))
            }
        }
    }

    fn set_place(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        let PlaceBody { with, mut place, token } = read_json(request)?;
        if asked.who.role(asked.project) < Some(Role::Owner) {
            return Err(refused(403, "Only the owners of the project can do that."));
        }
        if !is_repository(&place.repository) {
            return Err(refused(400, "The repository is as in its address: owner/name."));
        }
        place.check().map_err(|problem| refused(422, &problem))?;
        let old = self.place_of(asked.path)?.filter(|old| old.with == with && old.place.repository.eq_ignore_ascii_case(&place.repository));
        if with == With::App && old.is_none() && !asked.who.is_admin {
            return Err(refused(403, "Only administrators can choose a repository of the app. With a token, you can choose yours."));
        }
        let token = token.trim();
        let client = match with {
            With::Token if !token.is_empty() => {
                if !token.chars().all(|c| c.is_ascii_graphic()) || token.len() > 500 {
                    return Err(refused(400, "That is not a token of GitHub."));
                }
                Client::new(Some(token.into()))
            }
            _ => self.client(with, asked.project, &place.repository)?,
        };
        let found = client.get(&format!("/repos/{}", place.repository))?;
        if with == With::Token && found["permissions"]["push"] != true {
            return Err(refused(422, "The token can read the repository, but not write in it. It needs Contents and Pull requests, both with Read and write."));
        }
        if place.branch.is_empty() {
            place.branch = found["default_branch"].as_str().unwrap_or("main").into();
        }
        if !is_branch(&place.branch) {
            return Err(refused(400, "1sight cannot use a branch with that name."));
        }
        if client.find(&format!("/repos/{}/git/ref/heads/{}", place.repository, place.branch))?.is_none() {
            return Err(refused(422, &format!("{} has no branch \"{}\".", place.repository, place.branch)));
        }
        if with == With::Token && !token.is_empty() {
            self.store.set_setting(&format!("{TOKEN}{}", asked.project), token)?;
        }
        self.save_place(asked.path, &SavedPlace { with, place, pull: old.and_then(|old| old.pull) })?;
        self.show_github(asked)
    }

    /// Also the token, if nothing else of the project goes to GitHub with it.
    fn forget_place(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        json_of(request)?;
        if asked.who.role(asked.project) < Some(Role::Owner) {
            return Err(refused(403, "Only the owners of the project can do that."));
        }
        self.store.forget_settings(&format!("{PLACE}{}", asked.path))?;
        let is_used = |text: String| serde_json::from_str::<SavedPlace>(&text).is_ok_and(|place| place.with == With::Token);
        if !self.store.settings_under(&format!("{PLACE}{}", asked.project))?.into_iter().any(is_used) {
            self.store.forget_settings(&format!("{TOKEN}{}", asked.project))?;
        }
        self.show_github(asked)
    }

    fn publish_design(&self, request: &Request, asked: &Asked<'_>, design: impl FnOnce() -> io::Result<Result<Design, String>>) -> Answer {
        json_of(request)?;
        self.limits.check(&format!("publish {}", asked.path), 30)?;
        // Two at once would write over each other.
        let _turn = self.publishing.lock().unwrap_or_else(PoisonError::into_inner);
        let mut saved = self.place_of(asked.path)?.ok_or_else(|| refused(422, "Choose first the repository that the design goes to."))?;
        let client = self.client(saved.with, asked.project, &saved.place.repository)?;
        let design = design()?.map_err(|problem| refused(422, &problem))?;
        let name = name_for(asked.path);
        let published = publish(&client, &design, &saved.place, saved.pull.as_ref(), &name, &format!("Update the design {name}"))?;
        if published.pull.is_some() {
            saved.pull = published.pull.clone();
            self.save_place(asked.path, &saved)?;
        }
        send_json(200, &published)
    }
}
