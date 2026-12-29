//! An administrator says again that it is them, before what could give the server to somebody else.

use serde::{Deserialize, Serialize};
use serde_json::json;
use webauthn_rs::prelude::{Passkey, PasskeyAuthentication, PublicKeyCredential};

use super::store::Store;
use super::{Accounts, CODE_LASTS, MAX_ATTEMPTS, MAX_CEREMONIES, MINUTE, WRONG_CODE, Who, denied, is_code, lock, new_code, now, secret};
use crate::local::{Answer, Problem, Request, read_json, refused, send_json};

const CONFIRM: &str = "confirm";
const NOT_UNTIL: &str = "confirm not until";
const REST_LASTS: i64 = 10 * MINUTE;

/// How administrators confirm. They choose it for all of them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confirm {
    /// The one that the person prefers each time.
    #[default]
    Both,
    Passkey,
    Email,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Way {
    Passkey,
    Email,
}

enum State {
    Asked,
    Sent {
        hash: String,
        attempts: i64,
    },
    /// Boxed, because it is large.
    Started(Box<PasskeyAuthentication>),
    Confirmed(Way),
}

/// What has to be confirmed in a session, which is only one thing.
pub(super) struct Asked {
    session: String,
    email: String,
    /// As the mail says it.
    what: String,
    ways: Vec<Way>,
    state: State,
    expires: i64,
}

#[derive(Deserialize)]
struct StartBody {
    id: String,
    by: Way,
}

#[derive(Deserialize)]
struct FinishBody {
    id: String,
    code: Option<String>,
    credential: Option<PublicKeyCredential>,
}

#[derive(Deserialize)]
struct ConfirmBody {
    confirm: Confirm,
}

fn too_late() -> Problem {
    refused(422, "It took too long. Try again.")
}

impl Accounts {
    pub(super) fn confirm_setting(&self) -> std::io::Result<Confirm> {
        Ok(self.store.setting(CONFIRM)?.and_then(|text| serde_json::from_value(text.into()).ok()).unwrap_or_default())
    }

    /// For ten minutes nobody has to confirm. For who lost a passkey, or whose mail does not work.
    pub fn rest_from_confirming(store: &Store) -> std::io::Result<()> {
        store.set_setting(NOT_UNTIL, &(now() + REST_LASTS).to_string())
    }

    /// Does it if it was confirmed in this session, once. Or else it asks to confirm it. `is_adding` is for a new passkey: nobody could
    /// confirm the first one with another.
    pub(super) fn confirmed(&self, request: &Request, who: &Who, what: &str, is_adding: bool, act: impl FnOnce() -> Answer) -> Answer {
        if self.store.setting(NOT_UNTIL)?.and_then(|until| until.parse::<i64>().ok()).is_some_and(|until| now() < until) {
            return self.telling(who, what, None, act);
        }
        let session = self.session_of(&request.headers).ok_or_else(denied)?;
        let mut asked = lock(&self.asked);
        asked.retain(|_, asked| asked.expires > now());
        let known = asked.iter().find_map(|(id, asked)| match asked.state {
            State::Confirmed(by) if asked.session == session && asked.what == what => Some((id.clone(), by)),
            _ => None,
        });
        if let Some((id, by)) = known {
            let confirmed = asked.remove(&id);
            drop(asked);
            let answer = self.telling(who, what, Some(by), act);
            // What was not done, because something in it was wrong, can be tried again.
            if let (Err(_), Some(confirmed)) = (&answer, confirmed) {
                lock(&self.asked).insert(id, confirmed);
            }
            return answer;
        }
        let has_passkeys = !self.store.passkeys(&who.email)?.is_empty();
        let ways = match self.confirm_setting()? {
            Confirm::Email => vec![Way::Email],
            Confirm::Both if has_passkeys => vec![Way::Passkey, Way::Email],
            Confirm::Passkey if has_passkeys => vec![Way::Passkey],
            Confirm::Passkey if !is_adding => return Err(refused(422, "This is confirmed with a passkey. Add one first, in your account.")),
            _ => vec![Way::Email],
        };
        asked.retain(|_, asked| asked.session != session || asked.what != what);
        if asked.len() >= MAX_CEREMONIES {
            return Err(refused(429, "There is too much to confirm. Try again in a few minutes."));
        }
        let id = secret();
        let answer = json!({ "error": "Confirm that it is you.", "confirm": { "id": id, "what": what, "ways": ways } });
        asked.insert(id, Asked { session, email: who.email.clone(), what: what.into(), ways, state: State::Asked, expires: now() + CODE_LASTS });
        send_json(403, &answer)
    }

    /// Does it, and tells the administrators by mail. Who has just confirmed it with a code by mail knows it already.
    fn telling(&self, who: &Who, what: &str, by: Option<Way>, act: impl FnOnce() -> Answer) -> Answer {
        // The ones of before, and with the mail of before: it can take one of them out, or change the mail.
        let mail = self.mail_server()?;
        let people = self.store.accounts()?.into_iter().filter(|account| account.is_admin && (by != Some(Way::Email) || account.email != who.email));
        let people: Vec<String> = people.map(|account| account.email).collect();
        let answer = act()?;
        if let Some(mail) = mail {
            let text = format!(
                "{} did this in 1sight, at {}\n\n    {what}\n\nIf nobody of you wanted it, somebody is using that account: look at the accounts in Settings.\n",
                who.email, self.address
            );
            // The mail can take long, or not work, and it is done anyway.
            std::thread::spawn(move || {
                for email in people {
                    if let Err(error) = mail.send(&email, "Something important changed in 1sight", text.clone()) {
                        eprintln!("{email} was not told of a change: {error}");
                    }
                }
            });
        }
        Ok(answer)
    }

    /// What was asked in this session.
    fn with_asked<T>(&self, request: &Request, id: &str, act: impl FnOnce(&mut Asked) -> Result<T, Problem>) -> Result<T, Problem> {
        let session = self.session_of(&request.headers).ok_or_else(denied)?;
        let mut asked = lock(&self.asked);
        act(asked.get_mut(id).filter(|asked| asked.session == session && asked.expires > now()).ok_or_else(too_late)?)
    }

    pub(super) fn start_confirming(&self, request: &Request) -> Answer {
        let StartBody { id, by } = read_json(request)?;
        let (email, what) =
            self.with_asked(request, &id, |asked| if asked.ways.contains(&by) { Ok((asked.email.clone(), asked.what.clone())) } else { Err(denied()) })?;
        let (state, options) = match by {
            Way::Email => {
                self.limits.check(&format!("confirm {email}"), 5)?;
                let (code, hash) = new_code(&email);
                let mail = self.mail_server()?.ok_or_else(|| refused(422, "There is no mail server."))?;
                let (address, minutes) = (self.address(), CODE_LASTS / MINUTE);
                let text = format!(
                    "{code} is your code to confirm this in 1sight, at {address}\n\n    {what}\n\nIt lasts {minutes} minutes. If it was not you, somebody is using your account: \
                     do not give the code to anybody, and leave in your account.\n"
                );
                mail.send(&email, &format!("{code} confirms it in 1sight"), text).map_err(|error| refused(422, &error))?;
                (State::Sent { hash, attempts: 0 }, serde_json::Value::Null)
            }
            Way::Passkey => {
                let saved = self.store.passkeys(&email)?;
                let passkeys: Vec<Passkey> = saved.iter().filter_map(|saved| serde_json::from_str(&saved.passkey).ok()).collect();
                let (options, state) = self.webauthn.start_passkey_authentication(&passkeys).map_err(std::io::Error::other)?;
                (State::Started(Box::new(state)), serde_json::to_value(options).map_err(std::io::Error::from)?["publicKey"].take())
            }
        };
        self.with_asked(request, &id, |asked| {
            asked.state = state;
            Ok(())
        })?;
        send_json(200, &json!({ "options": options }))
    }

    pub(super) fn finish_confirming(&self, request: &Request) -> Answer {
        let FinishBody { id, code, credential } = read_json(request)?;
        self.with_asked(request, &id, |asked| {
            let by = match (&mut asked.state, code, credential) {
                (State::Sent { hash, attempts }, Some(code), _) => {
                    *attempts += 1;
                    if *attempts > MAX_ATTEMPTS || !is_code(hash, &asked.email, &code) {
                        return Err(refused(422, WRONG_CODE));
                    }
                    Way::Email
                }
                (State::Started(state), _, Some(credential)) => {
                    let result = self.webauthn.finish_passkey_authentication(&credential, state);
                    // Each challenge is for one answer.
                    asked.state = State::Asked;
                    let result = result.map_err(|_| refused(422, "That passkey is not of your account."))?;
                    self.save_use(&result)?;
                    Way::Passkey
                }
                _ => return Err(too_late()),
            };
            asked.state = State::Confirmed(by);
            Ok(())
        })?;
        send_json(200, &json!({}))
    }

    pub(super) fn set_confirm(&self, request: &Request, who: &Who) -> Answer {
        let ConfirmBody { confirm } = read_json(request)?;
        if confirm == Confirm::Passkey && self.store.passkeys(&who.email)?.is_empty() {
            return Err(refused(422, "Add a passkey to your account first, or you could not confirm anything."));
        }
        self.confirmed(request, who, "Change how administrators confirm", false, || {
            self.store.set_setting(CONFIRM, serde_json::to_value(confirm).map_err(std::io::Error::from)?.as_str().unwrap_or_default())?;
            send_json(200, &json!({}))
        })
    }
}
