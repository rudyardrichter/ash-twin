//! The JSON shapes here are the contract with the web client's `$lib/api/` wrappers.
//!
//! Every error must be JSON `{"error": "..."}`, so a handler takes its body or query as `Result<_,
//! Rejection>`; a bare extractor's rejection skips the handler and responds in plain text. The
//! `Path` extractors aren't wrapped, so a path that fails to decode gets axum's plain-text 400.

use std::collections::{BTreeSet, HashMap};
use std::time::Instant;

use ashtwin_core::access::{self, Action, Role};
use ashtwin_core::blobs::{self, BlobsError};
use ashtwin_core::docs::{self, DocsError};
use ashtwin_core::encrypted::{self, After, LogError, Pulled};
use ashtwin_core::ids::NoteId;
use ashtwin_core::keys::{self, encode::AddKind};
use ashtwin_core::notes::{
    self, Backlinks, Deleted, Meta, Neighbor, NewNote, Note, NotesError, SearchHit, TIMESTAMP_LEN,
    TitleMatch, UpdateNote,
};
use ashtwin_core::prefs::{self, Hue, Pins, UserPrefs};
use ashtwin_core::reports::{self, NewReport};
use ashtwin_core::seq::{MirrorSeq, UpdateSeq};
use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, JsonRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, any, delete, get, post, put};
use axum::{Json, Router};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use object_store::{ObjectStoreExt, PutPayload};
use serde::{Deserialize, Serialize};

use crate::asks::{self, Step};
use crate::{AppState, COMMIT, Me, Owner, Session};

/// The fallback must catch every unmatched `/api/*` path, or the SPA fallback in
/// [`crate::router_with_web`] would serve index.html for it.
///
/// Every key route returns 401 for a session that `bound_session` ends, 404 when encryption isn't
/// offered, and 503 when the store or a database fails (`keys::Unavailable`). Key routes can also
/// return 413 for a body over the route's limit, 422 when the body's nonce fails, and, from a route
/// that writes the log, 409 when another request took the log number.
pub(crate) fn router(media_max_bytes: usize, keys: bool) -> Router<AppState> {
    let limited = |route: MethodRouter<AppState>| route.layer(DefaultBodyLimit::max(KEYS_PUT_MAX));
    let ask = |route: MethodRouter<AppState>| route.layer(DefaultBodyLimit::max(ASK_MAX));
    let key_routes = if keys {
        Router::new()
            .route("/keys", get(read_keys).post(first_version))
            .route("/keys/list", post(next_version))
            .route("/keys/user", post(next_user_key))
            .route("/keys/session", post(bind_session))
            .route("/keys/signout", post(sign_out))
            .route("/keys/anchors/{recipient}", limited(put(put_anchor)))
            .route("/keys/wraps/{key}/{recipient}", limited(put(put_wrap)))
            .route("/keys/links/{newer}/{older}", limited(put(put_link)))
            .route("/keys/asks", ask(get(read_asks).post(post_ask)))
            .route("/keys/asks/{id}", delete(end_ask))
            .route("/keys/asks/{id}/{step}", ask(put(put_ask_step)))
    } else {
        Router::new()
            .route("/keys", any(not_offered))
            .route("/keys/{*rest}", any(not_offered))
    };
    Router::new()
        .merge(key_routes)
        .route(
            "/notes",
            get(list_notes)
                .post(create_note)
                .layer(DefaultBodyLimit::max(NOTE_BODY_MAX)),
        )
        .route(
            "/notes/{id}",
            get(get_note)
                .put(update_note)
                .delete(delete_note)
                .layer(DefaultBodyLimit::max(NOTE_BODY_MAX)),
        )
        // No note has the id `discover`, so each other method returns the 404 of a missing note.
        .route(
            "/notes/discover",
            post(discover_by_title).fallback(not_found),
        )
        .route("/notes/{id}/state", get(note_state))
        .route("/notes/{id}/history", get(note_history))
        .route(
            "/notes/{id}/encrypted",
            get(pull_log)
                .post(push_log)
                .layer(DefaultBodyLimit::max(LOG_BODY_MAX)),
        )
        .route("/notes/{id}/backlinks", get(backlinks))
        .route("/notes/{id}/meta", get(note_meta))
        .route("/notes/{id}/discover", post(discover))
        .route("/notes/{id}/readers", get(get_readers).put(put_readers))
        .route("/states", post(states))
        .route("/neighbors", get(neighbors))
        .route("/people", get(people))
        .route("/titles", get(titles))
        .route("/search", get(search))
        .route("/me/prefs", get(get_prefs).put(put_prefs))
        .route("/me/onboard", post(onboard))
        .route(
            "/reports",
            post(report_problem).layer(DefaultBodyLimit::max(REPORT_MAX)),
        )
        .route(
            "/blobs/{name}",
            // The handler enforces the cap, which an encrypted blob may exceed by
            // `blobs::ENCRYPTED_OVERHEAD`.
            get(get_blob)
                .put(put_blob)
                .layer(DefaultBodyLimit::max(media_max_bytes + 65_536)),
        )
        .fallback(not_found)
}

/// Must stay explicit; a router composed elsewhere can drop axum's default of the same size.
const NOTE_BODY_MAX: usize = 2 * 1024 * 1024;

/// Above the 16 MiB that a blob of `encrypted::BLOB_MAX` and a head of `encrypted::HEAD_MAX` take
/// in base64, or axum rejects a push that the log would store.
const LOG_BODY_MAX: usize = 24 * 1024 * 1024;

struct ApiError {
    status: StatusCode,
    message: String,
    more: Option<(&'static str, serde_json::Value)>,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            more: None,
        }
    }

    fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not found")
    }

    /// For a caller who may read the note but not do this to it.
    fn forbidden() -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden")
    }

    fn unprocessable(message: &str) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, message)
    }

    fn bad_request(message: &str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = serde_json::Map::new();
        body.insert("error".to_owned(), self.message.into());
        body.extend(self.more.map(|(name, value)| (name.to_owned(), value)));
        (self.status, Json(body)).into_response()
    }
}

impl From<NotesError> for ApiError {
    fn from(err: NotesError) -> Self {
        match err {
            NotesError::DuplicateTitle { .. } => Self::new(StatusCode::CONFLICT, err.to_string()),
            err => {
                tracing::error!(%err, "notes store failure");
                Self::internal()
            }
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        NotesError::from(err).into()
    }
}

impl From<DocsError> for ApiError {
    fn from(err: DocsError) -> Self {
        match err {
            DocsError::NoSuchDoc { .. } => Self::not_found(),
            DocsError::Forbidden { .. } => Self::forbidden(),
            DocsError::Notes(err) => err.into(),
            // The note was deleted mid-write.
            DocsError::Rejected { .. } => {
                tracing::error!(%err, "doc engine rejected a REST mutation");
                Self::new(StatusCode::CONFLICT, err.to_string())
            }
            DocsError::Diverged { .. } => {
                tracing::error!(%err, "doc engine failure");
                Self::internal()
            }
            // The web client treats a 423 as a switch between plaintext and encrypted, so no other
            // refusal may return it.
            DocsError::Encrypted { .. } => Self::new(StatusCode::LOCKED, "the note is encrypted"),
            DocsError::Db(err) => {
                tracing::error!(%err, "doc engine failure");
                Self::internal()
            }
        }
    }
}

impl From<LogError> for ApiError {
    fn from(err: LogError) -> Self {
        let message = err.to_string();
        let (status, more) = match err {
            LogError::Db(err) => return err.into(),
            LogError::NoSuchNote => return Self::not_found(),
            LogError::Deleted => (StatusCode::GONE, None),
            LogError::NotEncrypted => (StatusCode::LOCKED, None),
            LogError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, None),
            LogError::NotAValue => (StatusCode::UNPROCESSABLE_ENTITY, None),
            LogError::Key(newest) => (StatusCode::CONFLICT, Some(("key", newest.into()))),
            LogError::Seq(last) => (StatusCode::CONFLICT, Some(("seq", last.0.into()))),
        };
        Self {
            more,
            ..Self::new(status, message)
        }
    }
}

impl From<BlobsError> for ApiError {
    fn from(err: BlobsError) -> Self {
        match err {
            BlobsError::TooLarge { .. } => {
                Self::new(StatusCode::PAYLOAD_TOO_LARGE, err.to_string())
            }
            BlobsError::BadName | BlobsError::HashMismatch | BlobsError::FormatMismatch { .. } => {
                Self::unprocessable(&err.to_string())
            }
        }
    }
}

impl From<JsonRejection> for ApiError {
    fn from(rejection: JsonRejection) -> Self {
        Self::new(rejection.status(), rejection.body_text())
    }
}

impl From<BytesRejection> for ApiError {
    fn from(rejection: BytesRejection) -> Self {
        Self::new(rejection.status(), rejection.body_text())
    }
}

impl From<QueryRejection> for ApiError {
    fn from(rejection: QueryRejection) -> Self {
        Self::new(rejection.status(), rejection.body_text())
    }
}

async fn not_found() -> ApiError {
    ApiError::not_found()
}

/// The doc path doesn't check titles. When a bad title set there renames a note, the rename worker
/// leaves the rename pending, and /healthz reports it.
fn require_title(title: &str) -> Result<(), ApiError> {
    if title.trim().is_empty() {
        return Err(ApiError::unprocessable("title must not be empty"));
    }
    if title.contains(['[', ']', '|', '\n']) {
        return Err(ApiError::unprocessable(
            "title must not contain '[', ']', '|' or a newline: [[Title]] links could not reach it",
        ));
    }
    Ok(())
}

#[derive(Serialize)]
struct NotesList {
    notes: Vec<Note>,
    /// What the client sends back as `?since=`. A paged cold start must resume from page one's
    /// cursor.
    cursor: MirrorSeq,
    total: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tombstones: Option<Vec<String>>,
}

impl NotesList {
    /// The client loops until `next` is absent.
    fn paged(listing: notes::Listing, limit: Option<u32>) -> Self {
        let next = limit
            .filter(|limit| listing.notes.len() == *limit as usize)
            .and_then(|_| listing.notes.last())
            .map(|last| format!("{}|{}", last.updated_at, last.id));
        Self {
            notes: listing.notes,
            cursor: listing.cursor,
            total: listing.total,
            next,
            tombstones: None,
        }
    }

    fn delta(listing: notes::Listing, tombstones: Vec<String>) -> Self {
        Self {
            notes: listing.notes,
            cursor: listing.cursor,
            total: listing.total,
            next: None,
            tombstones: Some(tombstones),
        }
    }
}

#[derive(Deserialize)]
struct ListParams {
    #[serde(default, deserialize_with = "empty_as_none")]
    limit: Option<u32>,
    #[serde(default, deserialize_with = "empty_as_none")]
    since: Option<u64>,
    #[serde(default, deserialize_with = "empty_as_none")]
    after: Option<String>,
}

fn empty_as_none<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    let raw: Option<String> = Option::deserialize(deserializer)?;
    match raw.as_deref() {
        None | Some("") => Ok(None),
        Some(s) => s.parse().map(Some).map_err(serde::de::Error::custom),
    }
}

/// A token that doesn't match any row gives a valid, possibly empty, page.
///
/// [`NoteId::parse`] makes the id half lowercase-only. The page predicate compares under BINARY
/// collation, where an uppercase ULID sorts below every stored id, so the predicate would exclude
/// the rows that share the boundary millisecond.
pub(crate) fn parse_after(token: &str) -> Option<(&str, &str)> {
    let (updated_at, id) = token.split_once('|')?;
    (updated_at.len() == TIMESTAMP_LEN && NoteId::parse(id).is_some()).then_some((updated_at, id))
}

/// Without `limit`, the listing must be the whole corpus; the web client sends none.
async fn list_notes(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    params: Result<Query<ListParams>, QueryRejection>,
) -> Result<Response, ApiError> {
    let Query(params) = params?;
    if params.limit == Some(0) {
        // LIMIT 0 would return what looks like an empty account, and the service worker would cache
        // it as the offline copy.
        return Err(ApiError::unprocessable("limit must be positive"));
    }
    if let Some(since) = params.since {
        if params.limit.is_some() || params.after.is_some() {
            return Err(ApiError::unprocessable(
                "since does not combine with limit or after",
            ));
        }
        let since = i64::try_from(since)
            .map(MirrorSeq)
            .map_err(|_| ApiError::unprocessable("since is out of range"))?;
        // A `since` above the server's cursor returns 200 with empty arrays and the lower
        // cursor. That body is how a client detects a restored or rolled-back server, so it must
        // not be a 4xx.
        let (listing, tombstones) = notes::delta(&state.db, &viewer, since).await?;
        return Ok(Json(NotesList::delta(listing, tombstones)).into_response());
    }
    let bare = params.after.is_none() && params.limit.is_none();
    let started = Instant::now();
    let listing = match (params.after.as_deref(), params.limit) {
        (Some(after), Some(limit)) => {
            let after = parse_after(after)
                .ok_or_else(|| ApiError::unprocessable("malformed after token"))?;
            notes::page(&state.db, &viewer, limit, after).await?
        }
        (Some(_), None) => return Err(ApiError::unprocessable("after requires limit")),
        (None, limit) => notes::listing(&state.db, &viewer, limit).await?,
    };
    let duration_s = started.elapsed().as_secs_f64();
    let list = NotesList::paged(listing, params.limit);
    if !bare {
        return Ok(Json(list).into_response());
    }
    let rows = list.notes.len();
    let body = json_bytes(&list)?;
    tracing::info!(
        route = "GET /api/notes",
        viewer,
        duration_s,
        rows,
        bytes = body.len(),
        "full listing served"
    );
    Ok(json_response(body))
}

fn json_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(value).map_err(|error| {
        tracing::error!(%error, "response serialization failed");
        ApiError::internal()
    })
}

fn json_response(body: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateNoteBody {
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    private: bool,
}

/// For clients that have no doc; a client with one mints its own id and creates over `WS
/// /sync/{id}?create=1`.
///
/// A title-only create of a taken title returns 200 with the note that has it; with text or tags,
/// it returns 409. A private create looks for the title only among the caller's private notes.
async fn create_note(
    State(state): State<AppState>,
    Owner(owner): Owner,
    body: Result<Json<CreateNoteBody>, JsonRejection>,
) -> Result<(StatusCode, Json<Note>), ApiError> {
    let Json(body) = body?;
    require_title(&body.title)?;
    let title_only = body.body.trim().is_empty() && body.tags.is_empty();
    let title = body.title.clone();
    let new = NewNote {
        owner: owner.clone(),
        title: body.title,
        body: body.body,
        tags: body.tags,
    };
    let created = state.docs.create_note_as(new, body.private).await;
    let err = match created {
        Ok(note) => return Ok((StatusCode::CREATED, Json(note))),
        Err(err) => err,
    };
    let held = title_only && matches!(err, DocsError::Notes(NotesError::DuplicateTitle { .. }));
    if !held {
        return Err(err.into());
    }
    notes::discover_title(&state.db, &owner, &title, body.private)
        .await?
        .map(|note| (StatusCode::OK, Json(note)))
        .ok_or_else(|| err.into())
}

/// The owner gets a 410 when a socket can't create the id again. Anyone else gets the 404 of an id
/// that no note has.
async fn get_note(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
) -> Result<Json<Note>, ApiError> {
    if let Some(note) = notes::get(&state.db, &viewer, &id).await? {
        return Ok(Json(note));
    }
    if notes::deleted_with_content(&state.db, &viewer, &id).await? {
        return Err(ApiError::new(StatusCode::GONE, "the note was deleted"));
    }
    Err(ApiError::not_found())
}

#[derive(Deserialize)]
struct StateParams {
    seq: Option<i64>,
}

/// The doc as of `?seq=` (the `seq` of a note row), or the current doc without one, as one Yjs v1
/// update. Opens the doc first, so a note with no log yet is seeded from the row the client was
/// shown, at seq 0.
///
/// The doc at a past seq can contain text deleted before someone other than the owner was let in,
/// so for them a seq from before their access is a 409.
async fn note_state(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
    params: Result<Query<StateParams>, QueryRejection>,
) -> Result<Response, ApiError> {
    let Query(params) = params?;
    let rights = access::rights(&state.db, &viewer, &id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    state.docs.open_seeded(&id).await?;
    let seq = UpdateSeq(params.seq.unwrap_or(i64::MAX));
    if rights.role != Role::Owner
        && access::first_seq(&state.db.readers, &viewer, &id)
            .await?
            .is_none_or(|first| seq < first)
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "that version is from before your access",
        ));
    }
    let update = state.docs.state_at(&id, seq).await?;
    let headers = [
        (header::CONTENT_TYPE, "application/octet-stream"),
        (header::CACHE_CONTROL, "no-store"),
    ];
    Ok((headers, update).into_response())
}

/// A non-owner's base doesn't contain text deleted before their access began.
async fn note_history(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let rights = access::rights(&state.db, &viewer, &id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    state.docs.open_seeded(&id).await?;
    let (base, after) = if rights.role == Role::Owner {
        (Vec::new(), UpdateSeq::NONE)
    } else {
        let first = access::first_seq(&state.db.readers, &viewer, &id)
            .await?
            .ok_or_else(ApiError::not_found)?;
        (state.docs.state_at(&id, first).await?, first)
    };
    let sittings = state.docs.history(&id, after).await?;
    let headers = [
        (header::CONTENT_TYPE, "application/octet-stream"),
        (header::CACHE_CONTROL, "no-store"),
    ];
    Ok((headers, docs::encode_history(&base, &sittings)).into_response())
}

const STATES_MAX: usize = 64;
const STATES_BUDGET: usize = 2 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatesBody {
    notes: Vec<StatesItem>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatesItem {
    id: String,
    /// The last log seq the client has.
    after: Option<i64>,
}

#[derive(Serialize)]
struct StatesAnswer {
    states: Vec<StateItem>,
    gone: Vec<String>,
    rest: Vec<String>,
}

#[derive(Serialize)]
struct StateItem {
    id: String,
    seq: UpdateSeq,
    updates: Vec<String>,
}

/// What the caller's stored copy of each note lacks, for notes the client hasn't opened.
async fn states(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    body: Result<Json<StatesBody>, JsonRejection>,
) -> Result<Json<StatesAnswer>, ApiError> {
    let Json(body) = body?;
    if body.notes.len() > STATES_MAX {
        return Err(ApiError::bad_request("at most 64 notes per request"));
    }
    let mut seen = BTreeSet::new();
    let mut notes = Vec::with_capacity(body.notes.len());
    for item in body.notes {
        if item.after.is_some_and(|after| after < 0) {
            return Err(ApiError::bad_request("after must not be negative"));
        }
        if !seen.insert(item.id.clone()) {
            return Err(ApiError::bad_request("a note id is repeated"));
        }
        notes.push((item.id, item.after.map_or(UpdateSeq::NONE, UpdateSeq)));
    }
    let answer = state.docs.states(&viewer, &notes, STATES_BUDGET).await?;
    let states = (answer.states.into_iter())
        .map(|note| StateItem {
            id: note.id,
            seq: note.seq,
            updates: note
                .updates
                .iter()
                .map(|u| BASE64_STANDARD.encode(u))
                .collect(),
        })
        .collect();
    Ok(Json(StatesAnswer {
        states,
        gone: answer.gone,
        rest: answer.rest,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateNoteBody {
    title: Option<String>,
    body: Option<String>,
    tags: Option<Vec<String>>,
}

/// For clients without the doc. The changes are one transaction on the live doc, never column
/// writes, so they merge with connected editors' edits and broadcast to them.
async fn update_note(
    State(state): State<AppState>,
    Owner(user): Owner,
    Path(id): Path<String>,
    body: Result<Json<UpdateNoteBody>, JsonRejection>,
) -> Result<Json<Note>, ApiError> {
    let Json(body) = body?;
    if let Some(title) = &body.title {
        require_title(title)?;
    }
    // Read before the doc opens, so a stranger's request never loads it.
    if access::rights(&state.db, &user, &id).await?.is_none() {
        return Err(ApiError::not_found());
    }
    let changes = UpdateNote {
        title: body.title,
        body: body.body,
        tags: body.tags,
    };
    state.docs.update_note(&id, &user, &changes).await?;
    notes::get(&state.db, &user, &id)
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

#[derive(Deserialize)]
struct DeleteParams {
    #[serde(default)]
    if_empty: bool,
    if_seq: Option<i64>,
}

/// `?if_empty=true` checks emptiness on the live doc, not the stored row. `?if_seq=` deletes an
/// encrypted note only while that is its last `seq`, and its 409 has the last `seq` as `seq`. A
/// plaintext note gets a 409 without it.
async fn delete_note(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
    params: Result<Query<DeleteParams>, QueryRejection>,
) -> Result<StatusCode, ApiError> {
    let Query(params) = params?;
    if params.if_empty && params.if_seq.is_some() {
        return Err(ApiError::unprocessable(
            "if_seq does not combine with if_empty",
        ));
    }
    let rights = access::rights(&state.db, &owner, &id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if !rights.can(Action::Delete) {
        return Err(ApiError::forbidden());
    }
    if params.if_empty {
        if !state.docs.delete_if_empty(&id, &owner).await? {
            return Err(ApiError::new(StatusCode::CONFLICT, "note has content"));
        }
        return Ok(StatusCode::NO_CONTENT);
    }
    let at = params.if_seq.map(UpdateSeq);
    match notes::delete_at(&state.db, &owner, &id, at).await? {
        Deleted::Done => Ok(StatusCode::NO_CONTENT),
        Deleted::NoSuchNote => Err(ApiError::not_found()),
        Deleted::NotAt(None) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the note is not encrypted",
        )),
        Deleted::NotAt(Some(last)) => Err(ApiError {
            more: Some(("seq", last.0.into())),
            ..ApiError::new(StatusCode::CONFLICT, "the note has another last seq")
        }),
    }
}

/// The notes that link to this one and that the caller can read, newest-touched first, and of the
/// rest the titled public ones, as stubs.
async fn backlinks(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
) -> Result<Json<Backlinks>, ApiError> {
    if !notes::exists(&state.db, &viewer, &id).await? {
        return Err(ApiError::not_found());
    }
    Ok(Json(notes::backlinks(&state.db, &viewer, &id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DiscoverBody {
    from: String,
}

async fn discover(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
    body: Result<Json<DiscoverBody>, JsonRejection>,
) -> Result<Json<Note>, ApiError> {
    let Json(body) = body?;
    notes::discover(&state.db, &viewer, &id, &body.from)
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TitleBody {
    title: String,
}

/// The public note that has the title, with the grant that a title-only create of a taken title
/// makes. It creates nothing.
async fn discover_by_title(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    body: Result<Json<TitleBody>, JsonRejection>,
) -> Result<Json<Note>, ApiError> {
    let Json(body) = body?;
    notes::discover_title(&state.db, &viewer, &body.title, false)
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

/// `bound_session` only catches up the person of a bound session, and these routes also serve an
/// unbound session.
async fn caught_up(state: &AppState, user: &str) -> Result<(), ApiError> {
    let Some(keys) = &state.keys else {
        return Ok(());
    };
    let caught_up = keys.catch_up(user).await;
    caught_up.map_err(|down| keys::Refusal::from(down).into())
}

#[derive(Deserialize)]
struct LogParams {
    after: Option<String>,
    tag: Option<String>,
}

/// The entries of an encrypted note's log after the caller's cursor, as `{seq, entries: [{seq, tag,
/// through, blob}]}` with the note's last `seq`. `{reset: true}` when the log isn't the one that
/// the cursor is from.
async fn pull_log(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
    params: Result<Query<LogParams>, QueryRejection>,
) -> Result<Response, ApiError> {
    let Query(params) = params?;
    let after = After::parse(params.after.as_deref(), params.tag.as_deref()).ok_or_else(|| {
        ApiError::unprocessable("after is -1 with no tag, or a seq with its tag of 8 bytes")
    })?;
    caught_up(&state, &owner).await?;
    Ok(
        match encrypted::pull(&state.db, &owner, &id, after).await? {
            Pulled::Reset => Json(serde_json::json!({ "reset": true })).into_response(),
            Pulled::Tail(tail) => Json(tail).into_response(),
        },
    )
}

async fn push_log(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
    body: Result<Json<encrypted::Push>, JsonRejection>,
) -> Result<Json<encrypted::Stored>, ApiError> {
    let Json(push) = body?;
    caught_up(&state, &owner).await?;
    Ok(Json(encrypted::push(&state.db, &owner, &id, &push).await?))
}

async fn note_meta(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(id): Path<String>,
) -> Result<Json<Meta>, ApiError> {
    if access::rights(&state.db, &viewer, &id).await?.is_none() {
        return Err(ApiError::not_found());
    }
    Ok(Json(notes::meta(&state.db, &viewer, &id).await?))
}

#[derive(Serialize)]
struct Person {
    id: String,
    handle: String,
    /// `None` before onboarding.
    hue: Option<Hue>,
}

impl From<apert::Error> for ApiError {
    fn from(err: apert::Error) -> Self {
        tracing::error!(%err, "auth store failure");
        Self::internal()
    }
}

async fn users(state: &AppState) -> Result<Vec<(String, String)>, ApiError> {
    let Some(auth) = &state.auth else {
        return Ok(Vec::new());
    };
    let users = auth.apert().users().list().await?;
    Ok((users.into_iter())
        .map(|user| (user.id.to_string(), user.handle))
        .collect())
}

async fn people_of(state: &AppState, ids: &BTreeSet<String>) -> Result<Vec<Person>, ApiError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut known = users(state).await?;
    known.retain(|(id, _)| ids.contains(id));
    if known.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = known.iter().map(|(id, _)| id.clone()).collect();
    let hues = prefs::hues(&state.db, &ids).await?;
    Ok(named(known, &hues))
}

fn named(known: Vec<(String, String)>, hues: &HashMap<String, Hue>) -> Vec<Person> {
    (known.into_iter())
        .map(|(id, handle)| Person {
            hue: hues.get(&id).copied(),
            id,
            handle,
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadersBody {
    state: notes::State,
    /// The whole list of the people the owner chooses, by handle. Absent, the list stays.
    people: Option<Vec<String>>,
}

#[derive(Serialize)]
struct ReadersAnswer {
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<Note>,
    state: notes::State,
    people: Vec<Person>,
}

async fn may_set_readers(state: &AppState, user: &str, id: &str) -> Result<(), ApiError> {
    let rights = access::rights(&state.db, user, id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if rights.can(Action::SetReaders) {
        Ok(())
    } else {
        Err(ApiError::forbidden())
    }
}

fn chosen(
    users: &[(String, String)],
    owner: &str,
    handles: &[String],
) -> Result<Vec<String>, ApiError> {
    (handles.iter())
        .map(
            |handle| match users.iter().find(|(_, known)| known == handle) {
                Some((id, _)) if id != owner => Ok(id.clone()),
                Some(_) => Err(format!("\"{handle}\" is the note's owner")),
                None => Err(format!("no user has the handle \"{handle}\"")),
            },
        )
        .collect::<Result<_, _>>()
        .map_err(|message| ApiError::unprocessable(&message))
}

async fn get_readers(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
) -> Result<Json<ReadersAnswer>, ApiError> {
    may_set_readers(&state, &owner, &id).await?;
    let (readable, people) = notes::readers(&state.db, &owner, &id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(ReadersAnswer {
        note: None,
        state: readable,
        people: people_of(&state, &people.into_iter().collect()).await?,
    }))
}

/// A change that removes anyone's access closes every socket on the note.
async fn put_readers(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
    body: Result<Json<ReadersBody>, JsonRejection>,
) -> Result<Json<ReadersAnswer>, ApiError> {
    let Json(body) = body?;
    may_set_readers(&state, &owner, &id).await?;
    if body.people.is_some() && body.state != notes::State::Shared {
        return Err(ApiError::unprocessable(
            "people comes only with the state \"shared\"",
        ));
    }
    // Read the handles before the change; once it's in, no failed read fails the request.
    let mut known = users(&state).await?;
    let people = match &body.people {
        Some(handles) => Some(chosen(&known, &owner, handles)?),
        None => None,
    };
    let readers = state
        .docs
        .set_readers(&id, &owner, body.state, people)
        .await?
        .ok_or_else(ApiError::not_found)?;
    known.retain(|(id, _)| readers.people.contains(id));
    let hues = prefs::hues(&state.db, &readers.people).await;
    let hues = hues.unwrap_or_else(|error| {
        tracing::error!(%error, "reading the hues of a note's people failed");
        HashMap::new()
    });
    Ok(Json(ReadersAnswer {
        note: Some(readers.note),
        state: readers.state,
        people: named(known, &hues),
    }))
}

/// Repeated keys are how these routes take a list, which a struct of fields can't deserialize.
fn values(params: Vec<(String, String)>, key: &str) -> Vec<String> {
    params
        .into_iter()
        .filter(|(k, _)| k == key)
        .map(|(_, v)| v)
        .collect()
}

#[derive(Serialize)]
struct NeighborsBody {
    me: String,
    stubs: Vec<Neighbor>,
    people: Vec<Person>,
}

async fn neighbors(
    State(state): State<AppState>,
    Owner(viewer): Owner,
) -> Result<Response, ApiError> {
    let started = Instant::now();
    let found = notes::neighbors(&state.db, &viewer).await?;
    let people = people_of(&state, &found.owners).await?;
    let duration_s = started.elapsed().as_secs_f64();
    let rows = found.stubs.len();
    let body = json_bytes(&NeighborsBody {
        me: viewer.clone(),
        stubs: found.stubs,
        people,
    })?;
    tracing::info!(
        route = "GET /api/neighbors",
        viewer,
        duration_s,
        rows,
        bytes = body.len(),
        "neighbors served"
    );
    Ok(json_response(body))
}

const MAX_PEOPLE: usize = 100;

#[derive(Serialize)]
struct PeopleBody {
    people: Vec<Person>,
}

async fn people(
    State(state): State<AppState>,
    _: Owner,
    params: Result<Query<Vec<(String, String)>>, QueryRejection>,
) -> Result<Json<PeopleBody>, ApiError> {
    let Query(params) = params?;
    let ids = values(params, "id");
    if ids.len() > MAX_PEOPLE {
        return Err(ApiError::unprocessable("at most 100 ids"));
    }
    let people = people_of(&state, &ids.into_iter().collect()).await?;
    Ok(Json(PeopleBody { people }))
}

const MAX_TITLES: usize = 50;

#[derive(Serialize)]
struct TitlesBody {
    titles: Vec<TitleMatch>,
    people: Vec<Person>,
}

async fn titles(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    params: Result<Query<Vec<(String, String)>>, QueryRejection>,
) -> Result<Json<TitlesBody>, ApiError> {
    let Query(params) = params?;
    let asked = values(params, "t");
    if asked.len() > MAX_TITLES {
        return Err(ApiError::unprocessable("at most 50 titles"));
    }
    let titles = if asked.is_empty() {
        Vec::new()
    } else {
        notes::titles(&state.db, &viewer, &asked).await?
    };
    Ok(Json(titles_body(&state, titles).await?))
}

async fn titles_body(state: &AppState, titles: Vec<TitleMatch>) -> Result<TitlesBody, ApiError> {
    let owners = titles.iter().map(|t| t.owner.clone()).collect();
    let people = people_of(state, &owners).await?;
    Ok(TitlesBody { titles, people })
}

/// The `/api/titles` response, as JSON, for notes an edit just granted its writer. None when a read
/// failed, which the error's conversion has logged.
pub(crate) async fn granted_titles(state: &AppState, granted: &[String]) -> Option<Vec<u8>> {
    let body = async { titles_body(state, notes::titles_by_id(&state.db, granted).await?).await };
    let body = body.await.ok()?;
    Some(serde_json::to_vec(&body).expect("TitlesBody serializes"))
}

#[derive(Deserialize)]
struct SearchParams {
    #[serde(default)]
    q: String,
}

#[derive(Serialize)]
struct SearchResults {
    results: Vec<SearchHit>,
}

async fn search(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    params: Result<Query<SearchParams>, QueryRejection>,
) -> Result<Json<SearchResults>, ApiError> {
    let Query(params) = params?;
    // The `/` query pane searches on every keystroke, so a blank query must not be an error.
    if params.q.trim().is_empty() {
        return Ok(Json(SearchResults {
            results: Vec::new(),
        }));
    }
    let results = notes::search(&state.db, &viewer, &params.q).await?;
    Ok(Json(SearchResults { results }))
}

#[derive(Serialize)]
struct BlobStored {
    name: String,
}

fn object_path(hash: &str) -> object_store::path::Path {
    object_store::path::Path::from(hash)
}

impl From<object_store::Error> for ApiError {
    fn from(err: object_store::Error) -> Self {
        tracing::error!(%err, "media store failure");
        Self::internal()
    }
}

/// The request's `Content-Type` is ignored; the bytes' magic signature determines what they are.
///
/// The name is a hash of the body, so a replayed `PUT` is a no-op. Two clients racing the same
/// bytes may both get 201, so nothing may depend on 201 versus 200.
///
/// The key check is before the bucket write, so an upload in progress when the person gets a newer
/// key can still be stored.
async fn put_blob(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(name): Path<String>,
    body: Result<Bytes, BytesRejection>,
) -> Result<(StatusCode, Json<BlobStored>), ApiError> {
    let bytes = body?;
    let hash = if blobs::encrypted_hash(&name).is_some() {
        let hash = blobs::verify_encrypted(&name, &bytes, state.media_max_bytes)?.to_owned();
        caught_up(&state, &owner).await?;
        let mut conn = state.db.readers.acquire().await?;
        encrypted::check_key(&mut conn, &owner, &[&bytes]).await?;
        hash
    } else {
        blobs::verify(&name, &bytes, state.media_max_bytes)?.hash
    };
    let path = object_path(&hash);
    let status = match state.media.head(&path).await {
        Ok(_) => StatusCode::OK,
        Err(object_store::Error::NotFound { .. }) => {
            state
                .media
                .put(&path, PutPayload::from_bytes(bytes))
                .await?;
            StatusCode::CREATED
        }
        Err(err) => return Err(err.into()),
    };
    Ok((status, Json(BlobStored { name })))
}

/// `private` so no shared cache serves the bytes to a caller that `shows_blob` denies.
fn blob_headers(mime: &str) -> [(header::HeaderName, String); 3] {
    [
        (header::CONTENT_TYPE, mime.to_owned()),
        (
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable".to_owned(),
        ),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
    ]
}

/// The mime is sniffed from the bytes, never taken from the requested extension, or a hand-edited
/// `.gif` name over PNG bytes would pin the wrong type under `nosniff` in an immutable cache.
///
/// A caller who can't read any note whose body contains the hash gets the 404 of a missing blob, so
/// they can't tell a denied blob from an absent one.
async fn get_blob(
    State(state): State<AppState>,
    Owner(viewer): Owner,
    Path(name): Path<String>,
) -> Result<Response, ApiError> {
    if let Some(hash) = blobs::encrypted_hash(&name) {
        return encrypted_blob(&state, hash).await;
    }
    let parsed = blobs::BlobName::parse(&name).ok_or(BlobsError::BadName)?;
    if !notes::shows_blob(&state.db, &viewer, &parsed.hash).await? {
        return Err(ApiError::not_found());
    }
    let bytes = match state.media.get(&object_path(&parsed.hash)).await {
        Ok(result) => result.bytes().await?,
        Err(object_store::Error::NotFound { .. }) => return Err(ApiError::not_found()),
        Err(err) => return Err(err.into()),
    };
    // An encrypted image isn't a known format, and a line of the caller's note can contain its
    // hash.
    let Some(format) = blobs::sniff(&bytes) else {
        return Err(ApiError::not_found());
    };
    Ok((blob_headers(format.mime()), bytes).into_response())
}

/// Any person gets an encrypted image by its hash, and only a device with its user key can read it.
/// An object that doesn't start with the format byte is a plain image, and its hash with `.enc`
/// must not give it to a caller that `shows_blob` denies.
async fn encrypted_blob(state: &AppState, hash: &str) -> Result<Response, ApiError> {
    let path = object_path(hash);
    let first = match state.media.get_range(&path, 0..1).await {
        Ok(first) => first,
        Err(object_store::Error::NotFound { .. }) => return Err(ApiError::not_found()),
        Err(err) => return Err(err.into()),
    };
    if first.first() != Some(&blobs::ENCRYPTED_FORMAT) {
        return Err(ApiError::not_found());
    }
    let bytes = match state.media.get(&path).await {
        Ok(result) => result.bytes().await?,
        Err(object_store::Error::NotFound { .. }) => return Err(ApiError::not_found()),
        Err(err) => return Err(err.into()),
    };
    Ok((blob_headers("application/octet-stream"), bytes).into_response())
}

async fn get_prefs(
    State(state): State<AppState>,
    Owner(owner): Owner,
) -> Result<Json<UserPrefs>, ApiError> {
    Ok(Json(prefs::get(&state.db, &owner).await?))
}

#[derive(Deserialize)]
struct PrefsBody {
    hue: Option<Hue>,
    #[serde(default)]
    toured: bool,
    pins: Option<Pins>,
}

async fn put_prefs(
    State(state): State<AppState>,
    Owner(owner): Owner,
    body: Result<Json<PrefsBody>, JsonRejection>,
) -> Result<Json<UserPrefs>, ApiError> {
    let Json(PrefsBody { hue, toured, pins }) = body?;
    if !prefs::set(&state.db, &owner, hue, toured, pins.as_ref()).await? {
        return Err(ApiError::unprocessable("onboard first: no hue is set"));
    }
    Ok(Json(prefs::get(&state.db, &owner).await?))
}

#[derive(Deserialize)]
struct OnboardBody {
    hue: Hue,
}

/// The web tour finds the todos by this text (`SEEDED` in web/src/lib/app/tour.svelte.ts), so a
/// change here must change it there.
const WELCOME_BODY: &str = "\
[[Ash Twin]] works a little differently from a normal notes or wiki app. You may create notes freely, link them to each other, and search your notes. To begin, you can only read your own notes. As you connect pages with links (using brackets `[[...]]`), you may end up creating a connection to another person's page, if it already exists! That link gives you access to view and edit their page. The goal of Ash Twin is to facilitate a shared experience of discovery as everyone adds and connects their notes together.

To familiarize yourself with the app, try out these actions.

- [ ] Click inside the note and type something. It saves by itself.
- [ ] Press ⌘K (Ctrl+K on Windows and Linux), type a title, and press enter to create.
- [ ] Back on this note, type `[[` and type the title of the new note to link to it.
- [ ] Click that link, and the note opens in a pane to the right.
- [ ] Press ⌘K (Ctrl+K on Windows and Linux) and type part of a title to find a note again.
- [ ] Press ? on desktop to see available keyboard shortcuts.

If you find bugs or there's any features you'd like to request, add them to [[Ash Twin feedback]]!
";

#[derive(Serialize)]
struct Onboarded {
    #[serde(flatten)]
    prefs: UserPrefs,
    /// The welcome note's id, when this call wrote it.
    welcome: Option<String>,
}

/// The row goes in first, so of two racing calls only one writes a note. A failure after it leaves
/// the user onboarded without a welcome note.
async fn onboard(
    State(state): State<AppState>,
    Me { id, handle }: Me,
    body: Result<Json<OnboardBody>, JsonRejection>,
) -> Result<Json<Onboarded>, ApiError> {
    let Json(body) = body?;
    let first = prefs::insert(&state.db, &id, body.hue).await?;
    let welcome = match handle {
        Some(handle) if first => welcome_note(&state, &id, &handle).await?,
        _ => None,
    };
    let prefs = prefs::get(&state.db, &id).await?;
    Ok(Json(Onboarded { prefs, welcome }))
}

/// Public titles are unique across every user.
async fn welcome_note(
    state: &AppState,
    owner: &str,
    handle: &str,
) -> Result<Option<String>, ApiError> {
    let base = format!("Welcome, @{handle}!");
    for n in 1..=9 {
        let title = if n == 1 {
            base.clone()
        } else {
            format!("{base} \u{b7} {n}")
        };
        let created = state
            .docs
            .create_note(NewNote {
                owner: owner.to_owned(),
                title,
                body: WELCOME_BODY.to_owned(),
                tags: Vec::new(),
            })
            .await;
        match created {
            Ok(note) => return Ok(Some(note.id)),
            Err(DocsError::Notes(NotesError::DuplicateTitle { .. })) => {}
            Err(err) => return Err(err.into()),
        }
    }
    tracing::warn!(%handle, "every welcome title is taken; onboarding without one");
    Ok(None)
}

const REPORT_MAX: usize = 64 * 1024;

#[derive(Deserialize)]
struct ReportBody {
    message: String,
    details: serde_json::Map<String, serde_json::Value>,
}

async fn report_problem(
    State(state): State<AppState>,
    Me { id, handle }: Me,
    body: Result<Json<ReportBody>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let Json(ReportBody { message, details }) = body?;
    let message = message.trim();
    if message.is_empty() {
        return Err(ApiError::unprocessable("the message must not be blank"));
    }
    let report = NewReport {
        user_id: &id,
        handle: handle.as_deref(),
        server_commit: COMMIT,
        message,
        details: &details,
    };
    let number = reports::insert(&state.db, &report).await?;
    tracing::info!(
        number,
        "a problem was reported; `ashtwin-server reports` prints it"
    );
    Ok(StatusCode::NO_CONTENT)
}

const KEYS_PUT_MAX: usize = 256 * 1024;

impl From<keys::Refusal> for ApiError {
    fn from(refusal: keys::Refusal) -> Self {
        match refusal {
            keys::Refusal::Forbidden => Self::new(
                StatusCode::FORBIDDEN,
                "no device of the key list signed this request",
            ),
            keys::Refusal::Conflict { full } => Self {
                more: full.then_some(("full", true.into())),
                ..Self::new(
                    StatusCode::CONFLICT,
                    "the request does not fit the keys that the server has",
                )
            },
            keys::Refusal::Invalid => Self::unprocessable("the request is not valid"),
            keys::Refusal::Unavailable => {
                Self::new(StatusCode::SERVICE_UNAVAILABLE, crate::KEYS_UNAVAILABLE)
            }
        }
    }
}

pub(crate) fn answer(status: StatusCode, error: &str) -> Response {
    ApiError::new(status, error).into_response()
}

const NOT_OFFERED: &str = "encryption is not offered";

async fn not_offered() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, NOT_OFFERED)
}

fn offered(state: &AppState) -> Result<&keys::Keys, ApiError> {
    let keys = state.keys.as_deref();
    keys.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, NOT_OFFERED))
}

type Taken = Result<Json<serde_json::Value>, ApiError>;

fn taken() -> Json<serde_json::Value> {
    Json(serde_json::json!({}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeysParams {
    after: Option<i64>,
    keys_after: Option<i64>,
}

/// `GET /api/keys?after=<version>&keys_after=<n>`: the one read of a person's keys.
///
/// An anchor that the store lacks is left out of the response.
async fn read_keys(
    State(state): State<AppState>,
    session: Session,
    params: Result<Query<KeysParams>, QueryRejection>,
) -> Result<Json<keys::Answer>, ApiError> {
    let Query(params) = params?;
    let (after, keys_after) = (params.after.unwrap_or(0), params.keys_after.unwrap_or(0));
    let answer = offered(&state)?.read(session.caller(), after, keys_after);
    Ok(Json(answer.await?))
}

/// `POST /api/keys`: stores version 1, its anchors and the record of user key 1.
///
/// Body: `{version, sig, approval, anchors, record}`. `version` is the JSON of version 1, as
/// text, and `sig` is the signature of the device in it. `approval` is `{assertion}`, and an
/// assertion is `{id, authenticator_data, client_data, signature}` with the credential id as
/// `id`. `anchors` is `[{recipient, sha256, output}]`, one for the code and one for the
/// passkey's recipient if the version has it. `record` is `{bytes, sig}`: the record of user
/// key 1, with `bytes` as text.
///
/// Statuses: 409 when the person has a list, when the version or the record isn't number 1, and
/// when the store lacks an anchor that the request lists. 403 when the device of the version didn't
/// sign the record. 422 when the version isn't valid, or the record or an anchor doesn't fit the
/// version.
async fn first_version(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<keys::FirstBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    offered(&state)?.first(session.caller(), body).await?;
    Ok(taken())
}

/// `POST /api/keys/list`: stores the next version of the list.
///
/// Body: `{version, sig, approval, proof, anchors, wraps, record}`. `approval` is `{assertion}`, or
/// `{by, sig}` for the signature of `by`, the code's or a passkey's recipient, with
/// `keys::encode::label::APPROVE` over the version's hash, or `null` for a version that only
/// removes devices. `proof` is an assertion by the passkey that the version adds, or `null`.
/// `anchors` is as in `POST /api/keys`, for the recipients that the version adds. `wraps` is
/// `[{key, to, bytes}]`, for the recipients that the version adds. `record` is `{bytes, sig}` when
/// the version removes a recipient or a passkey, and `null` otherwise; a version with a record has
/// no `wraps`.
///
/// Statuses: 409 when the person has no list, when the version or the record isn't the next, when a
/// device signed the version and a recipient that it adds has no wrap of the newest user key, and
/// when the store lacks an anchor that the request lists. 403 when no device of the version signed
/// the record. 422 for any other rule that the request breaks, such as a version that isn't valid,
/// removes with no record or has a record but removes nothing, has wraps beside a record, has a
/// wrap or an anchor that doesn't fit it, or has a proof that fails.
async fn next_version(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<keys::ListBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    offered(&state)?.list(session.caller(), body).await?;
    Ok(taken())
}

/// `POST /api/keys/user`: stores the record of the next user key.
///
/// Body: `{bytes, sig}`, the JSON of the record as text and its signature.
///
/// Statuses: 409 when the record isn't the next, or its list version isn't the newest. 403 when no
/// device of the newest list signed it. 422 when the server rejects it for another reason: a
/// `removal` record with no version, a recipient with no wrap, or the `key_id` or `check` of an
/// earlier record.
async fn next_user_key(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<keys::Signed>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    offered(&state)?.user(session.caller(), body).await?;
    Ok(taken())
}

/// `POST /api/keys/session`: binds the caller's session to a device of the newest list.
///
/// Body: `{recipient, nonce, sig}`. `sig` is the device's signature, with
/// `keys::encode::label::SESSION`, over the session's public id, a zero byte and the nonce.
///
/// Statuses: 403 when the signature doesn't verify or the recipient isn't a device of the newest
/// version.
async fn bind_session(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<keys::DeviceBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    offered(&state)?.bind(session.caller(), &body).await?;
    Ok(taken())
}

/// `POST /api/keys/signout`: records that a device signs out, and ends the caller's session.
///
/// Body: `{recipient, nonce, sig}`, as for a bind, with `keys::encode::label::SIGNOUT`.
///
/// Statuses: those of `POST /api/keys/session`.
async fn sign_out(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<keys::DeviceBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    offered(&state)?.sign_out(session.caller(), &body).await?;
    Ok(taken())
}

/// `PUT /api/keys/anchors/{recipient id}`: stores the anchor of a passkey's or the code's
/// recipient.
///
/// Body: `{bytes, x25519, ecdsa, output, nonce, sig}`. `x25519` and `ecdsa` are the recipient's two
/// public keys, and must give the recipient id of the path. `output` is the output id for a passkey
/// and `null` for the code. `sig` is the signature of the recipient's ECDSA key, with
/// `keys::encode::label::ANCHOR`, over the nonce, a zero byte, the output id or nothing, a zero
/// byte, and the SHA-256 of the anchor.
///
/// Statuses: 200, also for the same bytes again. 409 for other bytes or another `output` than the
/// server has for that recipient. 403 when the signature doesn't verify. 422 when a field isn't
/// base64url of the right length, `output` isn't 8 bytes in hex, the keys don't give the id, the
/// recipient is a device of the list, or `output` doesn't fit the recipient's kind in the list. The
/// server checks the nonce only when it writes.
async fn put_anchor(
    State(state): State<AppState>,
    session: Session,
    Path(recipient): Path<String>,
    body: Result<Json<keys::AnchorBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    let anchor = offered(&state)?.anchor(session.caller(), &recipient, &body);
    anchor.await?;
    Ok(taken())
}

/// `PUT /api/keys/wraps/{key id}/{recipient id}`: adds a wrap of a user key for a recipient.
///
/// Body: `{signed, sig}`. `signed` is the JSON that the device signed, as text, with the fields
/// `user`, `kind`, `key`, `to`, `nonce`, `by` and `bytes`, and `sig` is the signature of the device
/// `by`.
///
/// Statuses: 200, also when the server has those bytes at that place; it then doesn't take a nonce
/// or write anything. 403 when no device of the newest list signed it. 409 with `"full": true`
/// beside `error` when that device has `keys::rules::PLACE_LIMIT` wraps at that place. 422 when
/// `signed` isn't a wrap or its `user` isn't the caller, the ids of the path aren't `key` and `to`,
/// the server has no record of the key, or the recipient isn't in the newest version.
async fn put_wrap(
    State(state): State<AppState>,
    session: Session,
    Path(path): Path<(String, String)>,
    body: Result<Json<keys::AddBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    let add = offered(&state)?.add(session.caller(), AddKind::Wrap, path, body);
    add.await?;
    Ok(taken())
}

/// `PUT /api/keys/links/{newer key id}/{older key id}`: adds a link from a newer user key to an
/// older one.
///
/// Body and statuses: those of the route for a wrap, but `to` is the older key and needn't be a
/// recipient. 422 also when the server lacks one of the two records, the older record isn't before
/// the newer, or the older key's list version is after the newer's.
async fn put_link(
    State(state): State<AppState>,
    session: Session,
    Path(path): Path<(String, String)>,
    body: Result<Json<keys::AddBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    let add = offered(&state)?.add(session.caller(), AddKind::Link, path, body);
    add.await?;
    Ok(taken())
}

const ASK_MAX: usize = 4 * 1024;

impl From<asks::Refused> for ApiError {
    fn from(refused: asks::Refused) -> Self {
        let limit = |which: &'static str| Self {
            more: Some(("limit", which.into())),
            ..Self::new(StatusCode::TOO_MANY_REQUESTS, "too many asks")
        };
        match refused {
            asks::Refused::Gone => Self::not_found(),
            asks::Refused::WrongEnd => Self::new(
                StatusCode::FORBIDDEN,
                "this step is for the other device of the ask",
            ),
            asks::Refused::Unbound => Self::new(
                StatusCode::FORBIDDEN,
                "only a session that is bound to a device of the key list answers an ask",
            ),
            asks::Refused::Conflict => Self::new(
                StatusCode::CONFLICT,
                "the ask has an answer, or has none for this step",
            ),
            asks::Refused::Day => limit("day"),
            asks::Refused::Asks => limit("asks"),
        }
    }
}

fn ask_time(state: &AppState) -> Result<i64, ApiError> {
    Ok((offered(state)?.clock)())
}

async fn is_bound(state: &AppState, session: &Session) -> Result<bool, ApiError> {
    let bound = offered(state)?.is_bound(session.caller()).await;
    bound.map_err(|down| keys::Refusal::from(down).into())
}

/// `POST /api/keys/asks`: a session asks another device for the user key. The ask replaces an older
/// ask of the same session.
///
/// Body: `{x25519, ecdsa, label, sid, message, passkey}`. `passkey` is `null`, or `{id, alg, key,
/// recipient}` for a passkey that the device just made, where `alg` is a number and `recipient` is
/// `null` or `{x25519, ecdsa}`. Every other value is a string. An unknown field gets a 422, and
/// `GET /api/keys/asks` returns each string unchanged.
///
/// Response: `{id}`.
///
/// Statuses: 429 with `"limit": "day"` beside `error` when the session has made `asks::IN_A_DAY`
/// asks in the last day, and with `"limit": "asks"` when `asks::AT_A_TIME` other sessions of the
/// person have an ask.
async fn post_ask(
    State(state): State<AppState>,
    session: Session,
    body: Result<Json<asks::Sent>, JsonRejection>,
) -> Taken {
    let Json(sent) = body?;
    let now = ask_time(&state)?;
    let id = state.asks.post(now, &session.user, &session.id, sent)?;
    Ok(Json(serde_json::json!({ "id": id })))
}

/// `GET /api/keys/asks`: the person's asks, in the order they were made.
///
/// Response: `{asks}`. An ask is what its `POST` sent, with `id`, `session`, the public id of the
/// session that asks, `made` in seconds, `failed`, the count of failed tries, and `answer`,
/// `confirm` and `sealed` for each step that the ask has.
async fn read_asks(State(state): State<AppState>, session: Session) -> Taken {
    let asks = state.asks.list(ask_time(&state)?, &session.user);
    Ok(Json(serde_json::json!({ "asks": asks })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StepBody {
    bytes: Option<String>,
}

/// `PUT /api/keys/asks/{id}/{step}`: one message of an ask. The step is `answer`, `confirm`,
/// `failed` or `sealed`.
///
/// Body: `{bytes}`, and `{}` for `failed`. `answer` and `sealed` are from the device that answers,
/// `confirm` and `failed` from the device that asks. `failed` drops the answer and what came after
/// it, and after `asks::TRIES` of them the ask ends. A later `sealed` replaces the earlier one.
///
/// Statuses: 404 for an ask that ended, for another person's, and for any other step name. 403 for
/// a step from the wrong end: `confirm` and `failed` from any session but the one that asks,
/// `answer` from that session, and `sealed` from any session but the one that sent the answer. 403
/// also for an `answer` from a session that isn't bound to a device of the newest version. 409 for
/// an `answer` while the ask has one, and for a `confirm` or a `failed` while it has none. 422 for
/// a body that doesn't fit the step.
async fn put_ask_step(
    State(state): State<AppState>,
    session: Session,
    Path((id, step)): Path<(String, String)>,
    body: Result<Json<StepBody>, JsonRejection>,
) -> Taken {
    let Json(body) = body?;
    let step = match (step.as_str(), body.bytes) {
        ("answer", Some(bytes)) => Step::Answer(bytes),
        ("confirm", Some(bytes)) => Step::Confirm(bytes),
        ("sealed", Some(bytes)) => Step::Sealed(bytes),
        ("failed", None) => Step::Failed,
        ("answer" | "confirm" | "sealed" | "failed", _) => {
            return Err(ApiError::unprocessable("the body does not fit the step"));
        }
        _ => return Err(ApiError::not_found()),
    };
    let now = ask_time(&state)?;
    let bound = matches!(step, Step::Answer(_)) && is_bound(&state, &session).await?;
    let by = (session.id.as_str(), bound);
    state.asks.step(now, &session.user, by, &id, step)?;
    Ok(taken())
}

/// `DELETE /api/keys/asks/{id}`: ends an ask.
///
/// Statuses: 404 for an ask that ended, and for another person's. 403 from any session but the one
/// that asks and the one that sent the answer, and from the one that sent the answer when it isn't
/// bound to a device of the newest version.
async fn end_ask(State(state): State<AppState>, session: Session, Path(id): Path<String>) -> Taken {
    let now = ask_time(&state)?;
    let asks = &state.asks;
    let answered = asks.answered(&session.user, &session.id, &id);
    let by = (
        session.id.as_str(),
        answered && is_bound(&state, &session).await?,
    );
    asks.end(now, &session.user, by, &id)?;
    Ok(taken())
}
