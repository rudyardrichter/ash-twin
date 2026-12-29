//! The server checks every change by the rules of [`rules`], so a session alone changes nothing.
//!
//! The object store has each request that changed anything, as a numbered log for each person, and
//! the database is that log applied up to a number. So a restore of the database loses none of
//! them. A bind, a sign-out and a use of a device only write the database.

pub mod encode;
mod log;
mod requests;
pub mod rules;
pub mod verify;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use object_store::path::Path;
use object_store::{ObjectStore, ObjectStoreExt, PutMode, PutOptions, PutPayload};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqliteExecutor};

use crate::db::Db;
use encode::{Kind, Passkey, Version, label, parts, unb64u};
pub use requests::Answer;
use rules::{AnchorRef, Listed, NONCE_SECONDS, UNUSED_SECONDS, WrapRef};
pub use verify::Site;

const RECORD_EVERY: i64 = 10 * 60;
const WAITING_LIMIT: usize = 8;
const NONCES: usize = 8;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Seconds since the Unix epoch.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct AccountError(pub String);

/// An action on a user, session or passkey that doesn't exist should return `Ok`.
pub trait Account: Send + Sync {
    /// `None` for a person whose account is gone.
    fn passkeys<'a>(
        &'a self,
        user: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<Passkey>>, AccountError>>;

    /// The public id of each session of the person that isn't ended.
    fn sessions<'a>(&'a self, user: &'a str) -> BoxFuture<'a, Result<Vec<String>, AccountError>>;

    fn end_session<'a>(
        &'a self,
        user: &'a str,
        session: &'a str,
    ) -> BoxFuture<'a, Result<(), AccountError>>;

    /// Also ends the sessions that the passkey started and those with no recorded passkey, but not
    /// `except`. `credential` is the credential id in base64url.
    fn delete_passkey<'a>(
        &'a self,
        user: &'a str,
        credential: &'a str,
        except: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AccountError>>;
}

/// The store or a database failed or timed out, or the person's log has an object that doesn't
/// apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the key store did not answer")]
pub struct Unavailable;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Forbidden,
    /// `full` when the device has [`rules::PLACE_LIMIT`] wraps or links at that place.
    Conflict {
        full: bool,
    },
    Invalid,
    Unavailable,
}

impl From<Unavailable> for Refusal {
    fn from(_: Unavailable) -> Self {
        Self::Unavailable
    }
}

fn refuse(status: rules::Status) -> Result<(), Refusal> {
    match status {
        rules::Status::Taken => Ok(()),
        rules::Status::Forbidden => Err(Refusal::Forbidden),
        rules::Status::Conflict => Err(Refusal::Conflict { full: false }),
        rules::Status::Refused => Err(Refusal::Invalid),
    }
}

fn unavailable<E: std::fmt::Display>(what: &'static str) -> impl FnOnce(E) -> Unavailable {
    move |error| {
        tracing::error!(%error, "key store: {what} failed");
        Unavailable
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Caller<'a> {
    pub user: &'a str,
    /// The session's public id.
    pub session: &'a str,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AssertionBody {
    pub id: String,
    pub authenticator_data: String,
    pub client_data: String,
    pub signature: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ByAssertion {
    pub assertion: AssertionBody,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BySignature {
    pub by: String,
    pub sig: String,
}

/// With `Signature`, an anchor's key signs the version's hash.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ApprovalBody {
    Assertion(ByAssertion),
    Signature(BySignature),
}

/// `bytes` is the JSON of a record, as text.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Signed {
    pub bytes: String,
    pub sig: String,
}

/// `version` is the JSON of version 1, as text.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FirstBody {
    pub version: String,
    pub sig: String,
    pub approval: Option<ApprovalBody>,
    pub anchors: Vec<AnchorRef>,
    pub record: Signed,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ListBody {
    pub version: String,
    pub sig: String,
    pub approval: Option<ApprovalBody>,
    pub proof: Option<AssertionBody>,
    pub anchors: Vec<AnchorRef>,
    pub wraps: Vec<WrapRef>,
    pub record: Option<Signed>,
}

/// `signed` is the JSON that the device signed, as text.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AddBody {
    pub signed: String,
    pub sig: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AnchorBody {
    pub bytes: String,
    pub x25519: String,
    pub ecdsa: String,
    pub output: Option<String>,
    pub nonce: String,
    pub sig: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceBody {
    pub recipient: String,
    pub nonce: String,
    pub sig: String,
}

#[derive(Clone, Copy)]
struct VersionParts<'a> {
    first: bool,
    version: &'a str,
    sig: &'a str,
    approval: Option<&'a ApprovalBody>,
    proof: Option<&'a AssertionBody>,
    anchors: &'a [AnchorRef],
    wraps: &'a [WrapRef],
    record: Option<&'a Signed>,
}

impl<'a> From<&'a FirstBody> for VersionParts<'a> {
    fn from(body: &'a FirstBody) -> Self {
        Self {
            first: true,
            version: &body.version,
            sig: &body.sig,
            approval: body.approval.as_ref(),
            proof: None,
            anchors: &body.anchors,
            wraps: &[],
            record: Some(&body.record),
        }
    }
}

impl<'a> From<&'a ListBody> for VersionParts<'a> {
    fn from(body: &'a ListBody) -> Self {
        Self {
            first: false,
            version: &body.version,
            sig: &body.sig,
            approval: body.approval.as_ref(),
            proof: body.proof.as_ref(),
            anchors: &body.anchors,
            wraps: &body.wraps,
            record: body.record.as_ref(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admit {
    Pass,
    Ended,
}

enum Step {
    Pass,
    CatchUp,
    Record(String),
    /// Memory can lack what another process wrote.
    Read,
    End(String),
}

/// The states that only the operator can repair.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Faults {
    /// The store lacks an anchor that the list requires.
    anchor: bool,
    /// The store lacks a log object at a number up to the database's.
    log: bool,
    /// A log object doesn't apply.
    apply: bool,
}

impl Faults {
    const fn any(self) -> bool {
        self.anchor || self.log || self.apply
    }
}

#[derive(Debug, Clone, Copy)]
struct Seen {
    since: i64,
    seen: Option<i64>,
}

impl Seen {
    fn at(self) -> i64 {
        self.seen.unwrap_or(self.since)
    }
}

/// A person's bound sessions and devices, as one snapshot of the database has them.
struct Stored {
    /// `Person::changes` when the snapshot began.
    changes: u64,
    sessions: Vec<(String, String)>,
    devices: Vec<(String, Seen)>,
}

#[derive(Default)]
struct Person {
    /// The recipient id of the device that each bound session is bound to, by the session's
    /// public id. Another process can have written the database since this process read it and
    /// `devices`.
    sessions: HashMap<String, String>,
    /// The devices of the newest version, by recipient id.
    devices: HashMap<String, Seen>,
    /// Each change of this process to `sessions` or `devices` must add one; `take` returns false
    /// for a snapshot that began before it. A `seen` time doesn't require one, since `take` keeps
    /// the later one.
    changes: u64,
    /// The credential id of each passkey that a version removed and the account didn't delete, to
    /// the session that sent the version. None if this process didn't take the version, and the
    /// delete then ends every session of the passkey.
    undeleted: HashMap<String, Option<String>>,
    /// The log number up to which `undeleted` is right.
    log: i64,
    faults: Faults,
}

impl Person {
    /// Memory records a use before the database does, and no request waits for that write.
    fn seen(&self, recipient: &str, stored: Option<i64>) -> Option<i64> {
        stored.max(self.devices.get(recipient).and_then(|d| d.seen))
    }

    fn take(&mut self, stored: Stored) -> bool {
        if stored.changes != self.changes {
            return false;
        }
        let devices = stored.devices.into_iter().map(|(recipient, mut device)| {
            device.seen = self.seen(&recipient, device.seen);
            (recipient, device)
        });
        self.devices = devices.collect();
        self.sessions = stored.sessions.into_iter().collect();
        true
    }
}

/// What a restart loses or loads again from the database.
#[derive(Default)]
struct Memory {
    /// `None` until the server has listed the store's logs.
    behind: Option<HashSet<String>>,
    people: HashMap<String, Person>,
    /// Each nonce that a request used, with the nonce's time.
    taken: HashMap<String, i64>,
}

impl Memory {
    fn is_behind(&self, user: &str) -> bool {
        self.behind.as_ref().is_none_or(|set| set.contains(user))
    }

    fn fall_behind(&mut self, user: &str) {
        if let Some(set) = &mut self.behind {
            set.insert(user.to_owned());
        }
    }

    fn catch_up(&mut self, user: &str) {
        if let Some(set) = &mut self.behind {
            set.remove(user);
        }
    }

    fn person(&mut self, user: &str) -> &mut Person {
        self.people.entry(user.to_owned()).or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
struct Anchor {
    output: Option<String>,
    bytes: String,
}

enum Created {
    Done,
    Exists,
    /// The write failed, or timed out and may still arrive.
    Unknown,
}

fn log_path(user: &str, number: i64) -> Path {
    Path::from(format!("log/{user}/{number}"))
}

/// The anchor of a recipient of the list.
fn own_path(user: &str, recipient: &str) -> Path {
    Path::from(format!("anchors/{user}/{recipient}"))
}

/// An anchor whose recipient no version has added yet.
fn waiting_path(user: &str, recipient: &str) -> Path {
    Path::from(format!("anchors/{user}/new/{recipient}"))
}

/// The number of the newest log object that the database applied.
async fn log_number<'e>(db: impl SqliteExecutor<'e>, user: &str) -> Result<i64, sqlx::Error> {
    let number: Option<i64> = sqlx::query_scalar("SELECT log FROM key_people WHERE user_id = ?1")
        .bind(user)
        .fetch_optional(db)
        .await?;
    Ok(number.unwrap_or(0))
}

async fn newest_version<'e>(
    db: impl SqliteExecutor<'e>,
    user: &str,
) -> Result<Option<Vec<u8>>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT bytes FROM key_versions WHERE user_id = ?1 ORDER BY version DESC LIMIT 1",
    )
    .bind(user)
    .fetch_optional(db)
    .await
}

async fn bound<'e>(
    db: impl SqliteExecutor<'e>,
    user: &str,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    sqlx::query_as("SELECT session, recipient FROM key_sessions WHERE user_id = ?1")
        .bind(user)
        .fetch_all(db)
        .await
}

/// The credential id of each passkey that a version removed and no later version has again.
async fn removed_passkeys<'e>(
    db: impl SqliteExecutor<'e>,
    user: &str,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT credential FROM key_removed_passkeys WHERE user_id = ?1")
        .bind(user)
        .fetch_all(db)
        .await
}

/// Only records a use while the database has the session bound to the device, because memory
/// can have an older binding.
async fn record_seen<'e>(
    db: impl SqliteExecutor<'e>,
    who: Caller<'_>,
    recipient: &str,
    now: i64,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE key_devices SET seen = ?1 WHERE user_id = ?2 AND recipient = ?3 \
         AND EXISTS (SELECT 1 FROM key_sessions \
         WHERE user_id = ?2 AND session = ?4 AND recipient = ?3) RETURNING since",
    )
    .bind(now)
    .bind(who.user)
    .bind(recipient)
    .bind(who.session)
    .fetch_optional(db)
    .await
}

async fn fetch(
    store: &dyn ObjectStore,
    timeout: Duration,
    path: &Path,
) -> Result<Option<Vec<u8>>, Unavailable> {
    let read = async { store.get(path).await?.bytes().await };
    match tokio::time::timeout(timeout, read).await {
        Ok(Ok(bytes)) => Ok(Some(bytes.to_vec())),
        Ok(Err(object_store::Error::NotFound { .. })) => Ok(None),
        Ok(Err(error)) => Err(unavailable("a read")(error)),
        Err(_) => Err(unavailable("a read")("no answer in time")),
    }
}

pub struct Keys {
    db: Db,
    store: Arc<dyn ObjectStore>,
    secret: Vec<u8>,
    site: Site,
    account: Arc<dyn Account>,
    /// A write that times out may still arrive, so the person is then behind.
    pub timeout: Duration,
    pub clock: Clock,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    memory: Mutex<Memory>,
    /// One list of the store's logs at a time. Its value is when the last one failed.
    listing: tokio::sync::Mutex<Option<i64>>,
    #[cfg(any(test, feature = "test-util"))]
    fail_transaction: std::sync::atomic::AtomicBool,
}

impl Keys {
    /// Until the store's logs are listed, by [`Keys::start`] or by the first catch-up, every person
    /// counts as behind.
    pub async fn open(
        db: Db,
        store: Arc<dyn ObjectStore>,
        secret: &str,
        site: Site,
        account: Arc<dyn Account>,
    ) -> Result<Self, sqlx::Error> {
        let mut memory = Memory::default();
        let sessions: Vec<(String, String, String)> =
            sqlx::query_as("SELECT user_id, session, recipient FROM key_sessions")
                .fetch_all(&db.readers)
                .await?;
        for (user, session, recipient) in sessions {
            memory.person(&user).sessions.insert(session, recipient);
        }
        let devices: Vec<(String, String, i64, Option<i64>)> =
            sqlx::query_as("SELECT user_id, recipient, since, seen FROM key_devices")
                .fetch_all(&db.readers)
                .await?;
        for (user, recipient, since, seen) in devices {
            let devices = &mut memory.person(&user).devices;
            devices.insert(recipient, Seen { since, seen });
        }
        Ok(Self {
            db,
            store,
            secret: secret.as_bytes().to_vec(),
            site,
            account,
            timeout: Duration::from_secs(10),
            clock: Arc::new(|| {
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
                now.map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
            }),
            locks: Mutex::default(),
            memory: Mutex::new(memory),
            listing: tokio::sync::Mutex::default(),
            #[cfg(any(test, feature = "test-util"))]
            fail_transaction: std::sync::atomic::AtomicBool::new(false),
        })
    }

    #[cfg(any(test, feature = "test-util"))]
    pub fn fail_next_transaction(&self) {
        self.fail_transaction
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    #[must_use]
    pub fn store(&self) -> &dyn ObjectStore {
        self.store.as_ref()
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn memory(&self) -> MutexGuard<'_, Memory> {
        self.memory.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One write for a person at a time, and a catch-up has the same lock.
    async fn lock(&self, user: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.locks.lock().unwrap_or_else(PoisonError::into_inner);
            locks.entry(user.to_owned()).or_default().clone()
        };
        lock.lock_owned().await
    }

    /// The count of people for whom the server found a fault that only the operator can repair, and
    /// hasn't since found it repaired or found them without an account.
    #[must_use]
    pub fn faults(&self) -> usize {
        let memory = self.memory();
        memory.people.values().filter(|p| p.faults.any()).count()
    }

    async fn within<T>(
        &self,
        what: &'static str,
        request: impl Future<Output = object_store::Result<T>>,
    ) -> Result<T, object_store::Error> {
        match tokio::time::timeout(self.timeout, request).await {
            Ok(answer) => answer,
            Err(_) => Err(object_store::Error::Generic {
                store: "key_store",
                source: format!("no answer to a {what} in {:?}", self.timeout).into(),
            }),
        }
    }

    async fn get(&self, path: &Path) -> Result<Option<Vec<u8>>, Unavailable> {
        fetch(self.store.as_ref(), self.timeout, path).await
    }

    async fn get_each(&self, paths: Vec<Path>) -> Result<Vec<Option<Vec<u8>>>, Unavailable> {
        let mut reads = tokio::task::JoinSet::new();
        for (at, path) in paths.iter().cloned().enumerate() {
            let (store, timeout) = (self.store.clone(), self.timeout);
            reads.spawn(async move { (at, fetch(store.as_ref(), timeout, &path).await) });
        }
        let mut found = vec![None; paths.len()];
        while let Some(read) = reads.join_next().await {
            let (at, bytes) = read.map_err(unavailable("a read"))?;
            if let Some(slot) = found.get_mut(at) {
                *slot = bytes?;
            }
        }
        Ok(found)
    }

    async fn create(&self, path: &Path, bytes: Vec<u8>) -> Created {
        let options = PutOptions {
            mode: PutMode::Create,
            ..PutOptions::default()
        };
        let write = self.store.put_opts(path, PutPayload::from(bytes), options);
        match self.within("write", write).await {
            Ok(_) => Created::Done,
            Err(object_store::Error::AlreadyExists { .. }) => Created::Exists,
            Err(error) => {
                tracing::error!(%error, %path, "key store: a write failed");
                Created::Unknown
            }
        }
    }

    /// Only call this with a path under `anchors/`; the server's account can't delete anything
    /// else.
    async fn delete(&self, path: &Path) -> Result<(), Unavailable> {
        match self.within("delete", self.store.delete(path)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(unavailable("a delete")(error)),
        }
    }

    async fn under(&self, prefix: String) -> Result<object_store::ListResult, Unavailable> {
        let prefix = Path::from(prefix);
        self.within("list", self.store.list_with_delimiter(Some(&prefix)))
            .await
            .map_err(unavailable("a list"))
    }

    fn anchor_of(path: &Path, bytes: Option<Vec<u8>>) -> Option<Anchor> {
        let anchor = serde_json::from_slice(&bytes?);
        if anchor.is_err() {
            tracing::error!(%path, "key store: an anchor does not parse");
        }
        anchor.ok()
    }

    async fn anchor_at(&self, path: &Path) -> Result<Option<Anchor>, Unavailable> {
        Ok(Self::anchor_of(path, self.get(path).await?))
    }

    async fn store_anchor(&self, path: &Path, anchor: &Anchor) -> Result<(), Refusal> {
        let object = serde_json::to_vec(anchor).map_err(unavailable("an anchor's JSON"))?;
        match self.create(path, object).await {
            Created::Done => Ok(()),
            Created::Exists if self.anchor_at(path).await?.as_ref() == Some(anchor) => Ok(()),
            Created::Exists => Err(Refusal::Conflict { full: false }),
            Created::Unknown => Err(Refusal::Unavailable),
        }
    }

    fn nonce(&self, nonce: &str, session: &str) -> Option<i64> {
        let time = verify::minted(&self.secret, nonce, session)?;
        (!self.memory().taken.contains_key(nonce)).then_some(time)
    }

    /// Call when the request's write is done, so a device can send the same bytes again after a
    /// 503.
    fn take(&self, nonce: &str, session: &str) {
        let Some(time) = verify::minted(&self.secret, nonce, session) else {
            return;
        };
        let now = self.now();
        let mut memory = self.memory();
        memory.taken.retain(|_, at| now - *at <= NONCE_SECONDS);
        memory.taken.insert(nonce.to_owned(), time);
    }

    async fn passkeys(&self, user: &str) -> Result<Vec<Passkey>, Unavailable> {
        let found = self.account.passkeys(user).await;
        Ok(found
            .map_err(unavailable("the account"))?
            .unwrap_or_default())
    }

    async fn newest(&self, user: &str) -> Result<Option<Listed>, Unavailable> {
        let bytes = newest_version(&self.db.readers, user).await;
        let bytes = bytes.map_err(unavailable("a read of the list"))?;
        bytes.map(|b| stored_version(&b)).transpose()
    }

    /// For a session that isn't bound this reads nothing. For a bound session whose person isn't
    /// behind, and whose device the server recorded within `RECORD_EVERY`, it doesn't read or
    /// write a row.
    pub async fn admit(&self, user: &str, session: &str) -> Result<Admit, Unavailable> {
        let mut stored = None;
        loop {
            let now = self.now();
            match self.step(user, session, now, stored.take()) {
                Step::Pass => return Ok(Admit::Pass),
                Step::CatchUp => self.catch_up(user).await?,
                Step::Record(recipient) => {
                    let writer = self.db.writer.clone();
                    let (user, session) = (user.to_owned(), session.to_owned());
                    tokio::spawn(async move {
                        let (user, session) = (user.as_str(), session.as_str());
                        let who = Caller { user, session };
                        if let Err(error) = record_seen(&writer, who, &recipient, now).await {
                            tracing::warn!(%error, user, "key store: a use was not recorded");
                        }
                    });
                    return Ok(Admit::Pass);
                }
                Step::Read => stored = Some(self.stored(user).await?),
                Step::End(recipient) => {
                    self.end_sessions(user, &[recipient]).await?;
                    return Ok(Admit::Ended);
                }
            }
        }
    }

    /// Two reads outside one transaction can give a binding without the device that a version
    /// added before it.
    async fn stored(&self, user: &str) -> Result<Stored, Unavailable> {
        let failed = || unavailable("a read of the bindings");
        let changes = self.changes(user);
        let mut tx = self.db.readers.begin().await.map_err(failed())?;
        let sessions = bound(&mut *tx, user).await.map_err(failed())?;
        let devices: Vec<(String, i64, Option<i64>)> =
            sqlx::query_as("SELECT recipient, since, seen FROM key_devices WHERE user_id = ?1")
                .bind(user)
                .fetch_all(&mut *tx)
                .await
                .map_err(failed())?;
        let devices = devices
            .into_iter()
            .map(|(recipient, since, seen)| (recipient, Seen { since, seen }));
        Ok(Stored {
            changes,
            sessions,
            devices: devices.collect(),
        })
    }

    /// Call it before a snapshot begins, for `Stored::changes`.
    pub(super) fn changes(&self, user: &str) -> u64 {
        let memory = self.memory();
        memory.people.get(user).map_or(0, |p| p.changes)
    }

    fn step(&self, user: &str, session: &str, now: i64, stored: Option<Stored>) -> Step {
        let mut memory = self.memory();
        let read = stored.is_some_and(|stored| memory.person(user).take(stored));
        let bound = memory
            .people
            .get(user)
            .and_then(|p| p.sessions.get(session));
        let Some(recipient) = bound else {
            return Step::Pass;
        };
        if memory.is_behind(user) {
            return Step::CatchUp;
        }
        let devices = memory.people.get(user).map(|p| &p.devices);
        let others = devices
            .into_iter()
            .flat_map(|d| d.values().filter_map(|other| other.seen));
        let own = devices.and_then(|d| d.get(recipient));
        let Some(own) = own.filter(|own| !rules::is_unused(now, own.at(), others)) else {
            return if read {
                Step::End(recipient.clone())
            } else {
                Step::Read
            };
        };
        if own.seen.is_some_and(|seen| now - seen < RECORD_EVERY) {
            return Step::Pass;
        }
        let recipient = recipient.clone();
        if let Some(own) = memory.person(user).devices.get_mut(&recipient) {
            own.seen = Some(now);
        }
        Step::Record(recipient)
    }

    /// The row of a binding stays until the account has ended the session. The bindings come
    /// from the database, which also has those of another process.
    async fn end_sessions(&self, user: &str, recipients: &[String]) -> Result<(), Unavailable> {
        if recipients.is_empty() {
            return Ok(());
        }
        let sessions = bound(&self.db.readers, user).await;
        let sessions = sessions.map_err(unavailable("a read of the bindings"))?;
        for (session, recipient) in sessions {
            if recipients.contains(&recipient) {
                self.end_session(user, &session).await?;
            }
        }
        Ok(())
    }

    async fn end_session(&self, user: &str, session: &str) -> Result<(), Unavailable> {
        let ended = self.account.end_session(user, session).await;
        ended.map_err(unavailable("the end of a session"))?;
        self.unbind(user, session).await
    }

    async fn unbind(&self, user: &str, session: &str) -> Result<(), Unavailable> {
        sqlx::query("DELETE FROM key_sessions WHERE user_id = ?1 AND session = ?2")
            .bind(user)
            .bind(session)
            .execute(&self.db.writer)
            .await
            .map_err(unavailable("the delete of a binding"))?;
        let mut memory = self.memory();
        let person = memory.person(user);
        person.sessions.remove(session);
        person.changes += 1;
        Ok(())
    }

    /// Drops the binding of each session that the account ended.
    async fn live(
        &self,
        user: &str,
        mut bound: Vec<(String, String)>,
    ) -> Result<Vec<(String, String)>, Unavailable> {
        if bound.is_empty() {
            return Ok(bound);
        }
        let live = self.account.sessions(user).await;
        let live = live.map_err(unavailable("the account's sessions"))?;
        for (session, _) in bound.iter().filter(|(s, _)| !live.contains(s)) {
            self.unbind(user, session).await?;
        }
        bound.retain(|(session, _)| live.contains(session));
        Ok(bound)
    }

    async fn device_signed(
        &self,
        who: Caller<'_>,
        body: &DeviceBody,
        label: &str,
    ) -> Result<(), Refusal> {
        let newest = self.newest(who.user).await?;
        let devices = newest.iter().flat_map(|l| &l.version.recipients);
        let device = devices
            .filter(|x| x.kind == Kind::Device)
            .find(|x| x.id == body.recipient);
        let message = parts(&[who.session.as_bytes(), body.nonce.as_bytes()]);
        let signed = device
            .and_then(|x| unb64u(&x.ecdsa))
            .zip(unb64u(&body.sig))
            .is_some_and(|(key, sig)| verify::signed(&key, label, &message, &sig));
        if !signed {
            return Err(Refusal::Forbidden);
        }
        let nonce = self.nonce(&body.nonce, who.session);
        if !rules::fresh(self.now(), nonce) {
            return Err(Refusal::Invalid);
        }
        Ok(())
    }

    pub async fn bind(&self, who: Caller<'_>, body: &DeviceBody) -> Result<(), Refusal> {
        let _lock = self.caught_up(who.user).await?;
        self.device_signed(who, body, label::SESSION).await?;
        let now = self.now();
        let failed = || unavailable("a bind");
        let mut tx = self.db.writer.begin().await.map_err(failed())?;
        sqlx::query(
            "INSERT INTO key_sessions (user_id, session, recipient) VALUES (?1, ?2, ?3) \
             ON CONFLICT (user_id, session) DO UPDATE SET recipient = excluded.recipient",
        )
        .bind(who.user)
        .bind(who.session)
        .bind(&body.recipient)
        .execute(&mut *tx)
        .await
        .map_err(failed())?;
        let since = record_seen(&mut *tx, who, &body.recipient, now).await;
        // A version of another process can have removed the device since the check.
        let Some(since) = since.map_err(failed())? else {
            return Err(Refusal::Forbidden);
        };
        tx.commit().await.map_err(failed())?;
        {
            let mut memory = self.memory();
            let person = memory.person(who.user);
            let bound = (who.session.to_owned(), body.recipient.clone());
            person.sessions.insert(bound.0, bound.1);
            // Memory can lack a device that another process added.
            let seen = Some(now);
            let recipient = body.recipient.clone();
            person.devices.insert(recipient, Seen { since, seen });
            person.changes += 1;
        }
        self.take(&body.nonce, who.session);
        Ok(())
    }

    /// Whether the session is bound to a device of the newest version. It reads the database, so
    /// it's right for a session that another process bound.
    pub async fn is_bound(&self, who: Caller<'_>) -> Result<bool, Unavailable> {
        self.catch_up(who.user).await?;
        let bound: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM key_sessions JOIN key_devices USING (user_id, recipient) \
             WHERE user_id = ?1 AND session = ?2",
        )
        .bind(who.user)
        .bind(who.session)
        .fetch_optional(&self.db.readers)
        .await
        .map_err(unavailable("a read of a binding"))?;
        Ok(bound.is_some())
    }

    /// The device's entry stays in the list until another device signs its removal.
    pub async fn sign_out(&self, who: Caller<'_>, body: &DeviceBody) -> Result<(), Refusal> {
        let _lock = self.caught_up(who.user).await?;
        self.device_signed(who, body, label::SIGNOUT).await?;
        sqlx::query("UPDATE key_devices SET signed_out = 1 WHERE user_id = ?1 AND recipient = ?2")
            .bind(who.user)
            .bind(&body.recipient)
            .execute(&self.db.writer)
            .await
            .map_err(unavailable("a sign-out"))?;
        self.end_session(who.user, who.session).await?;
        self.take(&body.nonce, who.session);
        Ok(())
    }

    /// The account's route may not delete a passkey of the list while the person has a device
    /// that is set up; only a version of the list removes such a passkey.
    pub async fn may_remove_passkey(&self, user: &str, credential: &str) -> bool {
        if self.catch_up(user).await.is_err() {
            // A person with no version in the database has no list there, and must not wait for the
            // store to change their account.
            let newest = newest_version(&self.db.readers, user).await;
            return newest.is_ok_and(|version| version.is_none());
        }
        let Ok(newest) = self.newest(user).await else {
            return false;
        };
        let listed = newest.is_some_and(|l| l.version.passkeys.iter().any(|p| p.id == credential));
        if !listed {
            return true;
        }
        // Another process can have bound the session of a device that is set up.
        let Ok(stored) = self.stored(user).await else {
            return false;
        };
        let Ok(bound) = self.live(user, stored.sessions).await else {
            return false;
        };
        let now = self.now();
        let mut memory = self.memory();
        let person = memory.person(user);
        let set_up = bound.iter().any(|(_, recipient)| {
            let mut devices = stored.devices.iter();
            let device = devices.find(|(id, _)| id == recipient);
            let seen = person.seen(recipient, device.and_then(|(_, d)| d.seen));
            seen.is_some_and(|at| now - at < UNUSED_SECONDS)
        });
        !set_up
    }
}

/// The key id of a person's newest record, and `None` for a person with no list. Call
/// [`Keys::catch_up`] before the caller's transaction; a database that is behind its log gives an
/// older key id.
pub async fn newest_key_id(
    tx: &mut SqliteConnection,
    user: &str,
) -> Result<Option<String>, sqlx::Error> {
    let key_id: Option<Option<String>> =
        sqlx::query_scalar("SELECT key_id FROM key_people WHERE user_id = ?1")
            .bind(user)
            .fetch_optional(tx)
            .await?;
    Ok(key_id.flatten())
}

/// Only call it after the account is deleted.
pub async fn forget(store: &dyn ObjectStore, user: &str) -> object_store::Result<usize> {
    let mut deleted = 0;
    for prefix in [format!("anchors/{user}"), format!("anchors/{user}/new")] {
        let listed = store.list_with_delimiter(Some(&Path::from(prefix))).await?;
        for object in listed.objects {
            store.delete(&object.location).await?;
            deleted += 1;
        }
    }
    Ok(deleted)
}

fn stored_version(bytes: &[u8]) -> Result<Listed, Unavailable> {
    Listed::stored(bytes).ok_or_else(|| {
        tracing::error!("key store: a stored version does not parse");
        Unavailable
    })
}

fn devices_of(version: &Version) -> impl Iterator<Item = &str> {
    let devices = version.recipients.iter().filter(|x| x.kind == Kind::Device);
    devices.map(|x| x.id.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(changes: u64, seen: i64) -> Stored {
        let device = Seen {
            since: 1,
            seen: Some(seen),
        };
        Stored {
            changes,
            sessions: vec![("session".to_owned(), "device".to_owned())],
            devices: vec![("device".to_owned(), device)],
        }
    }

    #[test]
    fn memory_takes_no_snapshot_that_began_before_a_change_of_this_process() {
        let mut person = Person::default();
        assert!(person.take(stored(0, 5)));
        assert_eq!(person.sessions["session"], "device");

        // This is the state after a version of this process removed the device.
        person.devices.clear();
        person.sessions.clear();
        person.changes += 1;
        assert!(!person.take(stored(0, 5)));
        assert!(person.devices.is_empty() && person.sessions.is_empty());
        assert!(person.take(stored(1, 5)));
        assert_eq!(person.devices["device"].seen, Some(5));
    }

    #[test]
    fn a_device_keeps_the_later_of_the_time_in_memory_and_the_time_of_the_database() {
        let mut person = Person::default();
        assert!(person.take(stored(0, 5)));
        person.devices.get_mut("device").unwrap().seen = Some(9);
        assert!(person.take(stored(0, 7)));
        assert_eq!(person.devices["device"].seen, Some(9));
        assert!(person.take(stored(0, 11)));
        assert_eq!(person.devices["device"].seen, Some(11));
    }
}
