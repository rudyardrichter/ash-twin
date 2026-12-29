pub mod api;
pub mod asks;
pub mod config;
pub mod feed;
pub mod mcp;
pub mod replication;
pub mod secrets;
pub mod sync;

use std::collections::BTreeMap;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use ashtwin_core::db::Db;
use ashtwin_core::docs::Docs;
use ashtwin_core::keys::{self, Keys};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, X_CONTENT_TYPE_OPTIONS};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, get_service};
use axum::{Json, Router};
use object_store::{ObjectStore, ObjectStoreExt};
use serde::Serialize;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};

pub const COMMIT: &str = match option_env!("ASHTWIN_COMMIT") {
    Some(commit) => commit,
    None => "unknown",
};

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub docs: Arc<Docs>,
    /// The only store of media bytes ([`config::MediaStore`]), keyed by the hash half of the blob
    /// name.
    pub media: Arc<dyn ObjectStore>,
    /// Per-upload cap ([`config::StorageConfig::media_max_bytes`]).
    pub media_max_bytes: usize,
    /// `None` serves every route to anyone who can reach the port.
    pub auth: Option<apert::axum::Auth>,
    pub litestream_metrics_addr: Option<SocketAddr>,
    pub replicated_dbs: Vec<String>,
    pub keys: Option<Arc<Keys>>,
    pub asks: Arc<asks::Asks>,
}

impl AppState {
    pub fn new(db: Db, media: Arc<dyn ObjectStore>) -> Self {
        let docs = Arc::new(Docs::new(db.clone()));
        Self {
            db,
            docs,
            media,
            media_max_bytes: ashtwin_core::blobs::DEFAULT_MAX_BLOB_BYTES,
            auth: None,
            litestream_metrics_addr: None,
            replicated_dbs: Vec::new(),
            keys: None,
            asks: Arc::default(),
        }
    }
}

fn auth_routes(auth: &apert::axum::Auth, keys: Option<&Arc<Keys>>) -> Router<AppState> {
    let Some(keys) = keys.cloned() else {
        return auth.router();
    };
    let allow = move |user: apert::UserId, id: apert::CredentialID| {
        let keys = keys.clone();
        async move {
            let credential = keys::encode::b64u(id.as_ref());
            keys.may_remove_passkey(&user.to_string(), &credential)
                .await
        }
    };
    auth.clone().may_remove_passkey(allow).router()
}

fn app_routes(db: &Db, auth: &apert::axum::Auth) -> Router<AppState> {
    let sign_in = auth.oauth_router().expect("Config::parse sets oauth");
    let tools = mcp::router(db.clone(), auth.apert().clone());
    let mcp = auth.oauth_resource(mcp::PATH, tools);
    sign_in.merge(mcp.expect("mcp::oauth() has this path"))
}

pub async fn open_keys(
    db: Db,
    store: Arc<dyn ObjectStore>,
    nonce_secret: &str,
    apert: &apert::Apert,
) -> Result<Keys, sqlx::Error> {
    let config = apert.config();
    let origins = std::iter::once(&config.public_origin).chain(&config.extra_origins);
    let site = keys::Site {
        origins: origins.cloned().collect(),
        rp_id: config.rp_id.clone(),
    };
    Keys::open(
        db,
        store,
        nonce_secret,
        site,
        Arc::new(Accounts(apert.clone())),
    )
    .await
}

/// apert's database is a separate one, so each call can fail after `Keys` has committed; `Keys`
/// makes it again at a catch-up.
struct Accounts(apert::Apert);

#[expect(
    clippy::needless_pass_by_value,
    reason = "shaped for map_err, which passes the error by value"
)]
fn account_error(error: apert::Error) -> keys::AccountError {
    keys::AccountError(error.to_string())
}

impl keys::Account for Accounts {
    fn passkeys<'a>(
        &'a self,
        user: &'a str,
    ) -> keys::BoxFuture<'a, Result<Option<Vec<keys::encode::Passkey>>, keys::AccountError>> {
        Box::pin(async move {
            let Ok(id) = user.parse::<apert::UserId>() else {
                return Ok(None);
            };
            if self
                .0
                .users()
                .get(id)
                .await
                .map_err(account_error)?
                .is_none()
            {
                return Ok(None);
            }
            let passkeys = self.0.passkeys().list(id).await.map_err(account_error)?;
            let passkey = |p: apert::PasskeyInfo| keys::encode::Passkey {
                id: keys::encode::b64u(p.id.as_ref()),
                alg: p.alg,
                key: keys::encode::b64u(p.public_key.as_ref()),
            };
            Ok(Some(passkeys.into_iter().map(passkey).collect()))
        })
    }

    fn sessions<'a>(
        &'a self,
        user: &'a str,
    ) -> keys::BoxFuture<'a, Result<Vec<String>, keys::AccountError>> {
        Box::pin(async move {
            let Ok(user) = user.parse() else {
                return Ok(Vec::new());
            };
            let sessions = self.0.sessions().list(user, None).await;
            let sessions = sessions.map_err(account_error)?;
            Ok(sessions.iter().map(|s| s.id.to_string()).collect())
        })
    }

    fn end_session<'a>(
        &'a self,
        user: &'a str,
        session: &'a str,
    ) -> keys::BoxFuture<'a, Result<(), keys::AccountError>> {
        Box::pin(async move {
            let (Ok(user), Ok(session)) = (user.parse(), session.parse()) else {
                return Ok(());
            };
            match self.0.sessions().end(user, session).await {
                Ok(()) | Err(apert::Error::NotFound) => Ok(()),
                Err(error) => Err(account_error(error)),
            }
        })
    }

    fn delete_passkey<'a>(
        &'a self,
        user: &'a str,
        credential: &'a str,
        except: Option<&'a str>,
    ) -> keys::BoxFuture<'a, Result<(), keys::AccountError>> {
        Box::pin(async move {
            let (Ok(user), Some(id)) = (user.parse(), keys::encode::unb64u(credential)) else {
                return Ok(());
            };
            let id = apert::CredentialID::from(id);
            let except = except.and_then(|session| session.parse().ok());
            match self.0.passkeys().delete(user, &id, except).await {
                Ok(()) | Err(apert::Error::NotFound) => Ok(()),
                Err(error) => Err(account_error(error)),
            }
        })
    }
}

/// Owns every note on a server without `[auth]`. Turning auth on later makes those notes
/// unreachable, since no user has this id.
pub const NO_AUTH_OWNER: &str = "local";

/// The user a note route reads and writes as: the signed-in user, or [`NO_AUTH_OWNER`].
pub struct Owner(pub String);

impl FromRequestParts<AppState> for Owner {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        Me::from_request_parts(parts, state)
            .await
            .map(|me| Self(me.id))
    }
}

pub struct Me {
    pub id: String,
    pub handle: Option<String>,
}

impl FromRequestParts<AppState> for Me {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        if state.auth.is_none() {
            return Ok(Self {
                id: NO_AUTH_OWNER.to_owned(),
                handle: None,
            });
        }
        let principal = apert::Principal::from_request_parts(parts, state)
            .await
            .map_err(IntoResponse::into_response)?;
        Ok(Self {
            id: principal.user.id.to_string(),
            handle: Some(principal.user.handle),
        })
    }
}

pub struct Session {
    pub user: String,
    /// The session's public id.
    pub id: String,
}

impl Session {
    #[must_use]
    pub fn caller(&self) -> keys::Caller<'_> {
        keys::Caller {
            user: &self.user,
            session: &self.id,
        }
    }
}

impl FromRequestParts<AppState> for Session {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        let principal = apert::Principal::from_request_parts(parts, state)
            .await
            .map_err(IntoResponse::into_response)?;
        Ok(Self {
            user: principal.user.id.to_string(),
            id: principal.session.to_string(),
        })
    }
}

/// Runs for every request of a session, after `auth.require()`.
async fn bound_session(State(keys): State<Arc<Keys>>, req: Request, next: Next) -> Response {
    let principal = req.extensions().get::<apert::Principal>();
    if let Some(apert::Principal { user, session }) = principal {
        // The text of each id as `to_string` gives it, with no allocation on this path.
        let (mut user_text, mut session_text) = ([0; 36], [0; 36]);
        let user = user.id.0.hyphenated().encode_lower(&mut user_text);
        let session = session.0.hyphenated().encode_lower(&mut session_text);
        match keys.admit(user, session).await {
            Ok(keys::Admit::Pass) => {}
            Ok(keys::Admit::Ended) => {
                return api::answer(StatusCode::UNAUTHORIZED, "unauthenticated");
            }
            Err(keys::Unavailable) => {
                return api::answer(StatusCode::SERVICE_UNAVAILABLE, KEYS_UNAVAILABLE);
            }
        }
    }
    next.run(req).await
}

pub(crate) const KEYS_UNAVAILABLE: &str = "the key store cannot be reached";

pub fn router(state: AppState) -> Router {
    let notes = Router::new()
        .route("/sync", get(feed::ws))
        .route("/sync/{note_id}", get(sync::ws))
        .nest(
            "/api",
            api::router(state.media_max_bytes, state.keys.is_some()).layer(CompressionLayer::new()),
        );
    let notes = match &state.keys {
        Some(keys) => notes.layer(middleware::from_fn_with_state(keys.clone(), bound_session)),
        None => notes,
    };
    let app = match &state.auth {
        Some(auth) => Router::new()
            .nest("/api/auth", auth_routes(auth, state.keys.as_ref()))
            .merge(notes.layer(auth.require())),
        // The web client calls this on every page; a 404 would log a console error there.
        None => notes.route("/api/auth/me", get(|| async { StatusCode::NO_CONTENT })),
    };
    let app = app.route("/healthz", get(healthz));
    let app = match &state.auth {
        // An app sends its token and no `Origin`, so its routes stay outside `identify`.
        Some(auth) => app
            .layer(auth.identify())
            .merge(app_routes(&state.db, auth)),
        None => app,
    };
    app.with_state(state)
}

pub fn router_with_web(state: AppState, web_dist: &Path) -> io::Result<Router> {
    let index = web_dist.join("index.html");
    if !index.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!(
                "web_dist {} has no index.html — not a built web app",
                web_dist.display()
            ),
        ));
    }
    let approval = match &state.auth {
        Some(auth) => auth
            .oauth_page(get_service(ServeFile::new(&index)))
            .map_err(io::Error::other)?,
        None => Router::new(),
    };
    let spa = ServeDir::new(web_dist).fallback(ServeFile::new(index));
    let spa = Router::new()
        // Without the fallback: a browser that installs an old version during a deploy would
        // store index.html in place of a chunk.
        .nest_service(
            "/_app/immutable",
            ServeDir::new(web_dist.join("_app/immutable")),
        )
        .fallback_service(spa)
        .layer(middleware::from_fn(web_headers));
    Ok(router(state).merge(approval).fallback_service(spa))
}

/// Without a `Cache-Control`, browsers apply heuristic freshness, so an old build's
/// `service-worker.js` or shell could be served from the HTTP cache for hours.
///
/// The page's policy is a `<meta>` tag in `index.html`, where browsers ignore
/// `frame-ancestors`.
async fn web_headers(req: Request, next: Next) -> Response {
    let hashed = req.uri().path().starts_with("/_app/immutable/");
    let mut res = next.run(req).await;
    let immutable = hashed && res.status() != StatusCode::NOT_FOUND;
    let headers = res.headers_mut();
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static(if immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        }),
    );
    headers.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}

/// How long a rename obligation may stay pending before /healthz reports a fault. A row this old
/// means a wedged worker, a title nothing can link to, or a huge drain.
const RENAMES_PENDING_AFTER: std::time::Duration = std::time::Duration::from_secs(60);

#[derive(Serialize)]
struct Health {
    status: &'static str,
    version: &'static str,
    commit: &'static str,
    checks: BTreeMap<&'static str, String>,
}

async fn store_answers(store: &dyn ObjectStore, name: &'static str) -> Result<String, String> {
    let probe_key = object_store::path::Path::from("healthz-probe");
    let probe = tokio::time::timeout(std::time::Duration::from_secs(1), store.head(&probe_key));
    match probe.await {
        Ok(Ok(_) | Err(object_store::Error::NotFound { .. })) => Ok("ok".into()),
        Ok(Err(error)) => {
            tracing::error!(%error, "healthz {name} store check failed");
            Err(error.to_string())
        }
        Err(_) => {
            tracing::error!("healthz {name} store check timed out");
            Err(format!("{name} store check timed out"))
        }
    }
}

/// `keys` fails on a state that only the operator can repair. `key_store` fails when a HEAD of the
/// store fails or takes more than a second.
async fn key_checks(keys: &Keys) -> [(&'static str, Result<String, String>); 2] {
    let key_store = store_answers(keys.store(), "key").await;
    let faults = match keys.faults() {
        0 => Ok("ok".into()),
        count => Err(format!("{count} people with a key store fault")),
    };
    [("key_store", key_store), ("keys", faults)]
}

/// The heartbeat monitor reads `status`, so the body has the same shape on failure.
async fn healthz(State(state): State<AppState>) -> (StatusCode, Json<Health>) {
    let database = sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&state.db.readers);
    // A quarantined update is an edit the server rejected. Nothing deletes the rows, so this check
    // fails until the operator does.
    let quarantine = state.docs.quarantined_count();
    // A pending rewrite means referrers show a title that doesn't resolve. Nothing else reports it.
    let renames = ashtwin_core::renames::pending(&state.db, RENAMES_PENDING_AFTER);
    // An unreachable media store is otherwise silent.
    let media = store_answers(state.media.as_ref(), "media");
    let key_checks = async {
        match &state.keys {
            Some(keys) => Some(key_checks(keys).await),
            None => None,
        }
    };
    let (database, quarantine, renames, media, key_checks) =
        tokio::join!(database, quarantine, renames, media, key_checks);

    let mut checks = BTreeMap::new();
    let mut healthy = true;
    let mut record = |name: &'static str, result: Result<String, String>| {
        healthy &= result.is_ok();
        checks.insert(name, result.unwrap_or_else(|error| error));
    };
    record(
        "database",
        database.map(|_| "ok".into()).map_err(|error| {
            tracing::error!(%error, "healthz database check failed");
            error.to_string()
        }),
    );
    record(
        "quarantine",
        match quarantine {
            Ok(0) => Ok("ok".into()),
            Ok(count) => Err(format!("{count} quarantined updates")),
            Err(error) => {
                tracing::error!(%error, "healthz quarantine check failed");
                Err(error.to_string())
            }
        },
    );
    record(
        "renames_pending",
        match renames {
            Ok(0) => Ok("ok".into()),
            Ok(count) => Err(format!("rename rewrites pending: {count}")),
            Err(error) => {
                tracing::error!(%error, "healthz rename journal check failed");
                Err(error.to_string())
            }
        },
    );
    record("media", media);
    for (name, result) in key_checks.into_iter().flatten() {
        record(name, result);
    }
    // Losing the server would lose the writes litestream hasn't shipped.
    if let Some(addr) = state.litestream_metrics_addr {
        record(
            "replication",
            replication::check(addr, &state.replicated_dbs)
                .await
                .map_err(|error| {
                    tracing::error!(%error, "healthz replication check failed");
                    error
                }),
        );
    }
    let (code, status) = if healthy {
        (StatusCode::OK, "ok")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "fail")
    };
    (
        code,
        Json(Health {
            status,
            version: env!("CARGO_PKG_VERSION"),
            commit: COMMIT,
            checks,
        }),
    )
}
