#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::io::Read;

use ashtwin_core::db::{self, Db};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::json;
use tower::ServiceExt;

mod common;
use common::test_media;

async fn seeded_router() -> (Router, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let app = router(AppState::new(db, test_media()));
    // The default predicate skips bodies under 32 bytes.
    for i in 0..3 {
        let note = json!({
            "title": format!("note {i}"),
            "body": "A body long enough that the corpus clears the compression floor.",
            "tags": [],
        });
        let request = Request::post("/api/notes")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(note.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
    }
    (app, guard)
}

async fn get_headers_body(app: &Router, uri: &str, accept_encoding: &str) -> (HeaderMap, Vec<u8>) {
    let request = Request::get(uri)
        .header(header::ACCEPT_ENCODING, accept_encoding)
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (headers, body.to_vec())
}

#[tokio::test]
async fn notes_list_gzips_only_for_clients_that_accept_it() {
    let (app, _guard) = seeded_router().await;

    let (plain_headers, plain_body) = get_headers_body(&app, "/api/notes", "identity").await;
    assert!(!plain_headers.contains_key(header::CONTENT_ENCODING));

    let (gzip_headers, gzip_body) = get_headers_body(&app, "/api/notes", "gzip").await;
    assert_eq!(gzip_headers[header::CONTENT_ENCODING], "gzip");
    assert!(gzip_body.len() < plain_body.len());

    let mut decoded = Vec::new();
    flate2::read::GzDecoder::new(&gzip_body[..])
        .read_to_end(&mut decoded)
        .unwrap();
    assert_eq!(decoded, plain_body);
}

#[tokio::test]
async fn compression_stays_inside_the_api_nest() {
    let (app, _guard) = seeded_router().await;
    let (headers, _) = get_headers_body(&app, "/healthz", "gzip").await;
    assert!(!headers.contains_key(header::CONTENT_ENCODING));
    assert!(!headers.contains_key(header::VARY));
}
