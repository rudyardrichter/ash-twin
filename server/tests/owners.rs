//! Every note route treats a note its caller can't read as if it didn't
//! exist. A caller who found a note can only do what a finder may do.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::cell::{Cell, RefCell};
use std::net::SocketAddr;
use std::time::Duration;

use ashtwin_core::access::{self, Via};
use ashtwin_core::blobs::vectors;
use ashtwin_core::db::Db;
use ashtwin_core::docs::{CONTENT, META};
use ashtwin_server::sync::{MSG_ANSWERED, MSG_FOUND, MSG_HANDS};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite};
use tower::ServiceExt;
use yrs::encoding::read::{Cursor, Read};
use yrs::sync::{Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Any, GetString, Map, MapRef, Out, ReadTxn, Text, TextRef, Transact, Update};

mod auth_site;
mod common;
mod passkey;
use auth_site::{ORIGIN, Site, site};

struct Person {
    id: String,
    cookie: String,
}

struct Users {
    site: Site,
    ada: Person,
    bob: Person,
    cara: Person,
}

async fn users() -> Users {
    let site = site().await;
    let mut people = Vec::new();
    for handle in ["ada", "bob", "cara"] {
        let (user, cookie) = site.user(handle).await;
        people.push(Person {
            id: user.id.to_string(),
            cookie,
        });
    }
    let [ada, bob, cara] = people.try_into().ok().unwrap();
    Users {
        site,
        ada,
        bob,
        cara,
    }
}

impl Users {
    async fn send(
        &self,
        who: &Person,
        method: Method,
        path: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header(header::COOKIE, &who.cookie)
            .header(header::ORIGIN, ORIGIN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(if body.is_null() {
                Body::empty()
            } else {
                Body::from(body.to_string())
            })
            .unwrap();
        let res = self.site.app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn get(&self, who: &Person, path: &str) -> (StatusCode, Value) {
        self.send(who, Method::GET, path, Value::Null).await
    }

    async fn delete(&self, who: &Person, id: &str) -> StatusCode {
        self.send(
            who,
            Method::DELETE,
            &format!("/api/notes/{id}"),
            Value::Null,
        )
        .await
        .0
    }

    async fn create(&self, who: &Person, title: &str, body: &str) -> String {
        let (status, note) = self
            .send(
                who,
                Method::POST,
                "/api/notes",
                json!({ "title": title, "body": body }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{note}");
        note["id"].as_str().unwrap().to_owned()
    }

    async fn create_private(&self, who: &Person, title: &str, body: &str) -> String {
        let new = json!({ "title": title, "body": body, "private": true });
        let (status, note) = self.send(who, Method::POST, "/api/notes", new).await;
        assert_eq!(status, StatusCode::CREATED, "{note}");
        assert_eq!(note["private"], true);
        note["id"].as_str().unwrap().to_owned()
    }

    async fn set_readers(&self, who: &Person, id: &str, body: Value) -> (StatusCode, Value) {
        let path = format!("/api/notes/{id}/readers");
        self.send(who, Method::PUT, &path, body).await
    }

    async fn grant(&self, note: &str, to: &Person) {
        let mut txn = self.site.db.writer.begin().await.unwrap();
        assert!(
            access::grant(&mut txn, note, &to.id, Via::Follow, None)
                .await
                .unwrap()
        );
        txn.commit().await.unwrap();
    }

    async fn history(&self, who: &Person, id: &str) -> (Vec<u8>, Vec<Vec<u8>>) {
        let req = Request::get(format!("/api/notes/{id}/history"))
            .header(header::COOKIE, &who.cookie)
            .header(header::ORIGIN, ORIGIN)
            .body(Body::empty())
            .unwrap();
        let res = self.site.app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()[header::CONTENT_TYPE],
            "application/octet-stream"
        );
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        decode_history(&res.into_body().collect().await.unwrap().to_bytes())
    }
}

#[tokio::test]
async fn a_finder_reads_no_version_from_before_their_access() {
    let s = users().await;
    let id = s.create(&s.ada, "Diary", "a secret draft").await;
    let (status, _) = s
        .send(
            &s.ada,
            Method::PUT,
            &format!("/api/notes/{id}"),
            json!({ "body": "the public text" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    s.grant(&id, &s.bob).await;

    let at = |seq: &str| format!("/api/notes/{id}/state{seq}");
    assert_eq!(s.get(&s.ada, &at("?seq=0")).await.0, StatusCode::OK);
    assert_eq!(s.get(&s.bob, &at("?seq=0")).await.0, StatusCode::CONFLICT);
    assert_eq!(s.get(&s.bob, &at("?seq=1")).await.0, StatusCode::OK);
    assert_eq!(s.get(&s.bob, &at("")).await.0, StatusCode::OK);
    assert_eq!(s.get(&s.cara, &at("")).await.0, StatusCode::NOT_FOUND);
}

fn state_of(answer: &Value, id: &str) -> (Vec<Vec<u8>>, Value) {
    use base64::Engine;
    let note = (answer["states"].as_array().unwrap().iter())
        .find(|note| note["id"] == id)
        .unwrap_or_else(|| panic!("no state for {id}: {answer}"));
    let updates = (note["updates"].as_array().unwrap().iter())
        .map(|u| {
            base64::prelude::BASE64_STANDARD
                .decode(u.as_str().unwrap())
                .unwrap()
        })
        .collect();
    (updates, note["seq"].clone())
}

fn apply_all(doc: &yrs::Doc, updates: &[Vec<u8>]) -> String {
    let text = doc.get_or_insert_text(CONTENT);
    for update in updates {
        doc.transact_mut()
            .apply_update(Update::decode_v1(update).unwrap())
            .unwrap();
    }
    text.get_string(&doc.transact())
}

fn holds(update: &[u8], word: &str) -> bool {
    update.windows(word.len()).any(|w| w == word.as_bytes())
}

#[tokio::test]
async fn a_finder_never_gets_text_deleted_before_their_access() {
    let s = users().await;
    let id = s.create(&s.ada, "Diary", "the plan").await;
    let path = format!("/api/notes/{id}");
    for body in ["the plan secret", "the plan"] {
        let (status, _) = s
            .send(&s.ada, Method::PUT, &path, json!({ "body": body }))
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    s.grant(&id, &s.bob).await;

    let mut first = None;
    for after in [Value::Null, json!(0)] {
        let ask = json!({ "notes": [{ "id": id, "after": after }] });
        let (status, answer) = s.send(&s.bob, Method::POST, "/api/states", ask).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let (updates, seq) = state_of(&answer, &id);
        assert!(!updates.iter().any(|u| holds(u, "secret")), "after {after}");
        assert_eq!(apply_all(&yrs::Doc::new(), &updates), "the plan");
        first.get_or_insert((updates, seq));
    }

    let (status, _) = s
        .send(
            &s.ada,
            Method::PUT,
            &path,
            json!({ "body": "the plan later" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (updates, seq) = first.unwrap();
    let ask = json!({ "notes": [{ "id": id, "after": seq }] });
    let (_, answer) = s.send(&s.bob, Method::POST, "/api/states", ask).await;
    let (rows, _) = state_of(&answer, &id);
    assert!(rows.iter().any(|u| holds(u, "later")));
    let copy = yrs::Doc::new();
    apply_all(&copy, &updates);
    assert_eq!(apply_all(&copy, &rows), "the plan later");
}

fn decode_history(answer: &[u8]) -> (Vec<u8>, Vec<Vec<u8>>) {
    use yrs::encoding::read::{Cursor, Read};
    let mut cursor = Cursor::new(answer);
    let base = cursor.read_buf().unwrap().to_vec();
    let count: usize = cursor.read_var().unwrap();
    let sittings = (0..count)
        .map(|_| {
            let _at: u64 = cursor.read_var().unwrap();
            cursor.read_buf().unwrap().to_vec()
        })
        .collect();
    assert!(!cursor.has_content());
    (base, sittings)
}

#[tokio::test]
async fn history_follows_rights() {
    let s = users().await;
    let id = s.create(&s.ada, "Diary", "the plan").await;
    let path = format!("/api/notes/{id}");
    for body in ["the plan secret", "the plan"] {
        let (status, _) = s
            .send(&s.ada, Method::PUT, &path, json!({ "body": body }))
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    s.grant(&id, &s.bob).await;
    let (status, _) = s
        .send(
            &s.ada,
            Method::PUT,
            &path,
            json!({ "body": "the plan later" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let history = format!("/api/notes/{id}/history");
    assert_eq!(s.get(&s.cara, &history).await.0, StatusCode::NOT_FOUND);

    let (base, sittings) = s.history(&s.ada, &id).await;
    assert!(base.is_empty());
    assert!(sittings.iter().any(|u| holds(u, "secret")));
    assert_eq!(apply_all(&yrs::Doc::new(), &sittings), "the plan later");

    let (base, sittings) = s.history(&s.bob, &id).await;
    assert!(!holds(&base, "secret"));
    assert!(!sittings.iter().any(|u| holds(u, "secret")));
    let found = yrs::Doc::new();
    assert_eq!(apply_all(&found, &[base]), "the plan");
    assert_eq!(apply_all(&found, &sittings), "the plan later");
}

#[tokio::test]
async fn states_refuses_a_request_without_a_session_as_note_state_does() {
    let s = users().await;
    let id = s.create(&s.ada, "Plan", "the plan").await;
    let anonymous = |method: Method, uri: &str, body: Body| {
        Request::builder()
            .method(method)
            .uri(uri)
            .header(header::ORIGIN, ORIGIN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body)
            .unwrap()
    };
    let ask = json!({ "notes": [{ "id": id, "after": null }] }).to_string();
    let states = anonymous(Method::POST, "/api/states", Body::from(ask));
    let state = anonymous(
        Method::GET,
        &format!("/api/notes/{id}/state"),
        Body::empty(),
    );
    let states = s.site.app.clone().oneshot(states).await.unwrap().status();
    let state = s.site.app.clone().oneshot(state).await.unwrap().status();
    assert_eq!(states, StatusCode::UNAUTHORIZED);
    assert_eq!(states, state);
}

async fn serve(app: &Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());
    addr
}

fn sync_request(
    addr: SocketAddr,
    who: &Person,
    path: &str,
) -> tungstenite::handshake::client::Request {
    let mut req = format!("ws://{addr}{path}").into_client_request().unwrap();
    let headers = req.headers_mut();
    headers.insert(header::COOKIE, who.cookie.parse().unwrap());
    headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
    req
}

async fn sync_status(app: &Router, who: &Person, path: &str) -> StatusCode {
    let req = sync_request(serve(app).await, who, path);
    match connect_async(req).await {
        Ok((_, res)) => res.status(),
        Err(tungstenite::Error::Http(res)) => res.status(),
        Err(err) => panic!("sync handshake failed: {err}"),
    }
}

fn titles(list: &Value) -> Vec<&str> {
    list["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["title"].as_str().unwrap())
        .collect()
}

fn ids(hits: &Value) -> Vec<&str> {
    hits.as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect()
}

const KEY: &str = "0011223344556677";

fn first_snapshot() -> Value {
    use base64::Engine;
    let mut value = vec![0x01];
    value.extend(ashtwin_core::keys::encode::unhex(KEY).unwrap());
    value.resize(48, 0);
    let value = base64::prelude::BASE64_STANDARD.encode(value);
    json!({ "through": -1, "head": value, "blob": value, "create": true })
}

async fn encrypted_note(s: &Users, who: &Person, id: &str) {
    sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
        .bind(&who.id)
        .bind(KEY)
        .execute(&s.site.db.writer)
        .await
        .unwrap();
    let log = format!("/api/notes/{id}/encrypted");
    let (status, stored) = s.send(who, Method::POST, &log, first_snapshot()).await;
    assert_eq!(status, StatusCode::OK, "{stored}");
}

async fn discover_title(s: &Users, who: &Person, title: &str) -> (StatusCode, Value) {
    let body = json!({ "title": title });
    s.send(who, Method::POST, "/api/notes/discover", body).await
}

/// A note, and the details that only a reader of it can find.
#[derive(Clone, Copy)]
struct Probe<'a> {
    id: &'a str,
    title: &'a str,
    /// A word that no other note has.
    word: &'a str,
    /// An image that no other note shows.
    image: &'a str,
    /// A page of the walker's that a resolved link joins to the note.
    from: &'a str,
}

#[derive(Debug, PartialEq)]
struct Walk {
    note: Vec<(String, StatusCode, Value)>,
    lists: Vec<(String, Value)>,
}

/// Call it only as a user who doesn't own the note. As the owner, its `PUT /readers` makes the
/// note public.
async fn walk(s: &Users, who: &Person, probe: Probe<'_>) -> Walk {
    let Probe {
        id,
        title,
        word,
        image,
        from,
    } = probe;
    let mut note = Vec::new();
    for route in ["", "/backlinks", "/meta", "/state", "/history", "/readers"] {
        let (status, body) = s.get(who, &format!("/api/notes/{id}{route}")).await;
        note.push((format!("GET {route}"), status, body));
    }
    let (status, body) = s.get(who, &format!("/api/blobs/{image}")).await;
    note.push(("GET the blob".to_owned(), status, body));
    let (status, body) = discover(s, who, id, from).await;
    note.push(("POST /discover".to_owned(), status, body));
    let (status, body) = s.set_readers(who, id, json!({ "state": "public" })).await;
    note.push(("PUT /readers".to_owned(), status, body));
    let log = format!("/api/notes/{id}/encrypted");
    let (status, body) = s.get(who, &format!("{log}?after=-1")).await;
    note.push(("GET /encrypted".to_owned(), status, body));
    let (status, body) = s.send(who, Method::POST, &log, first_snapshot()).await;
    note.push(("POST /encrypted".to_owned(), status, body));
    for path in [format!("/sync/{id}"), format!("/sync/{id}?create=1")] {
        let status = sync_status(&s.site.app, who, &path).await;
        note.push((path, status, Value::Null));
    }

    let mut lists = Vec::new();
    for path in [
        "/api/notes".to_owned(),
        "/api/notes?limit=100".to_owned(),
        "/api/notes?limit=100&after=2999-01-01T00:00:00.000Z|01k0aaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        "/api/notes?since=0".to_owned(),
        format!("/api/search?q={word}"),
        format!("/api/titles?t={title}"),
        "/api/neighbors".to_owned(),
        format!("/api/notes/{from}/backlinks"),
    ] {
        let (status, mut body) = s.get(who, &path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        // Every write moves the cursor. A delta's rows come in no promised order, and its
        // tombstones list the notes that the walker lost.
        let list = body.as_object_mut().unwrap();
        list.remove("cursor");
        list.remove("tombstones");
        if let Some(rows) = list.get_mut("notes").and_then(Value::as_array_mut) {
            rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        }
        lists.push((path, body));
    }
    let ask = json!({ "notes": [{ "id": id, "after": null }] });
    let (status, states) = s.send(who, Method::POST, "/api/states", ask).await;
    assert_eq!(status, StatusCode::OK);
    lists.push(("POST /api/states".to_owned(), json!(ids(&states["states"]))));
    Walk { note, lists }
}

fn assert_hidden(walk: &Walk, id: &str) {
    for (route, status, body) in &walk.note {
        assert_eq!(*status, StatusCode::NOT_FOUND, "{route}: {body}");
    }
    for (route, body) in &walk.lists {
        assert!(!body.to_string().contains(id), "{route}: {body}");
    }
}

/// A new note route belongs in this walk.
#[tokio::test]
async fn bob_cannot_reach_adas_notes() {
    let s = users().await;
    let bobs = s
        .create(&s.bob, "Bob's page", "bob wrote this, see [[Journal]]")
        .await;
    let plan = s.create(&s.ada, "Plan", "the plan for the week").await;
    s.create(&s.ada, "Index", "see [[Plan]]").await;
    let doomed = s.create(&s.ada, "Doomed", "").await;
    assert_eq!(s.delete(&s.ada, &doomed).await, StatusCode::NO_CONTENT);
    let png = vectors::of_ext("png");
    let (status, _) = blob(&s, &s.ada, Method::PUT, &png.name, &png.bytes).await;
    assert_eq!(status, StatusCode::CREATED);
    let body = format!("saltmarsh, by [[Bob's page]]\n![]({})\n", png.name);
    let journal = s.create_private(&s.ada, "Journal", &body).await;
    // An encrypted note has no title and no text, so the walk probes for words that its
    // encrypted head could contain.
    let encrypted = "01k0cccccccccccccccccccccc".to_owned();
    encrypted_note(&s, &s.ada, &encrypted).await;

    for path in [
        "/api/notes",
        "/api/notes?limit=10",
        "/api/notes?limit=10&after=2999-01-01T00:00:00.000Z|01k0aaaaaaaaaaaaaaaaaaaaaa",
    ] {
        let (status, list) = s.get(&s.bob, path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(titles(&list), ["Bob's page"], "{path}");
        assert_eq!(list["total"], 1, "{path}");
    }
    let (_, delta) = s.get(&s.bob, "/api/notes?since=0").await;
    assert_eq!(titles(&delta), ["Bob's page"]);
    assert_eq!(delta["tombstones"], json!([]));

    let (_, results) = s.get(&s.bob, "/api/search?q=plan").await;
    assert_eq!(results["results"], json!([]));

    let (status, backlinks) = s.get(&s.bob, &format!("/api/notes/{bobs}/backlinks")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(backlinks, json!({ "backlinks": [], "stubs": [] }));

    for (id, title, word) in [
        (&plan, "Plan", "week"),
        (&journal, "Journal", "saltmarsh"),
        (&encrypted, "Secret", "secret"),
    ] {
        let probe = Probe {
            id,
            title,
            word,
            image: &png.name,
            from: &bobs,
        };
        assert_hidden(&walk(&s, &s.bob, probe).await, id);
        let note = format!("/api/notes/{id}");
        let (status, _) = s
            .send(&s.bob, Method::PUT, &note, json!({ "body": "defaced" }))
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{title}");
        assert_eq!(s.delete(&s.bob, id).await, StatusCode::NOT_FOUND);
        for condition in ["if_empty=true", "if_seq=0"] {
            let path = format!("{note}?{condition}");
            let (status, _) = s.send(&s.bob, Method::DELETE, &path, Value::Null).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{title}: {condition}");
        }
    }
    for title in ["Journal", "A page that nobody wrote"] {
        let (status, _) = discover_title(&s, &s.bob, title).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{title}");
    }
    let (_, list) = s.get(&s.bob, "/api/notes").await;
    assert_eq!(titles(&list), ["Bob's page"]);
    let ask = json!({ "notes": [{ "id": plan, "after": null }, { "id": doomed, "after": null }] });
    let (status, states) = s.send(&s.bob, Method::POST, "/api/states", ask).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        states,
        json!({ "states": [], "gone": [plan, doomed], "rest": [] })
    );

    let note = format!("/api/notes/{plan}");
    assert_eq!(
        sync_status(&s.site.app, &s.ada, &format!("/sync/{plan}")).await,
        StatusCode::SWITCHING_PROTOCOLS
    );
    let (status, mine) = s.get(&s.ada, &note).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(mine["body"], "the plan for the week");
    assert_eq!(mine["owner"], s.ada.id);
    let (_, list) = s.get(&s.ada, "/api/notes").await;
    // Rows can share a millisecond, and ids minted in one millisecond have no order.
    let mut adas = titles(&list);
    adas.sort_unstable();
    // The link in "Journal" gave Ada Bob's page. The encrypted note's row has no title.
    assert_eq!(adas, ["", "Bob's page", "Index", "Journal", "Plan"]);
    let log = format!("/api/notes/{encrypted}/encrypted?after=-1");
    let (status, log) = s.get(&s.ada, &log).await;
    assert_eq!((status, &log["seq"]), (StatusCode::OK, &json!(0)));
    let (_, delta) = s.get(&s.ada, "/api/notes?since=0").await;
    assert_eq!(delta["tombstones"], json!([doomed]));
    let (_, backlinks) = s.get(&s.ada, &format!("{note}/backlinks")).await;
    assert_eq!(backlinks["backlinks"][0]["title"], "Index");
    assert_eq!(backlinks["backlinks"][0]["owner"], s.ada.id);
    assert_eq!(backlinks["stubs"], json!([]));
    let (_, results) = s.get(&s.ada, "/api/search?q=plan").await;
    assert_eq!(results["results"].as_array().unwrap().len(), 2);
    assert_eq!(results["results"][0]["owner"], s.ada.id);

    let new = json!({ "title": "Journal" });
    let (status, twin) = s.send(&s.bob, Method::POST, "/api/notes", new).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(twin["owner"], s.bob.id);
}

#[tokio::test]
async fn a_title_discovers_a_public_note_and_grants_it() {
    let s = users().await;
    let plan = s.create(&s.ada, "Plan", "the plan for the week").await;

    for title in ["A page that nobody wrote", ""] {
        let (status, _) = discover_title(&s, &s.bob, title).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{title}");
    }
    let (status, _) = s
        .send(&s.bob, Method::POST, "/api/notes/discover", json!({}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    for method in [Method::GET, Method::PUT, Method::DELETE] {
        let (status, body) = s
            .send(&s.bob, method.clone(), "/api/notes/discover", json!({}))
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
        assert_eq!(body["error"], "not found", "{method}");
    }
    let (_, list) = s.get(&s.bob, "/api/notes").await;
    assert_eq!(list["total"], 0);
    assert_eq!(
        s.get(&s.bob, &format!("/api/notes/{plan}")).await.0,
        StatusCode::NOT_FOUND
    );

    let (status, found) = discover_title(&s, &s.bob, "plan").await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(
        (&found["id"], &found["owner"]),
        (&json!(plan), &json!(s.ada.id))
    );
    assert_eq!(found["body"], "the plan for the week");
    let (_, list) = s.get(&s.bob, "/api/notes").await;
    assert_eq!(titles(&list), ["Plan"]);
    let (_, meta) = s.get(&s.bob, &format!("/api/notes/{plan}/meta")).await;
    assert_eq!(meta["found"]["via"], "palette");

    // The owner gets the row and no grant.
    let (status, own) = discover_title(&s, &s.ada, "Plan").await;
    assert_eq!((status, &own["id"]), (StatusCode::OK, &json!(plan)));
    let (_, meta) = s.get(&s.ada, &format!("/api/notes/{plan}/meta")).await;
    assert_eq!(meta["found"], Value::Null);
}

async fn blob(
    s: &Users,
    who: &Person,
    method: Method,
    name: &str,
    bytes: &[u8],
) -> (StatusCode, Vec<u8>) {
    let req = Request::builder()
        .method(method)
        .uri(format!("/api/blobs/{name}"))
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, ORIGIN)
        .body(Body::from(bytes.to_vec()))
        .unwrap();
    let res = s.site.app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    (
        status,
        res.into_body().collect().await.unwrap().to_bytes().to_vec(),
    )
}

#[tokio::test]
async fn a_blob_follows_its_notes() {
    let s = users().await;
    let png = vectors::of_ext("png");
    let absent = format!("{}-4x2.png", "c".repeat(32));
    let (status, _) = blob(&s, &s.ada, Method::PUT, &png.name, &png.bytes).await;
    assert_eq!(status, StatusCode::CREATED);
    let image = format!("![]({})", png.name);
    let adas = s
        .create(
            &s.ada,
            "Tidepools",
            &format!("low tide\n{image}\n![]({absent})\n"),
        )
        .await;
    let shown = (StatusCode::OK, png.bytes.clone());

    assert_eq!(blob(&s, &s.ada, Method::GET, &png.name, &[]).await, shown);
    let missing = blob(&s, &s.ada, Method::GET, &absent, &[]).await;
    assert_eq!(missing.0, StatusCode::NOT_FOUND);
    assert_eq!(blob(&s, &s.bob, Method::GET, &png.name, &[]).await, missing);

    s.grant(&adas, &s.bob).await;
    assert_eq!(blob(&s, &s.bob, Method::GET, &png.name, &[]).await, shown);

    s.create(&s.bob, "Rockpools", &format!("{image}\n")).await;
    assert_eq!(s.delete(&s.ada, &adas).await, StatusCode::NO_CONTENT);
    assert_eq!(blob(&s, &s.bob, Method::GET, &png.name, &[]).await, shown);
    assert_eq!(blob(&s, &s.ada, Method::GET, &png.name, &[]).await, missing);
}

const OLD_KEY: &str = "8899aabbccddeeff";

async fn newest_key(s: &Users, who: &Person, key_id: &str) {
    sqlx::query(
        "INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2) \
         ON CONFLICT (user_id) DO UPDATE SET key_id = excluded.key_id",
    )
    .bind(&who.id)
    .bind(key_id)
    .execute(&s.site.db.writer)
    .await
    .unwrap();
}

/// The server only reads the first nine bytes of an encrypted image, so the rest is filler.
fn encrypted_image(key_id: &str, fill: u8, len: usize) -> (String, Vec<u8>) {
    use ashtwin_core::keys::encode::{hex, sha256, unhex};
    let mut bytes = vec![0x01];
    bytes.extend(unhex(key_id).unwrap());
    bytes.resize(len, fill);
    (format!("{}.enc", hex(&sha256(&bytes)[..16])), bytes)
}

async fn put_image(s: &Users, who: &Person, name: &str, bytes: &[u8]) -> (StatusCode, Value) {
    let (status, body) = blob(s, who, Method::PUT, name, bytes).await;
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

#[tokio::test]
async fn an_encrypted_image_is_stored_under_the_newest_key() {
    let s = users().await;
    let (name, bytes) = encrypted_image(KEY, 7, 64);

    let (status, said) = put_image(&s, &s.ada, &name, &bytes).await;
    assert_eq!(status, StatusCode::CONFLICT, "a person with no key list");
    assert_eq!(said["key"], Value::Null);

    newest_key(&s, &s.ada, KEY).await;
    let (status, said) = put_image(&s, &s.ada, &name, &bytes).await;
    assert_eq!((status, &said["name"]), (StatusCode::CREATED, &json!(name)));
    let (status, _) = put_image(&s, &s.ada, &name, &bytes).await;
    assert_eq!(status, StatusCode::OK, "the same bytes again");
    let stored = blob(&s, &s.ada, Method::GET, &name, &[]).await;
    assert_eq!(stored, (StatusCode::OK, bytes.clone()));

    let (short_name, short) = encrypted_image(KEY, 7, 36);
    let (status, _) = put_image(&s, &s.ada, &short_name, &short).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "36 bytes");
    let (other_name, mut other) = encrypted_image(KEY, 8, 64);
    let (status, _) = put_image(&s, &s.ada, &other_name, &bytes).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a wrong hash");
    other[0] = 0x02;
    let renamed = {
        use ashtwin_core::keys::encode::{hex, sha256};
        format!("{}.enc", hex(&sha256(&other)[..16]))
    };
    let (status, _) = put_image(&s, &s.ada, &renamed, &other).await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "another first byte"
    );

    let (old_name, old) = encrypted_image(OLD_KEY, 7, 64);
    let (status, said) = put_image(&s, &s.ada, &old_name, &old).await;
    assert_eq!((status, &said["key"]), (StatusCode::CONFLICT, &json!(KEY)));
    let absent = blob(&s, &s.ada, Method::GET, &old_name, &[]).await;
    assert_eq!(absent.0, StatusCode::NOT_FOUND, "a refused image is stored");
    for (refused, why) in [(&short_name, "short"), (&renamed, "first byte")] {
        let got = blob(&s, &s.ada, Method::GET, refused, &[]).await;
        assert_eq!(got.0, StatusCode::NOT_FOUND, "{why}");
    }

    // The largest image that can be pasted, with what encryption adds to it.
    let (largest_name, largest) = encrypted_image(KEY, 9, 10_485_760 + 37);
    let (status, _) = put_image(&s, &s.ada, &largest_name, &largest).await;
    assert_eq!(status, StatusCode::CREATED);
    let (over_name, over) = encrypted_image(KEY, 9, 10_485_760 + 38);
    let (status, _) = put_image(&s, &s.ada, &over_name, &over).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

async fn fetch_image(
    s: &Users,
    who: &Person,
    name: &str,
) -> (StatusCode, [Option<String>; 3], Vec<u8>) {
    let req = Request::builder()
        .uri(format!("/api/blobs/{name}"))
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, ORIGIN)
        .body(Body::empty())
        .unwrap();
    let res = s.site.app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = [
        header::CONTENT_TYPE,
        header::CACHE_CONTROL,
        header::X_CONTENT_TYPE_OPTIONS,
    ]
    .map(|name| {
        res.headers()
            .get(name)
            .map(|v| v.to_str().unwrap().to_owned())
    });
    let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, bytes)
}

#[tokio::test]
async fn an_encrypted_image_is_served_to_anyone_and_a_plain_one_is_not() {
    let s = users().await;
    newest_key(&s, &s.ada, KEY).await;
    let (name, bytes) = encrypted_image(KEY, 7, 64);
    let (status, _) = put_image(&s, &s.ada, &name, &bytes).await;
    assert_eq!(status, StatusCode::CREATED);

    // No note of Bob's has the image, and the bytes are under a key that Bob doesn't have.
    let (status, headers, got) = fetch_image(&s, &s.bob, &name).await;
    assert_eq!((status, got), (StatusCode::OK, bytes));
    assert_eq!(
        headers,
        [
            "application/octet-stream",
            "private, max-age=31536000, immutable",
            "nosniff"
        ]
        .map(|v| Some(v.to_owned()))
    );

    let png = vectors::of_ext("png");
    let (status, _) = put_image(&s, &s.ada, &png.name, &png.bytes).await;
    assert_eq!(status, StatusCode::CREATED);
    s.create(&s.ada, "Tidepools", &format!("![]({})\n", png.name))
        .await;
    let absent = fetch_image(&s, &s.ada, &format!("{}.enc", "c".repeat(32))).await;
    assert_eq!(absent.0, StatusCode::NOT_FOUND);
    let plain_as_encrypted = format!("{}.enc", png.name.split_at(32).0);
    for who in [&s.ada, &s.bob] {
        assert_eq!(fetch_image(&s, who, &plain_as_encrypted).await, absent);
    }

    // A line of the caller's note has the hash of the encrypted image.
    let line = format!("{}-4x2.png", name.split_at(32).0);
    s.create(&s.ada, "Shells", &format!("![]({line})\n")).await;
    let missing = fetch_image(&s, &s.ada, &format!("{}-4x2.png", "c".repeat(32))).await;
    assert_eq!(missing.0, StatusCode::NOT_FOUND);
    assert_eq!(fetch_image(&s, &s.ada, &line).await, missing);
}

#[tokio::test]
async fn discovery_matrix_reads() {
    let s = users().await;
    let bobs = s.create(&s.bob, "Bob's page", "bob wrote this").await;
    // Timestamps have millisecond precision, and the listing order is asserted.
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    let shared = s.create(&s.ada, "Shared plan", "a plan for everyone").await;
    let private = s
        .create(&s.ada, "Private plan", "the plan links [[Bob's page]]")
        .await;
    s.grant(&shared, &s.bob).await;

    let (_, list) = s.get(&s.bob, "/api/notes").await;
    assert_eq!(titles(&list), ["Shared plan", "Bob's page"]);
    assert_eq!(list["total"], 2);
    assert_eq!(list["notes"][0]["owner"], s.ada.id);
    let cursor = list["cursor"].clone();

    let (_, first) = s.get(&s.bob, "/api/notes?limit=1").await;
    assert_eq!(titles(&first), ["Shared plan"]);
    assert_eq!(first["total"], 2);
    let next = first["next"].as_str().unwrap();
    let (_, second) = s
        .get(&s.bob, &format!("/api/notes?limit=1&after={next}"))
        .await;
    assert_eq!(titles(&second), ["Bob's page"]);
    assert_eq!(second["total"], 2);

    let (_, delta) = s.get(&s.bob, "/api/notes?since=0").await;
    let mut seen = titles(&delta);
    seen.sort_unstable();
    assert_eq!(seen, ["Bob's page", "Shared plan"]);
    assert_eq!(delta["total"], 2);

    let (_, results) = s.get(&s.bob, "/api/search?q=plan").await;
    assert_eq!(ids(&results["results"]), [shared.as_str()]);
    assert_eq!(results["results"][0]["owner"], s.ada.id);

    let (status, note) = s.get(&s.bob, &format!("/api/notes/{shared}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["body"], "a plan for everyone");
    assert_eq!(note["owner"], s.ada.id);
    let (status, _) = s.get(&s.bob, &format!("/api/notes/{private}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = s
        .get(&s.bob, &format!("/api/notes/{shared}/backlinks"))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = s
        .get(&s.bob, &format!("/api/notes/{private}/backlinks"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (_, backlinks) = s.get(&s.bob, &format!("/api/notes/{bobs}/backlinks")).await;
    assert_eq!(backlinks["backlinks"], json!([]));
    assert_eq!(
        backlinks["stubs"],
        json!([{ "id": private, "title": "Private plan", "owner": s.ada.id }])
    );

    assert_eq!(s.delete(&s.bob, &shared).await, StatusCode::FORBIDDEN);
    assert_eq!(s.delete(&s.bob, &private).await, StatusCode::NOT_FOUND);

    let (_, caras) = s.get(&s.cara, "/api/notes").await;
    assert_eq!(caras["total"], 0);
    let (status, _) = s.get(&s.cara, &format!("/api/notes/{shared}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    assert_eq!(s.delete(&s.ada, &shared).await, StatusCode::NO_CONTENT);
    let (_, after) = s.get(&s.bob, &format!("/api/notes?since={cursor}")).await;
    assert_eq!(after["notes"], json!([]));
    assert_eq!(after["tombstones"], json!([shared]));
    assert_eq!(after["total"], 1);
}

const WAIT: Duration = Duration::from_secs(5);

struct Socket {
    doc: yrs::Doc,
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl Socket {
    async fn open(addr: SocketAddr, who: &Person, path: &str) -> Socket {
        let (ws, _) = connect_async(sync_request(addr, who, path)).await.unwrap();
        let mut socket = Socket {
            doc: yrs::Doc::new(),
            ws,
        };
        socket.settle().await;
        socket
    }

    async fn edit(&mut self, f: impl FnOnce(&mut yrs::TransactionMut, &TextRef, &MapRef)) {
        let text = self.doc.get_or_insert_text(CONTENT);
        let meta = self.doc.get_or_insert_map(META);
        let before = self.doc.transact().state_vector();
        f(&mut self.doc.transact_mut(), &text, &meta);
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        let frame = Message::Sync(SyncMessage::Update(update)).encode_v1();
        self.ws.send(WsMessage::Binary(frame.into())).await.unwrap();
    }

    fn title(&self) -> Option<String> {
        let meta = self.doc.get_or_insert_map(META);
        match meta.get(&self.doc.transact(), "title") {
            Some(Out::Any(Any::String(title))) => Some(title.to_string()),
            _ => None,
        }
    }

    fn text(&self) -> String {
        let text = self.doc.get_or_insert_text(CONTENT);
        text.get_string(&self.doc.transact())
    }

    fn taken(&self) -> Option<String> {
        let meta = self.doc.get_or_insert_map(META);
        let Some(Out::Any(Any::Map(taken))) = meta.get(&self.doc.transact(), "taken") else {
            return None;
        };
        match taken.get("id") {
            Some(Any::String(id)) => Some(id.to_string()),
            _ => None,
        }
    }

    async fn ended(mut self) {
        let closed = async { while let Some(Ok(_)) = self.ws.next().await {} };
        tokio::time::timeout(WAIT, closed)
            .await
            .expect("the server left the socket open");
    }

    async fn pump_until(&mut self, done: impl Fn(&[Message]) -> bool) {
        tokio::time::timeout(WAIT, async {
            loop {
                let frame = match self.ws.next().await {
                    Some(Ok(WsMessage::Binary(frame))) => frame,
                    Some(Ok(_)) => continue,
                    other => panic!("socket ended mid-pump: {other:?}"),
                };
                let mut decoder = DecoderV1::from(frame.as_ref());
                let messages: Vec<Message> = MessageReader::new(&mut decoder)
                    .collect::<Result<_, _>>()
                    .unwrap();
                for message in &messages {
                    if let Message::Sync(
                        SyncMessage::SyncStep2(update) | SyncMessage::Update(update),
                    ) = message
                    {
                        self.doc
                            .transact_mut()
                            .apply_update(Update::decode_v1(update).unwrap())
                            .unwrap();
                    }
                }
                if done(&messages) {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for sync frames");
    }

    async fn pump_until_title(&mut self, title: &str) {
        while self.title().as_deref() != Some(title) {
            self.pump_until(|_| true).await;
        }
    }

    /// The server handles a socket's frames in order, so its reply to a sync-step-1 comes after
    /// every commit this socket's earlier updates made, writebacks included. Returns the found
    /// pushes that arrived before it.
    async fn settle(&mut self) -> Vec<Value> {
        let step1 =
            Message::Sync(SyncMessage::SyncStep1(self.doc.transact().state_vector())).encode_v1();
        self.ws.send(WsMessage::Binary(step1.into())).await.unwrap();
        self.pump_found(|messages| {
            messages
                .iter()
                .any(|m| matches!(m, Message::Sync(SyncMessage::SyncStep2(_))))
        })
        .await
    }

    /// A doc's fan-out is FIFO, so a push sent before the edit that wrote `marker` is counted.
    async fn answers_until(&mut self, marker: &str) -> Vec<String> {
        let answers = RefCell::new(Vec::new());
        while !self.text().contains(marker) {
            self.pump_until(|messages| {
                for message in messages {
                    if let Message::Custom(MSG_ANSWERED, title) = message {
                        let title = String::from_utf8(title.clone()).unwrap();
                        answers.borrow_mut().push(title);
                    }
                }
                true
            })
            .await;
        }
        answers.into_inner()
    }

    async fn pump_found(&mut self, done: impl Fn(&[Message]) -> bool) -> Vec<Value> {
        let found = RefCell::new(Vec::new());
        self.pump_until(|messages| {
            for message in messages {
                if let Message::Custom(MSG_FOUND, json) = message {
                    found
                        .borrow_mut()
                        .push(serde_json::from_slice(json).unwrap());
                }
            }
            done(messages)
        })
        .await;
        found.into_inner()
    }
}

async fn log_len(db: &Db, note: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM updates WHERE note_id = ?1")
        .bind(note)
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

/// The socket doesn't reply to an update, so a test polls the log for the commit.
async fn await_log(db: &Db, note: &str, rows: i64) {
    tokio::time::timeout(WAIT, async {
        while log_len(db, note).await < rows {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("note {note} never reached {rows} log rows"));
    assert_eq!(log_len(db, note).await, rows);
}

async fn renames(db: &Db) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM renames")
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

#[tokio::test]
async fn shared_page_sockets() {
    let s = users().await;
    let shared = s.create(&s.ada, "Shared", "for bob").await;
    let private = s.create(&s.ada, "Private", "for ada").await;
    s.grant(&shared, &s.bob).await;

    let sync = |id: &str| format!("/sync/{id}");
    assert_eq!(
        sync_status(&s.site.app, &s.bob, &sync(&shared)).await,
        StatusCode::SWITCHING_PROTOCOLS
    );
    assert_eq!(
        sync_status(&s.site.app, &s.bob, &sync(&private)).await,
        StatusCode::NOT_FOUND
    );
    for id in [&shared, &private] {
        assert_eq!(
            sync_status(&s.site.app, &s.bob, &format!("{}?create=1", sync(id))).await,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        sync_status(&s.site.app, &s.cara, &sync(&shared)).await,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn a_finder_cannot_retitle() {
    const MINTED: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;

    // A retitle of a linked note journals a rename.
    s.create(&s.ada, "Index", "see [[Plan]] and [[Hello there]]")
        .await;
    let plan = s.create(&s.ada, "Plan", "the plan").await;
    s.grant(&plan, &s.bob).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{plan}")).await;
    bob.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Bob's plan");
    })
    .await;
    // His update and the restore, as adjacent rows of one commit.
    await_log(db, &plan, 3).await;
    bob.pump_until_title("Plan").await;
    let (_, note) = s.get(&s.ada, &format!("/api/notes/{plan}")).await;
    assert_eq!(note["title"], "Plan");

    let mut ada = Socket::open(addr, &s.ada, &format!("/sync/{MINTED}?create=1")).await;
    ada.edit(|txn, text, _| text.insert(txn, 0, "Hello there\nmore"))
        .await;
    await_log(db, MINTED, 1).await;
    s.grant(MINTED, &s.bob).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{MINTED}")).await;
    bob.edit(|txn, text, _| text.insert(txn, 0, "Big ")).await;
    await_log(db, MINTED, 2).await;
    bob.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Big Hello there");
    })
    .await;
    // His update and the removal, as adjacent rows of one commit.
    await_log(db, MINTED, 4).await;
    let (_, note) = s.get(&s.ada, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(note["title"], "Big Hello there");
    assert_eq!(note["titled"], false);
    assert_eq!(note["body"], "Big Hello there\nmore");
    assert_eq!(renames(db).await, 0);

    // A row whose title differs from its doc's is the state a collision leaves.
    let pools = s.create(&s.ada, "Tidepools", "low tide").await;
    sqlx::query("UPDATE notes SET title = 'Tidepools · 2' WHERE id = ?1")
        .bind(&pools)
        .execute(&db.writer)
        .await
        .unwrap();
    let holder = s.create(&s.cara, "Tidepools", "").await;
    let (status, _) = s
        .send(
            &s.cara,
            Method::PUT,
            &format!("/api/notes/{holder}"),
            json!({ "title": "Rockpools" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    s.grant(&pools, &s.bob).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{pools}")).await;
    bob.edit(|txn, text, _| text.insert(txn, 8, ", and herons"))
        .await;
    bob.settle().await;
    assert_eq!(log_len(db, &pools).await, 2);
    let (_, note) = s.get(&s.ada, &format!("/api/notes/{pools}")).await;
    assert_eq!(note["title"], "Tidepools");
    assert_eq!(note["body"], "low tide, and herons");
    assert_eq!(bob.title().as_deref(), Some("Tidepools"));
    assert_eq!(renames(db).await, 0);

    let note = format!("/api/notes/{plan}");
    for (change, status) in [
        (json!({ "body": "bob's plan" }), StatusCode::OK),
        (json!({ "tags": ["shared"] }), StatusCode::OK),
        (json!({ "title": "Bob's plan" }), StatusCode::FORBIDDEN),
        (
            json!({ "title": "Bob's plan", "body": "defaced" }),
            StatusCode::FORBIDDEN,
        ),
        (json!({ "title": "Plan" }), StatusCode::OK),
    ] {
        let (got, _) = s.send(&s.bob, Method::PUT, &note, change.clone()).await;
        assert_eq!(got, status, "{change}");
    }
    let (_, after) = s.get(&s.ada, &note).await;
    assert_eq!(after["title"], "Plan");
    assert_eq!(after["body"], "bob's plan");
    assert_eq!(after["tags"], json!(["shared"]));
}

#[tokio::test]
async fn the_last_editor_is_whoever_changed_the_row() {
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let plan = s.create(&s.ada, "Plan", "the plan").await;
    let path = format!("/api/notes/{plan}");
    let (_, created) = s.get(&s.ada, &path).await;
    assert_eq!(created["updated_by"], s.ada.id);
    s.grant(&plan, &s.bob).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{plan}")).await;

    tokio::time::sleep(Duration::from_millis(10)).await;
    bob.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Bob's plan");
    })
    .await;
    await_log(db, &plan, 3).await;
    bob.pump_until_title("Plan").await;
    let mut row = s.get(&s.ada, &path).await.1;
    // The restore is logged too, so only the row's log seq moved.
    row["seq"] = created["seq"].clone();
    assert_eq!(row, created);

    bob.edit(|txn, text, meta| {
        meta.insert(txn, "title", "Bob's plan");
        text.insert(txn, 8, ", with bob");
    })
    .await;
    await_log(db, &plan, 5).await;
    bob.pump_until_title("Plan").await;
    let (_, edited) = s.get(&s.ada, &path).await;
    assert_eq!(edited["title"], "Plan");
    assert_eq!(edited["body"], "the plan, with bob");
    assert_eq!(edited["updated_by"], s.bob.id);
    assert!(edited["updated_at"].as_str() > created["updated_at"].as_str());
    assert_eq!(bob.text(), "the plan, with bob");

    let (status, _) = s
        .send(&s.ada, Method::PUT, &path, json!({ "body": "ada's plan" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(s.get(&s.bob, &path).await.1["updated_by"], s.ada.id);
}

#[tokio::test]
async fn two_users_on_one_page_are_two_hands() {
    async fn hands(db: &Db, note: &str) -> Vec<(i64, String)> {
        sqlx::query_as("SELECT client_id, user_id FROM note_clients WHERE note_id = ?1")
            .bind(note)
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }
    fn id(socket: &Socket) -> i64 {
        i64::try_from(socket.doc.client_id().get()).unwrap()
    }

    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let page = s.create(&s.ada, "Page", "the page").await;
    s.grant(&page, &s.bob).await;
    let mut ada = Socket::open(addr, &s.ada, &format!("/sync/{page}")).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{page}")).await;
    let mut expected = hands(db, &page).await;
    assert_eq!(expected.len(), 1, "the seed's id");
    assert_eq!(expected[0].1, s.ada.id);

    ada.edit(|txn, text, _| text.insert(txn, 0, "ada's ")).await;
    await_log(db, &page, 2).await;
    bob.edit(|txn, text, _| text.insert(txn, 0, "bob's ")).await;
    await_log(db, &page, 3).await;
    expected.push((id(&ada), s.ada.id.clone()));
    expected.push((id(&bob), s.bob.id.clone()));
    let mut recorded = hands(db, &page).await;
    expected.sort();
    recorded.sort();
    assert_eq!(recorded, expected);

    let path = format!("/api/notes/{page}");
    let body = s.get(&s.bob, &path).await.1["body"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, _) = s
        .send(
            &s.bob,
            Method::PUT,
            &path,
            json!({ "body": format!("{body}!") }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let rest: Vec<_> = (hands(db, &page).await.into_iter())
        .filter(|hand| !expected.contains(hand))
        .collect();
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0].1, s.bob.id);

    let (status, _) = s
        .send(
            &s.ada,
            Method::PUT,
            &path,
            json!({ "body": "ada's new page" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let live: Vec<_> = (hands(db, &page).await.into_iter())
        .filter(|hand| !expected.contains(hand) && *hand != rest[0])
        .collect();
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].1, s.ada.id);
}

/// Each client id in a `hands` frame's buffer, with its user.
fn hands_named(payload: &[u8]) -> Vec<(u64, String)> {
    let mut cursor = Cursor::new(payload);
    let mut rows = Vec::new();
    for _ in 0..cursor.read_var::<u32>().unwrap() {
        let user = cursor.read_string().unwrap().to_owned();
        for _ in 0..cursor.read_var::<u32>().unwrap() {
            let client: u64 = cursor.read_var().unwrap();
            let _at: u64 = cursor.read_var().unwrap();
            rows.push((client, user.clone()));
        }
    }
    rows
}

#[tokio::test]
async fn hands_reach_every_reader() {
    let s = users().await;
    let addr = serve(&s.site.app).await;
    let page = s.create(&s.ada, "Page", "the page").await;
    s.grant(&page, &s.bob).await;
    let path = format!("/sync/{page}");
    let mut ada = Socket::open(addr, &s.ada, &path).await;
    let mut bob = Socket::open(addr, &s.bob, &path).await;
    bob.edit(|txn, text, _| text.insert(txn, 0, "bob's ")).await;
    let bobs = (bob.doc.client_id().get(), s.bob.id.clone());

    let named = Cell::new(false);
    ada.pump_until(|messages| {
        messages.iter().any(|message| match message {
            Message::Custom(MSG_HANDS, payload) => {
                named.set(named.get() || hands_named(payload).contains(&bobs));
                false
            }
            Message::Sync(SyncMessage::Update(_)) => {
                assert!(named.get(), "an update came before the frame naming its id");
                true
            }
            _ => false,
        })
    })
    .await;
    assert_eq!(ada.text(), "bob's the page");

    let (mut later, _) = connect_async(sync_request(addr, &s.ada, &path))
        .await
        .unwrap();
    let mut opening = Vec::new();
    tokio::time::timeout(WAIT, async {
        while !matches!(
            opening.last(),
            Some(Message::Sync(SyncMessage::SyncStep1(_)))
        ) {
            let Some(Ok(WsMessage::Binary(frame))) = later.next().await else {
                continue;
            };
            opening.push(Message::decode_v1(&frame).unwrap());
        }
    })
    .await
    .expect("the opening frames never reached a sync step 1");
    let [
        Message::Custom(MSG_HANDS, payload),
        Message::Sync(SyncMessage::SyncStep1(_)),
    ] = opening.as_slice()
    else {
        panic!("opening frames {opening:?}");
    };
    assert_eq!(hands_named(payload), [bobs]);
}

async fn found(db: &Db, note: &str, who: &Person) -> Option<(String, Option<String>)> {
    sqlx::query_as("SELECT via, from_note_id FROM note_access WHERE note_id = ?1 AND user_id = ?2")
        .bind(note)
        .bind(&who.id)
        .fetch_optional(&db.readers)
        .await
        .unwrap()
}

async fn discover(s: &Users, who: &Person, id: &str, from: &str) -> (StatusCode, Value) {
    s.send(
        who,
        Method::POST,
        &format!("/api/notes/{id}/discover"),
        json!({ "from": from }),
    )
    .await
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "the discovery routes share one fixture, read before and after the grants"
)]
async fn discovery_endpoints() {
    let s = users().await;
    let db = &s.site.db;
    // A title that resolves a link already waiting for it grants that link's writer access.
    let lagoon = s.create(&s.cara, "Lagoon", "still water").await;
    let walk = s
        .create(&s.bob, "Bob's walk", "down to the [[Lagoon]]")
        .await;
    let log = s
        .create(&s.cara, "Cara's log", "walked past [[Bob's walk]]")
        .await;
    let reeds = s.create(&s.cara, "Reeds", "around the [[Lagoon]]").await;
    let pools = s.create(&s.ada, "Tidepools", "low tide").await;
    let plan = s.create(&s.ada, "Plan", "see [[Tidepools]]").await;
    forget_link_grants(db).await;
    let (status, _) = s
        .send(
            &s.cara,
            Method::POST,
            "/api/me/onboard",
            json!({ "hue": 330 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let person = |who: &Person, handle: &str, hue: Value| json!({ "id": who.id, "handle": handle, "hue": hue });

    let (status, neighbors) = s.get(&s.bob, "/api/neighbors").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        neighbors,
        json!({
            "me": s.bob.id,
            "stubs": [
                { "id": log, "title": "Cara's log", "owner": s.cara.id, "to": [walk] },
                { "id": lagoon, "title": "Lagoon", "owner": s.cara.id, "to": [] },
            ],
            "people": [person(&s.bob, "bob", Value::Null), person(&s.cara, "cara", json!(330))],
        })
    );

    let (status, titles) = s
        .get(
            &s.bob,
            "/api/titles?t=Lagoon&t=lagoon&t=Lag&t=Tidepools&t=Bob%27s%20walk",
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        titles,
        json!({
            "titles": [{ "id": lagoon, "title": "Lagoon", "owner": s.cara.id, "visible": false }],
            "people": [person(&s.cara, "cara", json!(330))],
        })
    );
    let (status, none) = s.get(&s.bob, "/api/titles").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(none, json!({ "titles": [], "people": [] }));
    let many = (0..51)
        .map(|i| format!("t=T{i}"))
        .collect::<Vec<_>>()
        .join("&");
    let (status, _) = s.get(&s.bob, &format!("/api/titles?{many}")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, people) = s
        .get(
            &s.bob,
            &format!("/api/people?id={}&id={}&id=nobody", s.cara.id, s.ada.id),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        people,
        json!({ "people": [person(&s.ada, "ada", Value::Null), person(&s.cara, "cara", json!(330))] })
    );
    let many = (0..101)
        .map(|i| format!("id={i}"))
        .collect::<Vec<_>>()
        .join("&");
    let (status, _) = s.get(&s.bob, &format!("/api/people?{many}")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, note) = discover(&s, &s.bob, &lagoon, &walk).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["body"], "still water");
    assert_eq!(
        found(db, &lagoon, &s.bob).await,
        Some(("follow".into(), Some(walk.clone())))
    );
    assert_eq!(discover(&s, &s.bob, &log, &walk).await.0, StatusCode::OK);
    assert_eq!(
        discover(&s, &s.bob, &reeds, &lagoon).await.0,
        StatusCode::OK
    );
    assert_eq!(
        found(db, &reeds, &s.bob).await,
        Some(("follow".into(), Some(lagoon.clone())))
    );
    assert_eq!(
        discover(&s, &s.bob, &plan, &walk).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        discover(&s, &s.bob, &pools, &plan).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(found(db, &plan, &s.bob).await, None);
    assert_eq!(found(db, &pools, &s.bob).await, None);
    let (status, note) = discover(&s, &s.bob, &walk, &lagoon).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["id"], walk);
    assert_eq!(found(db, &walk, &s.bob).await, None);
    let (status, _) = s
        .send(
            &s.bob,
            Method::POST,
            &format!("/api/notes/{lagoon}/discover"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, note) = s
        .send(
            &s.bob,
            Method::POST,
            "/api/notes",
            json!({ "title": "tidepools" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["id"], pools);
    assert_eq!(note["body"], "low tide");
    assert_eq!(
        found(db, &pools, &s.bob).await,
        Some(("palette".into(), None))
    );
    let (status, note) = s
        .send(
            &s.ada,
            Method::POST,
            "/api/notes",
            json!({ "title": "Tidepools", "body": " \n", "tags": [] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["id"], pools);
    assert_eq!(found(db, &pools, &s.ada).await, None);
    for create in [
        json!({ "title": "Tidepools", "body": "mine" }),
        json!({ "title": "Tidepools", "tags": ["shore"] }),
    ] {
        let (status, _) = s
            .send(&s.cara, Method::POST, "/api/notes", create.clone())
            .await;
        assert_eq!(status, StatusCode::CONFLICT, "{create}");
    }
    assert_eq!(found(db, &pools, &s.cara).await, None);
}

#[tokio::test]
async fn page_meta() {
    let s = users().await;
    let db = &s.site.db;
    let pools = s.create(&s.ada, "Tidepools", "low tide").await;
    let rocks = s.create(&s.ada, "Rockpools", "").await;
    let beach = s
        .create(&s.bob, "Beach walk", "down to the [[Tidepools]]")
        .await;
    forget_link_grants(db).await;
    let path = format!("/api/notes/{pools}/meta");
    let (status, _) = s
        .send(
            &s.ada,
            Method::PUT,
            &format!("/api/notes/{pools}"),
            json!({ "body": "low tide, herons" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(log_len(db, &pools).await, 2);

    let (status, meta) = s.get(&s.ada, &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(meta, json!({ "edits": 1, "found": null }));
    let (status, _) = s.get(&s.bob, &path).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    assert_eq!(discover(&s, &s.bob, &pools, &beach).await.0, StatusCode::OK);
    let (_, meta) = s.get(&s.bob, &path).await;
    assert_eq!(meta["edits"], 1);
    assert_eq!(meta["found"]["via"], "follow");
    assert_eq!(
        meta["found"]["from"],
        json!({ "id": beach, "title": "Beach walk" })
    );
    let at = meta["found"]["at"].as_str().unwrap();
    assert_eq!(at.len(), "2026-07-06T12:00:00.000Z".len());
    let (_, owners) = s.get(&s.ada, &path).await;
    assert_eq!(owners["found"], Value::Null);

    let mut txn = db.writer.begin().await.unwrap();
    assert!(
        access::grant(&mut txn, &pools, &s.cara.id, Via::Link, Some(&beach))
            .await
            .unwrap()
    );
    txn.commit().await.unwrap();
    let (_, meta) = s.get(&s.cara, &path).await;
    assert_eq!(meta["found"]["via"], "link");
    assert_eq!(meta["found"]["from"], Value::Null);

    let (status, _) = s
        .send(
            &s.cara,
            Method::POST,
            "/api/notes",
            json!({ "title": "Rockpools" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, meta) = s.get(&s.cara, &format!("/api/notes/{rocks}/meta")).await;
    assert_eq!(meta["edits"], 1);
    assert_eq!(meta["found"]["via"], "palette");
    assert_eq!(meta["found"]["from"], Value::Null);
}

async fn access_rows(db: &Db) -> Vec<(String, String, String, Option<String>)> {
    sqlx::query_as("SELECT note_id, user_id, via, from_note_id FROM note_access ORDER BY note_id")
        .fetch_all(&db.readers)
        .await
        .unwrap()
}

#[tokio::test]
async fn late_link_answers() {
    let s = users().await;
    let walk = s.create(&s.bob, "Walk", "out to the [[Garden]]").await;
    let garden = s.create(&s.cara, "Garden", "rows of beans").await;

    assert_eq!(
        access_rows(&s.site.db).await,
        [(garden, s.bob.id.clone(), "answer".into(), Some(walk))]
    );
    let (_, list) = s.get(&s.bob, "/api/notes").await;
    let mut seen = titles(&list);
    seen.sort_unstable();
    assert_eq!(seen, ["Garden", "Walk"]);
}

/// The edit that adds the link grants in the same commit, so the client's title lookup for the
/// new link reads the page as visible.
#[tokio::test]
async fn a_link_grants_its_writer() {
    let s = users().await;
    let db = &s.site.db;
    let plan = s.create(&s.ada, "Plan", "the plan").await;
    let caras = s.create(&s.cara, "Cara's page", "").await;
    s.grant(&plan, &s.bob).await;
    let mut bob = Socket::open(serve(&s.site.app).await, &s.bob, &format!("/sync/{plan}")).await;
    bob.edit(|txn, text, _| text.insert(txn, 8, ", with [[Cara's page]]"))
        .await;
    await_log(db, &plan, 2).await;

    let mut want = vec![
        (plan.clone(), s.bob.id.clone(), "follow".into(), None),
        (caras.clone(), s.bob.id.clone(), "link".into(), Some(plan)),
    ];
    want.sort();
    assert_eq!(access_rows(db).await, want);
    let (_, titles) = s.get(&s.bob, "/api/titles?t=cara%27s%20page").await;
    assert_eq!(titles["titles"][0]["visible"], true);
    let (status, _) = s.get(&s.bob, &format!("/api/notes/{caras}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = s.get(&s.ada, &format!("/api/notes/{caras}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// The push reaches its writer's socket before that socket's next sync reply.
#[tokio::test]
async fn a_link_grant_is_pushed_to_its_writer_alone() {
    const MINTED: &str = "01k0ffffffffffffffffffffff";
    let s = users().await;
    let db = &s.site.db;
    let plan = s.create(&s.ada, "Plan", "the plan").await;
    let caras = s.create(&s.cara, "Cara's page", "").await;
    s.create(&s.bob, "Bob's page", "").await;
    s.grant(&plan, &s.bob).await;
    let addr = serve(&s.site.app).await;
    let mut cara = Socket::open(addr, &s.cara, &format!("/sync/{MINTED}?create=1")).await;
    cara.edit(|txn, text, _| text.insert(txn, 0, "Tidepools\nlow tide"))
        .await;
    await_log(db, MINTED, 1).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{plan}")).await;
    let mut ada = Socket::open(addr, &s.ada, &format!("/sync/{plan}")).await;

    bob.edit(|txn, text, _| text.insert(txn, 8, " [[Nowhere]] [[Bob's page]] [[Tidepools]]"))
        .await;
    assert_eq!(bob.settle().await, Vec::<Value>::new());
    bob.edit(|txn, text, _| text.insert(txn, 8, " [[Cara's page]]"))
        .await;
    assert_eq!(
        bob.settle().await,
        [json!({
            "titles": [{ "id": caras, "title": "Cara's page", "owner": s.cara.id, "visible": true }],
            "people": [{ "id": s.cara.id, "handle": "cara", "hue": null }],
        })]
    );
    let mut stray = ada.settle().await;
    bob.edit(|txn, text, _| text.insert(txn, 0, "later ")).await;
    // The fan-out is FIFO, so a push sent to every socket reaches Ada before this edit does.
    while !ada.text().starts_with("later ") {
        stray.extend(ada.pump_found(|_| true).await);
    }
    assert_eq!(stray, Vec::<Value>::new());
}

/// Leaves the test's links resolved, with no grants.
async fn forget_link_grants(db: &Db) {
    sqlx::query("DELETE FROM note_access WHERE via = 'link'")
        .execute(&db.writer)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_derived_title_answers_nobody() {
    const MINTED: &str = "01k0cccccccccccccccccccccc";
    let s = users().await;
    let db = &s.site.db;
    let walk = s.create(&s.bob, "Walk", "past the [[Heron]]").await;
    let addr = serve(&s.site.app).await;
    let mut cara = Socket::open(addr, &s.cara, &format!("/sync/{MINTED}?create=1")).await;
    cara.edit(|txn, text, _| text.insert(txn, 0, "Heron\ngrey, still"))
        .await;
    await_log(db, MINTED, 1).await;

    assert_eq!(dst(db, &walk).await, None);
    assert!(access_rows(db).await.is_empty());
    let (status, _) = s.get(&s.bob, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_socket_create_asked_private_answers_nobody() {
    const MINTED: &str = "01k0gggggggggggggggggggggg";
    let s = users().await;
    let db = &s.site.db;
    let walk = s.create(&s.bob, "Walk", "past the [[Heron]]").await;
    let addr = serve(&s.site.app).await;
    let path = format!("/sync/{MINTED}?create=1&private=1");
    let mut ada = Socket::open(addr, &s.ada, &path).await;
    assert_eq!(
        sync_status(&s.site.app, &s.bob, &path).await,
        StatusCode::NOT_FOUND
    );
    ada.edit(|txn, text, _| text.insert(txn, 0, "kept from a private note"))
        .await;
    await_log(db, MINTED, 1).await;
    ada.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Heron");
    })
    .await;
    await_log(db, MINTED, 2).await;

    let (_, note) = s.get(&s.ada, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(note["private"], true);
    assert_eq!(note["titled"], true);
    assert_eq!(dst(db, &walk).await, None);
    assert!(access_rows(db).await.is_empty());
    let (status, _) = s.get(&s.bob, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let titles = s.get(&s.bob, "/api/titles?t=Heron").await.1;
    assert_eq!(titles["titles"], json!([]));
}

async fn dst(db: &Db, src: &str) -> Option<String> {
    sqlx::query_scalar("SELECT dst_id FROM links WHERE src_id = ?1")
        .bind(src)
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_draft_answers_no_link() {
    const MINTED: &str = "01k0dddddddddddddddddddddd";
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let mut cara = Socket::open(addr, &s.cara, &format!("/sync/{MINTED}?create=1")).await;
    cara.edit(|txn, text, _| text.insert(txn, 0, "Tidepools\nlow tide, past the [[Walk]]"))
        .await;
    await_log(db, MINTED, 1).await;
    let walk = s.create(&s.bob, "Walk", "to the [[Tidepools]]").await;
    let log = s.create(&s.cara, "Log", "see [[Tidepools]]").await;
    let titles = "/api/titles?t=Tidepools";
    for src in [&walk, &log] {
        assert_eq!(dst(db, src).await, None);
    }
    assert_eq!(s.get(&s.bob, titles).await.1["titles"], json!([]));
    // The draft links Bob's page, but a draft is never a stub.
    assert_eq!(s.get(&s.bob, "/api/neighbors").await.1["stubs"], json!([]));
    let (_, backlinks) = s.get(&s.bob, &format!("/api/notes/{walk}/backlinks")).await;
    assert_eq!(backlinks["stubs"], json!([]));
    assert_eq!(
        discover(&s, &s.bob, MINTED, &walk).await.0,
        StatusCode::NOT_FOUND
    );

    cara.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Tidepools");
    })
    .await;
    await_log(db, MINTED, 2).await;
    for src in [&walk, &log] {
        assert_eq!(dst(db, src).await.as_deref(), Some(MINTED));
    }
    assert_eq!(
        found(db, MINTED, &s.bob).await,
        Some(("answer".into(), Some(walk.clone())))
    );
    assert_eq!(s.get(&s.bob, titles).await.1["titles"][0]["id"], MINTED);

    cara.edit(|txn, _, meta| {
        meta.remove(txn, "title");
    })
    .await;
    await_log(db, MINTED, 3).await;
    for src in [&walk, &log] {
        assert_eq!(dst(db, src).await, None);
    }
    assert_eq!(s.get(&s.bob, titles).await.1["titles"], json!([]));
}

async fn answers_before(s: &Users, socket: &mut Socket, note: &str, body: &str) -> Vec<String> {
    let path = format!("/api/notes/{note}");
    let (status, _) = s
        .send(&s.bob, Method::PUT, &path, json!({ "body": body }))
        .await;
    assert_eq!(status, StatusCode::OK);
    socket.answers_until(body).await
}

#[tokio::test]
async fn a_title_tells_the_docs_that_link_it() {
    const EGRET: &str = "01k0gggggggggggggggggggggg";
    const IBIS: &str = "01k0hhhhhhhhhhhhhhhhhhhhhh";
    let s = users().await;
    let db = &s.site.db;
    let body = "past the [[Heron]], the [[Egret]] and the [[Ibis]]";
    let walk = s.create(&s.bob, "Walk", body).await;
    let other = s.create(&s.bob, "Other", "").await;
    let addr = serve(&s.site.app).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{walk}")).await;
    let mut idle = Socket::open(addr, &s.bob, &format!("/sync/{other}")).await;
    let marked = |step: u8| format!("{body} {step}");

    s.create(&s.cara, "Heron", "").await;
    assert_eq!(
        answers_before(&s, &mut bob, &walk, &marked(1)).await,
        ["Heron"]
    );

    let mut egret = Socket::open(addr, &s.cara, &format!("/sync/{EGRET}?create=1")).await;
    egret
        .edit(|txn, text, meta| {
            meta.insert(txn, "title", "Egret");
            text.insert(txn, 0, "white");
        })
        .await;
    egret.settle().await;
    assert_eq!(
        answers_before(&s, &mut bob, &walk, &marked(2)).await,
        ["Egret"]
    );

    let mut ibis = Socket::open(addr, &s.cara, &format!("/sync/{IBIS}?create=1")).await;
    ibis.edit(|txn, text, _| text.insert(txn, 0, "Ibis\nlong bill"))
        .await;
    ibis.settle().await;
    await_log(db, IBIS, 1).await;
    assert!(
        answers_before(&s, &mut bob, &walk, &marked(3))
            .await
            .is_empty()
    );

    ibis.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Ibis");
    })
    .await;
    ibis.settle().await;
    assert_eq!(
        answers_before(&s, &mut bob, &walk, &marked(4)).await,
        ["Ibis"]
    );

    assert!(
        answers_before(&s, &mut idle, &other, "done")
            .await
            .is_empty()
    );
}

#[tokio::test]
async fn the_palette_never_finds_a_draft() {
    const MINTED: &str = "01k0eeeeeeeeeeeeeeeeeeeeee";
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let mut cara = Socket::open(addr, &s.cara, &format!("/sync/{MINTED}?create=1")).await;
    cara.edit(|txn, text, _| text.insert(txn, 0, "Herons\ngrey, still"))
        .await;
    await_log(db, MINTED, 1).await;

    let (status, bobs) = s
        .send(
            &s.bob,
            Method::POST,
            "/api/notes",
            json!({ "title": "herons" }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(bobs["owner"], s.bob.id);
    assert_eq!(found(db, MINTED, &s.bob).await, None);
    let (_, draft) = s.get(&s.cara, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(draft["title"], "Herons");
    assert_eq!(draft["titled"], false);

    let (status, note) = s
        .send(
            &s.cara,
            Method::POST,
            "/api/notes",
            json!({ "title": "HERONS" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["id"], bobs["id"]);
}

#[tokio::test]
async fn a_finders_link_to_a_draft_grants_nothing() {
    const MINTED: &str = "01k0ffffffffffffffffffffff";
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let mut ada = Socket::open(addr, &s.ada, &format!("/sync/{MINTED}?create=1")).await;
    ada.edit(|txn, text, _| text.insert(txn, 0, "Hello there\nmore"))
        .await;
    await_log(db, MINTED, 1).await;
    let plan = s.create(&s.ada, "Plan", "the plan").await;
    s.grant(&plan, &s.bob).await;
    let mut bob = Socket::open(addr, &s.bob, &format!("/sync/{plan}")).await;
    bob.edit(|txn, text, _| text.insert(txn, 8, ", with [[Hello there]]"))
        .await;
    await_log(db, &plan, 2).await;
    assert_eq!(dst(db, &plan).await, None);
    assert_eq!(found(db, MINTED, &s.bob).await, None);
}

#[tokio::test]
async fn a_private_page_leaves_its_finders() {
    let s = users().await;
    let db = &s.site.db;
    let addr = serve(&s.site.app).await;
    let png = vectors::of_ext("png");
    let (status, _) = blob(&s, &s.ada, Method::PUT, &png.name, &png.bytes).await;
    assert_eq!(status, StatusCode::CREATED);
    let bobs = s
        .create(&s.bob, "Bob's page", "down to the [[Tidepools]]")
        .await;
    let body = format!("anemones, by [[Bob's page]]\n![]({})\n", png.name);
    let pools = s.create(&s.ada, "Tidepools", &body).await;
    assert_eq!(dst(db, &bobs).await.as_ref(), Some(&pools));
    let probe = Probe {
        id: &pools,
        title: "Tidepools",
        word: "anemones",
        image: &png.name,
        from: &bobs,
    };
    let sync = format!("/sync/{pools}");
    let since = |cursor: &Value| format!("/api/notes?since={cursor}");
    let (private, public) = (json!({ "state": "private" }), json!({ "state": "public" }));

    let before = walk(&s, &s.bob, probe).await;
    let (_, list) = s.get(&s.bob, "/api/notes").await;
    let (cursor, total) = (&list["cursor"], list["total"].as_i64().unwrap());
    let bob = Socket::open(addr, &s.bob, &sync).await;
    let ada = Socket::open(addr, &s.ada, &sync).await;

    let (status, gone) = s.set_readers(&s.ada, &pools, private.clone()).await;
    assert_eq!(status, StatusCode::OK, "{gone}");
    assert_eq!(gone["state"], "private");
    assert_eq!(gone["note"]["private"], true);
    assert_eq!(gone["people"], json!([]));
    let (_, delta) = s.get(&s.bob, &since(cursor)).await;
    assert_eq!(delta["notes"], json!([]));
    assert_eq!(delta["tombstones"], json!([pools]));
    assert_eq!(delta["total"], total - 1);
    assert_hidden(&walk(&s, &s.bob, probe).await, &pools);
    bob.ended().await;
    ada.ended().await;
    assert_eq!(dst(db, &bobs).await, None);
    let ada = Socket::open(addr, &s.ada, &sync).await;

    let (status, back) = s.set_readers(&s.ada, &pools, public.clone()).await;
    assert_eq!(status, StatusCode::OK, "{back}");
    assert_eq!(back["state"], "public");
    let (_, delta) = s.get(&s.bob, &since(cursor)).await;
    assert_eq!(ids(&delta["notes"]), [pools.as_str()]);
    assert_eq!(delta["tombstones"], json!([]));
    assert_eq!(walk(&s, &s.bob, probe).await, before);
    assert_eq!(dst(db, &bobs).await.as_ref(), Some(&pools));

    // An edit while the page is private moves each finder's floor.
    let (status, _) = s.set_readers(&s.ada, &pools, private).await;
    assert_eq!(status, StatusCode::OK);
    ada.ended().await;
    let mut ada = Socket::open(addr, &s.ada, &sync).await;
    let rows = log_len(db, &pools).await;
    ada.edit(|txn, text, _| text.insert(txn, 0, "at dusk: "))
        .await;
    await_log(db, &pools, rows + 1).await;
    let (status, _) = s.set_readers(&s.ada, &pools, public).await;
    assert_eq!(status, StatusCode::OK);
    let (_, note) = s.get(&s.bob, &format!("/api/notes/{pools}")).await;
    assert_eq!(note["body"], format!("at dusk: {body}"));
    assert_eq!(
        sync_status(&s.site.app, &s.bob, &sync).await,
        StatusCode::SWITCHING_PROTOCOLS
    );
}

#[tokio::test]
async fn a_private_note_has_a_public_twin() {
    let s = users().await;
    let adas = s.create_private(&s.ada, "Journal", "").await;
    let new = json!({ "title": "Journal" });
    let (status, bobs) = s.send(&s.bob, Method::POST, "/api/notes", new).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(bobs["owner"], s.bob.id);
    let public = json!({ "state": "public" });

    let (status, refused) = s.set_readers(&s.ada, &adas, public.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        refused,
        json!({ "error": "a note titled \"Journal\" already exists" })
    );
    let (_, kept) = s.get(&s.ada, &format!("/api/notes/{adas}")).await;
    assert_eq!(kept["private"], true);

    let path = format!("/api/notes/{}", bobs["id"].as_str().unwrap());
    let renamed = json!({ "title": "Bob's journal" });
    let (status, _) = s.send(&s.bob, Method::PUT, &path, renamed).await;
    assert_eq!(status, StatusCode::OK);
    let (status, done) = s.set_readers(&s.ada, &adas, public).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["state"], "public");
    assert_eq!(done["note"]["private"], false);
}

#[tokio::test]
async fn only_the_owner_says_who_reads_a_page() {
    let s = users().await;
    let pools = s.create(&s.ada, "Tidepools", "").await;
    s.grant(&pools, &s.bob).await;
    let path = format!("/api/notes/{pools}/readers");
    let private = json!({ "state": "private" });

    assert_eq!(s.get(&s.bob, &path).await.0, StatusCode::FORBIDDEN);
    let (status, _) = s.set_readers(&s.bob, &pools, private.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(s.get(&s.cara, &path).await.0, StatusCode::NOT_FOUND);
    let (status, _) = s.set_readers(&s.cara, &pools, private).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, readers) = s.get(&s.ada, &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(readers, json!({ "state": "public", "people": [] }));
    for body in [
        json!({}),
        json!({ "state": "secret" }),
        json!({ "state": "private", "note": pools }),
    ] {
        let (status, _) = s.set_readers(&s.ada, &pools, body.clone()).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    }
    let (status, _) = s.get(&s.bob, &format!("/api/notes/{pools}")).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_note_shared_with_bob() {
    let s = users().await;
    let addr = serve(&s.site.app).await;
    let onboard = json!({ "hue": 330 });
    let (status, _) = s
        .send(&s.bob, Method::POST, "/api/me/onboard", onboard)
        .await;
    assert_eq!(status, StatusCode::OK);
    let bob = json!({ "id": s.bob.id, "handle": "bob", "hue": 330 });
    let caras = s.create(&s.cara, "Cara's page", "").await;
    let png = vectors::of_ext("png");
    let (status, _) = blob(&s, &s.ada, Method::PUT, &png.name, &png.bytes).await;
    assert_eq!(status, StatusCode::CREATED);
    let body = format!("eelgrass, by [[Cara's page]]\n![]({})\n", png.name);
    let journal = s.create_private(&s.ada, "Journal", &body).await;
    let note = format!("/api/notes/{journal}");
    let readers = format!("{note}/readers");
    let sync = format!("/sync/{journal}");
    let since = |cursor: &Value| format!("/api/notes?since={cursor}");
    let (_, list) = s.get(&s.bob, "/api/notes").await;

    let shared = json!({ "state": "shared", "people": ["bob", "bob"] });
    let (status, answer) = s.set_readers(&s.ada, &journal, shared).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["state"], "shared");
    assert_eq!(answer["people"], json!([bob]));
    assert_eq!(answer["note"]["private"], true);
    assert_eq!(answer["note"]["shared"], true);

    let (_, delta) = s.get(&s.bob, &since(&list["cursor"])).await;
    assert_eq!(ids(&delta["notes"]), [journal.as_str()]);
    assert_eq!(s.get(&s.bob, &note).await.0, StatusCode::OK);
    let socket = Socket::open(addr, &s.bob, &sync).await;
    for (change, status) in [
        (json!({ "body": format!("{body}herons\n") }), StatusCode::OK),
        (json!({ "title": "Bob's journal" }), StatusCode::FORBIDDEN),
    ] {
        let (got, _) = s.send(&s.bob, Method::PUT, &note, change.clone()).await;
        assert_eq!(got, status, "{change}");
    }
    assert_eq!(s.delete(&s.bob, &journal).await, StatusCode::FORBIDDEN);
    assert_eq!(s.get(&s.bob, &readers).await.0, StatusCode::FORBIDDEN);
    let public = json!({ "state": "public" });
    let (status, _) = s.set_readers(&s.bob, &journal, public).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let probe = Probe {
        id: &journal,
        title: "Journal",
        word: "eelgrass",
        image: &png.name,
        from: &caras,
    };
    assert_hidden(&walk(&s, &s.cara, probe).await, &journal);

    for (body, names) in [
        (
            json!({ "state": "shared", "people": ["bob", "zed"] }),
            "\"zed\"",
        ),
        (json!({ "state": "shared", "people": ["ada"] }), "\"ada\""),
        (json!({ "state": "public", "people": ["bob"] }), "people"),
        (json!({ "state": "private", "people": [] }), "people"),
    ] {
        let (status, refused) = s.set_readers(&s.ada, &journal, body.clone()).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        let error = refused["error"].as_str().unwrap();
        assert!(error.contains(names), "{body}: {error}");
    }
    let (_, kept) = s.get(&s.ada, &readers).await;
    assert_eq!(kept, json!({ "state": "shared", "people": [bob] }));

    let (_, list) = s.get(&s.bob, "/api/notes").await;
    let nobody = json!({ "state": "shared", "people": [] });
    let (status, answer) = s.set_readers(&s.ada, &journal, nobody).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["state"], "private");
    assert_eq!(answer["people"], json!([]));
    assert_eq!(answer["note"]["shared"], false);
    let (_, delta) = s.get(&s.bob, &since(&list["cursor"])).await;
    assert_eq!(delta["tombstones"], json!([journal]));
    socket.ended().await;
    assert_eq!(
        sync_status(&s.site.app, &s.bob, &sync).await,
        StatusCode::NOT_FOUND
    );

    for body in [
        json!({ "state": "shared", "people": ["bob"] }),
        json!({ "state": "private" }),
    ] {
        let (status, _) = s.set_readers(&s.ada, &journal, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (_, paused) = s.get(&s.ada, &readers).await;
    assert_eq!(paused, json!({ "state": "private", "people": [bob] }));
    assert_eq!(s.get(&s.bob, &note).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_shared_note_keeps_its_people_across_a_swap() {
    let s = users().await;
    let journal = s.create_private(&s.ada, "Journal", "eelgrass").await;
    let note = format!("/api/notes/{journal}");
    let people = json!([{ "id": s.bob.id, "handle": "bob", "hue": null }]);

    for body in [
        json!({ "state": "shared", "people": ["bob"] }),
        json!({ "state": "private" }),
        json!({ "state": "shared" }),
    ] {
        let (status, answer) = s.set_readers(&s.ada, &journal, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(answer["people"], people, "{body}");
    }
    assert_eq!(s.get(&s.bob, &note).await.0, StatusCode::OK);

    let public = json!({ "state": "public" });
    let (status, _) = s.set_readers(&s.ada, &journal, public).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(s.get(&s.bob, &note).await.0, StatusCode::OK);
    let new = json!({ "title": "Journal" });
    let (status, found) = s.send(&s.cara, Method::POST, "/api/notes", new).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(found["id"], journal);

    let shared = json!({ "state": "shared" });
    let (status, answer) = s.set_readers(&s.ada, &journal, shared).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(answer["people"], people);
    assert_eq!(s.get(&s.bob, &note).await.0, StatusCode::OK);
    assert_eq!(s.get(&s.cara, &note).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_marker_never_names_a_private_note() {
    const MINTED: &str = "01k0jjjjjjjjjjjjjjjjjjjjjj";
    let s = users().await;
    let addr = serve(&s.site.app).await;
    let pools = s.create(&s.ada, "Tidepools", "").await;
    let mut cara = Socket::open(addr, &s.cara, &format!("/sync/{MINTED}?create=1")).await;
    cara.edit(|txn, text, meta| {
        meta.insert(txn, "title", "Tidepools");
        text.insert(txn, 0, "rock pools");
    })
    .await;
    cara.settle().await;
    assert_eq!(cara.taken().as_ref(), Some(&pools));

    let private = json!({ "state": "private" });
    let (status, _) = s.set_readers(&s.ada, &pools, private).await;
    assert_eq!(status, StatusCode::OK);
    cara.settle().await;
    assert_eq!(cara.taken(), None);
    let (_, note) = s.get(&s.cara, &format!("/api/notes/{MINTED}")).await;
    assert_eq!(note["title"], "Tidepools");
    assert_eq!(note["titled"], true);

    let journal = s.create_private(&s.ada, "Journal", "").await;
    let log = s.create_private(&s.ada, "Log", "").await;
    let mut ada = Socket::open(addr, &s.ada, &format!("/sync/{log}")).await;
    ada.edit(|txn, _, meta| {
        meta.insert(txn, "title", "Journal");
    })
    .await;
    ada.settle().await;
    assert_eq!(ada.taken().as_ref(), Some(&journal));
    for body in [
        json!({ "state": "public" }),
        json!({ "state": "shared", "people": ["bob"] }),
    ] {
        let (status, _) = s.set_readers(&s.ada, &log, body.clone()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
    }
    let path = format!("/api/notes/{log}");
    let (_, kept) = s.get(&s.ada, &path).await;
    assert_eq!(kept["title"], "Log");
    assert_eq!(kept["private"], true);
    assert_eq!(s.get(&s.bob, &path).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_note_can_be_created_private() {
    let s = users().await;
    let db = &s.site.db;
    let walk = s.create(&s.cara, "Cara's walk", "past the [[Diary]]").await;
    let log = s.create_private(&s.ada, "Ada's log", "see [[Diary]]").await;
    let create = |who, new: Value| s.send(who, Method::POST, "/api/notes", new);

    let new = json!({ "title": "Diary", "private": true });
    let (status, diary) = create(&s.ada, new).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(diary["private"], true);
    let id = diary["id"].as_str().unwrap();
    assert_eq!(dst(db, &walk).await, None);
    assert_eq!(found(db, id, &s.cara).await, None);
    assert_eq!(dst(db, &log).await.as_deref(), Some(id));

    let again = json!({ "title": "diary", "private": true });
    let (status, again) = create(&s.ada, again).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["id"], id);
    let with_text = json!({ "title": "Diary", "body": "mine", "private": true });
    assert_eq!(create(&s.ada, with_text).await.0, StatusCode::CONFLICT);
    let unknown = json!({ "title": "Other", "secret": true });
    let (status, _) = create(&s.ada, unknown).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let twin = s.create(&s.cara, "Diary", "cara's own").await;
    assert_eq!(dst(db, &walk).await.as_ref(), Some(&twin));
    let (status, public) = create(&s.ada, json!({ "title": "Diary" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(public["id"], twin);
    assert_eq!(
        found(db, &twin, &s.ada).await,
        Some(("palette".into(), None))
    );
}
