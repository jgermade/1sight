//! Which repository each design goes to, and who lets 1sight enter there: an app of GitHub that an administrator makes for all the
//! server, or a token that an owner gives for their project. What enters is never given back to the browser.

use std::io;
use std::path::Path;
use std::sync::{Arc, PoisonError};

use axum::body::Body;
use axum::http::{HeaderValue, Method, Response, header};
use onesight_export::Target;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::store::Role;
use super::{Accounts, MINUTE, Who, denied, is_same, lock, now, secret};
use crate::github::changes::{Design, Place, Published, Publisher, Pull, name_for, publish, read_code, read_design};
use crate::github::{App, Client, Failure, failure, is_branch, is_repository};
use crate::http::Editor;
use crate::integration::{NO_CODE, Repository};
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
    /// The code of the user that begins with the next pull request, by its path from the one of the export.
    #[serde(default)]
    started: Vec<String>,
    /// Whether an assistant can publish. Only the owners say it.
    #[serde(default)]
    assistants: bool,
}

#[derive(Deserialize)]
struct PlaceBody {
    with: With,
    #[serde(flatten)]
    place: Place,
    /// Without one, the project keeps the one that it has.
    #[serde(default)]
    token: String,
    #[serde(default)]
    assistants: bool,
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

#[derive(Deserialize)]
struct CodeBody {
    target: Target,
    view: Option<String>,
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
        let whose = if organization.is_empty() { String::new() } else { format!(" of {organization}") };
        self.confirmed(request, who, &format!("Connect 1sight with an app of GitHub{whose}"), false, || {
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
        })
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

    pub(super) fn forget_app(&self, request: &Request, who: &Who) -> Answer {
        json_of(request)?;
        self.confirmed(request, who, "Disconnect 1sight from its app of GitHub", false, || {
            self.store.forget_settings(APP)?;
            send_json(200, &json!({}))
        })
    }

    /// A new project or design in the place of an old one does not go where that one did.
    pub fn forget_github(&self, path: &str) -> io::Result<()> {
        self.store.forget_settings(&format!("{TOKEN}{path}"))?;
        self.store.forget_settings(&format!("{PLACE}{path}"))
    }

    /// What is asked about GitHub for a design. `None` if it is for its editor.
    pub fn answer_github(&self, request: &Request, asked: &Asked<'_>, editor: &Editor) -> Option<Answer> {
        let is_post = request.method == Method::POST;
        Some(match request.path() {
            "/api/github" if !is_post => self.show_github(asked),
            "/api/github/repositories" if !is_post => self.show_repositories(asked),
            "/api/github" if is_post => self.set_place(request, asked),
            "/api/github/forget" if is_post => self.forget_place(request, asked),
            "/api/github/publish" if is_post => self.publish_design(request, asked, editor),
            "/api/exports" if !is_post && request.query("code").is_some() => return self.show_code(asked, editor).transpose(),
            "/api/code" if is_post => return self.begin_code(request, asked, editor).transpose(),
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

    fn client(&self, with: With, project: &str, repository: &str) -> Result<Client, Failure> {
        match with {
            With::App => {
                let app: App = self.json_setting(APP)?.ok_or_else(|| failure("This server has no app of GitHub any more."))?;
                Ok(app.client_for(repository)?)
            }
            With::Token => {
                let token = self.store.setting(&format!("{TOKEN}{project}"))?.ok_or_else(|| failure("The project has no token of GitHub."))?;
                Ok(Client::new(Some(token)))
            }
        }
    }

    fn set_place(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        let PlaceBody { with, mut place, token, assistants } = read_json(request)?;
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
        let (pull, started) = old.map(|old| (old.pull, old.started)).unwrap_or_default();
        self.save_place(asked.path, &SavedPlace { with, place, pull, started, assistants })?;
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

    /// Where the code of the user is, if it is in the repository and not in a directory of the server.
    fn repository_of(&self, asked: &Asked<'_>, editor: &Editor) -> Result<Option<(SavedPlace, Target, Design)>, Problem> {
        let Some(saved) = self.place_of(asked.path)? else { return Ok(None) };
        // The editor says what is wrong with the design.
        let Ok(design) = editor.design()? else { return Ok(None) };
        let found = design.export(saved.place.target).ok().filter(|(_, settings)| settings.to.is_none()).map(|(target, _)| target);
        Ok(found.map(|target| (saved, target, design)))
    }

    /// The exports, with the code that the views have in the repository.
    fn show_code(&self, asked: &Asked<'_>, editor: &Editor) -> Result<Option<Response<Body>>, Problem> {
        let Some((saved, target, _)) = self.repository_of(asked, editor)? else { return Ok(None) };
        let files = read_code(&self.client(saved.with, asked.project, &saved.place.repository)?, &saved.place, saved.pull.as_ref())?;
        let repository = Repository { target, to: saved.place.to, files, waiting: saved.started };
        send_json(200, &editor.exports(Some(&repository))?).map(Some)
    }

    /// It goes with the next pull request.
    fn begin_code(&self, request: &Request, asked: &Asked<'_>, editor: &Editor) -> Result<Option<Response<Body>>, Problem> {
        let CodeBody { target: wanted, view } = read_json(request)?;
        let _turn = self.publishing.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((mut saved, target, design)) = self.repository_of(asked, editor)? else { return Ok(None) };
        if wanted != target {
            return Ok(None);
        }
        let (name, _) = design.first_code(target, view.as_deref()).ok_or_else(|| refused(422, NO_CODE))?;
        let file = format!("{}/{name}", saved.place.to);
        if !saved.started.contains(&name) {
            saved.started.push(name);
            self.save_place(asked.path, &saved)?;
        }
        send_json(200, &json!({ "file": file })).map(Some)
    }

    fn publish_design(&self, request: &Request, asked: &Asked<'_>, editor: &Editor) -> Answer {
        json_of(request)?;
        self.limits.check(&format!("publish {}", asked.path), 30)?;
        send_json(200, &self.publish(asked.path, asked.project, || editor.design(), |_| true)?)
    }

    /// `can` says whether who asks can do it, with the place as it is at that moment.
    fn publish(
        &self,
        path: &str,
        project: &str,
        design: impl FnOnce() -> io::Result<Result<Design, String>>,
        can: impl FnOnce(&SavedPlace) -> bool,
    ) -> Result<Published, Failure> {
        // Two at once would write over each other.
        let _turn = self.publishing.lock().unwrap_or_else(PoisonError::into_inner);
        let mut saved = self.place_of(path)?.ok_or_else(|| failure("Choose first the repository that the design goes to, in Export."))?;
        if !can(&saved) {
            return Err(failure("Assistants cannot publish this design. An owner of the project can allow it in Export, in GitHub."));
        }
        let client = self.client(saved.with, project, &saved.place.repository)?;
        let design = design()?.map_err(failure)?;
        let name = name_for(path);
        let published = publish(&client, &design, &saved.place, saved.pull.as_ref(), &saved.started, &name, &format!("Update the design {name}"))?;
        if published.pull.is_some() || !saved.started.is_empty() {
            saved.started.clear();
            saved.pull = published.pull.clone().or(saved.pull);
            self.save_place(path, &saved)?;
        }
        Ok(published)
    }
}

/// What lets the assistants of a design publish it.
pub struct Assistants {
    pub accounts: Arc<Accounts>,
    pub path: String,
    pub project: String,
}

impl Publisher for Assistants {
    fn publish(&self, directory: &Path) -> Result<Published, Failure> {
        self.accounts.limits.check(&format!("publish {}", self.path), 30).map_err(|_| failure("It was published too many times. Wait ten minutes."))?;
        self.accounts.publish(&self.path, &self.project, || read_design(directory), |place| place.assistants)
    }
}
