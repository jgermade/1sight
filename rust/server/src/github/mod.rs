//! What the server asks GitHub, as an app of its own or with the token of a person.

use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD};
use regex::Regex;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::{Request, Response};

pub mod changes;

const TIMEOUT: Duration = Duration::from_secs(60);
/// A list of files of a large repository.
const MAX_ANSWER: u64 = 60_000_000;
/// Only for the tests, which have one of their own.
const ADDRESS: &str = "ONESIGHT_GITHUB_API";

/// Why something of GitHub was not done, for who asked.
#[derive(Debug)]
pub struct Failure {
    /// What GitHub answered with, if it did.
    pub status: Option<u16>,
    pub message: String,
}

type Result<T> = std::result::Result<T, Failure>;

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        failure(error.to_string())
    }
}

pub fn failure(message: impl Into<String>) -> Failure {
    Failure { status: None, message: message.into() }
}

/// `owner/name`, as GitHub writes them.
pub fn is_repository(text: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$").expect("the pattern is written here"));
    NAME.is_match(text) && !matches!(text.split_once('/'), Some((_, "." | "..")))
}

/// The name of a branch that can go in an address as it is.
pub fn is_branch(text: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._/-]{0,200}$").expect("the pattern is written here"));
    NAME.is_match(text) && !text.contains("..") && !text.contains("//") && !text.ends_with(['/', '.'])
}

/// Asks with a token, or without one.
pub struct Client {
    agent: Agent,
    address: String,
    token: Option<String>,
}

impl Client {
    pub fn new(token: Option<String>) -> Self {
        let agent = Agent::config_builder().timeout_global(Some(TIMEOUT)).http_status_as_error(false).build().into();
        Self { agent, address: std::env::var(ADDRESS).unwrap_or_else(|_| "https://api.github.com".into()), token }
    }

    pub fn get(&self, path: &str) -> Result<Value> {
        let request = self.request("GET", path).body(()).map_err(|error| failure(error.to_string()))?;
        read(self.agent.run(request))
    }

    /// `None` if it is not there.
    pub fn find(&self, path: &str) -> Result<Option<Value>> {
        match self.get(path) {
            Err(Failure { status: Some(404), .. }) => Ok(None),
            found => found.map(Some),
        }
    }

    pub fn send(&self, method: &str, path: &str, body: &Value) -> Result<Value> {
        let request = self.request(method, path).header("content-type", "application/json").body(body.to_string());
        read(self.agent.run(request.map_err(|error| failure(error.to_string()))?))
    }

    fn request(&self, method: &str, path: &str) -> ureq::http::request::Builder {
        let request = Request::builder().method(method).uri(format!("{}{path}", self.address)).header("user-agent", "1sight");
        let request = request.header("accept", "application/vnd.github+json").header("x-github-api-version", "2022-11-28");
        match &self.token {
            Some(token) => request.header("authorization", format!("Bearer {token}")),
            None => request,
        }
    }
}

fn read(answer: std::result::Result<Response<ureq::Body>, ureq::Error>) -> Result<Value> {
    let mut answer = answer.map_err(|error| failure(format!("GitHub could not be asked: {error}.")))?;
    let status = answer.status().as_u16();
    let text = answer.body_mut().with_config().limit(MAX_ANSWER).read_to_string().map_err(|error| failure(format!("GitHub could not be read: {error}.")))?;
    let json: Value = serde_json::from_str(&text).unwrap_or_default();
    if (200..300).contains(&status) {
        return Ok(json);
    }
    let said = json["message"].as_str().unwrap_or("nothing more");
    // What is wrong with each field.
    let more = json["errors"].as_array().into_iter().flatten().filter_map(|error| error["message"].as_str());
    let said = std::iter::once(said).chain(more).collect::<Vec<_>>().join(". ");
    let message = match status {
        401 => "GitHub does not take the token. It may have expired.".into(),
        403 => format!("GitHub does not let 1sight do it: {said}."),
        404 => "GitHub does not find it, or it is not for this token.".into(),
        _ => format!("GitHub answered {status}: {said}."),
    };
    Err(Failure { status: Some(status), message })
}

/// The app that GitHub made for this server.
#[derive(Clone, Serialize, Deserialize)]
pub struct App {
    pub id: u64,
    pub name: String,
    /// Its page in GitHub.
    pub url: String,
    /// Whether it was made to be in several accounts. The first ones could only be in the one that has them.
    #[serde(default)]
    pub is_public: bool,
    /// With what it says who it is. It is not given to the browser.
    key: String,
}

/// Somebody that gave repositories to the app: a person or an organization.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    /// The name can change, and be of somebody else later.
    pub id: u64,
    pub login: String,
}

/// The app in the account of an owner.
pub struct Installation {
    id: u64,
    pub owner: Owner,
    /// Where its repositories are chosen.
    pub url: String,
    is_suspended: bool,
}

fn owner_in(json: &Value) -> Option<Owner> {
    Some(Owner { id: json["id"].as_u64()?, login: json["login"].as_str()?.into() })
}

fn installation_in(json: &Value) -> Option<Installation> {
    let url = json["html_url"].as_str().filter(|url| url.starts_with("https://")).unwrap_or_default();
    Some(Installation { id: json["id"].as_u64()?, owner: owner_in(&json["account"])?, url: url.into(), is_suspended: !json["suspended_at"].is_null() })
}

impl App {
    /// Takes the app that somebody has just accepted in GitHub.
    pub fn take(code: &str) -> Result<Self> {
        if code.is_empty() || !code.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')) {
            return Err(failure("That code is not of GitHub."));
        }
        let made = Client::new(None).send("POST", &format!("/app-manifests/{code}/conversions"), &json!({}))?;
        let text = |name: &str| made[name].as_str().map(String::from).ok_or_else(|| failure(format!("GitHub did not give the {name} of the app.")));
        let id = made["id"].as_u64().ok_or_else(|| failure("GitHub did not give the app."))?;
        let app = Self { id, name: text("name")?, url: text("html_url")?, is_public: true, key: text("pem")? };
        if !app.url.starts_with("https://") {
            return Err(failure("GitHub did not give the page of the app."));
        }
        app.sign()?;
        Ok(app)
    }

    /// What says that a request is of the app, for some minutes.
    fn sign(&self) -> Result<String> {
        let wrong = || failure("The key of the app of GitHub cannot be used.");
        let lines = self.key.lines().map(str::trim).filter(|line| !line.starts_with("-----"));
        let key = BASE64_STANDARD.decode(lines.collect::<String>()).map_err(|_| wrong())?;
        let key = RsaKeyPair::from_der(&key).map_err(|_| wrong())?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        // The clocks are not the same.
        let claims = json!({ "iat": now - 60, "exp": now + 8 * 60, "iss": self.id.to_string() });
        let text = [json!({ "alg": "RS256", "typ": "JWT" }), claims].map(|part| BASE64_URL_SAFE_NO_PAD.encode(part.to_string())).join(".");
        let mut signature = vec![0; key.public().modulus_len()];
        key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), text.as_bytes(), &mut signature).map_err(|_| wrong())?;
        Ok(format!("{text}.{}", BASE64_URL_SAFE_NO_PAD.encode(signature)))
    }

    fn client(&self) -> Result<Client> {
        Ok(Client::new(Some(self.sign()?)))
    }

    /// Only for a repository, and for an hour. `can` says whether the account that has it can be used: anybody can install the app.
    pub fn client_for(&self, repository: &str, can: impl FnOnce(&Owner) -> bool) -> Result<Client> {
        let client = self.client()?;
        let place = client.find(&format!("/repos/{repository}/installation"))?;
        let Some(place) = place.as_ref().and_then(installation_in).filter(|place| can(&place.owner)) else {
            return Err(failure(format!("The project cannot use {repository}. An administrator can give it, in Settings.")));
        };
        let name = repository.split_once('/').map(|(_, name)| name);
        token_of(&client, place.id, &json!({ "repositories": [name] }))
    }

    /// Who has the app, which is not always who made it here.
    pub fn owner(&self) -> Result<Owner> {
        owner_in(&self.client()?.get("/app")?["owner"]).ok_or_else(|| failure("GitHub did not say of whom the app is."))
    }

    /// Everybody that installed the app, also who was not asked to.
    pub fn installations(&self) -> Result<Vec<Installation>> {
        let client = self.client()?;
        let mut found = Vec::new();
        for page in 1..=10 {
            let answer = client.get(&format!("/app/installations?per_page=100&page={page}"))?;
            let places = answer.as_array().map(Vec::as_slice).unwrap_or_default();
            found.extend(places.iter().filter_map(installation_in));
            if places.len() < 100 {
                break;
            }
        }
        Ok(found)
    }

    /// Every repository that the owners that can be used gave to the app.
    pub fn repositories(&self, can: impl Fn(&Owner) -> bool) -> Result<Vec<String>> {
        let client = self.client()?;
        let mut found = Vec::new();
        for place in self.installations()?.into_iter().filter(|place| !place.is_suspended && can(&place.owner)) {
            let inside = token_of(&client, place.id, &json!({}))?;
            for page in 1..=10 {
                let answer = inside.get(&format!("/installation/repositories?per_page=100&page={page}"))?;
                let names = answer["repositories"].as_array().map(Vec::as_slice).unwrap_or_default();
                found.extend(names.iter().filter_map(|repository| repository["full_name"].as_str().map(String::from)));
                if names.len() < 100 {
                    break;
                }
            }
        }
        found.sort_by_key(|name| name.to_lowercase());
        Ok(found)
    }
}

fn token_of(client: &Client, place: u64, limits: &Value) -> Result<Client> {
    let answer = client.send("POST", &format!("/app/installations/{place}/access_tokens"), limits)?;
    let token = answer["token"].as_str().ok_or_else(|| failure("GitHub did not give a token to the app."))?;
    Ok(Client::new(Some(token.into())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_cannot_go_somewhere_else() {
        for right in ["acme/web", "a-b/c.d_e", "acme/.github"] {
            assert!(is_repository(right), "{right}");
        }
        for wrong in ["acme", "acme/..", "acme/web/x", "../web", "acme/web?x", "-a/b", "acme/we b"] {
            assert!(!is_repository(wrong), "{wrong}");
        }
        assert!(is_branch("main") && is_branch("feature/new-one"));
        for wrong in ["", "-x", "a..b", "/a", "a/", "a b", "a?b", "a//b"] {
            assert!(!is_branch(wrong), "{wrong}");
        }
    }
}
