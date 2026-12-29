//! `web/src/lib/blobs/blob-contract.svelte.spec.ts` runs these cases against the fake of these
//! routes that the browser's specs use.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::collections::BTreeMap;

use ashtwin_core::db::{self, Db};
use ashtwin_core::keys::encode::unhex;
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

mod common;
use common::test_media;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;
const PNG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CACHE: &str = "private, max-age=31536000, immutable";

type With = BTreeMap<String, String>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    #[serde(rename = "about")]
    _about: String,
    with: With,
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
    lines: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    #[serde(rename = "do")]
    ask: String,
    body: Option<Value>,
    status: u16,
    answer: Option<BTreeMap<String, Value>>,
    bytes: Option<Value>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

fn contract() -> Contract {
    serde_json::from_str(include_str!("../../docs/blob.contract.json")).unwrap()
}

fn form(value: &Value) -> Option<(&str, &Value)> {
    let object = value.as_object().filter(|object| object.len() == 1)?;
    let (key, inner) = object.iter().next()?;
    key.starts_with('$').then_some((key.as_str(), inner))
}

fn named<'a>(with: &'a With, name: &str) -> &'a str {
    with.get(name)
        .unwrap_or_else(|| panic!("the contract names {name}, and nothing has that name"))
}

/// A path or a line, with the value of `with` for each `{name}`.
fn placed(with: &With, template: &str) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some((before, after)) = rest.split_once('{') {
        let (name, after) = after.split_once('}').unwrap();
        out.push_str(before);
        out.push_str(named(with, name));
        rest = after;
    }
    out + rest
}

/// The bytes of `{"$value": [key, len, fill]}` and of `{"$image": [len, fill]}`.
fn bytes_of(with: &With, body: &Value) -> Vec<u8> {
    let (kind, spec) = form(body).unwrap_or_else(|| panic!("{body} is not a form of a body"));
    let number = |i: usize| usize::try_from(spec[i].as_u64().unwrap()).unwrap();
    let byte = |i: usize| u8::try_from(number(i)).unwrap();
    match kind {
        "$value" => {
            let mut value = vec![spec.get(3).map_or(0x01, |_| byte(3))];
            value.extend(unhex(named(with, spec[0].as_str().unwrap())).unwrap());
            value.resize(number(1), byte(2));
            value
        }
        "$image" => {
            let mut image = PNG.to_vec();
            image.resize(number(0), byte(1));
            image
        }
        other => panic!("the contract has no body of the form {other}"),
    }
}

fn differs(with: &With, want: &Value, got: Option<&Value>, at: &str) -> Option<String> {
    let said = got.map_or_else(|| "nothing".to_owned(), Value::to_string);
    let wrong = |expected: &str| Some(format!("{at}: expected {expected}, got {said}"));
    let exact = match form(want) {
        Some(("$absent", _)) => return got.and_then(|_| wrong("no such key")),
        Some(("$any", kind)) if kind == "text" => {
            return (!matches!(got, Some(Value::String(_))))
                .then(|| wrong("a text"))
                .flatten();
        }
        Some(("$kept", name)) => json!(named(with, name.as_str().unwrap_or_default())),
        Some((other, inner)) => panic!("{at}: the contract has no form {other} of {inner}"),
        None => want.clone(),
    };
    (got != Some(&exact))
        .then(|| wrong(&exact.to_string()))
        .flatten()
}

/// The app with no sign-in and no key store, so the one person is `OWNER` and the routes skip
/// the catch-up.
async fn site(case: &Case, with: &With) -> (Router, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    if let Some(name) = &case.given.key {
        sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
            .bind(OWNER)
            .bind(named(with, name))
            .execute(&db.writer)
            .await
            .unwrap();
    }
    let app = router(AppState::new(db, test_media()));
    for line in &case.given.lines {
        let line = placed(with, line);
        let note = json!({ "title": line, "body": format!("![]({line})\n") });
        let create = Request::post("/api/notes")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(note.to_string()))
            .unwrap();
        let created = app.clone().oneshot(create).await.unwrap();
        assert_eq!(created.status(), StatusCode::CREATED, "{}", case.name);
    }
    (app, guard)
}

async fn run(case: &Case, with: &With) -> Vec<String> {
    let (app, _guard) = site(case, with).await;
    let mut wrong = Vec::new();
    for (i, step) in case.steps.iter().enumerate() {
        let (method, template) = step.ask.split_once(' ').unwrap();
        let path = placed(with, template);
        let at = format!("{}, step {} ({method} {path})", case.name, i + 1);
        let body = step.body.as_ref().map(|body| bytes_of(with, body));
        let request = Request::builder()
            .method(Method::from_bytes(method.as_bytes()).unwrap())
            .uri(&path)
            .body(Body::from(body.unwrap_or_default()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let got = response.into_body().collect().await.unwrap().to_bytes();
        if status.as_u16() != step.status {
            let said = String::from_utf8_lossy(&got[..got.len().min(200)]).into_owned();
            wrong.push(format!(
                "{at}: status {status}, not {}: {said}",
                step.status
            ));
            continue;
        }
        if let Some(want) = &step.bytes {
            if got != bytes_of(with, want) {
                wrong.push(format!("{at}: the body is not the bytes of the case"));
            }
            for (name, want) in [
                (header::CONTENT_TYPE, step.kind.as_deref()),
                (header::CACHE_CONTROL, Some(CACHE)),
                (header::X_CONTENT_TYPE_OPTIONS, Some("nosniff")),
            ] {
                let sent = headers.get(&name).and_then(|value| value.to_str().ok());
                if sent != want {
                    wrong.push(format!("{at}: {name} is {sent:?}, not {want:?}"));
                }
            }
        }
        let said: Value = serde_json::from_slice(&got).unwrap_or(Value::Null);
        for (key, inner) in step.answer.iter().flatten() {
            let at_key = format!("answer.{key}");
            if let Some(difference) = differs(with, inner, said.get(key), &at_key) {
                wrong.push(format!("{at}: {difference}"));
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
    let with = With::from([("png".to_owned(), "aa-4x2.png".to_owned())]);
    let got = json!({ "name": "aa-4x2.png", "key": null, "error": "refused" });
    let pass = |want: Value, key: &str| differs(&with, &want, got.get(key), key).is_none();
    assert!(pass(json!({ "$kept": "png" }), "name"));
    assert!(pass(json!("aa-4x2.png"), "name"));
    assert!(pass(json!(null), "key"));
    assert!(pass(json!({ "$any": "text" }), "error"));
    assert!(pass(json!({ "$absent": true }), "seq"));
    assert!(!pass(json!("bb-4x2.png"), "name"));
    assert!(!pass(json!({ "$kept": "png" }), "error"));
    assert!(!pass(json!({ "$kept": "png" }), "seq"));
    assert!(!pass(json!(null), "seq"));
    assert!(!pass(json!("0011223344556677"), "key"));
    assert!(!pass(json!({ "$any": "text" }), "key"));
    assert!(!pass(json!({ "$absent": true }), "key"));
}

#[test]
fn a_body_is_the_bytes_that_its_form_names() {
    let with = With::from([("newest".to_owned(), "0011223344556677".to_owned())]);
    let value = bytes_of(&with, &json!({ "$value": ["newest", 12, 7] }));
    assert_eq!(
        value,
        [1, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 7, 7, 7]
    );
    assert_eq!(
        bytes_of(&with, &json!({ "$value": ["newest", 10, 7, 2] }))[0],
        2
    );
    let image = bytes_of(&with, &json!({ "$image": [10, 9] }));
    assert_eq!(
        image,
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]
    );
}
