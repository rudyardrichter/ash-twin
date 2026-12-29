#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use ashtwin_core::reports;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

mod auth_site;
mod common;
mod passkey;
use auth_site::{ORIGIN, site};

async fn report(app: &Router, cookie: Option<&str>, body: &Value) -> StatusCode {
    let mut req = Request::post("/api/reports")
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(cookie) = cookie {
        req = req.header(header::COOKIE, cookie);
    }
    let req = req.body(Body::from(body.to_string())).unwrap();
    app.clone().oneshot(req).await.unwrap().status()
}

#[tokio::test]
async fn a_report_is_kept_with_who_sent_it() {
    let site = site().await;
    let (ada, cookie) = site.user("ada").await;
    let body = json!({ "message": " the caret jumps\n", "details": { "line": 3 } });

    assert_eq!(
        report(&site.app, None, &body).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        report(&site.app, Some(&cookie), &body).await,
        StatusCode::NO_CONTENT
    );

    let kept = reports::latest(&site.db, 10).await.unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].message, "the caret jumps");
    assert_eq!(kept[0].details, r#"{"line":3}"#);
    assert_eq!(kept[0].handle.as_deref(), Some("ada"));
    assert_eq!(kept[0].user_id, ada.id.to_string());
}

#[tokio::test]
async fn a_blank_or_oversized_report_is_refused() {
    let site = site().await;
    let (_, cookie) = site.user("ada").await;
    let send = async |body: Value| report(&site.app, Some(&cookie), &body).await;

    let blank = json!({ "message": " \n", "details": {} });
    assert_eq!(send(blank).await, StatusCode::UNPROCESSABLE_ENTITY);
    let long = json!({ "message": "x".repeat(65 * 1024), "details": {} });
    assert_eq!(send(long).await, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(reports::latest(&site.db, 10).await.unwrap().is_empty());
}

#[tokio::test]
async fn the_newest_reports_come_oldest_first() {
    let site = site().await;
    for message in ["one", "two", "three"] {
        let new = reports::NewReport {
            user_id: "local",
            handle: None,
            server_commit: "abc",
            message,
            details: &serde_json::Map::new(),
        };
        reports::insert(&site.db, &new).await.unwrap();
    }
    let latest = reports::latest(&site.db, 2).await.unwrap();
    let messages: Vec<_> = latest.iter().map(|r| r.message.as_str()).collect();
    assert_eq!(messages, ["two", "three"]);
}
