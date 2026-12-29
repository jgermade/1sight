//! Whether there is a new version, and how an install of the chart gets it.
//!
//! The server never changes itself. There are three, and each one can do only its part:
//!
//! 1. The **server** copies the accounts and writes the version that it wants in a `ConfigMap`, which is all that it can change in the cluster.
//! 2. The **updater** (`onesight updater`, another pod with its own account) checks it and starts a Job.
//! 3. The **Job** (`onesight install-update`) checks who signed the chart, runs `helm upgrade` and says how it went. It is not of the release, so replacing
//!    the other pods does not stop it.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ureq::Agent;

use crate::accounts::now;

pub mod backup;
pub mod cluster;
pub mod install;

use cluster::Channel;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const RELEASES: &str = "https://github.com/jgermade/1sight/releases";
/// Only for the tests, which have one of their own.
const RELEASES_ADDRESS: &str = "ONESIGHT_RELEASES";
/// `off` in a server that cannot go out, or that others update.
const CHECK: &str = "ONESIGHT_UPDATE_CHECK";
const CHECK_EVERY: i64 = 12 * 60 * 60;
const TIMEOUT: Duration = Duration::from_secs(15);

/// A request that nobody took in this time is not done later.
const REQUEST_LASTS: i64 = 2 * 60;
/// More than what the Job can last, in the chart.
const INSTALL_LASTS: i64 = 20 * 60;

/// The numbers of a release. One that is only to try has more, and it is not offered.
pub fn numbers(version: &str) -> Option<[u64; 3]> {
    let numbers: Vec<u64> = version.split('.').map(|part| part.parse().ok()).collect::<Option<_>>()?;
    let numbers: [u64; 3] = numbers.try_into().ok()?;
    // As it is written: without signs or zeros before.
    (numbers.map(|number| number.to_string()).join(".") == version).then_some(numbers)
}

/// Never the same one nor one of before, also if it is signed.
pub fn is_newer(version: &str) -> bool {
    numbers(version).is_some_and(|numbers_of| Some(numbers_of) > numbers(VERSION))
}

/// What the server asks for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wanted {
    pub id: String,
    pub version: String,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// Nobody took it yet.
    Waiting,
    Running,
    Done,
    Failed,
}

/// What the updater and its Job say about the request with that `id`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Said {
    pub id: String,
    pub phase: Phase,
    pub message: String,
}

/// How the last update goes, for the screen.
#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub version: String,
    pub phase: Phase,
    pub message: String,
}

impl Progress {
    /// Without an answer for too long it failed, so that one that was lost does not stop the next one.
    pub fn of(wanted: &Wanted, said: Option<Said>, now: i64) -> Self {
        let age = now - wanted.at;
        let (phase, message) = match said.filter(|said| said.id == wanted.id) {
            None if age > REQUEST_LASTS => (Phase::Failed, "Nobody took the update. Look at the pod of the updater.".into()),
            None => (Phase::Waiting, "Waiting for the updater.".into()),
            Some(said) if said.phase == Phase::Running && age > INSTALL_LASTS => {
                (Phase::Failed, "The update did not say how it went. Look at its Job, and at the release of Helm.".into())
            }
            Some(said) => (said.phase, said.message),
        };
        Self { version: wanted.version.clone(), phase, message }
    }

    pub fn is_going(&self) -> bool {
        matches!(self.phase, Phase::Waiting | Phase::Running)
    }
}

#[derive(Default)]
struct Checked {
    latest: Option<String>,
    at: i64,
}

/// What the server knows of its next version.
pub struct Updates {
    accounts: PathBuf,
    checked: Arc<Mutex<Checked>>,
    /// Only if the chart gave it an updater.
    channel: Option<Channel>,
    requesting: Mutex<()>,
}

fn latest() -> Result<String, String> {
    let address = std::env::var(RELEASES_ADDRESS).unwrap_or_else(|_| RELEASES.into());
    // The last one is where this goes, and it takes no token nor counts as a use of the API.
    let agent: Agent = Agent::config_builder().timeout_global(Some(TIMEOUT)).max_redirects(0).max_redirects_will_error(false).build().into();
    let answer =
        agent.get(format!("{address}/latest")).header("user-agent", "1sight").call().map_err(|error| format!("GitHub could not be asked: {error}."))?;
    let to = answer.headers().get("location").and_then(|to| to.to_str().ok()).and_then(|to| to.rsplit_once("/tag/v"));
    to.map(|(_, version)| version)
        .filter(|version| numbers(version).is_some())
        .map(String::from)
        .ok_or_else(|| "GitHub did not say which version is the last one.".into())
}

fn in_cluster() -> bool {
    std::env::var_os("KUBERNETES_SERVICE_HOST").is_some()
}

impl Updates {
    pub fn new(accounts: PathBuf) -> Self {
        Self { accounts, checked: Arc::default(), channel: Channel::from_environment(), requesting: Mutex::default() }
    }

    pub fn is_checked() -> bool {
        !std::env::var(CHECK).is_ok_and(|value| value == "off")
    }

    /// Asks GitHub now.
    pub fn check(&self) -> Result<(), String> {
        let latest = latest()?;
        *self.checked.lock().unwrap_or_else(PoisonError::into_inner) = Checked { latest: Some(latest), at: now() };
        Ok(())
    }

    /// The version that is newer than this one, by what is known. It asks twice a day, only if somebody looks, and who looks does not wait.
    pub fn newer(&self) -> Option<String> {
        if !Self::is_checked() {
            return None;
        }
        let mut checked = self.checked.lock().unwrap_or_else(PoisonError::into_inner);
        if now() - checked.at > CHECK_EVERY {
            checked.at = now();
            let shared = Arc::clone(&self.checked);
            std::thread::spawn(move || {
                let latest = latest().map_err(|error| eprintln!("{error}")).ok();
                if latest.is_some() {
                    shared.lock().unwrap_or_else(PoisonError::into_inner).latest = latest;
                }
            });
        }
        checked.latest.clone().filter(|version| is_newer(version))
    }

    pub fn can_install(&self) -> bool {
        self.channel.is_some()
    }

    pub fn progress(&self) -> Result<Option<Progress>, String> {
        let Some(channel) = &self.channel else { return Ok(None) };
        let (wanted, said) = channel.read()?;
        Ok(wanted.map(|wanted| Progress::of(&wanted, said, now())))
    }

    /// Copies the accounts, and asks the updater for a version.
    pub fn request(&self, store: &crate::accounts::store::Store, version: &str) -> Result<(), String> {
        let channel = self.channel.as_ref().ok_or("This install is not updated from here.")?;
        let _only_one = self.requesting.lock().unwrap_or_else(PoisonError::into_inner);
        if !is_newer(version) {
            return Err(format!("{version} is not newer than {VERSION}."));
        }
        if self.progress()?.is_some_and(|progress| progress.is_going()) {
            return Err("There is an update going on already.".into());
        }
        backup::back_up(store, &self.accounts).map_err(|error| format!("The accounts could not be copied: {error}"))?;
        channel.ask(&Wanted { id: hex::encode(rand::random::<[u8; 8]>()), version: version.into(), at: now() })
    }

    /// How to do it by hand.
    pub fn command() -> String {
        let method = if in_cluster() {
            "helm"
        } else if std::env::var_os(crate::local::IN_CONTAINER).is_some() {
            "docker"
        } else {
            "binary"
        };
        format!("curl -fsSL {RELEASES}/latest/download/setup.sh | sh -s -- update --method {method} --yes")
    }

    /// What lets it be updated from here. Only the chart can, with the names that `setup.sh` gives.
    pub fn turn_on(&self) -> Option<&'static str> {
        (self.channel.is_none() && Self::is_checked() && in_cluster())
            .then_some("helm upgrade onesight oci://ghcr.io/jgermade/charts/onesight -n onesight --reset-then-reuse-values --set selfUpdate.enabled=true")
    }

    pub fn notes(version: &str) -> String {
        format!("{RELEASES}/tag/v{version}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_newer_release_is_an_update() {
        for wrong in [VERSION, "0.0.1", "v999.0.0", "999.0.0-rc.1", "999.0", "0999.0.0", "+999.0.0", "latest", "", "--set"] {
            assert!(!is_newer(wrong), "{wrong}");
        }
        assert!(is_newer("999.0.0") && numbers("0.10.0") > numbers("0.9.9"));
    }

    #[test]
    fn an_update_that_says_nothing_failed() {
        let wanted = Wanted { id: "a".into(), version: "9.0.0".into(), at: 1000 };
        let said = |id: &str, phase| Some(Said { id: id.into(), phase, message: String::new() });
        let phase = |said, now| Progress::of(&wanted, said, now).phase;
        assert_eq!(phase(None, 1010), Phase::Waiting);
        assert_eq!(phase(None, 1000 + REQUEST_LASTS + 1), Phase::Failed);
        // What was said of another one is not of this one.
        assert_eq!(phase(said("b", Phase::Done), 1010), Phase::Waiting);
        assert_eq!(phase(said("a", Phase::Running), 1500), Phase::Running);
        assert_eq!(phase(said("a", Phase::Running), 1000 + INSTALL_LASTS + 1), Phase::Failed);
        assert_eq!(phase(said("a", Phase::Done), 999_999), Phase::Done);
    }
}
