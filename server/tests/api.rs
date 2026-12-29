#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    clippy::needless_pass_by_value,
    reason = "request helpers take the json! value the caller just built"
)]

use std::sync::Arc;

use ashtwin_core::access::Rights;
use ashtwin_core::blobs::{DEFAULT_MAX_BLOB_BYTES, vectors};
use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{CONTENT, Docs, META};
use ashtwin_server::{AppState, router, router_with_web};
use axum::Router;
use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use yrs::{Map, ReadTxn, Text, Transact};

mod common;
use common::test_media;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;

async fn notes_router() -> (Router, tempfile::TempDir) {
    let (app, _docs, guard) = notes_router_with_docs().await;
    (app, guard)
}

async fn notes_router_with_docs() -> (Router, Arc<Docs>, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let state = AppState::new(db, test_media());
    let docs = state.docs.clone();
    (router(state), docs, guard)
}

/// The whole doc state, as a client that minted the note's id sends it in
/// its first update with content.
fn draft(title: &str, body: &str) -> Vec<u8> {
    let doc = yrs::Doc::new();
    let text = doc.get_or_insert_text(CONTENT);
    let meta = doc.get_or_insert_map(META);
    {
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 0, body);
        meta.insert(&mut txn, "title", yrs::Any::from(title));
    }
    doc.transact()
        .encode_state_as_update_v1(&yrs::StateVector::default())
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, body.to_vec())
}

async fn send_json(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let (status, body) = send(app, request).await;
    let value = serde_json::from_slice(&body)
        .unwrap_or_else(|_| panic!("non-JSON response body: {}", String::from_utf8_lossy(&body)));
    (status, value)
}

fn get(uri: &str) -> Request<Body> {
    Request::get(uri).body(Body::empty()).unwrap()
}

fn with_body(method: &str, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn create_note(app: &Router, body: Value) -> Value {
    let (status, note) = send_json(app, with_body("POST", "/api/notes", body)).await;
    assert_eq!(status, StatusCode::CREATED);
    note
}

fn text_of_update(update: &[u8]) -> String {
    use yrs::GetString;
    use yrs::updates::decoder::Decode;
    let doc = yrs::Doc::new();
    let text = doc.get_or_insert_text(CONTENT);
    doc.transact_mut()
        .apply_update(yrs::Update::decode_v1(update).unwrap())
        .unwrap();
    text.get_string(&doc.transact())
}

#[tokio::test]
async fn note_state_serves_the_doc_as_of_a_rows_seq() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Versions", "body": "a b c" })).await;
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["seq"], 0);

    let (status, edited) = send_json(
        &app,
        with_body("PUT", &format!("/api/notes/{id}"), json!({ "body": "a c" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, fetched) = send_json(&app, get(&format!("/api/notes/{id}"))).await;
    assert_eq!(fetched["body"], "a c");
    assert_eq!(fetched["seq"], 1, "{edited}");

    let (status, then) = send(&app, get(&format!("/api/notes/{id}/state?seq=0"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(text_of_update(&then), "a b c");
    let (status, now) = send(&app, get(&format!("/api/notes/{id}/state"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(text_of_update(&now), "a c");

    let (status, _) = send(&app, get("/api/notes/01nonexistentnote000000000/state")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn states_checks_its_request_and_answers_in_base64() {
    use base64::Engine;
    use yrs::GetString;
    use yrs::updates::decoder::Decode;
    let (app, _guard) = notes_router().await;
    let note = create_note(&app, json!({ "title": "Kept", "body": "kept text" })).await;
    let id = note["id"].as_str().unwrap();
    let ask = |notes: Value| with_body("POST", "/api/states", json!({ "notes": notes }));

    let many: Vec<Value> = (0..65)
        .map(|i| json!({ "id": format!("note{i}"), "after": null }))
        .collect();
    for (why, notes) in [
        ("65 items", json!(many)),
        (
            "a repeated id",
            json!([{ "id": id, "after": null }, { "id": id, "after": 0 }]),
        ),
        ("a negative after", json!([{ "id": id, "after": -1 }])),
    ] {
        let (status, body) = send_json(&app, ask(notes)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{why}: {body}");
        assert!(body["error"].is_string(), "{why}: {body}");
    }

    let (status, empty) = send_json(&app, ask(json!([]))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty, json!({ "states": [], "gone": [], "rest": [] }));

    let (status, answer) = send_json(&app, ask(json!([{ "id": id, "after": null }]))).await;
    assert_eq!(status, StatusCode::OK);
    let doc = yrs::Doc::new();
    for update in answer["states"][0]["updates"].as_array().unwrap() {
        let bytes = base64::prelude::BASE64_STANDARD
            .decode(update.as_str().unwrap())
            .unwrap();
        doc.transact_mut()
            .apply_update(yrs::Update::decode_v1(&bytes).unwrap())
            .unwrap();
    }
    let text = doc.get_or_insert_text(CONTENT);
    assert_eq!(text.get_string(&doc.transact()), "kept text");
}

/// Timestamps have millisecond precision.
fn beat_timestamp_resolution() {
    std::thread::sleep(std::time::Duration::from_millis(10));
}

fn sorted_keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    keys
}

fn note_ids(body: &Value) -> Vec<&str> {
    body["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| note["id"].as_str().unwrap())
        .collect()
}

async fn list(app: &Router, query: &str) -> Value {
    let (status, body) = send_json(app, get(&format!("/api/notes{query}"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn delete_note(app: &Router, id: &str) {
    let request = Request::delete(format!("/api/notes/{id}"))
        .body(Body::empty())
        .unwrap();
    let (status, _) = send(app, request).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn create_get_list_search_roundtrip() {
    let (app, _guard) = notes_router().await;

    let created = create_note(
        &app,
        json!({
            "title": "Evergreen notes",
            "body": "The garden metaphor over the archive metaphor.",
            "tags": ["method"],
        }),
    )
    .await;
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["title"], "Evergreen notes");
    assert_eq!(created["tags"], json!(["method"]));
    let keys = sorted_keys(&created);
    assert_eq!(
        keys,
        [
            "body",
            "created_at",
            "id",
            "owner",
            "private",
            "seq",
            "shared",
            "tags",
            "title",
            "titled",
            "updated_at",
            "updated_by"
        ]
    );
    assert_eq!(created["titled"], true);
    assert_eq!(created["created_at"], created["updated_at"]);
    assert_eq!(created["updated_by"], OWNER);

    let (status, fetched) = send_json(&app, get(&format!("/api/notes/{id}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched, created);

    beat_timestamp_resolution();
    create_note(&app, json!({ "title": "Capture friction" })).await;

    let (status, listed) = send_json(&app, get("/api/notes")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sorted_keys(&listed), ["cursor", "notes", "total"]);
    assert_eq!(listed["total"], 2);
    assert!(listed["cursor"].as_i64().unwrap() > 0);
    let notes = listed["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 2);
    // `mirror_seq` is server-internal and must never reach a listed note.
    assert_eq!(sorted_keys(&notes[0]), keys);
    assert_eq!(notes[0]["title"], "Capture friction");
    assert_eq!(notes[0]["tags"], json!([]));
    assert_eq!(notes[0]["body"], "");
    assert_eq!(notes[1], created);

    let (status, found) = send_json(&app, get("/api/search?q=garden")).await;
    assert_eq!(status, StatusCode::OK);
    let results = found["results"].as_array().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["id"].as_str().unwrap(), id);
    assert_eq!(results[0]["title"], "Evergreen notes");
    assert!(results[0]["snippet"].as_str().unwrap().contains("garden"));
}

#[tokio::test]
async fn a_held_title_answers_its_note_or_a_409() {
    let (app, _guard) = notes_router().await;
    let held = create_note(&app, json!({ "title": "The Ita" })).await;

    for title_only in [
        json!({ "title": "the ita" }),
        json!({ "title": "the ita", "body": "  \n", "tags": [] }),
    ] {
        let (status, note) = send_json(&app, with_body("POST", "/api/notes", title_only)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(note, held);
    }
    for with_text in [
        json!({ "title": "the ita", "body": "mine" }),
        json!({ "title": "the ita", "tags": ["ita"] }),
    ] {
        let (status, body) = send_json(&app, with_body("POST", "/api/notes", with_text)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["error"].as_str().unwrap().contains("the ita"));
    }
    assert_eq!(list(&app, "").await["total"], 1);
}

#[tokio::test]
async fn empty_title_is_a_422() {
    let (app, _guard) = notes_router().await;
    let (status, body) = send_json(
        &app,
        with_body("POST", "/api/notes", json!({ "title": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn an_unlinkable_title_is_a_422() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Linkable" })).await;
    let id = created["id"].as_str().unwrap();

    for title in ["TODO [urgent", "TODO urgent]", "a | b", "two\nlines"] {
        let (status, body) = send_json(
            &app,
            with_body("POST", "/api/notes", json!({ "title": title })),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{title}");
        assert!(
            body["error"].as_str().unwrap().contains("[[Title]]"),
            "{body}"
        );

        let (status, _) = send_json(
            &app,
            with_body(
                "PUT",
                &format!("/api/notes/{id}"),
                json!({ "title": title }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{title}");
    }
    let (status, _) = send_json(
        &app,
        with_body(
            "POST",
            "/api/notes",
            json!({ "title": "Two registers · one surface" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn an_oversized_body_is_refused_before_the_engine() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Roomy" })).await;
    let id = created["id"].as_str().unwrap();
    let huge = "x".repeat(3 * 1024 * 1024);

    let (status, body) = send_json(
        &app,
        with_body("PUT", &format!("/api/notes/{id}"), json!({ "body": huge })),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(body["error"].is_string());

    let (status, body) = send_json(
        &app,
        with_body(
            "POST",
            "/api/notes",
            json!({ "title": "Big", "body": huge }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(body["error"].is_string());

    // Axum's default body limit has the same size, so disable it to test
    // the route's cap.
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let uncapped = router(AppState::new(db, test_media())).layer(DefaultBodyLimit::disable());
    let created = create_note(&uncapped, json!({ "title": "Roomy" })).await;
    let id = created["id"].as_str().unwrap();
    let (status, body) = send_json(
        &uncapped,
        with_body("PUT", &format!("/api/notes/{id}"), json!({ "body": huge })),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn stray_status_field_is_a_422() {
    let (app, _guard) = notes_router().await;
    let (status, body) = send_json(
        &app,
        with_body(
            "POST",
            "/api/notes",
            json!({ "title": "No status", "status": "inbox" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(body["error"].as_str().unwrap().contains("status"));

    let created = create_note(&app, json!({ "title": "No status" })).await;
    let id = created["id"].as_str().unwrap();
    let (status, body) = send_json(
        &app,
        with_body(
            "PUT",
            &format!("/api/notes/{id}"),
            json!({ "status": "draft" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(body["error"].as_str().unwrap().contains("status"));
}

#[tokio::test]
async fn missing_note_and_unknown_api_route_404_as_json() {
    let (app, _guard) = notes_router().await;

    let (status, body) = send_json(&app, get("/api/notes/no-such-id")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));

    let (status, body) = send_json(&app, get("/api/nope")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));
}

#[tokio::test]
async fn without_auth_who_is_signed_in_is_a_204_and_sign_in_is_a_404() {
    let (app, _guard) = notes_router().await;

    let (status, body) = send(&app, get("/api/auth/me")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(body.is_empty());

    // The sign-in form takes a 404 to mean that the server doesn't offer sign-in.
    let (status, _) = send(&app, with_body("POST", "/api/auth/login/begin", json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn put_writes_only_tags_a_query_can_name() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Log", "tags": ["reading log"] })).await;
    assert_eq!(created["tags"], json!(["reading-log"]));
    let id = created["id"].as_str().unwrap();

    let (status, updated) = send_json(
        &app,
        with_body(
            "PUT",
            &format!("/api/notes/{id}"),
            json!({ "tags": ["reading-log", "café", "-x", "🍄"] }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["tags"], json!(["reading-log", "caf", "x"]));
}

#[tokio::test]
async fn put_updates_partially_and_bumps_updated_at() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Pane systems", "body": "old" })).await;
    let id = created["id"].as_str().unwrap();

    beat_timestamp_resolution();
    let (status, updated) = send_json(
        &app,
        with_body(
            "PUT",
            &format!("/api/notes/{id}"),
            json!({ "body": "new", "tags": ["method"] }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["title"], "Pane systems");
    assert_eq!(updated["body"], "new");
    assert_eq!(updated["tags"], json!(["method"]));
    assert_eq!(updated["created_at"], created["created_at"]);
    assert!(updated["updated_at"].as_str().unwrap() > created["updated_at"].as_str().unwrap());

    let (status, body) = send_json(
        &app,
        with_body("PUT", "/api/notes/no-such-id", json!({ "body": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));

    create_note(&app, json!({ "title": "Taken" })).await;
    let (status, _) = send_json(
        &app,
        with_body(
            "PUT",
            &format!("/api/notes/{id}"),
            json!({ "title": "taken" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn backlinks_lists_linking_notes_newest_first() {
    let (app, _guard) = notes_router().await;
    let hub = create_note(
        &app,
        json!({ "title": "Hub", "body": "[[Hub]] cites itself" }),
    )
    .await;
    let hub_id = hub["id"].as_str().unwrap();
    let a = create_note(
        &app,
        json!({ "title": "A", "body": "see [[Hub]]", "tags": ["ref"] }),
    )
    .await;
    beat_timestamp_resolution();
    let b = create_note(&app, json!({ "title": "B", "body": "via [[hub]]" })).await;
    create_note(&app, json!({ "title": "Bystander", "body": "no links" })).await;

    let (status, body) = send_json(&app, get(&format!("/api/notes/{hub_id}/backlinks"))).await;
    assert_eq!(status, StatusCode::OK);
    let hits = body["backlinks"].as_array().unwrap();
    // The self-link never counts as a backlink.
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["id"], b["id"]);
    assert_eq!(hits[1]["id"], a["id"]);
    assert_eq!(hits[1]["title"], "A");
    assert_eq!(hits[1]["tags"], json!(["ref"]));
    assert!(hits[0].get("body").is_none());

    let no_inbound = a["id"].as_str().unwrap();
    let (status, body) = send_json(&app, get(&format!("/api/notes/{no_inbound}/backlinks"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "backlinks": [], "stubs": [] }));

    let (status, body) = send_json(&app, get("/api/notes/no-such-id/backlinks")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));
}

#[tokio::test]
async fn delete_removes_the_note_and_410s_after() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Ephemeral", "body": "gone soon" })).await;
    let id = created["id"].as_str().unwrap();

    let uri = format!("/api/notes/{id}");
    let request = Request::delete(&uri).body(Body::empty()).unwrap();
    let (status, body) = send(&app, request).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(body.is_empty());

    let (status, _) = send_json(&app, get(&uri)).await;
    assert_eq!(status, StatusCode::GONE);
    let (_, found) = send_json(&app, get("/api/search?q=gone")).await;
    assert_eq!(found, json!({ "results": [] }));

    let request = Request::delete(&uri).body(Body::empty()).unwrap();
    let (status, body) = send_json(&app, request).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));
}

#[tokio::test]
async fn delete_if_empty_answers_409_for_a_note_with_content() {
    let (app, _guard) = notes_router().await;
    let created = create_note(&app, json!({ "title": "Kept", "body": "" })).await;
    let uri = format!("/api/notes/{}", created["id"].as_str().unwrap());

    let request = Request::delete(format!("{uri}?if_empty=true"))
        .body(Body::empty())
        .unwrap();
    let (status, body) = send_json(&app, request).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body, json!({ "error": "note has content" }));
    let (status, _) = send_json(&app, get(&uri)).await;
    assert_eq!(status, StatusCode::OK);

    let request = Request::delete("/api/notes/01k0zzzzzzzzzzzzzzzzzzzzzz?if_empty=true")
        .body(Body::empty())
        .unwrap();
    let (status, _) = send_json(&app, request).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn list_honors_limit_param() {
    let (app, _guard) = notes_router().await;
    create_note(&app, json!({ "title": "Oldest" })).await;
    beat_timestamp_resolution();
    let middle = create_note(&app, json!({ "title": "Middle" })).await;
    beat_timestamp_resolution();
    create_note(&app, json!({ "title": "Newest" })).await;

    let body = list(&app, "?limit=2").await;
    let titles: Vec<&str> = body["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["Newest", "Middle"]);
    assert_eq!(
        body["next"],
        json!(format!(
            "{}|{}",
            middle["updated_at"].as_str().unwrap(),
            middle["id"].as_str().unwrap()
        ))
    );

    // A client may send every filter parameter blank, which must mean no
    // filter.
    let body = list(&app, "?q=&status=&tag=&limit=&since=&after=").await;
    assert_eq!(body["notes"].as_array().unwrap().len(), 3);
    assert!(body["next"].is_null());

    let (status, _) = send_json(&app, get("/api/notes?limit=0")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, _) = send_json(&app, get("/api/notes?limit=lots")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn delta_carries_exactly_the_changes_since_its_cursor() {
    let (app, _guard) = notes_router().await;
    let a = create_note(&app, json!({ "title": "A" })).await;
    let b = create_note(&app, json!({ "title": "B" })).await;
    let c = create_note(&app, json!({ "title": "C" })).await;

    let start = list(&app, "").await;
    let cursor = start["cursor"].as_i64().unwrap();
    assert_eq!(start["total"], 3);

    beat_timestamp_resolution();
    let (status, _) = send_json(
        &app,
        with_body(
            "PUT",
            &format!("/api/notes/{}", b["id"].as_str().unwrap()),
            json!({ "body": "edited" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    delete_note(&app, c["id"].as_str().unwrap()).await;

    let changed = list(&app, &format!("?since={cursor}")).await;
    assert_eq!(note_ids(&changed), [b["id"].as_str().unwrap()]);
    assert_eq!(changed["notes"][0]["body"], "edited");
    assert_eq!(changed["tombstones"], json!([c["id"]]));
    assert_eq!(changed["total"], 2);
    assert!(changed["next"].is_null());
    let next = changed["cursor"].as_i64().unwrap();
    assert!(next > cursor);

    let settled = list(&app, &format!("?since={next}")).await;
    assert_eq!(settled["notes"], json!([]));
    assert_eq!(settled["tombstones"], json!([]));
    assert_eq!(settled["cursor"], json!(next));
    assert_eq!(settled["total"], 2);

    let all = list(&app, "?since=0").await;
    let mut ids = note_ids(&all);
    ids.sort_unstable();
    let mut expected = [a["id"].as_str().unwrap(), b["id"].as_str().unwrap()];
    expected.sort_unstable();
    assert_eq!(ids, expected);
    assert_eq!(all["tombstones"], json!([c["id"]]));
}

#[tokio::test]
async fn a_recreated_id_arrives_as_a_live_row() {
    let (app, docs, _guard) = notes_router_with_docs().await;
    // Only an id that its owner deleted empty can be created again.
    let id = "01k0cccccccccccccccccccccc".to_owned();
    let doc = docs.open_creatable(&id, OWNER).await.unwrap();
    docs.apply_update(&doc, &draft("", "x"), &Rights::owner(OWNER))
        .await
        .unwrap();
    drop(doc);
    let uri = format!("/api/notes/{id}");
    let (status, _) = send_json(&app, with_body("PUT", &uri, json!({ "body": "" }))).await;
    assert_eq!(status, StatusCode::OK);

    let before = list(&app, "").await["cursor"].as_i64().unwrap();
    let request = Request::delete(format!("{uri}?if_empty=true"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&app, request).await.0, StatusCode::NO_CONTENT);
    let gap = list(&app, &format!("?since={before}")).await;
    assert_eq!(gap["tombstones"], json!([id]));
    let between = gap["cursor"].as_i64().unwrap();

    let doc = docs.open_creatable(&id, OWNER).await.unwrap();
    docs.apply_update(
        &doc,
        &draft("Twice lived again", "reborn"),
        &Rights::owner(OWNER),
    )
    .await
    .unwrap();

    for since in [before, between] {
        let delta = list(&app, &format!("?since={since}")).await;
        assert_eq!(note_ids(&delta), [id.as_str()], "since={since}");
        assert_eq!(delta["tombstones"], json!([]), "since={since}");
        assert_eq!(delta["notes"][0]["title"], "Twice lived again");
    }
}

/// A note written mid-paging sorts above the boundary, so the remaining
/// pages skip it and only the delta since the first page returns it.
#[tokio::test]
async fn keyset_pages_partition_the_corpus() {
    let (app, _guard) = notes_router().await;
    let mut expected: Vec<String> = Vec::new();
    for i in 0..10 {
        let note = create_note(&app, json!({ "title": format!("Note {i}") })).await;
        expected.push(note["id"].as_str().unwrap().to_owned());
        beat_timestamp_resolution();
    }
    expected.reverse();

    let mut seen: Vec<String> = Vec::new();
    let mut query = "?limit=3".to_string();
    let mut interloper = None;
    loop {
        let page = list(&app, &query).await;
        assert!(page["tombstones"].is_null());
        seen.extend(note_ids(&page).into_iter().map(str::to_owned));
        if interloper.is_none() {
            let note = create_note(&app, json!({ "title": "Interloper" })).await;
            interloper = Some((
                note["id"].as_str().unwrap().to_owned(),
                page["cursor"].as_i64().unwrap(),
            ));
        }
        let Some(next) = page["next"].as_str() else {
            break;
        };
        query = format!("?limit=3&after={}", next.replace('|', "%7C"));
    }

    assert_eq!(seen, expected);
    let (interloper, page_one_cursor) = interloper.unwrap();
    let closing = list(&app, &format!("?since={page_one_cursor}")).await;
    assert!(note_ids(&closing).contains(&interloper.as_str()));
}

#[tokio::test]
async fn list_params_that_break_a_rule_are_422() {
    let (app, _guard) = notes_router().await;
    let note = create_note(&app, json!({ "title": "Only note" })).await;
    let token = format!(
        "{}|{}",
        note["updated_at"].as_str().unwrap(),
        note["id"].as_str().unwrap()
    );

    for query in [
        "?since=1&limit=2",
        "?since=1&after=x",
        &format!("?after={}", token.replace('|', "%7C")),
        "?limit=2&after=nopipe",
        "?limit=2&after=%7C",
        // `u` isn't in the Crockford alphabet.
        &format!(
            "?limit=2&after=2026-01-01T00:00:00.000Z%7C{}",
            "u".repeat(26)
        ),
        // The timestamp of this id overflows 48 bits, so it's malformed
        // rather than absent.
        &format!(
            "?limit=2&after=2026-01-01T00:00:00.000Z%7C8{}",
            "0".repeat(25)
        ),
        &format!("?limit=2&after=short%7C{}", note["id"].as_str().unwrap()),
        // Under BINARY collation an uppercase id sorts before its lowercase
        // form, so it would start the page in the wrong place.
        &format!(
            "?limit=2&after={}",
            token.replace('|', "%7C").to_ascii_uppercase()
        ),
        &format!("?since={}", u64::MAX),
    ] {
        let (status, body) = send_json(&app, get(&format!("/api/notes{query}"))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{query}: {body}");
    }

    // A value that doesn't parse is the framework's 400.
    for query in ["?since=abc", "?since=-1"] {
        let (status, _) = send_json(&app, get(&format!("/api/notes{query}"))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
    }

    let empty = list(
        &app,
        &format!(
            "?limit=2&after=2026-01-01T00:00:00.000Z%7C{}",
            "0".repeat(26)
        ),
    )
    .await;
    assert_eq!(empty["notes"], json!([]));
    assert_eq!(empty["total"], 1);

    // To the client, a cursor below `since` means that the server was
    // restored from a backup.
    let ahead = list(&app, "?since=9999").await;
    assert_eq!(ahead["notes"], json!([]));
    assert_eq!(ahead["tombstones"], json!([]));
    assert!(ahead["cursor"].as_i64().unwrap() < 9999);
}

#[tokio::test]
async fn search_tolerates_malformed_and_empty_queries() {
    let (app, _guard) = notes_router().await;
    create_note(&app, json!({ "title": "Some note", "body": "some body" })).await;

    // %22 is a lone double quote, which FTS5 rejects.
    let (status, body) = send_json(&app, get("/api/search?q=%22unclosed")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "results": [] }));

    let (status, body) = send_json(&app, get("/api/search?q=")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "results": [] }));

    let (status, body) = send_json(&app, get("/api/search")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "results": [] }));
}

/// Sends a wrong `Content-Type`, which the server must ignore.
fn put_bytes(name: &str, bytes: Vec<u8>) -> Request<Body> {
    Request::put(format!("/api/blobs/{name}"))
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Body::from(bytes))
        .unwrap()
}

/// `GET /api/blobs/{name}` only serves a blob to a reader of a note whose body contains its hash.
async fn show(app: &Router, name: &str) {
    create_note(
        app,
        json!({ "title": format!("Shows {name}"), "body": format!("![]({name})\n") }),
    )
    .await;
}

#[tokio::test]
async fn blob_put_then_get_roundtrips_the_bytes() {
    let (app, _guard) = notes_router().await;
    let vector = vectors::of_ext("png");

    let (status, body) = send_json(&app, put_bytes(&vector.name, vector.bytes.clone())).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(body, json!({ "name": vector.name }));
    show(&app, &vector.name).await;

    let response = app
        .clone()
        .oneshot(get(&format!("/api/blobs/{}", vector.name)))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(
        headers[header::CACHE_CONTROL],
        "private, max-age=31536000, immutable"
    );
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    let served = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(served.to_vec(), vector.bytes);

    // The client's upload loop may send the same PUT again.
    let (status, _) = send_json(&app, put_bytes(&vector.name, vector.bytes)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_name_that_lies_about_its_bytes_is_a_422() {
    let (app, _guard) = notes_router().await;
    let png = vectors::of_ext("png");
    let jpg = vectors::of_ext("jpg");

    let (status, body) = send_json(&app, put_bytes(&jpg.name, png.bytes.clone())).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"], "bytes do not hash to the name");

    let mislabelled = png.name.replace(".png", ".gif");
    let (status, body) = send_json(&app, put_bytes(&mislabelled, png.bytes)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"], "bytes are not a gif image");

    let (status, body) = send_json(&app, put_bytes("not-a-name.png", b"whatever".to_vec())).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"], "malformed blob name");
}

#[tokio::test]
async fn an_over_cap_upload_is_a_json_413() {
    let (app, _guard) = notes_router().await;
    let png = vectors::of_ext("png");

    let mut oversized = png.bytes.clone();
    oversized.resize(DEFAULT_MAX_BLOB_BYTES + 1, 0);
    let (status, body) = send_json(&app, put_bytes(&png.name, oversized)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(body["error"].as_str().unwrap().contains("cap"));

    // The body-limit layer rejects a body this far over the cap.
    // `send_json` panics unless that 413 is JSON too.
    let mut past_the_layer = png.bytes;
    past_the_layer.resize(DEFAULT_MAX_BLOB_BYTES + 65_537, 0);
    let (status, body) = send_json(&app, put_bytes("whatever.png", past_the_layer)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!body["error"].as_str().unwrap().contains("cap"));
}

/// A 422 shows that both the handler's cap and the body-limit layer
/// admitted the body.
#[tokio::test]
async fn a_raised_cap_admits_bodies_past_the_default() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let mut state = AppState::new(db, test_media());
    state.media_max_bytes = DEFAULT_MAX_BLOB_BYTES * 2;
    let app = router(state);

    let garbage = vec![0u8; DEFAULT_MAX_BLOB_BYTES + 65_537];
    let name = format!("{}-4x2.png", "a".repeat(32));
    let (status, body) = send_json(&app, put_bytes(&name, garbage)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(!body["error"].as_str().unwrap().contains("cap"));
}

#[tokio::test]
async fn blob_gets_distinguish_a_bad_name_from_an_absent_one() {
    let (app, _guard) = notes_router().await;
    let png = vectors::of_ext("png");
    send_json(&app, put_bytes(&png.name, png.bytes.clone())).await;
    show(&app, &png.name).await;

    let (status, body) = send_json(&app, get("/api/blobs/nonsense")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"], "malformed blob name");

    let absent = format!("{}-4x2.png", "c".repeat(32));
    show(&app, &absent).await;
    let (status, body) = send_json(&app, get(&format!("/api/blobs/{absent}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));

    // Only the hash selects the object, so a name with other dimensions or
    // another extension resolves. The type must come from the bytes.
    let hash = png.name.split('-').next().unwrap();
    let aliased = format!("{hash}-99x50.jpeg");
    let response = app
        .clone()
        .oneshot(get(&format!("/api/blobs/{aliased}")))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
    let served = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(served.to_vec(), png.bytes);
}

#[tokio::test]
async fn spa_fallback_serves_index_but_api_still_404s_json() {
    let (db, _db_guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let dist = tempfile::tempdir().unwrap();
    std::fs::write(
        dist.path().join("index.html"),
        "<!doctype html><title>ashtwin</title>",
    )
    .unwrap();
    let app = router_with_web(AppState::new(db, test_media()), dist.path()).unwrap();

    for uri in ["/", "/some/route"] {
        let (status, body) = send(&app, get(uri)).await;
        assert_eq!(status, StatusCode::OK, "GET {uri}");
        assert!(
            String::from_utf8(body)
                .unwrap()
                .contains("<title>ashtwin</title>")
        );
    }

    let (status, body) = send_json(&app, get("/api/nope")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "error": "not found" }));
}

#[tokio::test]
async fn web_files_forbid_framing_and_sniffing_and_keep_their_cache_control() {
    let (db, _db_guard) = Db::connect_temp().await;
    let dist = tempfile::tempdir().unwrap();
    std::fs::write(dist.path().join("index.html"), "<!doctype html>").unwrap();
    let immutable = dist.path().join("_app/immutable");
    std::fs::create_dir_all(&immutable).unwrap();
    std::fs::write(immutable.join("start.js"), "").unwrap();
    let app = router_with_web(AppState::new(db, test_media()), dist.path()).unwrap();

    for (uri, cache_control) in [
        ("/", "no-cache"),
        ("/some/route", "no-cache"),
        (
            "/_app/immutable/start.js",
            "public, max-age=31536000, immutable",
        ),
    ] {
        let response = app.clone().oneshot(get(uri)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "GET {uri}");
        let headers = response.headers();
        assert_eq!(headers[header::CACHE_CONTROL], cache_control, "GET {uri}");
        assert_eq!(
            headers[header::CONTENT_SECURITY_POLICY],
            "frame-ancestors 'none'",
            "GET {uri}"
        );
        assert_eq!(
            headers[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff",
            "GET {uri}"
        );
    }

    let missing = app.oneshot(get("/_app/immutable/gone.js")).await.unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(missing.headers()[header::CACHE_CONTROL], "no-cache");
}

#[tokio::test]
async fn missing_web_dist_fails_at_router_construction() {
    let (db, _guard) = Db::connect_temp().await;
    let dist = tempfile::tempdir().unwrap();
    let err = router_with_web(AppState::new(db.clone(), test_media()), dist.path()).unwrap_err();
    assert!(err.to_string().contains("index.html"));

    let err =
        router_with_web(AppState::new(db, test_media()), &dist.path().join("nope")).unwrap_err();
    assert!(err.to_string().contains("nope"));
}
