#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    clippy::cast_possible_truncation,
    reason = "offsets into fixture-sized strings"
)]

use std::time::Duration;

use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{CONTENT, META};
use ashtwin_core::notes::{self, NewNote};
use ashtwin_core::prefs::{self, Hue};
use ashtwin_server::sync::MSG_STORED;
use ashtwin_server::{AppState, router};
use axum::http::header;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use yrs::block::ClientID;
use yrs::sync::awareness::AwarenessUpdateEntry;
use yrs::sync::{AwarenessUpdate, Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Any, GetString, Map, Out, ReadTxn, Text, Transact, Update};

mod auth_site;
mod common;
mod passkey;
use common::test_media;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;

const RECV_TIMEOUT: Duration = Duration::from_secs(5);

/// Ids in the shape a client mints them: canonical lowercase ULIDs.
const MINTED_A: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
const MINTED_B: &str = "01k0bbbbbbbbbbbbbbbbbbbbbb";

async fn serve() -> (std::net::SocketAddr, Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let app = router(AppState::new(db.clone(), test_media()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    (addr, db, guard)
}

async fn serve_with_note(body: &str) -> (std::net::SocketAddr, String, Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let state = AppState::new(db.clone(), test_media());
    let note = state
        .docs
        .create_note(NewNote {
            owner: OWNER.to_owned(),
            title: "Synced".into(),
            body: body.into(),
            tags: Vec::new(),
        })
        .await
        .unwrap();
    let app = router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    (addr, note.id, db, guard)
}

/// The row appears on the first update with content, so it can exist before
/// its body is `body`.
async fn await_note(db: &Db, note_id: &str, body: &str) -> notes::Note {
    tokio::time::timeout(RECV_TIMEOUT, async {
        loop {
            match notes::get(db, OWNER, note_id).await.unwrap() {
                Some(note) if note.body == body => return note,
                _ => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("note {note_id} never mirrored the body {body:?}"))
}

struct Client {
    doc: yrs::Doc,
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl Client {
    async fn connect(addr: std::net::SocketAddr, note_id: &str) -> Client {
        Self::open(addr, note_id, "").await
    }

    /// Connects as capture does, to an id the client minted for a note that
    /// may not exist yet.
    async fn create(addr: std::net::SocketAddr, note_id: &str) -> Client {
        Self::open(addr, note_id, "?create=1").await
    }

    async fn open(addr: std::net::SocketAddr, note_id: &str, query: &str) -> Client {
        Self::handshake(
            format!("ws://{addr}/sync/{note_id}{query}")
                .into_client_request()
                .unwrap(),
        )
        .await
    }

    async fn open_as(addr: std::net::SocketAddr, note_id: &str, cookie: &str) -> Client {
        let mut req = format!("ws://{addr}/sync/{note_id}")
            .into_client_request()
            .unwrap();
        let headers = req.headers_mut();
        headers.insert(header::COOKIE, cookie.parse().unwrap());
        headers.insert(header::ORIGIN, auth_site::ORIGIN.parse().unwrap());
        Self::handshake(req).await
    }

    async fn handshake(req: tokio_tungstenite::tungstenite::handshake::client::Request) -> Client {
        let (ws, _) = connect_async(req).await.unwrap();
        let mut client = Client {
            doc: yrs::Doc::new(),
            ws,
        };
        let step1 =
            Message::Sync(SyncMessage::SyncStep1(client.doc.transact().state_vector())).encode_v1();
        client
            .ws
            .send(WsMessage::Binary(step1.into()))
            .await
            .unwrap();
        client
            .pump_until(|messages| {
                messages
                    .iter()
                    .any(|m| matches!(m, Message::Sync(SyncMessage::SyncStep2(_))))
            })
            .await;
        client
    }

    fn text(&self) -> String {
        let text = self.doc.get_or_insert_text(CONTENT);
        text.get_string(&self.doc.transact())
    }

    fn title(&self) -> Option<String> {
        let meta = self.doc.get_or_insert_map(META);
        match meta.get(&self.doc.transact(), "title") {
            Some(Out::Any(Any::String(title))) => Some(title.to_string()),
            _ => None,
        }
    }

    fn taken(&self) -> Option<String> {
        let meta = self.doc.get_or_insert_map(META);
        match meta.get(&self.doc.transact(), "taken") {
            Some(Out::Any(Any::Map(taken))) => match taken.get("title") {
                Some(Any::String(title)) => Some(title.to_string()),
                _ => None,
            },
            _ => None,
        }
    }

    async fn set_title(&mut self, title: &str) {
        let before = self.doc.transact().state_vector();
        {
            let meta = self.doc.get_or_insert_map(META);
            let mut txn = self.doc.transact_mut();
            meta.insert(&mut txn, "title", title);
        }
        self.push_since(&before).await;
    }

    async fn type_text(&mut self, index: u32, chunk: &str) {
        let before = self.doc.transact().state_vector();
        {
            let text = self.doc.get_or_insert_text(CONTENT);
            let mut txn = self.doc.transact_mut();
            text.insert(&mut txn, index, chunk);
        }
        self.push_since(&before).await;
    }

    /// Send one awareness update of `(client id, clock, state JSON)` entries.
    async fn announce(&mut self, entries: &[(u64, u32, &str)]) {
        let clients = entries
            .iter()
            .map(|&(id, clock, json)| {
                (
                    ClientID::new(id),
                    AwarenessUpdateEntry {
                        clock,
                        json: json.into(),
                    },
                )
            })
            .collect();
        let frame = Message::Awareness(AwarenessUpdate { clients }).encode_v1();
        self.ws.send(WsMessage::Binary(frame.into())).await.unwrap();
    }

    /// Only reads the first message of each frame, as y-websocket does.
    async fn awareness_until(&mut self, id: u64, clock: u32) -> Vec<(u64, Value)> {
        let mut seen = Vec::new();
        tokio::time::timeout(RECV_TIMEOUT, async {
            loop {
                let frame = match self.ws.next().await {
                    Some(Ok(WsMessage::Binary(frame))) => frame,
                    Some(Ok(_)) => continue,
                    other => panic!("socket ended mid-pump: {other:?}"),
                };
                let mut decoder = DecoderV1::from(frame.as_ref());
                let first = MessageReader::new(&mut decoder).next();
                let Some(Message::Awareness(update)) = first.map(Result::unwrap) else {
                    continue;
                };
                for (client, entry) in update.clients {
                    seen.push((client.get(), serde_json::from_str(&entry.json).unwrap()));
                    if client.get() == id && entry.clock == clock {
                        return;
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("client {id} never reached clock {clock}: saw {seen:?}"));
        seen
    }

    async fn push_since(&mut self, before: &yrs::StateVector) {
        let update = self.doc.transact().encode_state_as_update_v1(before);
        let frame = Message::Sync(SyncMessage::Update(update)).encode_v1();
        self.ws.send(WsMessage::Binary(frame.into())).await.unwrap();
    }

    async fn pump_until<F>(&mut self, done: F)
    where
        F: Fn(&[Message]) -> bool,
    {
        tokio::time::timeout(RECV_TIMEOUT, async {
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
                    match message {
                        Message::Sync(
                            SyncMessage::SyncStep2(update) | SyncMessage::Update(update),
                        ) => {
                            self.doc
                                .transact_mut()
                                .apply_update(Update::decode_v1(update).unwrap())
                                .unwrap();
                        }
                        Message::Sync(SyncMessage::SyncStep1(sv)) => {
                            let diff = self.doc.transact().encode_state_as_update_v1(sv);
                            let reply = Message::Sync(SyncMessage::SyncStep2(diff)).encode_v1();
                            self.ws.send(WsMessage::Binary(reply.into())).await.unwrap();
                        }
                        _ => {}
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

    async fn pump_until_text(&mut self, expected: &str) {
        tokio::time::timeout(RECV_TIMEOUT, async {
            while self.text() != expected {
                self.pump_until(|_| true).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "timed out converging to {expected:?}; stuck at {:?}",
                self.text()
            )
        });
    }
}

#[tokio::test]
async fn connect_syncs_existing_state() {
    let (addr, note_id, _db, _guard) = serve_with_note("already here").await;
    let client = Client::connect(addr, &note_id).await;
    assert_eq!(client.text(), "already here");
}

#[tokio::test]
async fn the_stored_echo_follows_every_earlier_edit_into_the_log() {
    let (addr, note_id, db, _guard) = serve_with_note("").await;
    let mut client = Client::connect(addr, &note_id).await;
    let mut typed = String::new();
    for word in ["one ", "two ", "three ", "four"] {
        client.type_text(typed.len() as u32, word).await;
        typed.push_str(word);
    }
    let token = vec![7, 1, 9];
    let ask = Message::Custom(MSG_STORED, token.clone()).encode_v1();
    client.ws.send(WsMessage::Binary(ask.into())).await.unwrap();
    client
        .pump_until(|messages| {
            messages
                .iter()
                .any(|m| matches!(m, Message::Custom(MSG_STORED, t) if *t == token))
        })
        .await;
    // Don't poll; once the echo arrives, the log and its mirror have the edits.
    let note = notes::get(&db, OWNER, &note_id).await.unwrap().unwrap();
    assert_eq!(note.body, typed);
}

#[tokio::test]
async fn two_clients_converge_live() {
    let (addr, note_id, db, _guard) = serve_with_note("").await;
    let mut alice = Client::connect(addr, &note_id).await;
    let mut bob = Client::connect(addr, &note_id).await;

    alice.type_text(0, "hello").await;
    bob.pump_until_text("hello").await;

    bob.type_text(5, " world").await;
    alice.pump_until_text("hello world").await;
    assert_eq!(bob.text(), "hello world");

    // The mirror is written before the frames are broadcast.
    let note = notes::get(&db, OWNER, &note_id).await.unwrap().unwrap();
    assert_eq!(note.body, "hello world");
}

#[tokio::test]
async fn offline_edits_merge_on_connect() {
    let (addr, note_id, _db, _guard) = serve_with_note("shared base. ").await;

    let offline_a = yrs::Doc::new();
    let offline_b = yrs::Doc::new();
    for (doc, line) in [(&offline_a, "from a. "), (&offline_b, "from b. ")] {
        let online = Client::connect(addr, &note_id).await;
        let state = online
            .doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        doc.transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        let text = doc.get_or_insert_text(CONTENT);
        let mut txn = doc.transact_mut();
        let end = text.get_string(&txn).len() as u32;
        text.insert(&mut txn, end, line);
        drop(txn);
        drop(online.ws);
    }

    // The handshake alone must deliver each client's offline edits.
    for doc in [offline_a, offline_b] {
        let (ws, _) = connect_async(format!("ws://{addr}/sync/{note_id}"))
            .await
            .unwrap();
        let mut client = Client { doc, ws };
        let step1 =
            Message::Sync(SyncMessage::SyncStep1(client.doc.transact().state_vector())).encode_v1();
        client
            .ws
            .send(WsMessage::Binary(step1.into()))
            .await
            .unwrap();
        client
            .pump_until(|messages| {
                messages
                    .iter()
                    .any(|m| matches!(m, Message::Sync(SyncMessage::SyncStep2(_))))
            })
            .await;
    }

    let mut fresh = Client::connect(addr, &note_id).await;
    tokio::time::timeout(RECV_TIMEOUT, async {
        while !(fresh.text().contains("from a. ") && fresh.text().contains("from b. ")) {
            fresh.pump_until(|_| true).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("offline edits never merged: {:?}", fresh.text()));
    assert!(fresh.text().starts_with("shared base. "));
}

#[tokio::test]
async fn unknown_notes_404_and_unseeded_rows_heal() {
    let (addr, _note_id, db, _guard) = serve_with_note("").await;

    let err = connect_async(format!("ws://{addr}/sync/01hzzzzzzzzzzzzzzzzzzzzzzz"))
        .await
        .unwrap_err();
    assert_status_404(err);

    // A note row without a log (a create that crashed before the seed) heals
    // on connect.
    let interrupted = notes::create(
        &db,
        NewNote {
            owner: OWNER.to_owned(),
            title: "Interrupted".into(),
            body: "survived".into(),
            tags: Vec::new(),
        },
    )
    .await
    .unwrap();
    let client = Client::connect(addr, &interrupted.id).await;
    assert_eq!(client.text(), "survived");
}

fn assert_status_404(err: tokio_tungstenite::tungstenite::Error) {
    assert_status(err, 404);
}

fn assert_status(err: tokio_tungstenite::tungstenite::Error, expected: u16) {
    match err {
        tokio_tungstenite::tungstenite::Error::Http(response) => {
            assert_eq!(response.status(), expected);
        }
        other => panic!("expected HTTP {expected} rejection, got {other:?}"),
    }
}

#[tokio::test]
async fn a_minted_id_mints_its_note_on_the_first_content() {
    let (addr, db, _guard) = serve().await;

    let mut capture = Client::create(addr, MINTED_A).await;
    assert_eq!(notes::get(&db, OWNER, MINTED_A).await.unwrap(), None);

    capture.set_title("Ideas").await;
    capture.type_text(0, "the first line").await;
    let note = await_note(&db, MINTED_A, "the first line").await;
    assert_eq!(note.id, MINTED_A);
    assert_eq!(note.title, "Ideas");

    assert_eq!(notes::search(&db, OWNER, "Ideas").await.unwrap().len(), 1);
    let reader = Client::connect(addr, MINTED_A).await;
    assert_eq!(reader.text(), "the first line");
}

/// The draft arrives as the sync-step-2 reply to the server's opening
/// handshake, not as an update.
#[tokio::test]
async fn a_draft_typed_offline_mints_its_note_on_reconnect() {
    let (addr, db, _guard) = serve().await;

    let offline = yrs::Doc::new();
    {
        let text = offline.get_or_insert_text(CONTENT);
        let meta = offline.get_or_insert_map(META);
        let mut txn = offline.transact_mut();
        text.insert(&mut txn, 0, "typed with no network");
        meta.insert(&mut txn, "title", "Evanescent");
    }

    let (ws, _) = connect_async(format!("ws://{addr}/sync/{MINTED_A}?create=1"))
        .await
        .unwrap();
    let mut client = Client { doc: offline, ws };
    let step1 =
        Message::Sync(SyncMessage::SyncStep1(client.doc.transact().state_vector())).encode_v1();
    client
        .ws
        .send(WsMessage::Binary(step1.into()))
        .await
        .unwrap();
    client
        .pump_until(|messages| {
            messages
                .iter()
                .any(|m| matches!(m, Message::Sync(SyncMessage::SyncStep2(_))))
        })
        .await;

    let note = await_note(&db, MINTED_A, "typed with no network").await;
    assert_eq!(note.title, "Evanescent");
}

/// A device that has the minted id sends `create=1` at each reconnect.
#[tokio::test]
async fn a_socket_does_not_create_a_note_that_was_deleted_with_content() {
    use tower::ServiceExt;
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let state = AppState::new(db.clone(), test_media());
    let docs = state.docs.clone();
    let app = router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());

    let mut capture = Client::create(addr, MINTED_A).await;
    capture.type_text(0, "kept on the desk").await;
    await_note(&db, MINTED_A, "kept on the desk").await;
    drop(capture);
    assert!(notes::delete(&db, OWNER, MINTED_A).await.unwrap());
    // An open doc of the deleted note would skip the tombstone check.
    tokio::time::timeout(RECV_TIMEOUT, async {
        loop {
            docs.evict_idle(Duration::ZERO).await;
            if docs.open_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    let err = connect_async(format!("ws://{addr}/sync/{MINTED_A}?create=1"))
        .await
        .unwrap_err();
    assert_status_404(err);
    assert_eq!(notes::get(&db, OWNER, MINTED_A).await.unwrap(), None);

    let fetch = |id: &str| {
        axum::http::Request::get(format!("/api/notes/{id}"))
            .body(axum::body::Body::empty())
            .unwrap()
    };
    let gone = app.clone().oneshot(fetch(MINTED_A)).await.unwrap();
    assert_eq!(gone.status(), 410);
    let never = app.oneshot(fetch(MINTED_B)).await.unwrap();
    assert_eq!(never.status(), 404);
}

#[tokio::test]
async fn only_a_declared_create_can_mint_and_only_from_a_canonical_id() {
    let (addr, db, _guard) = serve().await;

    let err = connect_async(format!("ws://{addr}/sync/{MINTED_A}"))
        .await
        .unwrap_err();
    assert_status_404(err);

    // Uppercase, 25 characters, a timestamp over 48 bits, and `i`, which isn't
    // in Crockford base32.
    for id in [
        "01K0AAAAAAAAAAAAAAAAAAAAAA",
        "01k0aaaaaaaaaaaaaaaaaaaaa",
        "81k0aaaaaaaaaaaaaaaaaaaaaa",
        "01k0iiiiiiiiiiiiiiiiiiiiii",
        "not-a-ulid-at-all",
    ] {
        let err = connect_async(format!("ws://{addr}/sync/{id}?create=1"))
            .await
            .unwrap_err();
        assert_status(err, 400);
    }
    assert!(notes::list(&db, OWNER, None).await.unwrap().is_empty());
}

/// An open capture with nothing typed leaves a doc in the registry with no
/// note behind it. A caller that doesn't declare create must get a 404, or
/// `PUT /api/notes/{id}` would create a note at an id the caller chose.
#[tokio::test]
async fn a_doc_awaiting_its_first_content_is_still_no_such_note() {
    use axum::body::Body;
    use axum::http::{Request, header};
    use tower::ServiceExt;

    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let state = AppState::new(db.clone(), test_media());
    let app = router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());

    let _capture = Client::create(addr, MINTED_A).await;

    let err = connect_async(format!("ws://{addr}/sync/{MINTED_A}"))
        .await
        .unwrap_err();
    assert_status_404(err);

    let put = Request::put(format!("/api/notes/{MINTED_A}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "body": "minted by a caller that never declared one" }).to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(put).await.unwrap();
    assert_eq!(response.status(), 404);

    let get = Request::get(format!("/api/notes/{MINTED_A}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(app.oneshot(get).await.unwrap().status(), 404);
    assert!(notes::list(&db, OWNER, None).await.unwrap().is_empty());
    drop(guard);
}

#[tokio::test]
async fn two_captures_converging_on_one_title_both_land() {
    let (addr, db, _guard) = serve().await;

    let mut first = Client::create(addr, MINTED_A).await;
    first.set_title("Ideas").await;
    first.type_text(0, "from the phone").await;
    await_note(&db, MINTED_A, "from the phone").await;

    let mut second = Client::create(addr, MINTED_B).await;
    second.set_title("Ideas").await;
    second.type_text(0, "from the laptop").await;
    let landed = await_note(&db, MINTED_B, "from the laptop").await;
    assert_eq!(landed.title, "from the laptop");
    assert!(!landed.titled);

    tokio::time::timeout(RECV_TIMEOUT, async {
        while second.taken().is_none() {
            second.pump_until(|_| true).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("the marker never arrived"));
    assert_eq!(second.taken().as_deref(), Some("Ideas"));
    assert_eq!(second.title().as_deref(), Some("Ideas"));

    assert_eq!(
        notes::get(&db, OWNER, MINTED_A)
            .await
            .unwrap()
            .unwrap()
            .title,
        "Ideas"
    );
    assert_eq!(notes::list(&db, OWNER, None).await.unwrap().len(), 2);
}

#[tokio::test]
async fn a_titleless_draft_takes_its_title_from_the_first_line() {
    let (addr, db, _guard) = serve().await;

    let typed = "  \n\nthe thought itself\nmore below";
    let mut capture = Client::create(addr, MINTED_A).await;
    capture.type_text(0, typed).await;
    let note = await_note(&db, MINTED_A, typed).await;
    assert_eq!(note.title, "the thought itself");
}

#[tokio::test]
async fn rest_put_reaches_connected_clients_live() {
    use axum::body::Body;
    use axum::http::{Request, header};
    use tower::ServiceExt;

    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let state = AppState::new(db.clone(), test_media());
    let note = state
        .docs
        .create_note(NewNote {
            owner: OWNER.to_owned(),
            title: "Shared".into(),
            body: "one three".into(),
            tags: Vec::new(),
        })
        .await
        .unwrap();
    let app = router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());

    let mut editor = Client::connect(addr, &note.id).await;
    editor.type_text(9, "!").await;
    // Wait for the edit, so the PUT's diff is computed against a base that
    // includes it.
    tokio::time::timeout(RECV_TIMEOUT, async {
        while notes::get(&db, OWNER, &note.id)
            .await
            .unwrap()
            .unwrap()
            .body
            != "one three!"
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("editor edit never reached the server");

    let put = Request::put(format!("/api/notes/{}", note.id))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "body": "one two three!" }).to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(put).await.unwrap();
    assert_eq!(response.status(), 200);

    editor.pump_until_text("one two three!").await;

    let post = Request::post("/api/notes")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({ "title": "Born connected", "body": "hello" }).to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(post).await.unwrap();
    assert_eq!(response.status(), 201);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let created: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let fresh = Client::connect(addr, created["id"].as_str().unwrap()).await;
    assert_eq!(fresh.text(), "hello");
}

type Feed = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn mirror_cursor(db: &Db) -> i64 {
    sqlx::query_scalar("SELECT seq FROM mirror_cursor WHERE id = 0")
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

async fn heard(feed: &mut Feed) -> i64 {
    loop {
        match tokio::time::timeout(RECV_TIMEOUT, feed.next())
            .await
            .expect("the feed went quiet")
        {
            Some(Ok(WsMessage::Text(text))) => return text.parse().unwrap(),
            Some(Ok(_)) => {}
            other => panic!("the feed closed: {other:?}"),
        }
    }
}

async fn hears_the_store(feed: &mut Feed, db: &Db) {
    let now = mirror_cursor(db).await;
    while heard(feed).await < now {}
}

/// Outlasts the feed's `QUIET`, or a frame due for an earlier write would hide a write that
/// skips `Db::moved`.
async fn quiet() {
    tokio::time::sleep(Duration::from_millis(1200)).await;
}

#[tokio::test]
async fn the_corpus_feed_names_each_write_made_elsewhere() {
    use axum::body::Body;
    use axum::http::{Request, header};
    use tower::ServiceExt;

    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let app = router(AppState::new(db.clone(), test_media()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.clone()).into_future());
    let rest = |req: Request<Body>| {
        let app = app.clone();
        async move {
            let response = app.oneshot(req).await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            )
        }
    };
    let json = |method: &str, uri: &str, body: Value| {
        Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };

    let (mut feed, _) = connect_async(format!("ws://{addr}/sync")).await.unwrap();
    assert_eq!(heard(&mut feed).await, mirror_cursor(&db).await);

    quiet().await;
    let scripted = notes::create(
        &db,
        NewNote {
            owner: OWNER.to_owned(),
            title: "Made by a script".into(),
            body: String::new(),
            tags: Vec::new(),
        },
    )
    .await
    .unwrap();
    hears_the_store(&mut feed, &db).await;

    quiet().await;
    let post = json("POST", "/api/notes", json!({ "title": "From curl" }));
    let (status, posted) = rest(post).await;
    assert_eq!(status, 201);
    hears_the_store(&mut feed, &db).await;

    // The POST seeded the doc, so the PUT's commit is the only write.
    quiet().await;
    let uri = format!("/api/notes/{}", posted["id"].as_str().unwrap());
    let put = json("PUT", &uri, json!({ "title": "Renamed by curl" }));
    assert_eq!(rest(put).await.0, 200);
    hears_the_store(&mut feed, &db).await;

    quiet().await;
    let uri = format!("/api/notes/{}", scripted.id);
    let delete = Request::delete(&uri).body(Body::empty()).unwrap();
    assert_eq!(rest(delete).await.0, 204);
    hears_the_store(&mut feed, &db).await;

    // The first keystroke mints the note, and the next is an ordinary edit.
    quiet().await;
    let mut capture = Client::create(addr, MINTED_A).await;
    capture.type_text(0, "typed in the other tab").await;
    await_note(&db, MINTED_A, "typed in the other tab").await;
    hears_the_store(&mut feed, &db).await;

    quiet().await;
    capture.type_text(22, "!").await;
    await_note(&db, MINTED_A, "typed in the other tab!").await;
    hears_the_store(&mut feed, &db).await;
}

#[tokio::test]
async fn an_open_feed_socket_is_the_one_follower_of_the_store() {
    let (addr, db, _guard) = serve().await;
    assert_eq!(db.followers(), 0);

    let (mut feed, _) = connect_async(format!("ws://{addr}/sync")).await.unwrap();
    heard(&mut feed).await;
    assert_eq!(db.followers(), 1);

    drop(feed);
    let gone = async {
        while db.followers() > 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(RECV_TIMEOUT, gone)
        .await
        .expect("a closed feed socket still counts as a follower");
}

const MALLORY: &str =
    r##"{"user":{"name":"mallory","color":"#2447f5","colorLight":"#2447f533"},"cursor":null}"##;

#[tokio::test]
async fn a_claimed_name_and_color_are_stamped_over() {
    let (addr, note_id, db, _guard) = serve_with_note("").await;
    prefs::insert(&db, OWNER, Hue::try_from(330).unwrap())
        .await
        .unwrap();
    let mut alice = Client::connect(addr, &note_id).await;
    let mut bob = Client::connect(addr, &note_id).await;

    alice.announce(&[(7, 1, MALLORY)]).await;
    let (_, state) = bob.awareness_until(7, 1).await.pop().unwrap();
    assert_eq!(
        state,
        json!({
            "user": { "id": OWNER, "name": "", "color": "#ac3973", "colorLight": "#ac397333" },
            "cursor": null,
        })
    );
}

#[tokio::test]
async fn a_late_joiner_receives_the_states_already_there() {
    let (addr, note_id, _db, _guard) = serve_with_note("").await;
    let mut alice = Client::connect(addr, &note_id).await;
    let mut bob = Client::connect(addr, &note_id).await;
    alice.announce(&[(7, 1, MALLORY)]).await;
    bob.awareness_until(7, 1).await;

    // The handshake would discard the opening awareness.
    let (ws, _) = connect_async(format!("ws://{addr}/sync/{note_id}"))
        .await
        .unwrap();
    let mut late = Client {
        doc: yrs::Doc::new(),
        ws,
    };
    let (_, state) = late.awareness_until(7, 1).await.pop().unwrap();
    assert_eq!(state["user"]["id"], OWNER);
}

#[tokio::test]
async fn entries_for_clients_a_socket_never_announced_are_dropped() {
    let (addr, note_id, _db, _guard) = serve_with_note("").await;
    let mut alice = Client::connect(addr, &note_id).await;
    let mut bob = Client::connect(addr, &note_id).await;

    alice.announce(&[(5, 1, "{}"), (6, 1, "{}")]).await;
    alice.announce(&[(7, 1, MALLORY)]).await;
    alice.announce(&[(8, 1, MALLORY)]).await;
    alice.announce(&[(7, 2, MALLORY), (9, 1, MALLORY)]).await;
    let seen = bob.awareness_until(7, 2).await;
    let ids: Vec<u64> = seen.iter().map(|(id, _)| *id).collect();
    assert_eq!(ids, [7, 7]);
    assert_eq!(seen[0].1["user"]["color"], "#5c6e55");

    alice.announce(&[(7, 3, "null")]).await;
    let (_, state) = bob.awareness_until(7, 3).await.pop().unwrap();
    assert_eq!(state, Value::Null);
}

#[tokio::test]
async fn the_stamp_names_the_signed_in_user_in_their_hue() {
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    let site = auth_site::site().await;
    let (_, cookie) = site.user("ada").await;
    let onboard = Request::post("/api/me/onboard")
        .header(header::COOKIE, &cookie)
        .header(header::ORIGIN, auth_site::ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "hue": 25 }).to_string()))
        .unwrap();
    let response = site.app.clone().oneshot(onboard).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let onboarded: Value = serde_json::from_slice(&bytes).unwrap();
    let welcome = onboarded["welcome"].as_str().unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, site.app.clone()).into_future());
    let mut laptop = Client::open_as(addr, welcome, &cookie).await;
    let mut phone = Client::open_as(addr, welcome, &cookie).await;

    laptop.announce(&[(7, 1, MALLORY)]).await;
    let (_, state) = phone.awareness_until(7, 1).await.pop().unwrap();
    // The web client reads its own id from this response.
    let me = Request::get("/api/auth/me")
        .header(header::COOKIE, &cookie)
        .header(header::ORIGIN, auth_site::ORIGIN)
        .body(Body::empty())
        .unwrap();
    let response = site.app.clone().oneshot(me).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let me: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        state["user"],
        json!({
            "id": me["user"]["id"],
            "name": "ada",
            "color": "#ac6939",
            "colorLight": "#ac693933",
        })
    );
}

#[tokio::test]
async fn a_new_hue_reaches_the_stamp_when_the_client_claims_it() {
    let (addr, note_id, db, _guard) = serve_with_note("").await;
    prefs::insert(&db, OWNER, Hue::try_from(330).unwrap())
        .await
        .unwrap();
    let mut alice = Client::connect(addr, &note_id).await;
    let mut bob = Client::connect(addr, &note_id).await;
    let claim = |color: &str| json!({ "user": { "color": color } }).to_string();

    alice.announce(&[(7, 1, &claim("#ac3973"))]).await;
    let (_, state) = bob.awareness_until(7, 1).await.pop().unwrap();
    assert_eq!(state["user"]["color"], "#ac3973");

    prefs::set(&db, OWNER, Some(Hue::try_from(25).unwrap()), false, None)
        .await
        .unwrap();
    alice.announce(&[(7, 2, &claim("#ac3973"))]).await;
    let (_, state) = bob.awareness_until(7, 2).await.pop().unwrap();
    assert_eq!(state["user"]["color"], "#ac3973");
    // A new claim makes the server read the hue again, at most once per `RESTAMP_GAP`.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    alice.announce(&[(7, 3, &claim("#ac6939"))]).await;
    let (_, state) = bob.awareness_until(7, 3).await.pop().unwrap();
    assert_eq!(state["user"]["color"], "#ac6939");
    alice.announce(&[(7, 4, &claim("#2447f5"))]).await;
    let (_, state) = bob.awareness_until(7, 4).await.pop().unwrap();
    assert_eq!(state["user"]["color"], "#ac6939");
}
