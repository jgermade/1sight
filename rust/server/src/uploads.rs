//! Addresses to send a file to, each for one file. An assistant asks for one, because it cannot write a photo in a message.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use rand::RngExt;
use serde::Deserialize;

/// Before the secret, in the address of an editor.
pub const UPLOAD: &str = "/upload/";
const LASTS: Duration = Duration::from_mins(10);
const MAX: usize = 200;

/// Where a file goes.
#[derive(Clone, Debug, Deserialize)]
pub struct Wanted {
    pub name: String,
    /// Another file of the site, to be in its directory.
    pub near: Option<String>,
    #[serde(default)]
    pub brand: bool,
}

#[derive(Default)]
pub struct Uploads {
    /// The one of the editor, as the assistant reaches it.
    address: Mutex<String>,
    waiting: Mutex<HashMap<String, (Instant, Wanted)>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Uploads {
    pub fn set_address(&self, address: String) {
        *lock(&self.address) = address;
    }

    /// A new address, that nobody can guess. `None` if there are too many.
    pub fn open(&self, wanted: Wanted) -> Option<String> {
        let mut waiting = lock(&self.waiting);
        waiting.retain(|_, (since, _)| since.elapsed() < LASTS);
        if waiting.len() >= MAX {
            return None;
        }
        let mut bytes = [0_u8; 32];
        rand::rng().fill(&mut bytes[..]);
        let secret = BASE64_URL_SAFE_NO_PAD.encode(bytes);
        let address = format!("{}{}{secret}", lock(&self.address), &UPLOAD[1..]);
        waiting.insert(secret, (Instant::now(), wanted));
        Some(address)
    }

    /// It stops waiting, so that two do not use the same.
    pub fn take(&self, secret: &str) -> Option<Wanted> {
        lock(&self.waiting).remove(secret).filter(|(since, _)| since.elapsed() < LASTS).map(|(_, wanted)| wanted)
    }

    /// What was sent was not right, and it can be sent again.
    pub fn give_back(&self, secret: &str, wanted: Wanted) {
        lock(&self.waiting).insert(secret.into(), (Instant::now(), wanted));
    }
}
