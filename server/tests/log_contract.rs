//! `web/src/lib/notes/log-contract.svelte.spec.ts` runs these cases against the fake of these
//! routes that the browser's specs use.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::net::SocketAddr;

use ashtwin_core::db::{self, Db};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_tungstenite::{connect_async, tungstenite};
use tower::ServiceExt;

mod common;
use common::test_media;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    #[serde(rename = "about")]
    _about: String,
    with: BTreeMap<String, Value>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    runs: Option<String>,
    #[serde(rename = "why")]
    _why: Option<String>,
    given: Given,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Given {
    key: Option<String>,
    #[serde(default)]
    plain: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    #[serde(rename = "do")]
    ask: String,
    body: Option<Value>,
    status: u16,
    answer: Option<Value>,
    #[serde(default)]
    keep: BTreeMap<String, String>,
}

/// The values of `with`, the id of the plaintext note, and what the steps kept.
type Kept = BTreeMap<String, Value>;

fn contract() -> Contract {
    serde_json::from_str(include_str!("../../docs/log.contract.json")).unwrap()
}

fn form(value: &Value) -> Option<(&str, &Value)> {
    let object = value.as_object().filter(|object| object.len() == 1)?;
    let (key, inner) = object.iter().next()?;
    key.starts_with('$').then_some((key.as_str(), inner))
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

fn named<'a>(kept: &'a Kept, name: &str) -> &'a Value {
    kept.get(name)
        .unwrap_or_else(|| panic!("the contract names {name}, and nothing has that name"))
}

/// The base64 of `[key, len, fill]`, with a fourth number in place of the format byte.
fn encrypted_value(kept: &Kept, spec: &Value) -> String {
    let byte = |i: usize| u8::try_from(spec[i].as_u64().unwrap()).unwrap();
    let key_id = named(kept, spec[0].as_str().unwrap()).as_str().unwrap();
    let mut value = vec![spec.get(3).map_or(0x01, |_| byte(3))];
    value.extend(ashtwin_core::keys::encode::unhex(key_id).unwrap());
    value.resize(usize::try_from(spec[1].as_u64().unwrap()).unwrap(), byte(2));
    BASE64_STANDARD.encode(value)
}

fn filled(kept: &Kept, value: &Value) -> Value {
    match (form(value), value) {
        (Some(("$value", spec)), _) => json!(encrypted_value(kept, spec)),
        (Some(("$kept", name)), _) => named(kept, name.as_str().unwrap()).clone(),
        (_, Value::Object(object)) => {
            let fields = object.iter().map(|(k, v)| (k.clone(), filled(kept, v)));
            Value::Object(fields.collect())
        }
        (_, Value::Array(list)) => list.iter().map(|v| filled(kept, v)).collect(),
        _ => value.clone(),
    }
}

fn path(kept: &Kept, template: &str) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some((before, after)) = rest.split_once('{') {
        let (name, after) = after.split_once('}').unwrap();
        out.push_str(before);
        for byte in text(named(kept, name)).bytes() {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                out.push(char::from(byte));
            } else {
                write!(out, "%{byte:02X}").unwrap();
            }
        }
        rest = after;
    }
    out + rest
}

fn differs(kept: &Kept, want: &Value, got: Option<&Value>, at: &str) -> Option<String> {
    let said = got.map_or_else(|| "nothing".to_owned(), Value::to_string);
    let wrong = |expected: &str| Some(format!("{at}: expected {expected}, got {said}"));
    match (form(want), want) {
        (Some(("$absent", _)), _) => got.and_then(|_| wrong("no such key")),
        (Some(("$any", kind)), _) => {
            let fits = match (kind.as_str(), got) {
                (Some("tag"), Some(Value::String(tag))) => {
                    BASE64_STANDARD.decode(tag).is_ok_and(|tag| tag.len() == 8)
                }
                (Some("text"), Some(Value::String(_)))
                | (Some("number"), Some(Value::Number(_))) => true,
                (Some("tag" | "text" | "number"), _) => false,
                _ => panic!("{at}: the contract has no $any of {kind}"),
            };
            (!fits).then(|| wrong(&format!("a {kind}"))).flatten()
        }
        (Some(("$has", wanted)), _) => {
            let Value::Array(wanted) = wanted else {
                panic!("{at}: $has takes a list, not {wanted}");
            };
            let Some(Value::Array(list)) = got else {
                return wrong("a list");
            };
            wanted.iter().find_map(|one| {
                let found = list
                    .iter()
                    .any(|item| differs(kept, one, Some(item), at).is_none());
                (!found)
                    .then(|| wrong(&format!("an element like {one}")))
                    .flatten()
            })
        }
        (Some(("$kept" | "$value", _)), _) => {
            let exact = filled(kept, want);
            (got != Some(&exact))
                .then(|| wrong(&exact.to_string()))
                .flatten()
        }
        (Some((other, _)), _) => panic!("{at}: the contract has no form {other}"),
        (_, Value::Object(fields)) => {
            let Some(Value::Object(object)) = got else {
                return wrong("an object");
            };
            fields.iter().find_map(|(key, inner)| {
                differs(kept, inner, object.get(key), &format!("{at}.{key}"))
            })
        }
        (_, Value::Array(items)) => {
            let Some(Value::Array(list)) = got else {
                return wrong("a list");
            };
            if list.len() != items.len() {
                return wrong(&format!("{} elements", items.len()));
            }
            items
                .iter()
                .zip(list)
                .enumerate()
                .find_map(|(i, (inner, item))| {
                    differs(kept, inner, Some(item), &format!("{at}[{i}]"))
                })
        }
        _ => (got != Some(want))
            .then(|| wrong(&want.to_string()))
            .flatten(),
    }
}

struct Site {
    app: Router,
    db: Db,
    served: Option<SocketAddr>,
    _guard: tempfile::TempDir,
}

/// The app with no sign-in and no key store, so the one user is `OWNER` and the routes skip
/// the catch-up.
async fn site() -> Site {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    Site {
        app: router(AppState::new(db.clone(), test_media())),
        db,
        served: None,
        _guard: guard,
    }
}

/// Writes the row that `keys::newest_key_id` reads.
async fn newest_key(db: &Db, key_id: &str) {
    sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
        .bind(OWNER)
        .bind(key_id)
        .execute(&db.writer)
        .await
        .unwrap();
}

async fn send(app: &Router, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(Method::from_bytes(method.as_bytes()).unwrap())
        .uri(path);
    let request = match body {
        None => request.body(Body::empty()),
        Some(body) => request
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string())),
    };
    let response = app.clone().oneshot(request.unwrap()).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

async fn socket(site: &mut Site, path: &str) -> StatusCode {
    let addr = if let Some(addr) = site.served {
        addr
    } else {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, site.app.clone()).into_future());
        *site.served.insert(addr)
    };
    match connect_async(format!("ws://{addr}{path}")).await {
        Ok((_, response)) => response.status(),
        Err(tungstenite::Error::Http(response)) => response.status(),
        Err(error) => panic!("the handshake of the socket failed: {error}"),
    }
}

async fn run(case: &Case, with: &BTreeMap<String, Value>) -> Vec<String> {
    let mut site = site().await;
    let mut kept = with.clone();
    if let Some(name) = &case.given.key {
        newest_key(&site.db, named(with, name).as_str().unwrap()).await;
    }
    if case.given.plain {
        let new = json!({ "title": "Plain", "body": "text" });
        let (status, note) = send(&site.app, "POST", "/api/notes", Some(new)).await;
        assert_eq!(status, StatusCode::CREATED, "{note}");
        kept.insert("plain".to_owned(), note["id"].clone());
    }
    let mut wrong = Vec::new();
    for (i, step) in case.steps.iter().enumerate() {
        let (method, template) = step.ask.split_once(' ').unwrap();
        let path = path(&kept, template);
        let at = format!("{}, step {} ({} {path})", case.name, i + 1, method);
        let (status, answer) = if method == "WS" {
            (socket(&mut site, &path).await, Value::Null)
        } else {
            let body = step.body.as_ref().map(|body| filled(&kept, body));
            send(&site.app, method, &path, body).await
        };
        if status.as_u16() != step.status {
            wrong.push(format!(
                "{at}: status {status}, not {}: {answer}",
                step.status
            ));
            continue;
        }
        if let Some(want) = &step.answer
            && let Some(difference) = differs(&kept, want, Some(&answer), "answer")
        {
            wrong.push(format!("{at}: {difference}"));
        }
        for (name, key) in &step.keep {
            if let Some(value) = answer.get(key) {
                kept.insert(name.clone(), value.clone());
            } else {
                wrong.push(format!("{at}: the answer has no {key} to keep as {name}"));
            }
        }
    }
    wrong
}

#[tokio::test]
async fn the_real_routes_answer_each_case_of_the_contract() {
    let contract = contract();
    let mut wrong = Vec::new();
    let mut ran = 0;
    for case in &contract.cases {
        match case.runs.as_deref() {
            None | Some("server") => {}
            Some("fake") => continue,
            Some(other) => panic!(
                "{}: a case runs on the server or on the fake, not on {other}",
                case.name
            ),
        }
        wrong.extend(run(case, &contract.with).await);
        ran += 1;
    }
    assert!(ran > 0, "the contract has no case for the server");
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn an_answer_that_differs_from_its_case_fails() {
    let kept = Kept::from([("note".to_owned(), json!("n1"))]);
    let pass = |want: Value, got: Value| differs(&kept, &want, Some(&got), "answer").is_none();
    let got = json!({ "seq": 2, "tag": "AAAAAAAAAAA=", "entries": [{ "seq": 1 }], "id": "n1" });
    assert!(pass(json!({ "seq": 2 }), got.clone()));
    assert!(pass(
        json!({ "tag": { "$any": "tag" }, "id": { "$kept": "note" } }),
        got.clone()
    ));
    assert!(pass(
        json!({ "key": { "$absent": true }, "entries": { "$has": [{ "seq": 1 }] } }),
        got.clone()
    ));
    for want in [
        json!({ "seq": 3 }),
        json!({ "seq": null }),
        json!({ "key": null }),
        json!({ "seq": { "$absent": true } }),
        json!({ "id": { "$any": "tag" } }),
        json!({ "tag": { "$kept": "note" } }),
        json!({ "entries": [] }),
        json!({ "entries": [{ "seq": 1 }, { "seq": 2 }] }),
        json!({ "entries": [{ "seq": 2 }] }),
        json!({ "entries": { "$has": [{ "seq": 2 }] } }),
        json!({ "tag": { "$any": "number" } }),
        json!([]),
    ] {
        assert!(!pass(want.clone(), got.clone()), "{want} passed");
    }
    assert!(!pass(
        json!({ "tag": { "$any": "tag" } }),
        json!({ "tag": "AAAA" })
    ));
}

#[test]
#[should_panic(expected = "nothing has that name")]
fn a_name_that_nothing_has_does_not_match_an_absent_key() {
    let want = json!({ "key": { "$kept": "t9" } });
    let _ = differs(&Kept::new(), &want, Some(&json!({ "seq": 2 })), "answer");
}
