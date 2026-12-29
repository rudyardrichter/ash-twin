#![allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::time::Duration;

use axum::http::{Method, StatusCode, header};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

mod auth_site;
mod common;
mod keys_site;
mod passkey;
use keys_site::{Authenticator, Browser, DAY, KeySite, ORIGIN, key_site};

const OK: StatusCode = StatusCode::OK;
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const NOT_FOUND: StatusCode = StatusCode::NOT_FOUND;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const TOO_MANY: StatusCode = StatusCode::TOO_MANY_REQUESTS;

const ASKS: &str = "/api/keys/asks";

fn ask(n: u8) -> Value {
    json!({
        "x25519": format!("x25519 of {n}"),
        "ecdsa": format!("ecdsa of {n}"),
        "label": "Chrome on Android",
        "sid": format!("sid of {n}"),
        "message": format!("message of {n}"),
        "passkey": null,
    })
}

async fn asked(s: &KeySite, who: &Browser) -> String {
    let (status, answer) = s.send(who, Method::POST, ASKS, &ask(1)).await;
    assert_eq!(status, OK, "{answer}");
    answer["id"].as_str().unwrap().to_owned()
}

async fn listed(s: &KeySite, who: &Browser) -> Vec<Value> {
    let (status, answer) = s.get(who, ASKS).await;
    assert_eq!(status, OK, "{answer}");
    answer["asks"].as_array().unwrap().clone()
}

async fn ids(s: &KeySite, who: &Browser) -> Vec<String> {
    let asks = listed(s, who).await;
    let id = |ask: &Value| ask["id"].as_str().unwrap().to_owned();
    asks.iter().map(id).collect()
}

async fn step(s: &KeySite, who: &Browser, id: &str, step: &str) -> StatusCode {
    let body = if step == "failed" {
        json!({})
    } else {
        json!({ "bytes": format!("{step} of {}", who.session) })
    };
    s.put(who, &format!("{ASKS}/{id}/{step}"), &body).await
}

async fn end(s: &KeySite, who: &Browser, id: &str) -> StatusCode {
    let path = format!("{ASKS}/{id}");
    s.send(who, Method::DELETE, &path, &Value::Null).await.0
}

async fn sessions(s: &KeySite, handle: &str, seed: u8, others: usize) -> Vec<Browser> {
    let (passkey, first) = s.account(handle, seed).await;
    let mut all = vec![first];
    for _ in 0..others {
        all.push(s.sign_in(&passkey).await);
    }
    all
}

/// The first session isn't bound, and asks. Each of the others is bound to a device on the
/// person's list, so it can answer. Uses the seeds from `seed` to `seed + 2 + devices`.
async fn asker_and_devices(s: &KeySite, handle: &str, seed: u8, devices: u8) -> Vec<Browser> {
    let mut person = s.encrypted(handle, seed).await;
    let asker = s.sign_in(&person.passkey).await;
    let mut all = vec![asker, person.browser.clone()];
    for n in 1..devices {
        let (_, browser) = s.second_device(&mut person, seed + 3 + n).await;
        all.push(browser);
    }
    all
}

#[tokio::test]
async fn a_person_has_eight_asks_at_a_time_and_one_for_each_session() {
    let s = key_site().await;
    let ada = sessions(&s, "ada", 10, 8).await;
    let mut made = Vec::new();
    for who in &ada[..8] {
        made.push(asked(&s, who).await);
    }
    assert_eq!(ids(&s, &ada[8]).await, made);

    let (status, answer) = s.send(&ada[8], Method::POST, ASKS, &ask(9)).await;
    assert_eq!(status, TOO_MANY);
    assert_eq!(answer["limit"], "asks");
    assert!(answer["error"].is_string());

    let again = asked(&s, &ada[0]).await;
    made.remove(0);
    made.push(again);
    assert_eq!(ids(&s, &ada[0]).await, made);
}

#[tokio::test]
async fn a_session_makes_five_asks_in_a_day() {
    let s = key_site().await;
    let ada = sessions(&s, "ada", 10, 1).await;
    for _ in 0..5 {
        asked(&s, &ada[0]).await;
        s.advance(60);
    }
    let (status, answer) = s.send(&ada[0], Method::POST, ASKS, &ask(1)).await;
    assert_eq!(status, TOO_MANY);
    assert_eq!(answer["limit"], "day");
    // The limit is per session.
    asked(&s, &ada[1]).await;

    s.advance(DAY - 5 * 60 - 1);
    let (status, _) = s.send(&ada[0], Method::POST, ASKS, &ask(1)).await;
    assert_eq!(status, TOO_MANY);
    s.advance(1);
    asked(&s, &ada[0]).await;
}

#[tokio::test]
async fn an_ask_ends_after_ten_minutes() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let id = asked(&s, &ada[0]).await;
    s.advance(10 * 60 - 1);
    assert_eq!(ids(&s, &ada[1]).await, [id.as_str()]);
    assert_eq!(step(&s, &ada[1], &id, "answer").await, OK);
    s.advance(1);
    assert_eq!(step(&s, &ada[0], &id, "confirm").await, NOT_FOUND);
    assert_eq!(end(&s, &ada[0], &id).await, NOT_FOUND);
    assert!(listed(&s, &ada[1]).await.is_empty());
}

#[tokio::test]
async fn an_answer_of_the_list_has_what_the_ask_sent_and_its_steps() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let (asks_it, answers) = (&ada[0], &ada[1]);
    let passkey = json!({
        "id": "credential",
        "alg": -7,
        "key": "spki",
        "recipient": { "x25519": "rx", "ecdsa": "re" },
    });
    let mut sent = ask(1);
    sent["passkey"] = passkey;
    let (status, answer) = s.send(asks_it, Method::POST, ASKS, &sent).await;
    assert_eq!(status, OK);
    let id = answer["id"].as_str().unwrap();
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));

    let mut expected = sent.clone();
    expected["id"] = json!(id);
    expected["session"] = json!(asks_it.session);
    expected["made"] = json!(s.time());
    expected["failed"] = json!(0);
    assert_eq!(listed(&s, answers).await, [expected.clone()]);

    for (who, name) in [
        (answers, "answer"),
        (asks_it, "confirm"),
        (answers, "sealed"),
    ] {
        assert_eq!(step(&s, who, id, name).await, OK);
        expected[name] = json!(format!("{name} of {}", who.session));
        assert_eq!(listed(&s, asks_it).await, [expected.clone()]);
    }
}

#[tokio::test]
async fn no_table_and_no_object_of_the_store_has_an_ask() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let asks_it = s.sign_in(&ada.passkey).await;
    let writes = s.store.writes.load(std::sync::atomic::Ordering::SeqCst);
    let id = asked(&s, &asks_it).await;
    assert_eq!(step(&s, &ada.browser, &id, "answer").await, OK);
    assert_eq!(step(&s, &asks_it, &id, "confirm").await, OK);
    assert_eq!(step(&s, &ada.browser, &id, "sealed").await, OK);

    let tables: Vec<String> =
        sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type = 'table'")
            .fetch_all(&s.db.readers)
            .await
            .unwrap();
    assert!(tables.len() > 10, "{tables:?}");
    for table in &tables {
        let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info(?1)")
            .bind(table)
            .fetch_all(&s.db.readers)
            .await
            .unwrap();
        for column in columns {
            for needle in [id.as_str(), "sid of 1", "answer of", "sealed of"] {
                let query = format!(
                    "SELECT count(*) FROM \"{table}\" WHERE instr(CAST(\"{column}\" AS TEXT), ?1) > 0"
                );
                let found: i64 = sqlx::query_scalar(&query)
                    .bind(needle)
                    .fetch_one(&s.db.readers)
                    .await
                    .unwrap();
                assert_eq!(found, 0, "{table}.{column} has {needle}");
            }
        }
    }

    let now = s.store.writes.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(now, writes);
    for path in s.store.paths("").await {
        let text = s.store.text(&path).await.unwrap();
        assert!(!text.contains(&id), "{path}");
    }
}

#[tokio::test]
async fn a_step_from_the_wrong_end_is_403() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 2).await;
    let (asks_it, answers, third) = (&ada[0], &ada[1], &ada[2]);
    let id = asked(&s, asks_it).await;

    assert_eq!(step(&s, asks_it, &id, "answer").await, FORBIDDEN);
    assert_eq!(step(&s, answers, &id, "confirm").await, FORBIDDEN);
    assert_eq!(step(&s, answers, &id, "failed").await, FORBIDDEN);
    assert_eq!(step(&s, answers, &id, "sealed").await, FORBIDDEN);
    assert_eq!(step(&s, asks_it, &id, "confirm").await, CONFLICT);
    assert_eq!(step(&s, asks_it, &id, "failed").await, CONFLICT);
    assert_eq!(listed(&s, asks_it).await[0]["failed"], 0);

    assert_eq!(step(&s, answers, &id, "answer").await, OK);
    assert_eq!(step(&s, asks_it, &id, "sealed").await, FORBIDDEN);
    assert_eq!(step(&s, third, &id, "sealed").await, FORBIDDEN);
    assert_eq!(step(&s, third, &id, "confirm").await, FORBIDDEN);
    assert_eq!(step(&s, answers, &id, "sealed").await, OK);
    let sealed = &listed(&s, asks_it).await[0]["sealed"];
    assert_eq!(sealed, &json!(format!("sealed of {}", answers.session)));
}

#[tokio::test]
async fn an_ask_has_one_answer_until_the_device_that_asks_refuses_it() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 2).await;
    let (asks_it, answers, third) = (&ada[0], &ada[1], &ada[2]);
    let id = asked(&s, asks_it).await;

    assert_eq!(step(&s, answers, &id, "answer").await, OK);
    assert_eq!(step(&s, third, &id, "answer").await, CONFLICT);
    assert_eq!(step(&s, answers, &id, "answer").await, CONFLICT);
    assert_eq!(step(&s, asks_it, &id, "confirm").await, OK);
    assert_eq!(step(&s, answers, &id, "sealed").await, OK);

    assert_eq!(step(&s, asks_it, &id, "failed").await, OK);
    let ask = listed(&s, asks_it).await.remove(0);
    assert_eq!(ask["failed"], 1);
    for gone in ["answer", "confirm", "sealed"] {
        assert!(ask.get(gone).is_none(), "{gone}");
    }
    // The session that answered before the failure can't seal.
    assert_eq!(step(&s, answers, &id, "sealed").await, FORBIDDEN);
    assert_eq!(step(&s, third, &id, "answer").await, OK);
    assert_eq!(step(&s, answers, &id, "sealed").await, FORBIDDEN);
    assert_eq!(step(&s, third, &id, "sealed").await, OK);
}

#[tokio::test]
async fn the_third_failed_ends_the_ask() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let id = asked(&s, &ada[0]).await;
    for failed in 1..=3 {
        assert_eq!(step(&s, &ada[1], &id, "answer").await, OK);
        assert_eq!(step(&s, &ada[0], &id, "failed").await, OK);
        let asks = listed(&s, &ada[0]).await;
        if failed < 3 {
            assert_eq!(asks[0]["failed"], failed);
        } else {
            assert!(asks.is_empty());
        }
    }
    assert_eq!(step(&s, &ada[1], &id, "answer").await, NOT_FOUND);
}

#[tokio::test]
async fn the_session_that_asks_and_the_one_that_answered_end_an_ask() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 2).await;
    let (asks_it, answers, third) = (&ada[0], &ada[1], &ada[2]);

    let id = asked(&s, asks_it).await;
    assert_eq!(end(&s, answers, &id).await, FORBIDDEN);
    assert_eq!(step(&s, answers, &id, "answer").await, OK);
    assert_eq!(end(&s, third, &id).await, FORBIDDEN);
    assert_eq!(end(&s, answers, &id).await, OK);
    assert_eq!(end(&s, answers, &id).await, NOT_FOUND);
    assert!(listed(&s, asks_it).await.is_empty());

    let id = asked(&s, asks_it).await;
    assert_eq!(end(&s, asks_it, &id).await, OK);
    assert!(listed(&s, asks_it).await.is_empty());
}

#[tokio::test]
async fn an_answer_from_a_session_that_is_not_bound_is_403_and_the_ask_has_no_answer() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let asks_it = s.sign_in(&ada.passkey).await;
    let not_bound = s.sign_in(&ada.passkey).await;
    let id = asked(&s, &asks_it).await;

    assert_eq!(step(&s, &not_bound, &id, "answer").await, FORBIDDEN);
    assert!(listed(&s, &asks_it).await[0].get("answer").is_none());
    assert_eq!(step(&s, &ada.browser, &id, "answer").await, OK);
    assert_eq!(step(&s, &not_bound, &id, "answer").await, FORBIDDEN);
    assert_eq!(end(&s, &not_bound, &id).await, FORBIDDEN);
    assert_eq!(ids(&s, &asks_it).await, [id]);
}

#[tokio::test]
async fn an_answer_from_a_session_whose_device_the_list_no_longer_has_is_403() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let (asks_it, answers) = (&ada[0], &ada[1]);
    let id = asked(&s, asks_it).await;

    // The binding of a removed device stays until the account has ended its session.
    sqlx::query("DELETE FROM key_devices WHERE user_id = ?1")
        .bind(&answers.user)
        .execute(&s.db.writer)
        .await
        .unwrap();
    assert_eq!(step(&s, answers, &id, "answer").await, FORBIDDEN);
    assert!(listed(&s, asks_it).await[0].get("answer").is_none());
}

#[tokio::test]
async fn the_session_that_answered_ends_the_ask_only_while_it_is_bound() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let (asks_it, answers) = (&ada[0], &ada[1]);
    let id = asked(&s, asks_it).await;
    assert_eq!(step(&s, answers, &id, "answer").await, OK);

    // A restore of the database from before the bind leaves a session like this one.
    sqlx::query("DELETE FROM key_sessions WHERE session = ?1")
        .bind(&answers.session)
        .execute(&s.db.writer)
        .await
        .unwrap();
    assert_eq!(end(&s, answers, &id).await, FORBIDDEN);
    assert_eq!(ids(&s, asks_it).await, [id.as_str()]);
    assert_eq!(end(&s, asks_it, &id).await, OK);
}

#[tokio::test]
async fn another_persons_ask_is_404() {
    let s = key_site().await;
    let ada = sessions(&s, "ada", 10, 0).await;
    let bob = sessions(&s, "bob", 20, 0).await;
    let id = asked(&s, &ada[0]).await;
    assert!(listed(&s, &bob[0]).await.is_empty());
    for name in ["answer", "confirm", "failed", "sealed"] {
        assert_eq!(step(&s, &bob[0], &id, name).await, NOT_FOUND, "{name}");
    }
    assert_eq!(end(&s, &bob[0], &id).await, NOT_FOUND);
    assert_eq!(ids(&s, &ada[0]).await, [id]);
}

#[tokio::test]
async fn a_body_that_does_not_fit_is_refused_as_json() {
    let s = key_site().await;
    let ada = sessions(&s, "ada", 10, 1).await;
    let id = asked(&s, &ada[0]).await;

    let mut long = ask(1);
    long["label"] = json!("a".repeat(4096));
    let (status, answer) = s.send(&ada[0], Method::POST, ASKS, &long).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(answer["error"].is_string());
    let long = json!({ "bytes": "a".repeat(4096) });
    let path = format!("{ASKS}/{id}/answer");
    assert_eq!(
        s.put(&ada[1], &path, &long).await,
        StatusCode::PAYLOAD_TOO_LARGE
    );

    let invalid = StatusCode::UNPROCESSABLE_ENTITY;
    let mut more = ask(1);
    more["secret"] = json!("no field of an ask");
    assert_eq!(s.post(&ada[0], ASKS, &more).await, invalid);
    assert_eq!(s.put(&ada[1], &path, &json!({})).await, invalid);
    let failed = format!("{ASKS}/{id}/failed");
    assert_eq!(
        s.put(&ada[0], &failed, &json!({ "bytes": "x" })).await,
        invalid
    );
    let other = format!("{ASKS}/{id}/other");
    assert_eq!(
        s.put(&ada[1], &other, &json!({ "bytes": "x" })).await,
        NOT_FOUND
    );
    assert_eq!(ids(&s, &ada[0]).await, [id]);
}

#[tokio::test]
async fn with_no_key_store_every_route_of_an_ask_answers_404() {
    let site = auth_site::site().await;
    let (_, invite) = site.apert.admin().add_user("ada", "ada").await.unwrap();
    let mut passkey = Authenticator::new(1);
    let ada = keys_site::enrolled(&site.app, &site.apert, &mut passkey, &invite).await;
    let routes = [
        (Method::POST, ASKS.to_owned()),
        (Method::GET, ASKS.to_owned()),
        (
            Method::PUT,
            format!("{ASKS}/00112233445566778899aabbccddeeff/answer"),
        ),
        (
            Method::DELETE,
            format!("{ASKS}/00112233445566778899aabbccddeeff"),
        ),
    ];
    for (method, path) in routes {
        let (status, answer) =
            keys_site::send(&site.app, &ada, method.clone(), &path, &ask(1)).await;
        assert_eq!(status, NOT_FOUND, "{method} {path}");
        assert_eq!(answer, json!({ "error": "encryption is not offered" }));
    }
}

#[tokio::test]
async fn no_answer_of_the_list_has_a_sessions_secret() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let id = asked(&s, &ada[0]).await;
    assert_eq!(step(&s, &ada[1], &id, "answer").await, OK);
    for who in &ada {
        let (_, answer) = s.get(who, ASKS).await;
        let text = answer.to_string();
        assert!(text.contains(&ada[0].session));
        for of in &ada {
            let (_, secret) = of.cookie().split_once('=').unwrap();
            assert!(secret.len() >= 32);
            assert!(!text.contains(secret));
        }
    }
}

type Feed = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn serve(s: &KeySite) -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, s.app.clone()).into_future());
    addr
}

async fn feed(addr: std::net::SocketAddr, who: &Browser) -> Feed {
    let mut request = format!("ws://{addr}/sync").into_client_request().unwrap();
    let headers = request.headers_mut();
    headers.insert(header::COOKIE, who.cookie().parse().unwrap());
    headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
    connect_async(request).await.unwrap().0
}

async fn frames(feed: &mut Feed, millis: u64) -> Vec<String> {
    let mut heard = Vec::new();
    let until = tokio::time::Instant::now() + Duration::from_millis(millis);
    while let Ok(frame) = tokio::time::timeout_at(until, feed.next()).await {
        match frame {
            Some(Ok(WsMessage::Text(text))) => heard.push(text.to_string()),
            Some(Ok(_)) => {}
            other => panic!("the feed closed: {other:?}"),
        }
    }
    heard
}

/// Must outlast `QUIET`, in which a feed socket sends nothing after its opening cursor.
const OPENS_MS: u64 = 1500;
const SOON_MS: u64 = 300;

async fn asks_heard(feed: &mut Feed) -> usize {
    let heard = frames(feed, SOON_MS).await;
    heard.iter().filter(|frame| *frame == "ask").count()
}

#[tokio::test]
async fn each_change_of_an_ask_sends_the_frame_to_the_feed_sockets_of_its_person() {
    let s = key_site().await;
    let ada = asker_and_devices(&s, "ada", 10, 1).await;
    let bob = sessions(&s, "bob", 20, 0).await;
    let addr = serve(&s).await;
    let mut asking = feed(addr, &ada[0]).await;
    let mut answering = feed(addr, &ada[1]).await;
    let mut other = feed(addr, &bob[0]).await;
    assert_eq!(frames(&mut asking, OPENS_MS).await, ["0"]);
    assert_eq!(frames(&mut answering, OPENS_MS).await, ["0"]);

    let id = asked(&s, &ada[0]).await;
    assert_eq!(asks_heard(&mut asking).await, 1);
    assert_eq!(asks_heard(&mut answering).await, 1);

    let changes = [
        (&ada[1], "answer"),
        (&ada[0], "confirm"),
        (&ada[1], "sealed"),
        (&ada[0], "failed"),
    ];
    for (who, name) in changes {
        assert_eq!(step(&s, who, &id, name).await, OK);
        assert_eq!(asks_heard(&mut asking).await, 1, "{name}");
        assert_eq!(asks_heard(&mut answering).await, 1, "{name}");
    }
    assert_eq!(step(&s, &ada[0], &id, "failed").await, CONFLICT);
    assert_eq!(asks_heard(&mut asking).await, 0);

    assert_eq!(end(&s, &ada[0], &id).await, OK);
    assert_eq!(asks_heard(&mut asking).await, 1);
    assert_eq!(asks_heard(&mut answering).await, 1);

    assert_eq!(frames(&mut other, OPENS_MS).await, ["0"]);
}

#[tokio::test]
async fn the_end_of_an_ask_after_ten_minutes_sends_the_frame() {
    let s = key_site().await;
    let ada = sessions(&s, "ada", 10, 1).await;
    let bob = sessions(&s, "bob", 20, 0).await;
    let addr = serve(&s).await;
    asked(&s, &ada[0]).await;
    let mut answering = feed(addr, &ada[1]).await;
    let mut other = feed(addr, &bob[0]).await;
    // A socket that opens while its person has an ask gets the frame.
    assert_eq!(frames(&mut answering, OPENS_MS).await, ["ask", "0"]);

    s.advance(10 * 60 - 1);
    s.asks.sweep(s.time());
    assert_eq!(asks_heard(&mut answering).await, 0);
    s.advance(1);
    s.asks.sweep(s.time());
    assert_eq!(asks_heard(&mut answering).await, 1);
    assert!(listed(&s, &ada[1]).await.is_empty());
    s.asks.sweep(s.time());
    assert_eq!(asks_heard(&mut answering).await, 0);

    let mut late = feed(addr, &ada[1]).await;
    assert_eq!(frames(&mut late, OPENS_MS).await, ["0"]);
    assert_eq!(frames(&mut other, OPENS_MS).await, ["0"]);
}
