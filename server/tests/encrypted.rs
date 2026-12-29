//! The two routes of an encrypted note's log, and what every other route returns for an
//! encrypted note. A note that another person owns is in `owners.rs`.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    clippy::needless_pass_by_value,
    reason = "request helpers take the json! value the caller just built"
)]

use std::net::SocketAddr;

use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{CONTENT, META};
use ashtwin_core::keys::encode::{Why, unhex};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, tungstenite};
use tower::ServiceExt;
use yrs::sync::{Message, SyncMessage};
use yrs::updates::encoder::Encode;
use yrs::{Map, ReadTxn, Text, Transact};

mod common;
mod keys_site;
mod passkey;
use common::test_media;
use keys_site::{KeySite, key_id, key_site};

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;
const KEY: &str = "0011223344556677";
const OTHER_KEY: &str = "8899aabbccddeeff";
const NOTE: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
const SECOND: &str = "01k0bbbbbbbbbbbbbbbbbbbbbb";

const OK: StatusCode = StatusCode::OK;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const INVALID: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const LOCKED: StatusCode = StatusCode::LOCKED;

/// The app with no sign-in and no key store, so the one user is `OWNER` and the routes skip
/// the catch-up.
struct Site {
    app: Router,
    db: Db,
    dir: tempfile::TempDir,
}

async fn app_without_keys() -> Site {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    Site {
        app: router(AppState::new(db.clone(), test_media())),
        db,
        dir: guard,
    }
}

async fn app() -> Site {
    let s = app_without_keys().await;
    newest_key(&s.db, OWNER, KEY).await;
    s
}

/// Writes the row that `keys::newest_key_id` reads.
async fn newest_key(db: &Db, user: &str, key_id: &str) {
    sqlx::query(
        "INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2) \
         ON CONFLICT (user_id) DO UPDATE SET key_id = excluded.key_id",
    )
    .bind(user)
    .bind(key_id)
    .execute(&db.writer)
    .await
    .unwrap();
}

async fn answer(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

async fn send(app: &Router, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder().method(method).uri(path);
    let request = if body.is_null() {
        request.body(Body::empty())
    } else {
        request
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
    };
    answer(app, request.unwrap()).await
}

async fn get(app: &Router, path: &str) -> (StatusCode, Value) {
    send(app, Method::GET, path, Value::Null).await
}

fn log(id: &str) -> String {
    format!("/api/notes/{id}/encrypted")
}

async fn post(app: &Router, id: &str, body: Value) -> (StatusCode, Value) {
    send(app, Method::POST, &log(id), body).await
}

fn value(key_id: &str, fill: u8, len: usize) -> Vec<u8> {
    let mut value = vec![0x01];
    value.extend(unhex(key_id).unwrap());
    value.resize(len, fill);
    value
}

fn b64(bytes: &[u8]) -> String {
    BASE64_STANDARD.encode(bytes)
}

fn update(fill: u8) -> Value {
    json!({ "blob": b64(&value(KEY, fill, 40)), "edit": true })
}

fn snapshot(through: i64, fill: u8) -> Value {
    json!({
        "through": through,
        "head": b64(&value(KEY, fill, 48)),
        "blob": b64(&value(KEY, fill, 64)),
    })
}

fn creating(mut body: Value) -> Value {
    body["create"] = json!(true);
    body
}

async fn create(app: &Router, id: &str) -> Value {
    let (status, stored) = post(app, id, creating(snapshot(-1, 1))).await;
    assert_eq!(status, OK, "{stored}");
    stored
}

fn after(stored: &Value) -> String {
    let tag = stored["tag"].as_str().unwrap();
    let tag = tag
        .replace('+', "%2B")
        .replace('/', "%2F")
        .replace('=', "%3D");
    format!("?after={}&tag={tag}", stored["seq"])
}

async fn count(db: &Db, table: &str) -> i64 {
    sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_post_answers_its_entry_and_a_get_answers_the_entries_after_a_cursor() {
    let s = app().await;
    let first = create(&s.app, NOTE).await;
    assert_eq!(first["seq"], 0);
    assert_eq!(
        BASE64_STANDARD
            .decode(first["tag"].as_str().unwrap())
            .unwrap()
            .len(),
        8
    );
    let (status, second) = post(&s.app, NOTE, update(2)).await;
    assert_eq!((status, &second["seq"]), (OK, &json!(1)));
    let (_, third) = post(&s.app, NOTE, update(3)).await;

    let (status, all) = get(&s.app, &format!("{}?after=-1", log(NOTE))).await;
    assert_eq!(status, OK, "{all}");
    let entry = |stored: &Value, through: Value, bytes: Vec<u8>| json!({ "seq": stored["seq"], "tag": stored["tag"], "through": through, "blob": b64(&bytes) });
    let entries = [
        entry(&first, json!(-1), value(KEY, 1, 64)),
        entry(&second, Value::Null, value(KEY, 2, 40)),
        entry(&third, Value::Null, value(KEY, 3, 40)),
    ];
    assert_eq!(all, json!({ "seq": 2, "entries": entries }));

    let (status, rest) = get(&s.app, &format!("{}{}", log(NOTE), after(&second))).await;
    assert_eq!(status, OK, "{rest}");
    assert_eq!(rest, json!({ "seq": 2, "entries": [entries[2]] }));

    let mut moved = second.clone();
    moved["tag"] = third["tag"].clone();
    let mut past = third.clone();
    past["seq"] = json!(3);
    for cursor in [moved, past] {
        let (status, reset) = get(&s.app, &format!("{}{}", log(NOTE), after(&cursor))).await;
        assert_eq!((status, reset), (OK, json!({ "reset": true })));
    }
}

#[tokio::test]
async fn a_body_or_a_query_of_another_shape_is_422() {
    let s = app().await;
    let first = create(&s.app, NOTE).await;
    let blob = b64(&value(KEY, 2, 40));
    let head = b64(&value(KEY, 2, 48));

    for body in [
        json!({ "blob": "not base64!", "edit": true }),
        json!({ "through": 0, "head": "not base64!", "blob": blob }),
        json!({ "blob": blob }),
        json!({ "blob": blob, "edit": null }),
        json!({ "blob": blob, "through": 0 }),
        json!({ "blob": blob, "head": head }),
        json!({ "blob": blob, "edit": true, "through": 0, "head": head }),
        json!({ "through": 0, "head": head }),
        json!({ "blob": blob, "edit": true, "title": "plain text" }),
    ] {
        let (status, refused) = post(&s.app, NOTE, body.clone()).await;
        assert_eq!(status, INVALID, "{body}: {refused}");
        assert!(refused["error"].is_string(), "{body}: {refused}");
    }

    let tag = first["tag"].as_str().unwrap().replace('=', "%3D");
    let short = b64(&[7; 7]);
    for query in [
        String::new(),
        "?after=".to_owned(),
        "?after=first".to_owned(),
        "?after=-2".to_owned(),
        format!("?after=-1&tag={tag}"),
        "?after=0".to_owned(),
        format!("?tag={tag}"),
        format!("?after=0&tag={short}"),
        "?after=0&tag=not-base64".to_owned(),
    ] {
        let (status, refused) = get(&s.app, &format!("{}{query}", log(NOTE))).await;
        assert_eq!(status, INVALID, "{query}: {refused}");
        assert!(refused["error"].is_string(), "{query}: {refused}");
    }

    // The statuses of these two are axum's `JsonRejection`s.
    let unparsed = Request::post(log(NOTE))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from("{\"blob\": "))
        .unwrap();
    assert_eq!(answer(&s.app, unparsed).await.0, StatusCode::BAD_REQUEST);
    let untyped = Request::post(log(NOTE))
        .body(Body::from(update(2).to_string()))
        .unwrap();
    let status = answer(&s.app, untyped).await.0;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(count(&s.db, "encrypted_log").await, 1);
}

#[tokio::test]
async fn a_value_under_another_key_than_the_newest_is_409_and_stores_nothing() {
    let s = app_without_keys().await;
    let (status, refused) = post(&s.app, NOTE, creating(snapshot(-1, 1))).await;
    assert_eq!(status, CONFLICT);
    assert_eq!(refused["key"], Value::Null);
    assert!(refused.get("key").is_some() && refused["error"].is_string());
    assert_eq!(count(&s.db, "notes").await, 0);

    newest_key(&s.db, OWNER, KEY).await;
    create(&s.app, NOTE).await;
    let good = || b64(&value(KEY, 1, 40));
    let other = || b64(&value(OTHER_KEY, 1, 40));
    let mut versioned = value(KEY, 1, 40);
    versioned[0] = 0x02;
    let short = b64(&value(KEY, 1, 36));
    let with = |blob: String, head: String| json!({ "through": 7, "head": head, "blob": blob });

    // Another format or a short value, then another key, then a `through` that isn't the last seq.
    for body in [with(b64(&versioned), other()), with(other(), short)] {
        let (status, refused) = post(&s.app, NOTE, body).await;
        assert_eq!(status, INVALID, "{refused}");
    }
    for body in [
        with(other(), good()),
        with(good(), other()),
        json!({ "blob": other(), "edit": true }),
    ] {
        let (status, refused) = post(&s.app, NOTE, body).await;
        assert_eq!((status, &refused["key"]), (CONFLICT, &json!(KEY)));
        assert!(refused.get("seq").is_none(), "{refused}");
    }
    let (status, refused) = post(&s.app, NOTE, with(good(), good())).await;
    assert_eq!((status, &refused["seq"]), (CONFLICT, &json!(0)));
    assert!(refused.get("key").is_none(), "{refused}");
    assert_eq!(count(&s.db, "encrypted_log").await, 1);
}

async fn next_key(site: &KeySite, person: &mut keys_site::Person) {
    let body = person
        .key_body(site, &person.browser, &person.device, Why::Age)
        .await;
    let status = site.post(&person.browser, "/api/keys/user", &body).await;
    assert_eq!(status, OK);
    person.took(&body);
}

/// The key list is one that the key routes made, so the id is as they write it.
#[tokio::test]
async fn the_newest_key_is_the_one_of_the_persons_newest_record() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let under = |n: i64, through: i64| {
        let bytes = b64(&value(&key_id(n), 1, 48));
        json!({ "through": through, "head": bytes, "blob": bytes })
    };

    let first = creating(under(1, -1));
    let (status, stored) = s.send(&ada.browser, Method::POST, &log(NOTE), &first).await;
    assert_eq!((status, &stored["seq"]), (OK, &json!(0)), "{stored}");
    next_key(&s, &mut ada).await;

    let (status, refused) = s
        .send(&ada.browser, Method::POST, &log(NOTE), &under(1, 0))
        .await;
    assert_eq!((status, &refused["key"]), (CONFLICT, &json!(key_id(2))));
    let (status, stored) = s
        .send(&ada.browser, Method::POST, &log(NOTE), &under(2, 0))
        .await;
    assert_eq!((status, &stored["seq"]), (OK, &json!(1)), "{stored}");
    let path = format!("{}?after=-1", log(NOTE));
    let (status, all) = s.get(&ada.browser, &path).await;
    assert_eq!((status, &all["seq"]), (OK, &json!(1)), "{all}");
}

#[tokio::test]
async fn both_routes_answer_503_while_a_person_is_behind_and_the_store_is_down() {
    let s = key_site().await;
    let (_, ada) = s.account("ada", 10).await;
    let (_, bob) = s.account("bob", 20).await;
    for who in [&ada, &bob] {
        newest_key(&s.db, &who.user, KEY).await;
    }
    // The store has an object of Ada's log that the database doesn't. A server that starts now
    // counts each person with a key as behind, and Bob's first request catches Bob up.
    let path = format!("log/{}/1", ada.user);
    let marker = r#"{"route":"marker","body":null}"#;
    s.store.plant(&path, marker).await;
    let s = s.again().await;
    let first = creating(snapshot(-1, 1));
    let (status, stored) = s.send(&bob, Method::POST, &log(SECOND), &first).await;
    assert_eq!(status, OK, "{stored}");
    s.store.down(true);

    let pull = format!("{}?after=-1", log(NOTE));
    let (status, _) = s.send(&ada, Method::POST, &log(NOTE), &first).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(s.get(&ada, &pull).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(count(&s.db, "notes").await, 1);
    // A shape that the route rejects is 422 before the catch-up.
    let (status, _) = s.send(&ada, Method::POST, &log(NOTE), &json!({})).await;
    assert_eq!(status, INVALID);
    assert_eq!(s.get(&ada, &log(NOTE)).await.0, INVALID);

    // Bob isn't behind, so these requests read nothing from the store.
    let (status, stored) = s.send(&bob, Method::POST, &log(SECOND), &update(2)).await;
    assert_eq!(status, OK, "{stored}");
    let pull = format!("{}?after=-1", log(SECOND));
    assert_eq!(s.get(&bob, &pull).await.0, OK);

    s.store.down(false);
    let (status, stored) = s.send(&ada, Method::POST, &log(NOTE), &first).await;
    assert_eq!(status, OK, "{stored}");
}

#[tokio::test]
async fn a_snapshot_of_3_mib_is_stored_and_a_blob_over_8_mib_is_413() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let state = value(KEY, 5, 3 << 20);
    let body = json!({ "through": 0, "head": b64(&value(KEY, 5, 48)), "blob": b64(&state) });
    let (status, stored) = post(&s.app, NOTE, body).await;
    assert_eq!((status, &stored["seq"]), (OK, &json!(1)), "{stored}");
    let (_, all) = get(&s.app, &format!("{}?after=-1", log(NOTE))).await;
    assert_eq!(all["entries"][0]["blob"], b64(&state));

    let large = json!({ "blob": b64(&value(KEY, 5, (8 << 20) + 1)), "edit": true });
    let (status, refused) = post(&s.app, NOTE, large).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(refused["error"].is_string(), "{refused}");
    assert_eq!(count(&s.db, "encrypted_log").await, 1);
}

#[tokio::test]
async fn a_create_answers_410_for_a_deleted_id_and_404_for_an_update() {
    let s = app().await;
    let (status, _) = post(&s.app, NOTE, creating(update(1))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, refused) = post(&s.app, NOTE, creating(snapshot(4, 1))).await;
    assert_eq!((status, &refused["seq"]), (CONFLICT, &json!(-1)));
    let (status, _) = post(&s.app, "not-an-id", creating(snapshot(-1, 1))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(count(&s.db, "notes").await, 0);

    create(&s.app, NOTE).await;
    let (status, row) = get(&s.app, &format!("/api/notes/{NOTE}")).await;
    assert_eq!(status, OK);
    assert_eq!(
        (&row["private"], &row["encrypted"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(row["owner"], OWNER);
    let (status, refused) = post(&s.app, NOTE, creating(snapshot(-1, 2))).await;
    assert_eq!((status, &refused["seq"]), (CONFLICT, &json!(0)));
    assert_eq!(count(&s.db, "notes").await, 1);

    let path = format!("/api/notes/{NOTE}");
    let (status, _) = send(&s.app, Method::DELETE, &path, Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for body in [creating(snapshot(-1, 1)), creating(update(1))] {
        assert_eq!(post(&s.app, NOTE, body).await.0, StatusCode::GONE);
    }
    assert_eq!(post(&s.app, NOTE, update(1)).await.0, StatusCode::NOT_FOUND);
    let (status, _) = get(&s.app, &format!("{}?after=-1", log(NOTE))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

async fn plain_note(app: &Router, title: &str, body: &str) -> String {
    let new = json!({ "title": title, "body": body });
    let (status, note) = send(app, Method::POST, "/api/notes", new).await;
    assert_eq!(status, StatusCode::CREATED, "{note}");
    note["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn both_log_routes_answer_423_for_a_note_that_is_not_encrypted() {
    let s = app().await;
    let plain = plain_note(&s.app, "Plain", "text").await;
    for body in [update(1), snapshot(0, 1), creating(snapshot(-1, 1))] {
        assert_eq!(post(&s.app, &plain, body).await.0, LOCKED);
    }
    let (status, _) = get(&s.app, &format!("{}?after=-1", log(&plain))).await;
    assert_eq!(status, LOCKED);
    assert_eq!(count(&s.db, "encrypted_log").await, 0);
}

#[tokio::test]
async fn a_delete_at_a_seq_deletes_only_at_the_last_seq() {
    let s = app().await;
    let plain = plain_note(&s.app, "Plain", "").await;
    create(&s.app, NOTE).await;
    post(&s.app, NOTE, update(2)).await;
    let delete = |id: &str, query: &str| {
        let path = format!("/api/notes/{id}{query}");
        let app = s.app.clone();
        async move { send(&app, Method::DELETE, &path, Value::Null).await }
    };

    let (status, refused) = delete(NOTE, "?if_seq=0").await;
    assert_eq!((status, &refused["seq"]), (CONFLICT, &json!(1)));
    let (status, refused) = delete(&plain, "?if_seq=0").await;
    assert_eq!(status, CONFLICT);
    assert!(refused.get("seq").is_none() && refused["error"].is_string());
    assert_eq!(delete(NOTE, "?if_seq=1&if_empty=true").await.0, INVALID);
    assert_eq!(
        delete(NOTE, "?if_seq=last").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(count(&s.db, "encrypted_log").await, 2);

    assert_eq!(delete(NOTE, "?if_seq=1").await.0, StatusCode::NO_CONTENT);
    assert_eq!(
        get(&s.app, &format!("/api/notes/{NOTE}")).await.0,
        StatusCode::GONE
    );
    assert_eq!(count(&s.db, "encrypted_log").await, 0);
    assert_eq!(get(&s.app, &format!("/api/notes/{plain}")).await.0, OK);
}

#[tokio::test]
async fn every_listing_and_the_note_route_have_the_row_with_its_head() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let plain = plain_note(&s.app, "Plain", "text").await;
    let head = b64(&value(KEY, 1, 48));
    let token = format!("2999-01-01T00:00:00.000Z|{NOTE}").replace('|', "%7C");
    for path in [
        "/api/notes".to_owned(),
        "/api/notes?limit=10".to_owned(),
        format!("/api/notes?limit=10&after={token}"),
        "/api/notes?since=0".to_owned(),
    ] {
        let (status, list) = get(&s.app, &path).await;
        assert_eq!(status, OK, "{path}: {list}");
        let rows = list["notes"].as_array().unwrap();
        let row = rows.iter().find(|row| row["id"] == NOTE).unwrap();
        assert_eq!(row["encrypted"], true, "{path}");
        assert_eq!((&row["head"], &row["head_seq"]), (&json!(head), &json!(0)));
        assert_eq!(
            (&row["title"], &row["body"], &row["seq"]),
            (&json!(""), &json!(""), &json!(0))
        );
        let other = rows.iter().find(|row| row["id"] == plain.as_str()).unwrap();
        for field in ["encrypted", "head", "head_seq", "ended"] {
            assert!(other.get(field).is_none(), "{path}: {field}");
        }
    }
    let (status, row) = get(&s.app, &format!("/api/notes/{NOTE}")).await;
    assert_eq!((status, &row["head"]), (OK, &json!(head)));
    assert_eq!(
        (&row["encrypted"], &row["head_seq"]),
        (&json!(true), &json!(0))
    );
}

async fn serve(app: &Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());
    addr
}

async fn sync_status(addr: SocketAddr, path: &str) -> StatusCode {
    match connect_async(format!("ws://{addr}{path}")).await {
        Ok((_, response)) => response.status(),
        Err(tungstenite::Error::Http(response)) => response.status(),
        Err(error) => panic!("the sync handshake failed: {error}"),
    }
}

#[tokio::test]
async fn the_socket_is_refused_before_the_upgrade() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let addr = serve(&s.app).await;
    for query in ["", "?create=1"] {
        let status = sync_status(addr, &format!("/sync/{NOTE}{query}")).await;
        assert_eq!(status, LOCKED, "{query}");
    }
    assert_eq!(count(&s.db, "updates").await, 0);
}

#[tokio::test]
async fn an_edit_and_a_delete_if_empty_are_423() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let path = format!("/api/notes/{NOTE}");
    for body in [json!({ "body": "plain text" }), json!({ "title": "Plain" })] {
        assert_eq!(send(&s.app, Method::PUT, &path, body).await.0, LOCKED);
    }
    let empty = format!("{path}?if_empty=true");
    let (status, _) = send(&s.app, Method::DELETE, &empty, Value::Null).await;
    assert_eq!(status, LOCKED);
    let (status, row) = get(&s.app, &path).await;
    assert_eq!(
        (status, &row["body"], &row["title"]),
        (OK, &json!(""), &json!(""))
    );
    assert_eq!(count(&s.db, "updates").await, 0);
}

#[tokio::test]
async fn a_delete_takes_the_row_and_its_log() {
    let s = app().await;
    create(&s.app, NOTE).await;
    post(&s.app, NOTE, update(2)).await;
    let path = format!("/api/notes/{NOTE}");
    let (status, _) = send(&s.app, Method::DELETE, &path, Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(get(&s.app, &path).await.0, StatusCode::GONE);
    assert_eq!(count(&s.db, "encrypted_log").await, 0);
    let (_, delta) = get(&s.app, "/api/notes?since=0").await;
    assert_eq!(delta["tombstones"], json!([NOTE]));
}

#[tokio::test]
async fn the_state_and_the_history_are_423() {
    let s = app().await;
    create(&s.app, NOTE).await;
    for route in ["state", "state?seq=0", "history"] {
        let (status, _) = get(&s.app, &format!("/api/notes/{NOTE}/{route}")).await;
        assert_eq!(status, LOCKED, "{route}");
    }
    assert_eq!(count(&s.db, "updates").await, 0);
}

#[tokio::test]
async fn the_states_route_leaves_the_note_out() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let plain = plain_note(&s.app, "Plain", "text").await;
    let ask = json!({ "notes": [{ "id": NOTE, "after": null }, { "id": plain, "after": null }] });
    let (status, answer) = send(&s.app, Method::POST, "/api/states", ask).await;
    assert_eq!(status, OK, "{answer}");
    let ids: Vec<&Value> = (answer["states"].as_array().unwrap().iter())
        .map(|state| &state["id"])
        .collect();
    assert_eq!(ids, [&json!(plain)]);
    assert_eq!((&answer["gone"], &answer["rest"]), (&json!([]), &json!([])));
}

#[tokio::test]
async fn no_search_link_or_title_finds_the_note() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let plain = plain_note(&s.app, "Plain", "plain text").await;

    let (_, hits) = get(&s.app, "/api/search?q=plain").await;
    let found: Vec<&Value> = (hits["results"].as_array().unwrap().iter())
        .map(|hit| &hit["id"])
        .collect();
    assert_eq!(found, [&json!(plain)]);
    for id in [NOTE, plain.as_str()] {
        let (status, links) = get(&s.app, &format!("/api/notes/{id}/backlinks")).await;
        assert_eq!(
            (status, links),
            (OK, json!({ "backlinks": [], "stubs": [] }))
        );
    }
    let (_, around) = get(&s.app, "/api/neighbors").await;
    assert_eq!(around["stubs"], json!([]));
    let (_, titles) = get(&s.app, "/api/titles?t=&t=Plain").await;
    assert_eq!(titles["titles"], json!([]));
    let (status, _) = send(
        &s.app,
        Method::POST,
        "/api/notes/discover",
        json!({ "title": "" }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(count(&s.db, "links").await, 0);
}

#[tokio::test]
async fn the_meta_and_the_readers_are_as_for_any_private_note() {
    let s = app().await;
    create(&s.app, NOTE).await;
    post(&s.app, NOTE, update(2)).await;
    let (status, meta) = get(&s.app, &format!("/api/notes/{NOTE}/meta")).await;
    assert_eq!((status, meta), (OK, json!({ "edits": 1, "found": null })));
    let (status, readers) = get(&s.app, &format!("/api/notes/{NOTE}/readers")).await;
    assert_eq!(
        (status, readers),
        (OK, json!({ "state": "private", "people": [] }))
    );
}

#[tokio::test]
async fn a_change_of_readers_is_423_and_writes_nothing() {
    let s = app().await;
    create(&s.app, NOTE).await;
    let path = format!("/api/notes/{NOTE}/readers");
    let row = || async {
        let row: (bool, bool, i64) =
            sqlx::query_as("SELECT private, encrypted, mirror_seq FROM notes WHERE id = ?1")
                .bind(NOTE)
                .fetch_one(&s.db.readers)
                .await
                .unwrap();
        row
    };
    let before = row().await;

    // The 422s that any note gets come before the 423.
    let unknown = json!({ "state": "shared", "people": ["nobody"] });
    assert_eq!(send(&s.app, Method::PUT, &path, unknown).await.0, INVALID);
    let mixed = json!({ "state": "public", "people": [] });
    assert_eq!(send(&s.app, Method::PUT, &path, mixed).await.0, INVALID);
    for state in ["public", "shared", "private"] {
        let (status, _) = send(&s.app, Method::PUT, &path, json!({ "state": state })).await;
        assert_eq!(status, LOCKED, "{state}");
    }
    assert_eq!(row().await, before);
    assert_eq!(count(&s.db, "updates").await, 0);
    assert_eq!(count(&s.db, "note_access").await, 0);
}

#[tokio::test]
async fn a_share_with_a_person_or_a_change_to_public_is_423_and_gives_nobody_the_note() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    s.account("bob", 20).await;
    let under = json!({
        "through": -1,
        "head": b64(&value(&key_id(1), 1, 48)),
        "blob": b64(&value(&key_id(1), 1, 64)),
        "create": true,
    });
    let (status, stored) = s.send(&ada.browser, Method::POST, &log(NOTE), &under).await;
    assert_eq!(status, OK, "{stored}");

    let path = format!("/api/notes/{NOTE}/readers");
    for body in [
        json!({ "state": "shared", "people": ["bob"] }),
        json!({ "state": "public" }),
    ] {
        let (status, _) = s.send(&ada.browser, Method::PUT, &path, &body).await;
        assert_eq!(status, LOCKED, "{body}");
    }
    let row: (bool, bool) = sqlx::query_as("SELECT private, encrypted FROM notes WHERE id = ?1")
        .bind(NOTE)
        .fetch_one(&s.db.readers)
        .await
        .unwrap();
    assert_eq!(row, (true, true));
    assert_eq!(count(&s.db, "note_access").await, 0);
}

/// Long enough that random bytes don't contain it, and lower case, as the word index stores it.
const MARK: &str = "qzxwvkelpmark";

/// A pad of random bytes stands in for AES-GCM, and more random bytes for its nonce and tag.
fn sealed(plain: &[u8]) -> String {
    let mut value = vec![0x01];
    value.extend(unhex(KEY).unwrap());
    value.extend(plain.iter().map(|byte| byte ^ rand::random::<u8>()));
    value.extend((0..28).map(|_| rand::random::<u8>()));
    b64(&value)
}

async fn columns_with(db: &Db, needle: &str) -> Vec<String> {
    let tables: Vec<String> =
        sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type = 'table'")
            .fetch_all(&db.readers)
            .await
            .unwrap();
    let mut found = Vec::new();
    for table in &tables {
        let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info(?1)")
            .bind(table)
            .fetch_all(&db.readers)
            .await
            .unwrap();
        for column in columns {
            let query = format!(
                "SELECT count(*) FROM \"{table}\" WHERE instr(lower(CAST(\"{column}\" AS TEXT)), ?1) > 0"
            );
            let n: i64 = sqlx::query_scalar(&query)
                .bind(needle)
                .fetch_one(&db.readers)
                .await
                .unwrap();
            if n > 0 {
                found.push(format!("{table}.{column}"));
            }
        }
    }
    found
}

async fn terms_with(db: &Db, needle: &str) -> i64 {
    let mut conn = db.readers.acquire().await.unwrap();
    sqlx::query(
        "CREATE VIRTUAL TABLE IF NOT EXISTS temp.terms USING fts5vocab(main, notes_fts, row)",
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query_scalar("SELECT count(*) FROM temp.terms WHERE instr(term, ?1) > 0")
        .bind(needle)
        .fetch_one(&mut *conn)
        .await
        .unwrap()
}

fn in_files(dir: &std::path::Path, needle: &str) -> (usize, usize) {
    let count = |file: &str| {
        let bytes = std::fs::read(dir.join(file)).unwrap_or_default();
        let windows = bytes.windows(needle.len());
        windows
            .filter(|window| *window == needle.as_bytes())
            .count()
    };
    (count("test.db"), count("test.db-wal"))
}

#[tokio::test]
async fn an_encrypted_create_and_three_edits_leave_no_plaintext_in_the_database() {
    let s = app().await;
    let doc = yrs::Doc::new();
    let text = doc.get_or_insert_text(CONTENT);
    let meta = doc.get_or_insert_map(META);
    {
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 0, &format!("the {MARK} grows"));
        meta.insert(&mut txn, "title", yrs::Any::from(format!("Kelp {MARK}")));
    }
    let state = doc
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    let head = json!({
        "title": format!("Kelp {MARK}"),
        "titled": true,
        "tags": [MARK],
        "body": format!("the {MARK} grows"),
        "images": {},
    });
    let first = json!({
        "through": -1,
        "head": sealed(head.to_string().as_bytes()),
        "blob": sealed(&state),
        "create": true,
    });
    let (status, stored) = post(&s.app, NOTE, first).await;
    assert_eq!(status, OK, "{stored}");
    for n in 0..3 {
        let before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            let end = text.len(&txn);
            text.insert(&mut txn, end, &format!(" and {MARK} {n}"));
        }
        let update = doc.transact().encode_state_as_update_v1(&before);
        let edit = json!({ "blob": sealed(&update), "edit": true });
        assert_eq!(post(&s.app, NOTE, edit).await.0, OK);
    }
    // A device whose copy of the note isn't encrypted yet may send a plaintext write.
    let plain = json!({ "title": format!("Kelp {MARK}"), "body": format!("the {MARK}") });
    let path = format!("/api/notes/{NOTE}");
    assert_eq!(send(&s.app, Method::PUT, &path, plain).await.0, LOCKED);
    let control = "qzxwvplaincontrol";
    plain_note(
        &s.app,
        &format!("Plain {control}"),
        &format!("the {control}"),
    )
    .await;

    assert_eq!(columns_with(&s.db, MARK).await, Vec::<String>::new());
    assert_eq!(terms_with(&s.db, MARK).await, 0);
    assert_eq!(in_files(s.dir.path(), MARK), (0, 0));
    assert!(!columns_with(&s.db, control).await.is_empty());
    assert!(terms_with(&s.db, control).await > 0);
    let (file, wal) = in_files(s.dir.path(), control);
    assert!(file + wal > 0);
}

/// The whole doc state, as a client sends it in its first update with content.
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

#[tokio::test]
async fn a_socket_that_was_open_at_the_create_makes_no_plaintext_note() {
    let s = app().await;
    let addr = serve(&s.app).await;
    let url = format!("ws://{addr}/sync/{NOTE}?create=1");
    let (mut socket, _) = connect_async(&url).await.unwrap();
    create(&s.app, NOTE).await;
    let opens_are_refused = || async {
        for query in ["", "?create=1"] {
            let status = sync_status(addr, &format!("/sync/{NOTE}{query}")).await;
            assert_eq!(status, LOCKED, "{query}");
        }
        let (status, _) = get(&s.app, &format!("/api/notes/{NOTE}/state")).await;
        assert_eq!(status, LOCKED);
    };

    // The server has the first socket's doc open at this point.
    opens_are_refused().await;
    let typed = Message::Sync(SyncMessage::Update(draft("Ideas", "plain text"))).encode_v1();
    socket.send(WsMessage::Binary(typed.into())).await.unwrap();
    let closed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Some(Ok(frame)) = socket.next().await {
            if frame.is_close() {
                break;
            }
        }
    });
    closed.await.expect("the socket closes");

    opens_are_refused().await;
    assert_eq!(count(&s.db, "updates").await, 0);
    let (_, row) = get(&s.app, &format!("/api/notes/{NOTE}")).await;
    assert_eq!(
        (&row["title"], &row["body"], &row["encrypted"]),
        (&json!(""), &json!(""), &json!(true))
    );
}
