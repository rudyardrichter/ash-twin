#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::must_use_candidate,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    dead_code,
    reason = "each test crate compiles this module, and not all of them use every helper"
)]

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use apert::axum::Auth;
use apert::{Apert, Store};
use ashtwin_core::db::{self, Db};
use ashtwin_core::keys::Keys;
use ashtwin_core::keys::encode::{
    Add, AddKind, Kind, Passkey, Recipient, Record, Version, Why, b64u, hex, label, parts,
    recipient_id, sha256, signed_bytes,
};
use ashtwin_server::asks::Asks;
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures_util::StreamExt as _;
use futures_util::stream::BoxStream;
use http_body_util::BodyExt;
use object_store::memory::InMemory;
use object_store::path::Path;
use object_store::{
    CopyOptions, GetOptions, GetResult, ListResult, MultipartUpload, ObjectMeta, ObjectStore,
    ObjectStoreExt, PutMultipartOptions, PutOptions, PutPayload, PutResult,
};
use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer as _;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tower::ServiceExt;

use crate::common::test_media;
pub use crate::passkey::{Authenticator, ORIGIN, fill};
use crate::passkey::{cookie, enroll};

const SECRET: &str = "a nonce secret of the tests, 32 characters or more";
pub const DAY: i64 = 24 * 60 * 60;

pub enum Fault {
    Fail,
    LandAndFail,
    Hold,
    LandAndHang,
    Wait(Gate),
    LandAndWait(Gate),
}

pub struct Gate {
    arrived: oneshot::Sender<()>,
    go: oneshot::Receiver<()>,
}

pub struct Held {
    pub arrived: oneshot::Receiver<()>,
    pub go: oneshot::Sender<()>,
}

pub fn gate() -> (Gate, Held) {
    let (arrived, arrived_rx) = oneshot::channel();
    let (go_tx, go) = oneshot::channel();
    let held = Held {
        arrived: arrived_rx,
        go: go_tx,
    };
    (Gate { arrived, go }, held)
}

#[derive(Default)]
struct Plan {
    down: bool,
    failing_deletes: bool,
    next_put: Option<(String, Fault)>,
    held: Vec<(Path, PutPayload, PutOptions)>,
}

#[derive(Default)]
pub struct FaultStore {
    inner: InMemory,
    plan: Mutex<Plan>,
    pub reads: AtomicUsize,
    pub writes: AtomicUsize,
    pub lists: AtomicUsize,
}

impl std::fmt::Debug for FaultStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("FaultStore")
    }
}

impl std::fmt::Display for FaultStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("FaultStore")
    }
}

fn store_error(what: &str) -> object_store::Error {
    object_store::Error::Generic {
        store: "FaultStore",
        source: what.to_owned().into(),
    }
}

type Answer<'a, T> = Pin<Box<dyn Future<Output = object_store::Result<T>> + Send + 'a>>;

impl FaultStore {
    pub fn down(&self, down: bool) {
        self.plan.lock().unwrap().down = down;
    }

    pub fn fail_deletes(&self, failing: bool) {
        self.plan.lock().unwrap().failing_deletes = failing;
    }

    pub fn next_put(&self, prefix: &str, fault: Fault) {
        self.plan.lock().unwrap().next_put = Some((prefix.to_owned(), fault));
    }

    pub async fn land(&self) -> Vec<bool> {
        let held = std::mem::take(&mut self.plan.lock().unwrap().held);
        let mut landed = Vec::new();
        for (path, payload, options) in held {
            landed.push(self.inner.put_opts(&path, payload, options).await.is_ok());
        }
        landed
    }

    pub async fn lose(&self, path: &str) {
        self.inner.delete(&Path::from(path)).await.unwrap();
    }

    pub async fn plant(&self, path: &str, text: &str) {
        let payload = PutPayload::from(text.as_bytes().to_vec());
        self.inner.put(&Path::from(path), payload).await.unwrap();
    }

    pub async fn has(&self, path: &str) -> bool {
        self.inner.head(&Path::from(path)).await.is_ok()
    }

    pub async fn text(&self, path: &str) -> Option<String> {
        let found = self.inner.get(&Path::from(path)).await.ok()?;
        Some(String::from_utf8(found.bytes().await.unwrap().to_vec()).unwrap())
    }

    pub async fn logged(&self, user: &str, number: i64) -> Option<Value> {
        let text = self.text(&format!("log/{user}/{number}")).await?;
        Some(serde_json::from_str(&text).unwrap())
    }

    pub async fn paths(&self, prefix: &str) -> Vec<String> {
        let mut found = Vec::new();
        let mut listed = self.inner.list(Some(&Path::from(prefix)));
        while let Some(object) = listed.next().await {
            found.push(object.unwrap().location.to_string());
        }
        found.sort();
        found
    }

    pub fn counts(&self) -> [usize; 3] {
        [&self.reads, &self.writes, &self.lists].map(|count| count.load(Ordering::SeqCst))
    }

    fn check_up(&self) -> object_store::Result<()> {
        let down = self.plan.lock().is_ok_and(|plan| plan.down);
        if down {
            return Err(store_error("the store is down"));
        }
        Ok(())
    }

    fn fault_for(&self, path: &Path) -> Option<Fault> {
        let mut plan = self.plan.lock().unwrap();
        let (prefix, _) = plan.next_put.as_ref()?;
        if !path.as_ref().starts_with(prefix.as_str()) {
            return None;
        }
        plan.next_put.take().map(|(_, fault)| fault)
    }
}

// The methods are written as `async_trait` expands them, so the tests don't depend on that crate.
impl ObjectStore for FaultStore {
    fn put_opts<'a, 'b, 'c>(
        &'a self,
        location: &'b Path,
        payload: PutPayload,
        opts: PutOptions,
    ) -> Answer<'c, PutResult>
    where
        'a: 'c,
        'b: 'c,
        Self: 'c,
    {
        Box::pin(async move {
            self.writes.fetch_add(1, Ordering::SeqCst);
            self.check_up()?;
            let lost = || Err(store_error("the answer of a write was lost"));
            match self.fault_for(location) {
                None => self.inner.put_opts(location, payload, opts).await,
                Some(Fault::Fail) => lost(),
                Some(Fault::LandAndFail) => {
                    self.inner.put_opts(location, payload, opts).await?;
                    lost()
                }
                Some(Fault::Hold) => {
                    let held = (location.clone(), payload, opts);
                    self.plan.lock().unwrap().held.push(held);
                    lost()
                }
                Some(Fault::LandAndHang) => {
                    self.inner.put_opts(location, payload, opts).await?;
                    std::future::pending().await
                }
                Some(Fault::Wait(gate)) => {
                    let _ = gate.arrived.send(());
                    let _ = gate.go.await;
                    self.inner.put_opts(location, payload, opts).await
                }
                Some(Fault::LandAndWait(gate)) => {
                    let result = self.inner.put_opts(location, payload, opts).await;
                    let _ = gate.arrived.send(());
                    let _ = gate.go.await;
                    result
                }
            }
        })
    }

    fn put_multipart_opts<'a, 'b, 'c>(
        &'a self,
        location: &'b Path,
        opts: PutMultipartOptions,
    ) -> Answer<'c, Box<dyn MultipartUpload>>
    where
        'a: 'c,
        'b: 'c,
        Self: 'c,
    {
        self.inner.put_multipart_opts(location, opts)
    }

    fn get_opts<'a, 'b, 'c>(
        &'a self,
        location: &'b Path,
        options: GetOptions,
    ) -> Answer<'c, GetResult>
    where
        'a: 'c,
        'b: 'c,
        Self: 'c,
    {
        Box::pin(async move {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.check_up()?;
            self.inner.get_opts(location, options).await
        })
    }

    fn delete_stream(
        &self,
        locations: BoxStream<'static, object_store::Result<Path>>,
    ) -> BoxStream<'static, object_store::Result<Path>> {
        let plan = self.plan.lock().unwrap();
        if plan.down || plan.failing_deletes {
            let failed = async { Err(store_error("a delete failed")) };
            return futures_util::stream::once(failed).boxed();
        }
        self.inner.delete_stream(locations)
    }

    fn list(&self, prefix: Option<&Path>) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
        self.inner.list(prefix)
    }

    fn list_with_delimiter<'a, 'b, 'c>(&'a self, prefix: Option<&'b Path>) -> Answer<'c, ListResult>
    where
        'a: 'c,
        'b: 'c,
        Self: 'c,
    {
        Box::pin(async move {
            self.lists.fetch_add(1, Ordering::SeqCst);
            self.check_up()?;
            self.inner.list_with_delimiter(prefix).await
        })
    }

    fn copy_opts<'a, 'b, 'c, 'd>(
        &'a self,
        from: &'b Path,
        to: &'c Path,
        options: CopyOptions,
    ) -> Answer<'d, ()>
    where
        'a: 'd,
        'b: 'd,
        'c: 'd,
        Self: 'd,
    {
        self.inner.copy_opts(from, to, options)
    }
}

pub fn key_id(n: i64) -> String {
    hex(&fill(&format!("key {n}"), 8))
}

/// The server doesn't open a wrap, link, check or anchor, so these can be any bytes.
pub fn wrap_bytes(key: &str, to: &str) -> String {
    b64u(&fill(&format!("wrap {key} {to}"), 80))
}

pub fn link_bytes(newer: &str, older: &str) -> String {
    b64u(&fill(&format!("link {newer} {older}"), 48))
}

pub fn hash_of(text: &str) -> String {
    b64u(&sha256(text.as_bytes()))
}

/// The X25519 half is any bytes, since the server doesn't open a wrap.
pub struct Keyring {
    key: SigningKey,
    pub recipient: Recipient,
}

impl Keyring {
    fn new(seed: u8, kind: Kind, device: Option<&str>, passkey: Option<&str>) -> Self {
        let key = SigningKey::from_slice(&[seed; 32]).unwrap();
        let x25519 = fill(&format!("x25519 {seed}"), 32);
        let ecdsa = key.verifying_key().to_encoded_point(false);
        let recipient = Recipient {
            id: recipient_id(&x25519, ecdsa.as_bytes()),
            kind,
            x25519: b64u(&x25519),
            ecdsa: b64u(ecdsa.as_bytes()),
            label: device.map(str::to_owned),
            passkey: passkey.map(str::to_owned),
        };
        Self { key, recipient }
    }

    pub fn device(seed: u8) -> Self {
        Self::new(seed, Kind::Device, Some(&format!("Device {seed}")), None)
    }

    pub fn code(seed: u8) -> Self {
        Self::new(seed, Kind::Code, None, None)
    }

    pub fn passkey(seed: u8, credential: &str) -> Self {
        Self::new(seed, Kind::Passkey, None, Some(credential))
    }

    pub fn id(&self) -> &str {
        &self.recipient.id
    }

    pub fn sign(&self, label: &str, bytes: &[u8]) -> String {
        let signature: p256::ecdsa::Signature = self.key.sign(&signed_bytes(label, bytes));
        b64u(&signature.to_bytes())
    }

    pub fn anchor(&self) -> Vec<u8> {
        fill(&format!("anchor {}", self.id()), 200)
    }

    pub fn output(&self) -> Option<String> {
        (self.recipient.kind == Kind::Passkey).then(|| hex(&fill("output", 8)))
    }

    pub fn anchor_ref(&self) -> Value {
        json!({
            "recipient": self.id(),
            "sha256": b64u(&sha256(&self.anchor())),
            "output": self.output(),
        })
    }

    pub fn anchor_body(&self, bytes: &[u8], nonce: &str) -> Value {
        let output = self.output();
        let message = parts(&[
            nonce.as_bytes(),
            output.as_deref().unwrap_or_default().as_bytes(),
            &sha256(bytes),
        ]);
        json!({
            "bytes": b64u(bytes),
            "x25519": self.recipient.x25519,
            "ecdsa": self.recipient.ecdsa,
            "output": output,
            "nonce": nonce,
            "sig": self.sign(label::ANCHOR, &message),
        })
    }

    pub fn word(&self, label: &str, session: &str, nonce: &str) -> Value {
        let message = parts(&[session.as_bytes(), nonce.as_bytes()]);
        json!({
            "recipient": self.id(),
            "nonce": nonce,
            "sig": self.sign(label, &message),
        })
    }

    pub fn add(
        &self,
        user: &str,
        kind: AddKind,
        key: &str,
        to: &str,
        bytes: &str,
        nonce: &str,
    ) -> Value {
        let add = Add {
            user: user.to_owned(),
            kind,
            key: key.to_owned(),
            to: to.to_owned(),
            nonce: nonce.to_owned(),
            by: self.id().to_owned(),
            bytes: bytes.to_owned(),
        };
        let signed = String::from_utf8(add.encode().unwrap()).unwrap();
        json!({ "sig": self.sign(label::ADD, signed.as_bytes()), "signed": signed })
    }
}

#[derive(Clone)]
pub struct Browser {
    pub user: String,
    pub session: String,
    cookie: String,
}

impl Browser {
    pub fn cookie(&self) -> &str {
        &self.cookie
    }
}

#[derive(Clone, Default)]
pub struct Chain {
    pub user: String,
    pub versions: Vec<String>,
    pub records: Vec<String>,
}

impl Chain {
    pub fn newest(&self) -> Version {
        Version::parse(self.versions.last().unwrap().as_bytes()).unwrap()
    }

    pub fn newest_key(&self) -> String {
        let record = Record::parse(self.records.last().unwrap().as_bytes()).unwrap();
        record.key_id
    }

    pub fn version(&self, nonce: &str, by: &Keyring, edit: impl FnOnce(&mut Version)) -> String {
        let mut version = match self.versions.last() {
            Some(text) => Version {
                version: i64::try_from(self.versions.len()).unwrap() + 1,
                prev: Some(hash_of(text)),
                ..self.newest()
            },
            None => Version {
                user: self.user.clone(),
                version: 1,
                prev: None,
                nonce: String::new(),
                by: String::new(),
                passkeys: Vec::new(),
                recipients: Vec::new(),
            },
        };
        nonce.clone_into(&mut version.nonce);
        by.id().clone_into(&mut version.by);
        edit(&mut version);
        String::from_utf8(version.encode().unwrap()).unwrap()
    }

    pub fn record(&self, nonce: &str, time: i64, why: Why, by: &Keyring, list: &str) -> String {
        self.record_with(nonce, time, why, by, list, |_| {})
    }

    pub fn record_with(
        &self,
        nonce: &str,
        time: i64,
        why: Why,
        by: &Keyring,
        list: &str,
        edit: impl FnOnce(&mut Record),
    ) -> String {
        let n = i64::try_from(self.records.len()).unwrap() + 1;
        let version = Version::parse(list.as_bytes()).unwrap();
        let from = (n > 1).then(|| self.newest_key());
        let wrap = |x: &Recipient| (x.id.clone(), wrap_bytes(&key_id(n), &x.id));
        let mut record = Record {
            user: self.user.clone(),
            n,
            key_id: key_id(n),
            check: b64u(&fill(&format!("check {n}"), 32)),
            link: from.as_ref().map(|older| link_bytes(&key_id(n), older)),
            from,
            list: version.version,
            list_hash: hash_of(list),
            prev: self.records.last().map(|text| hash_of(text)),
            nonce: nonce.to_owned(),
            time,
            why,
            by: by.id().to_owned(),
            wraps: version.recipients.iter().map(wrap).collect(),
        };
        edit(&mut record);
        String::from_utf8(record.encode().unwrap()).unwrap()
    }
}

pub fn signed_record(record: &str, by: &Keyring) -> Value {
    json!({ "bytes": record, "sig": by.sign(label::RECORD, record.as_bytes()) })
}

pub fn passkey_entry(passkeys: &Value, credential: &str) -> Passkey {
    let found = passkeys.as_array().unwrap().iter();
    let entry = found.clone().find(|p| p["id"] == credential).unwrap();
    serde_json::from_value(entry.clone()).unwrap()
}

pub struct KeySite {
    pub app: Router,
    pub apert: Apert,
    pub db: Db,
    pub store: Arc<FaultStore>,
    pub keys: Arc<Keys>,
    pub asks: Arc<Asks>,
    pub now: Arc<AtomicI64>,
    timeout: Duration,
    dirs: Arc<Vec<tempfile::TempDir>>,
}

pub async fn key_site() -> KeySite {
    key_site_waiting(Duration::from_secs(5)).await
}

pub async fn key_site_waiting(timeout: Duration) -> KeySite {
    let (db, notes) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let auth = tempfile::tempdir().unwrap();
    let store = Store::open(auth.path().join("auth.db")).await.unwrap();
    let mut config = apert::Config::for_origin(ORIGIN).unwrap();
    config.oauth = Some(ashtwin_server::mcp::oauth());
    let apert = Apert::new(store, config).await.unwrap();
    let now = Arc::new(AtomicI64::new(1_800_000_000));
    let dirs = Arc::new(vec![notes, auth]);
    KeySite::over(db, apert, Arc::default(), now, timeout, dirs).await
}

async fn request(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn body_of(body: &Value) -> Body {
    if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    }
}

pub async fn send(
    app: &Router,
    who: &Browser,
    method: Method,
    path: &str,
    body: &Value,
) -> (StatusCode, Value) {
    let built = Request::builder()
        .method(method)
        .uri(path)
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body_of(body))
        .unwrap();
    request(app, built).await
}

async fn browser(app: &Router, user: &apert::User, secret: &apert::SessionSecret) -> Browser {
    let mut browser = Browser {
        user: user.id.to_string(),
        session: String::new(),
        cookie: cookie(secret),
    };
    let (status, me) = send(app, &browser, Method::GET, "/api/auth/me", &Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    let session = me["session"]["id"].as_str().unwrap();
    session.clone_into(&mut browser.session);
    browser
}

pub async fn enrolled(
    app: &Router,
    apert: &Apert,
    authenticator: &mut Authenticator,
    invite: &apert::InviteUrl,
) -> Browser {
    let (session, user) = enroll(apert, authenticator, invite).await;
    browser(app, &user, &session).await
}

impl KeySite {
    async fn over(
        db: Db,
        apert: Apert,
        store: Arc<FaultStore>,
        now: Arc<AtomicI64>,
        timeout: Duration,
        dirs: Arc<Vec<tempfile::TempDir>>,
    ) -> Self {
        let mut keys = ashtwin_server::open_keys(db.clone(), store.clone(), SECRET, &apert)
            .await
            .unwrap();
        let clock = now.clone();
        keys.clock = Arc::new(move || clock.load(Ordering::SeqCst));
        keys.timeout = timeout;
        let keys = Arc::new(keys);
        let mut state = AppState::new(db.clone(), test_media());
        state.auth = Some(Auth::new(apert.clone()));
        state.keys = Some(keys.clone());
        let asks = state.asks.clone();
        let app = router(state);
        Self {
            app,
            apert,
            db,
            store,
            keys,
            asks,
            now,
            timeout,
            dirs,
        }
    }

    pub async fn again(&self) -> Self {
        let (db, apert, store) = (self.db.clone(), self.apert.clone(), self.store.clone());
        let (now, dirs) = (self.now.clone(), self.dirs.clone());
        Self::over(db, apert, store, now, self.timeout, dirs).await
    }

    /// The database is in WAL mode, so a copy of its file alone can lack rows.
    pub async fn copy_database(&self) -> std::path::PathBuf {
        let copy = self.dirs.first().unwrap().path().join(format!(
            "copy-{}.db",
            self.store.writes.load(Ordering::SeqCst)
        ));
        sqlx::query("VACUUM INTO ?1")
            .bind(copy.to_str().unwrap())
            .execute(&self.db.readers)
            .await
            .unwrap();
        copy
    }

    pub async fn restored(&self, copy: &std::path::Path) -> Self {
        let db = db::connect(copy).await.unwrap();
        let (apert, store) = (self.apert.clone(), self.store.clone());
        let (now, dirs) = (self.now.clone(), self.dirs.clone());
        Self::over(db, apert, store, now, self.timeout, dirs).await
    }

    pub fn advance(&self, seconds: i64) {
        self.now.fetch_add(seconds, Ordering::SeqCst);
    }

    pub fn time(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }

    pub async fn send(
        &self,
        who: &Browser,
        method: Method,
        path: &str,
        body: &Value,
    ) -> (StatusCode, Value) {
        send(&self.app, who, method, path, body).await
    }

    pub async fn get(&self, who: &Browser, path: &str) -> (StatusCode, Value) {
        self.send(who, Method::GET, path, &Value::Null).await
    }

    pub async fn post(&self, who: &Browser, path: &str, body: &Value) -> StatusCode {
        self.send(who, Method::POST, path, body).await.0
    }

    pub async fn put(&self, who: &Browser, path: &str, body: &Value) -> StatusCode {
        self.send(who, Method::PUT, path, body).await.0
    }

    pub async fn read(&self, who: &Browser) -> Value {
        let (status, keys) = self.get(who, "/api/keys").await;
        assert_eq!(status, StatusCode::OK, "{keys}");
        keys
    }

    pub async fn nonce(&self, who: &Browser) -> String {
        self.read(who).await["nonces"][0]
            .as_str()
            .unwrap()
            .to_owned()
    }

    pub async fn account(&self, handle: &str, seed: u8) -> (Authenticator, Browser) {
        let (_, invite) = self.apert.admin().add_user(handle, handle).await.unwrap();
        let mut authenticator = Authenticator::new(seed);
        let browser = self.enroll(&mut authenticator, &invite).await;
        (authenticator, browser)
    }

    async fn enroll(
        &self,
        authenticator: &mut Authenticator,
        invite: &apert::InviteUrl,
    ) -> Browser {
        enrolled(&self.app, &self.apert, authenticator, invite).await
    }

    pub async fn another_passkey(&self, handle: &str, seed: u8) -> (Authenticator, Browser) {
        let admin = self.apert.admin();
        let invite = admin
            .reinvite(handle, apert::Revoke::Nothing)
            .await
            .unwrap();
        let mut authenticator = Authenticator::new(seed);
        let browser = self.enroll(&mut authenticator, &invite).await;
        (authenticator, browser)
    }

    pub async fn sign_in(&self, authenticator: &Authenticator) -> Browser {
        let login = self.apert.login();
        let (challenge, options) = login.begin().await.unwrap();
        let credential = authenticator.sign_in(&options);
        let (session, user) = login
            .finish(challenge, &credential, "Browser")
            .await
            .unwrap();
        browser(&self.app, &user, &session).await
    }

    pub async fn signed_in(&self, who: &Browser) -> bool {
        self.get(who, "/api/auth/me").await.0 == StatusCode::OK
    }

    pub async fn put_anchor(&self, who: &Browser, of: &Keyring) -> StatusCode {
        let body = of.anchor_body(&of.anchor(), &self.nonce(who).await);
        let path = format!("/api/keys/anchors/{}", of.id());
        self.put(who, &path, &body).await
    }

    pub async fn number(&self, user: &str) -> i64 {
        let number: Option<i64> =
            sqlx::query_scalar("SELECT log FROM key_people WHERE user_id = ?1")
                .bind(user)
                .fetch_optional(&self.db.readers)
                .await
                .unwrap();
        number.unwrap_or(0)
    }

    pub async fn healthz(&self) -> (StatusCode, Value) {
        let healthz = Request::get("/healthz").body(Body::empty()).unwrap();
        request(&self.app, healthz).await
    }
}

pub struct Person {
    pub passkey: Authenticator,
    pub browser: Browser,
    pub chain: Chain,
    pub device: Keyring,
    pub code: Keyring,
    pub opener: Keyring,
}

impl Person {
    pub fn user(&self) -> &str {
        &self.chain.user
    }

    pub async fn first_body(&self, site: &KeySite) -> Value {
        let keys = site.read(&self.browser).await;
        let nonce = keys["nonces"][0].as_str().unwrap();
        let passkey = passkey_entry(&keys["passkeys"], &self.passkey.credential());
        let recipients = [&self.device, &self.opener, &self.code];
        let version = self.chain.version(nonce, &self.device, |v| {
            v.passkeys = vec![passkey];
            v.recipients = recipients.map(|ring| ring.recipient.clone()).to_vec();
        });
        let time = keys["time"].as_i64().unwrap();
        let record = self
            .chain
            .record(nonce, time, Why::First, &self.device, &version);
        json!({
            "sig": self.device.sign(label::LIST, version.as_bytes()),
            "approval": { "assertion": self.passkey.approve(&[&version]) },
            "anchors": [self.opener.anchor_ref(), self.code.anchor_ref()],
            "record": signed_record(&record, &self.device),
            "version": version,
        })
    }

    pub fn took(&mut self, body: &Value) {
        if let Some(version) = body["version"].as_str() {
            self.chain.versions.push(version.to_owned());
        }
        let record = body["record"]["bytes"].as_str().or(body["bytes"].as_str());
        if let Some(record) = record {
            self.chain.records.push(record.to_owned());
        }
    }

    pub async fn add_device_body(
        &self,
        site: &KeySite,
        who: &Browser,
        by: &Keyring,
        new: &Keyring,
    ) -> Value {
        let nonce = site.nonce(who).await;
        let version = self
            .chain
            .version(&nonce, by, |v| v.recipients.push(new.recipient.clone()));
        let key = self.chain.newest_key();
        json!({
            "sig": by.sign(label::LIST, version.as_bytes()),
            "approval": { "assertion": self.passkey.approve(&[&version]) },
            "proof": null,
            "anchors": [],
            "wraps": [{ "key": key, "to": new.id(), "bytes": wrap_bytes(&key, new.id()) }],
            "record": null,
            "version": version,
        })
    }

    /// `approve` should be true when the version removes more than devices.
    pub async fn remove_body(
        &self,
        site: &KeySite,
        who: &Browser,
        by: &Keyring,
        recipients: &[&str],
        passkeys: &[&str],
        approve: bool,
    ) -> Value {
        let keys = site.read(who).await;
        let nonce = keys["nonces"][0].as_str().unwrap();
        let version = self.chain.version(nonce, by, |v| {
            v.recipients
                .retain(|x| !recipients.contains(&x.id.as_str()));
            v.passkeys.retain(|p| !passkeys.contains(&p.id.as_str()));
        });
        let time = keys["time"].as_i64().unwrap();
        let record = self.chain.record(nonce, time, Why::Removal, by, &version);
        let approval = approve.then(|| json!({ "assertion": self.passkey.approve(&[&version]) }));
        json!({
            "sig": by.sign(label::LIST, version.as_bytes()),
            "approval": approval,
            "proof": null,
            "anchors": [],
            "wraps": [],
            "record": signed_record(&record, by),
            "version": version,
        })
    }

    pub async fn key_body(&self, site: &KeySite, who: &Browser, by: &Keyring, why: Why) -> Value {
        let keys = site.read(who).await;
        let nonce = keys["nonces"][0].as_str().unwrap();
        let time = keys["time"].as_i64().unwrap();
        let list = self.chain.versions.last().unwrap();
        signed_record(&self.chain.record(nonce, time, why, by, list), by)
    }
}

impl KeySite {
    /// Uses the seeds from `seed` to `seed + 3`.
    pub async fn person(&self, handle: &str, seed: u8) -> Person {
        let (passkey, browser) = self.account(handle, seed).await;
        let chain = Chain {
            user: browser.user.clone(),
            ..Chain::default()
        };
        Person {
            device: Keyring::device(seed + 1),
            code: Keyring::code(seed + 2),
            opener: Keyring::passkey(seed + 3, &passkey.credential()),
            passkey,
            browser,
            chain,
        }
    }

    pub async fn encrypted(&self, handle: &str, seed: u8) -> Person {
        let mut person = self.person(handle, seed).await;
        for ring in [&person.opener, &person.code] {
            assert_eq!(self.put_anchor(&person.browser, ring).await, StatusCode::OK);
        }
        let body = person.first_body(self).await;
        assert_eq!(
            self.post(&person.browser, "/api/keys", &body).await,
            StatusCode::OK
        );
        person.took(&body);
        self.bind(&person.browser, &person.device).await;
        person
    }

    pub async fn bind(&self, who: &Browser, device: &Keyring) {
        let word = device.word(label::SESSION, &who.session, &self.nonce(who).await);
        let status = self.post(who, "/api/keys/session", &word).await;
        assert_eq!(status, StatusCode::OK);
    }

    pub async fn second_device(&self, person: &mut Person, seed: u8) -> (Keyring, Browser) {
        let device = Keyring::device(seed);
        let browser = self.sign_in(&person.passkey).await;
        let body = person
            .add_device_body(self, &person.browser, &person.device, &device)
            .await;
        let status = self.post(&person.browser, "/api/keys/list", &body).await;
        assert_eq!(status, StatusCode::OK);
        person.took(&body);
        self.bind(&browser, &device).await;
        (device, browser)
    }
}
