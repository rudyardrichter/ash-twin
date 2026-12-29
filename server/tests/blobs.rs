#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ashtwin_core::blobs::vectors;
use ashtwin_core::db::{self, Db};
use ashtwin_core::keys::encode::{hex, sha256, unhex};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures_util::stream::BoxStream;
use http_body_util::BodyExt;
use object_store::memory::InMemory;
use object_store::path::Path;
use object_store::{
    CopyOptions, GetOptions, GetRange, GetResult, ListResult, MultipartUpload, ObjectMeta,
    ObjectStore, PutMultipartOptions, PutOptions, PutPayload, PutResult,
};
use serde_json::{Value, json};
use tower::ServiceExt;

mod common;
mod keys_site;
mod passkey;
use keys_site::{Browser, ORIGIN, key_site};

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;
const KEY: &str = "0011223344556677";

type Answer<'a, T> = Pin<Box<dyn Future<Output = object_store::Result<T>> + Send + 'a>>;

#[derive(Debug, Default)]
struct Ranges {
    inner: InMemory,
    reads: Mutex<Vec<Option<GetRange>>>,
}

impl std::fmt::Display for Ranges {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a bucket that records its reads")
    }
}

// The methods are written as `async_trait` expands them, so the tests don't depend on that crate.
impl ObjectStore for Ranges {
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
        self.inner.put_opts(location, payload, opts)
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
        if !options.head {
            self.reads.lock().unwrap().push(options.range.clone());
        }
        self.inner.get_opts(location, options)
    }

    fn delete_stream(
        &self,
        locations: BoxStream<'static, object_store::Result<Path>>,
    ) -> BoxStream<'static, object_store::Result<Path>> {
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
        self.inner.list_with_delimiter(prefix)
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

struct Errors(Arc<AtomicUsize>);

impl tracing::Subscriber for Errors {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        if *event.metadata().level() == tracing::Level::ERROR {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

/// The app with no sign-in, so the one user is `OWNER`.
struct Site {
    app: Router,
    db: Db,
    media: Arc<Ranges>,
    _guard: tempfile::TempDir,
}

async fn site() -> Site {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let media = Arc::new(Ranges::default());
    Site {
        app: router(AppState::new(db.clone(), media.clone())),
        db,
        media,
        _guard: guard,
    }
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, body.to_vec())
}

async fn put(app: &Router, name: &str, bytes: &[u8]) -> StatusCode {
    let request = Request::put(format!("/api/blobs/{name}")).body(Body::from(bytes.to_vec()));
    send(app, request.unwrap()).await.0
}

async fn get(app: &Router, name: &str) -> (StatusCode, Vec<u8>) {
    let request = Request::get(format!("/api/blobs/{name}")).body(Body::empty());
    send(app, request.unwrap()).await
}

fn encrypted_image(fill: u8) -> (String, Vec<u8>) {
    let mut bytes = vec![0x01];
    bytes.extend(unhex(KEY).unwrap());
    bytes.resize(64, fill);
    (format!("{}.enc", hex(&sha256(&bytes)[..16])), bytes)
}

async fn newest_key(db: &Db, user: &str) {
    sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
        .bind(user)
        .bind(KEY)
        .execute(&db.writer)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_hash_of_a_plain_image_with_enc_reads_one_byte_and_is_absent() {
    let s = site().await;
    let png = vectors::of_ext("png");
    assert_eq!(
        put(&s.app, &png.name, &png.bytes).await,
        StatusCode::CREATED
    );
    let absent = get(&s.app, &format!("{}.enc", "c".repeat(32))).await;
    assert_eq!(absent.0, StatusCode::NOT_FOUND);
    s.media.reads.lock().unwrap().clear();

    let got = get(&s.app, &format!("{}.enc", png.name.split_at(32).0)).await;

    assert_eq!(got, absent);
    let reads = s.media.reads.lock().unwrap().clone();
    assert_eq!(reads, [Some(GetRange::Bounded(0..1))]);
}

#[tokio::test]
async fn a_plain_name_with_the_hash_of_an_encrypted_image_logs_no_error() {
    let s = site().await;
    newest_key(&s.db, OWNER).await;
    let (name, bytes) = encrypted_image(7);
    assert_eq!(put(&s.app, &name, &bytes).await, StatusCode::CREATED);
    let line = format!("{}-4x2.png", name.split_at(32).0);
    let note = json!({ "title": "Shells", "body": format!("![]({line})\n") });
    let create = Request::post("/api/notes")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(note.to_string()));
    assert_eq!(send(&s.app, create.unwrap()).await.0, StatusCode::CREATED);
    let missing = get(&s.app, &format!("{}-4x2.png", "c".repeat(32))).await;

    let errors = Arc::new(AtomicUsize::new(0));
    let got = {
        let _logged = tracing::subscriber::set_default(Errors(errors.clone()));
        get(&s.app, &line).await
    };

    assert_eq!(got, missing);
    assert_eq!(got.0, StatusCode::NOT_FOUND);
    assert_eq!(errors.load(Ordering::SeqCst), 0);
}

async fn as_session(
    app: &Router,
    who: &Browser,
    method: Method,
    name: &str,
    bytes: &[u8],
) -> (StatusCode, Option<String>, Vec<u8>) {
    let request = Request::builder()
        .method(method)
        .uri(format!("/api/blobs/{name}"))
        .header(header::COOKIE, who.cookie())
        .header(header::ORIGIN, ORIGIN)
        .body(Body::from(bytes.to_vec()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let kind = response.headers().get(header::CONTENT_TYPE);
    let kind = kind.map(|v| v.to_str().unwrap().to_owned());
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, kind, body.to_vec())
}

#[tokio::test]
async fn a_session_of_another_person_gets_an_encrypted_image() {
    let site = key_site().await;
    let (_, ada) = site.account("ada", 1).await;
    let (_, bob) = site.account("bob", 2).await;
    newest_key(&site.db, &ada.user).await;
    let (name, bytes) = encrypted_image(7);
    let (status, _, _) = as_session(&site.app, &ada, Method::PUT, &name, &bytes).await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, kind, got) = as_session(&site.app, &bob, Method::GET, &name, &[]).await;

    assert_eq!((status, got), (StatusCode::OK, bytes));
    assert_eq!(kind.as_deref(), Some("application/octet-stream"));
}

#[tokio::test]
async fn an_encrypted_upload_is_503_while_the_keys_cannot_be_caught_up() {
    let site = key_site().await;
    let (_, ada) = site.account("ada", 1).await;
    newest_key(&site.db, &ada.user).await;
    let (name, bytes) = encrypted_image(7);
    let upload = || {
        Request::put(format!("/api/blobs/{name}"))
            .header(header::COOKIE, ada.cookie())
            .header(header::ORIGIN, ORIGIN)
            .body(Body::from(bytes.clone()))
            .unwrap()
    };
    // The store has an object of Ada's log that the database doesn't, so a server that starts
    // now counts Ada as behind.
    let marker = r#"{"route":"marker","body":null}"#;
    site.store
        .plant(&format!("log/{}/1", ada.user), marker)
        .await;
    let down = site.again().await;
    down.store.down(true);

    let (status, said) = send(&down.app, upload()).await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let said: Value = serde_json::from_slice(&said).unwrap();
    assert!(said["error"].is_string(), "{said}");
    // A read of an encrypted image doesn't require a key, so it skips the catch-up.
    let read = Request::get(format!("/api/blobs/{name}"))
        .header(header::COOKIE, ada.cookie())
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&down.app, read).await.0, StatusCode::NOT_FOUND);
}
