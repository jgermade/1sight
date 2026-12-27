//! The little that is asked to Kubernetes, with the account of the pod.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::Request;
use ureq::tls::{PemItem, RootCerts, TlsConfig, parse_pem};

use super::{Phase, Said, Wanted};

const ACCOUNT: &str = "/var/run/secrets/kubernetes.io/serviceaccount";
/// The chart sets both in each pod that takes part.
const NAMESPACE: &str = "ONESIGHT_UPDATE_NAMESPACE";
const NAME: &str = "ONESIGHT_UPDATE_NAME";
/// Only for the tests, which have one of their own.
const ADDRESS: &str = "ONESIGHT_KUBERNETES";
/// The end of what a program printed says what went wrong.
const LONGEST: usize = 600;

/// The `ConfigMap` that the server, the updater and its Job share.
pub struct Channel {
    address: String,
    pub namespace: String,
    name: String,
}

impl Channel {
    /// `None` if the chart did not turn it on.
    pub fn from_environment() -> Option<Self> {
        let read = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let address = read(ADDRESS).or_else(|| {
            let (host, port) = (read("KUBERNETES_SERVICE_HOST")?, read("KUBERNETES_SERVICE_PORT")?);
            Some(if host.contains(':') { format!("https://[{host}]:{port}") } else { format!("https://{host}:{port}") })
        });
        Some(Self { address: address?, namespace: read(NAMESPACE)?, name: read(NAME)? })
    }

    fn ask_cluster(&self, method: &str, path: &str, kind: &str, body: &str) -> Result<Value, String> {
        let failed = |error: &dyn std::fmt::Display| format!("The cluster could not be asked: {error}.");
        let config = Agent::config_builder().timeout_global(Some(Duration::from_secs(20))).http_status_as_error(false).proxy(None);
        // The authority of the cluster, and its token, which changes.
        let config = match std::fs::read(format!("{ACCOUNT}/ca.crt")) {
            Err(_) => config,
            Ok(pem) => {
                let roots = parse_pem(&pem).filter_map(|item| if let Ok(PemItem::Certificate(certificate)) = item { Some(certificate) } else { None });
                config.tls_config(TlsConfig::builder().root_certs(RootCerts::Specific(Arc::new(roots.collect()))).build())
            }
        };
        let token = std::fs::read_to_string(format!("{ACCOUNT}/token")).unwrap_or_default();
        let request = Request::builder().method(method).uri(format!("{}{path}", self.address)).header("content-type", kind);
        let request = request.header("authorization", format!("Bearer {}", token.trim())).body(body.to_owned()).map_err(|error| failed(&error))?;
        let agent: Agent = config.build().into();
        let mut answer = agent.run(request).map_err(|error| failed(&error))?;
        let status = answer.status();
        let text = answer.body_mut().read_to_string().map_err(|error| failed(&error))?;
        let json: Value = serde_json::from_str(&text).unwrap_or_default();
        if status.is_success() {
            Ok(json)
        } else {
            Err(format!("The cluster refused it ({status}): {}", json["message"].as_str().unwrap_or("it does not say why")))
        }
    }

    fn path(&self) -> String {
        format!("/api/v1/namespaces/{}/configmaps/{}", self.namespace, self.name)
    }

    /// What was wanted last, and what was said last. What cannot be read is as if it was not there.
    pub fn read(&self) -> Result<(Option<Wanted>, Option<Said>), String> {
        fn part<T: DeserializeOwned>(map: &Value, name: &str) -> Option<T> {
            serde_json::from_str(map["data"][name].as_str()?).ok()
        }
        let map = self.ask_cluster("GET", &self.path(), "application/json", "")?;
        let is_id = |id: &str| id.len() == 16 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        Ok((part(&map, "wanted").filter(|wanted: &Wanted| is_id(&wanted.id)), part(&map, "said")))
    }

    fn write(&self, name: &str, value: &impl Serialize) -> Result<(), String> {
        let value = serde_json::to_string(value).map_err(|error| error.to_string())?;
        self.ask_cluster("PATCH", &self.path(), "application/merge-patch+json", &json!({ "data": { name: value } }).to_string()).map(drop)
    }

    pub fn ask(&self, wanted: &Wanted) -> Result<(), String> {
        self.write("wanted", wanted)
    }

    pub fn say(&self, id: &str, phase: Phase, message: &str) -> Result<(), String> {
        let skipped = message.chars().count().saturating_sub(LONGEST);
        let message = if skipped > 0 { format!("…{}", message.chars().skip(skipped).collect::<String>()) } else { message.into() };
        self.write("said", &Said { id: id.into(), phase, message })
    }

    pub fn create_job(&self, job: &Value) -> Result<(), String> {
        self.ask_cluster("POST", &format!("/apis/batch/v1/namespaces/{}/jobs", self.namespace), "application/json", &job.to_string()).map(drop)
    }
}
