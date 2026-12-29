//! One device asks another for the user key, and the server passes their messages. An ask is
//! only in memory, so no backup has one, and the server doesn't read the messages.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use ashtwin_core::keys::encode::hex;
use rand::RngCore as _;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

const LASTS: i64 = 10 * 60;
const DAY: i64 = 24 * 60 * 60;
const AT_A_TIME: usize = 8;
const IN_A_DAY: usize = 5;
const TRIES: u8 = 3;
const CHANGES: usize = 256;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Recipient {
    pub x25519: String,
    pub ecdsa: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Passkey {
    pub id: String,
    pub alg: i64,
    pub key: String,
    pub recipient: Option<Recipient>,
}

/// Both devices hash these strings as the body has them, so the server must not change them.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Sent {
    pub x25519: String,
    pub ecdsa: String,
    pub label: String,
    pub sid: String,
    pub message: String,
    pub passkey: Option<Passkey>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Ask {
    pub id: String,
    /// The public id of the session that asks.
    pub session: String,
    /// Seconds.
    pub made: i64,
    #[serde(flatten)]
    pub sent: Sent,
    pub failed: u8,
    #[serde(flatten)]
    attempt: Option<Attempt>,
}

#[derive(Debug, Clone, Serialize)]
struct Attempt {
    /// The session that answered.
    #[serde(skip)]
    by: String,
    answer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    confirm: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sealed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Answer(String),
    Confirm(String),
    Failed,
    Sealed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    Gone,
    WrongEnd,
    /// An answer from a session that isn't bound to a device of the list. It must not use up the
    /// tries of an ask.
    Unbound,
    Conflict,
    Day,
    Asks,
}

#[derive(Default)]
struct Inner {
    /// Each person's asks, in the order they were made.
    people: HashMap<String, Vec<Ask>>,
    /// When each session made its asks of the last day.
    made: HashMap<String, Vec<i64>>,
}

impl Inner {
    fn expire(&mut self, now: i64) -> Vec<String> {
        let mut ended = Vec::new();
        self.people.retain(|user, asks| {
            let before = asks.len();
            asks.retain(|ask| now - ask.made < LASTS);
            if asks.len() < before {
                ended.push(user.clone());
            }
            !asks.is_empty()
        });
        self.made.retain(|_, times| {
            times.retain(|at| now - *at < DAY);
            !times.is_empty()
        });
        ended
    }

    fn ask(&mut self, user: &str, id: &str) -> Result<(&mut Vec<Ask>, usize), Refused> {
        let asks = self.people.get_mut(user).ok_or(Refused::Gone)?;
        let at = asks.iter().position(|ask| ask.id == id);
        Ok((asks, at.ok_or(Refused::Gone)?))
    }
}

pub struct Asks {
    inner: Mutex<Inner>,
    /// The user id of each ask that changed or ended.
    changed: broadcast::Sender<String>,
}

impl Default for Asks {
    fn default() -> Self {
        Self {
            inner: Mutex::default(),
            changed: broadcast::channel(CHANGES).0,
        }
    }
}

fn new_id() -> String {
    let mut bytes = [0; 16];
    rand::rng().fill_bytes(&mut bytes);
    hex(&bytes)
}

impl Asks {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn tell(&self, users: Vec<String>) {
        for user in users {
            let _ = self.changed.send(user);
        }
    }

    fn change<T>(
        &self,
        now: i64,
        user: &str,
        change: impl FnOnce(&mut Inner) -> Result<T, Refused>,
    ) -> Result<T, Refused> {
        let mut inner = self.lock();
        let mut told = inner.expire(now);
        let out = change(&mut inner);
        drop(inner);
        if out.is_ok() && !told.iter().any(|ended| ended == user) {
            told.push(user.to_owned());
        }
        self.tell(told);
        out
    }

    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.changed.subscribe()
    }

    #[must_use]
    pub fn has(&self, now: i64, user: &str) -> bool {
        let inner = self.lock();
        let asks = inner.people.get(user);
        asks.is_some_and(|asks| asks.iter().any(|ask| now - ask.made < LASTS))
    }

    pub fn sweep(&self, now: i64) {
        let ended = self.lock().expire(now);
        self.tell(ended);
    }

    #[must_use]
    pub fn list(&self, now: i64, user: &str) -> Vec<Ask> {
        let mut inner = self.lock();
        let ended = inner.expire(now);
        let asks = inner.people.get(user).cloned().unwrap_or_default();
        drop(inner);
        self.tell(ended);
        asks
    }

    pub fn post(&self, now: i64, user: &str, session: &str, sent: Sent) -> Result<String, Refused> {
        self.change(now, user, |inner| {
            let made = inner.made.entry(session.to_owned()).or_default();
            if made.len() >= IN_A_DAY {
                return Err(Refused::Day);
            }
            let asks = inner.people.entry(user.to_owned()).or_default();
            if asks.iter().filter(|ask| ask.session != session).count() >= AT_A_TIME {
                return Err(Refused::Asks);
            }
            made.push(now);
            asks.retain(|ask| ask.session != session);
            let id = new_id();
            asks.push(Ask {
                id: id.clone(),
                session: session.to_owned(),
                made: now,
                sent,
                failed: 0,
                attempt: None,
            });
            Ok(id)
        })
    }

    /// Only the session that sent the answer seals. `bound` is true for a session that is bound to
    /// a device of the newest version.
    pub fn step(
        &self,
        now: i64,
        user: &str,
        (session, bound): (&str, bool),
        id: &str,
        step: Step,
    ) -> Result<(), Refused> {
        self.change(now, user, |inner| {
            let (asks, at) = inner.ask(user, id)?;
            let ask = asks.get_mut(at).ok_or(Refused::Gone)?;
            let asked = ask.session == session;
            match step {
                Step::Answer(_) if asked => return Err(Refused::WrongEnd),
                Step::Answer(_) if !bound => return Err(Refused::Unbound),
                Step::Confirm(_) | Step::Failed if !asked => return Err(Refused::WrongEnd),
                Step::Answer(_) if ask.attempt.is_some() => return Err(Refused::Conflict),
                Step::Answer(answer) => {
                    ask.attempt = Some(Attempt {
                        by: session.to_owned(),
                        answer,
                        confirm: None,
                        sealed: None,
                    });
                }
                Step::Confirm(bytes) => {
                    ask.attempt.as_mut().ok_or(Refused::Conflict)?.confirm = Some(bytes);
                }
                Step::Sealed(bytes) => {
                    let attempt = ask.attempt.as_mut().filter(|attempt| attempt.by == session);
                    attempt.ok_or(Refused::WrongEnd)?.sealed = Some(bytes);
                }
                Step::Failed => {
                    ask.attempt.take().ok_or(Refused::Conflict)?;
                    ask.failed += 1;
                    if ask.failed >= TRIES {
                        asks.remove(at);
                    }
                }
            }
            Ok(())
        })
    }

    #[must_use]
    pub fn answered(&self, user: &str, session: &str, id: &str) -> bool {
        let inner = self.lock();
        let mut asks = inner.people.get(user).into_iter().flatten();
        let ask = asks.find(|ask| ask.id == id);
        let attempt = ask.and_then(|ask| ask.attempt.as_ref());
        attempt.is_some_and(|attempt| attempt.by == session)
    }

    /// The session that answered can end the ask too, while it's bound.
    pub fn end(
        &self,
        now: i64,
        user: &str,
        (session, bound): (&str, bool),
        id: &str,
    ) -> Result<(), Refused> {
        self.change(now, user, |inner| {
            let (asks, at) = inner.ask(user, id)?;
            let ask = asks.get(at).ok_or(Refused::Gone)?;
            let answered = bound && ask.attempt.as_ref().is_some_and(|a| a.by == session);
            if ask.session != session && !answered {
                return Err(Refused::WrongEnd);
            }
            asks.remove(at);
            Ok(())
        })
    }
}
