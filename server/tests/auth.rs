#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

mod auth_site;
mod common;
mod passkey;
use auth_site::{ORIGIN, site};

async fn send(app: &Router, req: Request<Body>) -> (StatusCode, Value) {
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn get(path: &str, cookie: Option<&str>) -> Request<Body> {
    let mut req = Request::get(path);
    if let Some(cookie) = cookie {
        req = req.header(header::COOKIE, cookie);
    }
    req.body(Body::empty()).unwrap()
}

#[tokio::test]
async fn note_routes_need_a_principal() {
    let s = site().await;
    let (status, body) = send(&s.app, get("/api/notes", None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "unauthenticated");

    let (status, _) = send(&s.app, get("/api/no-such-route", None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let upgrade = Request::get("/sync/01J00000000000000000000000")
        .header(header::ORIGIN, ORIGIN)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "upgrade")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==")
        .body(Body::empty())
        .unwrap();
    let (status, _) = send(&s.app, upgrade).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send(&s.app, get("/healthz", None)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_session_reaches_the_notes_as_its_user() {
    let s = site().await;
    let (_, cookie) = s.user("ada").await;

    let (status, _) = send(&s.app, get("/api/notes", Some(&cookie))).await;
    assert_eq!(status, StatusCode::OK);
    let (status, me) = send(&s.app, get("/api/auth/me", Some(&cookie))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["user"]["handle"], "ada");

    s.apert.admin().disable("ada").await.unwrap();
    let (status, _) = send(&s.app, get("/api/notes", Some(&cookie))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn sign_in_routes_are_open() {
    let s = site().await;
    let begin = Request::post("/api/auth/login/begin")
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from("{}"))
        .unwrap();
    let (status, body) = send(&s.app, begin).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["options"]["publicKey"]["challenge"].is_string());

    let cross_site = Request::post("/api/notes")
        .header(header::ORIGIN, "https://evil.test")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from("{}"))
        .unwrap();
    let (status, body) = send(&s.app, cross_site).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "origin_rejected");
}
