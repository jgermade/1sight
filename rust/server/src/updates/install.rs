//! The updater, which waits for what the server wants, and its Job, which installs it.

use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};

use super::cluster::Channel;
use super::{Phase, Progress, Wanted, is_newer};
use crate::accounts::now;

/// The chart gives them. The template of the Job is for the updater, and the rest for the Job.
const JOB: &str = "ONESIGHT_UPDATE_JOB";
const RELEASE: &str = "ONESIGHT_UPDATE_RELEASE";
const CHART: &str = "ONESIGHT_UPDATE_CHART";
/// The updater gives them to the Job.
const ID: &str = "ONESIGHT_UPDATE_ID";
const VERSION: &str = "ONESIGHT_UPDATE_VERSION";

const EVERY: Duration = Duration::from_secs(5);
const SIGNER: &str = r"^https://github\.com/jgermade/1sight/\.github/workflows/release\.yml@refs/(heads/main|tags/v";
const ISSUER: &str = "https://token.actions.githubusercontent.com";

fn read(name: &str) -> Result<String, String> {
    std::env::var(name).ok().filter(|value| !value.is_empty()).ok_or_else(|| format!("{name} is not set."))
}

fn channel() -> Result<Channel, String> {
    Channel::from_environment().ok_or_else(|| "This runs only in Kubernetes, with selfUpdate.enabled in the chart.".into())
}

/// `onesight updater`, until it is stopped.
pub fn wait_for_updates() -> Result<(), String> {
    let channel = channel()?;
    let template: Value = serde_json::from_str(&read(JOB)?).map_err(|error| format!("{JOB} is not right: {error}"))?;
    println!("It waits for updates.");
    loop {
        if let Err(error) = take_one(&channel, &template) {
            eprintln!("{error}");
        }
        std::thread::sleep(EVERY);
    }
}

/// Starts what is wanted, if nobody did. It is said before, so it is done once at most.
pub fn take_one(channel: &Channel, template: &Value) -> Result<(), String> {
    let (Some(wanted), said) = channel.read()? else { return Ok(()) };
    if Progress::of(&wanted, said, now()).phase != Phase::Waiting {
        return Ok(());
    }
    println!("An update to {} is wanted.", wanted.version);
    channel.say(&wanted.id, Phase::Running, "Starting.")?;
    job_for(template, &wanted).and_then(|job| channel.create_job(&job)).or_else(|error| {
        eprintln!("{error}");
        channel.say(&wanted.id, Phase::Failed, &error)
    })
}

/// The server only decides these two things of it, and both are checked.
fn job_for(template: &Value, wanted: &Wanted) -> Result<Value, String> {
    if !is_newer(&wanted.version) {
        return Err(format!("\"{}\" is not a version newer than this one.", wanted.version));
    }
    let mut job = template.clone();
    let name = job["metadata"]["name"].as_str().ok_or("The template of the Job has no name.")?;
    job["metadata"]["name"] = format!("{name}-{}", wanted.id).into();
    let variables = job["spec"]["template"]["spec"]["containers"][0]["env"].as_array_mut().ok_or("The template of the Job has no variables.")?;
    variables.extend([json!({ "name": ID, "value": wanted.id }), json!({ "name": VERSION, "value": wanted.version })]);
    Ok(job)
}

/// `onesight install-update`, which installs one and says how it went.
pub fn install_update() -> Result<(), String> {
    let (channel, id) = (channel()?, read(ID)?);
    let installed = install(&channel, &id);
    let (phase, message) = match &installed {
        Ok(version) => (Phase::Done, format!("Updated to {version}.")),
        Err(error) => (Phase::Failed, format!("It could not be updated. {error}")),
    };
    // The cluster can be busy, or restarting.
    let mut said = channel.say(&id, phase, &message);
    for wait in [2, 4, 8, 16, 32] {
        if said.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_secs(wait));
        said = channel.say(&id, phase, &message);
    }
    said.and(installed.map(drop))
}

/// What a program printed, in its two outputs. The Job stops one that does not end.
fn run(program: &str, arguments: &[&str]) -> Result<(String, String), String> {
    let output = Command::new(program).args(arguments).output().map_err(|error| format!("{program} did not run: {error}"))?;
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).trim().to_owned();
    if output.status.success() { Ok((text(&output.stdout), text(&output.stderr))) } else { Err(format!("{program}: {}", text(&output.stderr))) }
}

fn install(channel: &Channel, id: &str) -> Result<String, String> {
    let (version, release, chart) = (read(VERSION)?, read(RELEASE)?, read(CHART)?);
    if !is_newer(&version) {
        return Err(format!("\"{version}\" is not a version newer than this one."));
    }
    let helm = |arguments: &[&str]| run("helm", &[&["--namespace", channel.namespace.as_str()], arguments].concat());

    // With an image of the user, it would say that it is updated and be the same.
    let values = helm(&["get", "values", &release, "--output", "json"])?.0;
    // They can have secrets, so nothing of them is said.
    let values: Value = serde_json::from_str(&values).map_err(|_| "The values of the release could not be read.")?;
    if let Some(name) = ["tag", "digest"].into_iter().find(|name| values["image"][name].as_str().is_some_and(|value| !value.is_empty())) {
        return Err(format!("The release has its own image.{name}, which would stay. Take it away first, with helm upgrade."));
    }

    let _ = channel.say(id, Phase::Running, "Checking who signed it.");
    let pulled = helm(&["pull", &format!("oci://{chart}"), "--version", &version, "--destination", "/tmp"])?;
    let digest = digest_in(&pulled.0).or_else(|| digest_in(&pulled.1)).ok_or("helm did not say which chart it is.")?;
    // From here on it is this one, whatever the version points to.
    let exact = format!("{chart}@{digest}");
    let signer = format!("{SIGNER}{})$", version.replace('.', r"\."));
    run("cosign", &["verify", "--certificate-identity-regexp", &signer, "--certificate-oidc-issuer", ISSUER, &exact])?;
    // One of before is signed too.
    if version_in(&helm(&["show", "chart", &format!("oci://{exact}")])?.0) != Some(&version) {
        return Err(format!("What is published as {version} is another version."));
    }

    let _ = channel.say(id, Phase::Running, "Installing it. 1sight stops for a moment.");
    let upgrade = ["upgrade", &release, &format!("oci://{exact}"), "--reset-then-reuse-values", "--rollback-on-failure", "--wait=legacy", "--timeout", "5m"];
    helm(&upgrade)?;
    Ok(version)
}

fn digest_in(printed: &str) -> Option<&str> {
    let digest = printed.lines().find_map(|line| line.strip_prefix("Digest:"))?.trim();
    let is_right = digest.strip_prefix("sha256:").is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    is_right.then_some(digest)
}

/// Of a `Chart.yaml`.
fn version_in(chart: &str) -> Option<&str> {
    chart.lines().find_map(|line| line.strip_prefix("version:")).map(|version| version.trim().trim_matches(['"', '\'']))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_job_takes_only_its_name_and_its_version() {
        let template =
            json!({ "metadata": { "name": "one-updater" }, "spec": { "template": { "spec": { "containers": [{ "args": ["install-update"], "env": [] }] } } } });
        let wanted = |version: &str| Wanted { id: "0123456789abcdef".into(), version: version.into(), at: 1 };
        let job = job_for(&template, &wanted("999.0.0")).unwrap();
        assert_eq!(job["metadata"]["name"], "one-updater-0123456789abcdef");
        let container = &job["spec"]["template"]["spec"]["containers"][0];
        assert_eq!(container["args"], json!(["install-update"]));
        assert_eq!(container["env"], json!([{ "name": ID, "value": "0123456789abcdef" }, { "name": VERSION, "value": "999.0.0" }]));
        assert!(job_for(&template, &wanted("0.0.1")).is_err() && job_for(&template, &wanted("999.0.0 --set a=b")).is_err());
        assert!(job_for(&json!({}), &wanted("999.0.0")).is_err());
    }

    #[test]
    fn what_helm_prints_is_read() {
        let digest = format!("sha256:{}", "0a".repeat(32));
        assert_eq!(digest_in(&format!("Pulled: ghcr.io/a/b:1.0.0\nDigest: {digest}\n")), Some(digest.as_str()));
        assert_eq!(digest_in("Digest: sha256:0a --insecure"), None);
        assert_eq!(version_in("name: x\nappVersion: v2\nversion: \"1.2.3\"\n"), Some("1.2.3"));
    }
}
