//! Which repository each design goes to. The server has one connection with GitHub, which is an app that an administrator makes, and the
//! accounts of GitHub that they add to it. Each one is for some projects. What enters is never given back to the browser.

use std::io;
use std::path::Path;
use std::sync::{Arc, PoisonError};

use axum::body::Body;
use axum::http::{HeaderValue, Method, Response, header};
use onesight_export::Target;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::store::Role;
use super::{Accounts, MINUTE, Who, is_same, lock, now, secret};
use crate::github::changes::{Design, Place, Published, Publisher, Pull, name_for, publish, read_code, read_design};
use crate::github::{App, Client, Failure, Owner, failure, is_branch, is_repository};
use crate::http::Editor;
use crate::integration::{NO_CODE, Repository};
use crate::local::{Answer, Problem, Request, json_of, read_json, refused, send, send_json};

const APP: &str = "github.app";
/// The accounts of GitHub that an administrator let in.
const GIVEN: &str = "github.given";
/// Before the path of a project. Nobody can give one any more, but the designs that go with one go on.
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
    /// An administrator chose the repository, so it can be of an account that is not for the project. Before, only they could.
    #[serde(default = "yes")]
    by_admin: bool,
}

fn yes() -> bool {
    true
}

/// An account of GitHub that can be used.
#[derive(Serialize, Deserialize)]
struct Given {
    #[serde(flatten)]
    owner: Owner,
    /// Whose owners can choose among its repositories. Administrators always can.
    projects: Vec<String>,
}

#[derive(Deserialize)]
struct GivenBody {
    id: u64,
    #[serde(default)]
    projects: Vec<String>,
}

#[derive(Deserialize)]
struct PlaceBody {
    with: With,
    #[serde(flatten)]
    place: Place,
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
        Ok(self.json_setting::<App>(APP)?.map(|app| json!({ "name": app.name, "url": app.url, "isPublic": app.is_public })).unwrap_or_default())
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
                // Only a public one can be in other accounts. Anybody can install it then, so each account has to be let in here.
                "public": true,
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
            return Err(refused(403, "Nobody asked for that app here, or it took too long. Start again in Settings."));
        }
        let app = App::take(&request.query("code").unwrap_or_default())?;
        self.store.forget_settings(GIVEN)?;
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
            self.store.forget_settings(GIVEN)?;
            send_json(200, &json!({}))
        })
    }

    /// Until somebody says something else, only who has the app: an administrator chose them when it was made.
    fn given(&self, app: &App) -> Result<Vec<Given>, Failure> {
        let saved = self.json_setting(GIVEN)?;
        saved.map_or_else(|| Ok(vec![Given { owner: app.owner()?, projects: Vec::new() }]), Ok)
    }

    fn save_given(&self, given: &[Given]) -> io::Result<()> {
        self.store.set_setting(GIVEN, &serde_json::to_string(given)?)
    }

    fn app(&self) -> Result<App, Failure> {
        self.json_setting(APP)?.ok_or_else(|| failure("This server is not connected with GitHub any more."))
    }

    /// The accounts of GitHub that can be used, and the ones that installed the app and wait for an administrator.
    pub(super) fn show_given(&self, projects: impl FnOnce() -> io::Result<Vec<String>>) -> Answer {
        let app = self.app()?;
        let installed = app.installations()?;
        let given = self.given(&app)?;
        let accounts = given.iter().map(|Given { owner, projects }| {
            let there = installed.iter().find(|place| place.owner.id == owner.id);
            json!({ "id": owner.id, "login": there.map_or(&owner.login, |place| &place.owner.login), "projects": projects, "url": there.map(|place| &place.url) })
        });
        let waiting = installed.iter().filter(|place| !given.iter().any(|given| given.owner.id == place.owner.id)).map(|place| &place.owner);
        let projects: Vec<String> = projects()?.into_iter().filter(|project| !project.is_empty()).collect();
        send_json(200, &json!({ "accounts": accounts.collect::<Vec<_>>(), "waiting": waiting.collect::<Vec<_>>(), "projects": projects }))
    }

    /// Lets in an account of GitHub, or says which projects it is for.
    pub(super) fn give(&self, request: &Request, who: &Who, known: impl FnOnce() -> io::Result<Vec<String>>) -> Answer {
        let GivenBody { id, mut projects } = read_json(request)?;
        let known = known()?;
        projects.retain(|project| !project.is_empty() && known.contains(project));
        let app = self.app()?;
        let mut given = self.given(&app)?;
        if let Some(old) = given.iter_mut().find(|given| given.owner.id == id) {
            old.projects = projects;
            self.save_given(&given)?;
            return send_json(200, &json!({}));
        }
        let Some(place) = app.installations()?.into_iter().find(|place| place.owner.id == id) else {
            return Err(refused(422, "That account of GitHub does not have the app."));
        };
        self.confirmed(request, who, &format!("Let 1sight use the repositories of {} in GitHub", place.owner.login), false, || {
            given.push(Given { owner: place.owner, projects });
            self.save_given(&given)?;
            send_json(200, &json!({}))
        })
    }

    /// Its designs cannot go there any more. In GitHub it stays as it is.
    pub(super) fn take_back(&self, request: &Request) -> Answer {
        let GivenBody { id, .. } = read_json(request)?;
        let mut given = self.given(&self.app()?)?;
        given.retain(|given| given.owner.id != id);
        self.save_given(&given)?;
        send_json(200, &json!({}))
    }

    /// A new project or design in the place of an old one does not go where that one did.
    pub fn forget_github(&self, path: &str) -> io::Result<()> {
        if let Some(mut given) = self.json_setting::<Vec<Given>>(GIVEN)? {
            given.iter_mut().for_each(|given| given.projects.retain(|project| project != path));
            self.save_given(&given)?;
        }
        self.store.forget_settings(&format!("{TOKEN}{path}"))?;
        self.store.forget_settings(&format!("{PLACE}{path}"))
    }

    /// What is asked about GitHub for a design. `None` if it is for its editor.
    pub fn answer_github(&self, request: &Request, asked: &Asked<'_>, editor: &Editor) -> Option<Answer> {
        let is_post = request.method == Method::POST;
        Some(match request.path() {
            "/api/github" if !is_post => self.show_github(asked),
            "/api/github/repositories" if !is_post => self.show_repositories(asked),
            "/api/github/repository" if !is_post => self.show_repository(request, asked),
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
        let has_app = self.store.setting(APP)?.is_some();
        send_json(200, &json!({ "place": place, "hasApp": has_app, "isOwner": is_owner, "isAdmin": asked.who.is_admin }))
    }

    /// Whether an account of GitHub is for who asks in that project.
    fn can_choose(given: &[Given], asked: &Asked<'_>, owner: &Owner) -> bool {
        given.iter().any(|given| given.owner.id == owner.id && (asked.who.is_admin || given.projects.iter().any(|project| project == asked.project)))
    }

    fn check_owner(asked: &Asked<'_>) -> Result<(), Problem> {
        if asked.who.role(asked.project) < Some(Role::Owner) { Err(refused(403, "Only the owners of the project can do that.")) } else { Ok(()) }
    }

    /// The ones that the design can go to.
    fn show_repositories(&self, asked: &Asked<'_>) -> Answer {
        Self::check_owner(asked)?;
        let app = self.app()?;
        let given = self.given(&app)?;
        let mut found = app.repositories(|owner| Self::can_choose(&given, asked, owner))?;
        // The one that an administrator chose for the design can be of another account.
        if let Some(now) = self.place_of(asked.path)?.filter(|now| now.with == With::App && !found.contains(&now.place.repository)) {
            found.insert(0, now.place.repository);
        }
        send_json(200, &found)
    }

    /// What there is to choose in one of them.
    fn show_repository(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        Self::check_owner(asked)?;
        let name = request.query("name").unwrap_or_default();
        if !is_repository(&name) {
            return Err(refused(400, "The repository is as in its address: owner/name."));
        }
        let now = self.place_of(asked.path)?.filter(|now| now.with == With::App && now.place.repository == name);
        let client = if let Some(now) = now.filter(|_| !asked.who.is_admin) {
            self.client(&now, asked.project)?
        } else {
            let app = self.app()?;
            let given = self.given(&app)?;
            app.client_for(&name, |owner| Self::can_choose(&given, asked, owner))?
        };
        send_json(200, &inside(&client, &name)?)
    }

    fn client(&self, saved: &SavedPlace, project: &str) -> Result<Client, Failure> {
        match saved.with {
            With::App => {
                let app = self.app()?;
                let given = self.given(&app)?;
                let is_for = |given: &Given| saved.by_admin || given.projects.iter().any(|other| other == project);
                app.client_for(&saved.place.repository, |owner| given.iter().any(|given| given.owner.id == owner.id && is_for(given)))
            }
            With::Token => {
                let token = self.store.setting(&format!("{TOKEN}{project}"))?.ok_or_else(|| failure("The project has no token of GitHub."))?;
                Ok(Client::new(Some(token)))
            }
        }
    }

    fn set_place(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        let PlaceBody { with, place, assistants } = read_json(request)?;
        Self::check_owner(asked)?;
        if !is_repository(&place.repository) {
            return Err(refused(400, "The repository is as in its address: owner/name."));
        }
        place.check().map_err(|problem| refused(422, &problem))?;
        let old = self.place_of(asked.path)?.filter(|old| old.place.repository.eq_ignore_ascii_case(&place.repository));
        let is_same = old.as_ref().is_some_and(|old| old.with == with);
        if with == With::Token && !is_same {
            return Err(refused(422, "The designs go to GitHub with the connection of the server. Choose the repository again."));
        }
        let by_admin = asked.who.is_admin || (is_same && old.as_ref().is_some_and(|old| old.by_admin));
        let (pull, started) = old.map(|old| (old.pull, old.started)).unwrap_or_default();
        let mut saved = SavedPlace { with, place, pull, started, assistants, by_admin };
        let client = self.client(&saved, asked.project)?;
        let place = &mut saved.place;
        if place.branch.is_empty() {
            let found = client.get(&format!("/repos/{}", place.repository))?;
            place.branch = found["default_branch"].as_str().unwrap_or("main").into();
        }
        if !is_branch(&place.branch) {
            return Err(refused(400, "1sight cannot use a branch with that name."));
        }
        if client.find(&format!("/repos/{}/git/ref/heads/{}", place.repository, place.branch))?.is_none() {
            return Err(refused(422, &format!("{} has no branch \"{}\".", place.repository, place.branch)));
        }
        self.save_place(asked.path, &saved)?;
        self.forget_token(asked.project)?;
        self.show_github(asked)
    }

    /// If nothing of the project goes to GitHub with it.
    fn forget_token(&self, project: &str) -> io::Result<()> {
        let is_used = |text: String| serde_json::from_str::<SavedPlace>(&text).is_ok_and(|place| place.with == With::Token);
        if !self.store.settings_under(&format!("{PLACE}{project}"))?.into_iter().any(is_used) {
            self.store.forget_settings(&format!("{TOKEN}{project}"))?;
        }
        Ok(())
    }

    fn forget_place(&self, request: &Request, asked: &Asked<'_>) -> Answer {
        json_of(request)?;
        Self::check_owner(asked)?;
        self.store.forget_settings(&format!("{PLACE}{}", asked.path))?;
        self.forget_token(asked.project)?;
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
        let files = read_code(&self.client(&saved, asked.project)?, &saved.place, saved.pull.as_ref())?;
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
        let client = self.client(&saved, project)?;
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

/// The branches of a repository and its directories, and where a design would go in it: next to the pages of its site, if it has them.
fn inside(client: &Client, repository: &str) -> Result<Value, Failure> {
    let found = client.get(&format!("/repos/{repository}"))?;
    let main = found["default_branch"].as_str().unwrap_or("main");
    let mut branches = Vec::new();
    for page in 1..=5 {
        let answer = client.get(&format!("/repos/{repository}/branches?per_page=100&page={page}"))?;
        let names = answer.as_array().map(Vec::as_slice).unwrap_or_default();
        // The ones of 1sight are for its pull requests.
        branches
            .extend(names.iter().filter_map(|branch| branch["name"].as_str()).filter(|name| is_branch(name) && !name.starts_with("1sight/")).map(String::from));
        if names.len() < 100 {
            break;
        }
    }
    // One without anything in it has no tree.
    let tree = if branches.iter().any(|name| name == main) { client.find(&format!("/repos/{repository}/git/trees/{main}?recursive=1"))? } else { None };
    let entries = tree.as_ref().and_then(|tree| tree["tree"].as_array()).map(Vec::as_slice).unwrap_or_default();
    let is_shown = |path: &&str| !path.split('/').any(|part| part.starts_with('.') || part == "node_modules");
    let directories: Vec<&str> = entries.iter().filter(|entry| entry["type"] == "tree").filter_map(|entry| entry["path"].as_str()).filter(is_shown).collect();
    let shortest = |end: &str| {
        let is_it = |path: &&&str| path.strip_suffix(end).is_some_and(|before| before.is_empty() || before.ends_with('/'));
        directories.iter().filter(is_it).min_by_key(|path| path.len()).map(|path| path[..path.len() - end.len()].to_owned())
    };
    let base = shortest("src/pages").or_else(|| shortest("src")).unwrap_or_default();
    let offered = json!({ "to": format!("{base}src/design"), "pages": format!("{base}src/pages"), "public": format!("{base}public") });
    Ok(json!({ "branch": main, "branches": branches, "directories": directories.iter().take(2000).collect::<Vec<_>>(), "offered": offered }))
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
