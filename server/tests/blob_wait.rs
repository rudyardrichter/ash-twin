//! A measure of how long a write of a note takes while an image of the largest size uploads.
//! Run it with
//!
//!     cargo test --release -p ashtwin-server --test blob_wait -- --ignored --nocapture
//!
//! Nothing records the numbers, so compare two builds run back to back on one machine.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::sync::Arc;
use std::time::{Duration, Instant};

use ashtwin_core::blobs::DEFAULT_MAX_BLOB_BYTES;
use ashtwin_core::db::{self, Db};
use ashtwin_core::keys::encode::{hex, sha256, unhex};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use object_store::memory::InMemory;
use serde_json::{Value, json};
use tower::ServiceExt;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;
const KEY: &str = "0011223344556677";
const WRITES: usize = 400;
const IMAGES: u8 = 6;

fn named(bytes: &[u8], end: &str) -> String {
    format!("{}{end}", hex(&sha256(bytes)[..16]))
}

/// Bytes that the server takes for a PNG of the largest size.
fn plain_image(n: u8) -> (String, Vec<u8>) {
    let mut bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n];
    bytes.resize(DEFAULT_MAX_BLOB_BYTES, 7);
    (named(&bytes, "-4x2.png"), bytes)
}

fn encrypted_image(n: u8) -> (String, Vec<u8>) {
    let mut bytes = vec![0x01];
    bytes.extend(unhex(KEY).unwrap());
    bytes.push(n);
    bytes.resize(DEFAULT_MAX_BLOB_BYTES + 37, 7);
    (named(&bytes, ".enc"), bytes)
}

async fn upload(app: &Router, name: &str, bytes: Vec<u8>) -> StatusCode {
    let request = Request::put(format!("/api/blobs/{name}"))
        .body(Body::from(bytes))
        .unwrap();
    app.clone().oneshot(request).await.unwrap().status()
}

async fn write(app: &Router, id: &str, i: usize) -> Duration {
    let body = json!({ "body": format!("tide {i}") }).to_string();
    let request = Request::put(format!("/api/notes/{id}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap();
    let start = Instant::now();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    response.into_body().collect().await.unwrap();
    let time = start.elapsed();
    assert_eq!(status, StatusCode::OK);
    time
}

/// The count is of the writes that ended before their upload did.
async fn writes(app: &Router, id: &str, images: &[(String, Vec<u8>)]) -> (Vec<Duration>, usize) {
    let mut times = Vec::with_capacity(WRITES);
    let mut during = 0;
    for i in 0..WRITES {
        let uploading = (!images.is_empty()).then(|| {
            let (name, bytes) = images[i % images.len()].clone();
            let app = app.clone();
            tokio::spawn(async move { upload(&app, &name, bytes).await })
        });
        tokio::time::sleep(Duration::from_millis(1)).await;
        times.push(write(app, id, i).await);
        if let Some(uploading) = uploading {
            during += usize::from(!uploading.is_finished());
            assert!(uploading.await.unwrap().is_success());
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    (times, during)
}

fn row(what: &str, (mut times, during): (Vec<Duration>, usize)) {
    times.sort();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let at = |part: usize| ms(times[(times.len() * part / 100).min(times.len() - 1)]);
    println!(
        "{what:<28}{:>9.3}{:>9.3}{:>9.3}{during:>9}",
        at(50),
        at(95),
        at(100)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "a measure: run it with --release, --ignored and --nocapture"]
async fn a_note_write_beside_uploads_of_the_largest_image() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
        .bind(OWNER)
        .bind(KEY)
        .execute(&db.writer)
        .await
        .unwrap();
    let app = router(AppState::new(db, Arc::new(InMemory::new())));
    let note = json!({ "title": "Tides", "body": "tide" }).to_string();
    let create = Request::post("/api/notes")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(note))
        .unwrap();
    let created = app.clone().oneshot(create).await.unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let created = created.into_body().collect().await.unwrap().to_bytes();
    let created: Value = serde_json::from_slice(&created).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let plain: Vec<_> = (0..IMAGES).map(plain_image).collect();
    let encrypted: Vec<_> = (0..IMAGES).map(encrypted_image).collect();
    // A build without encrypted images rejects the name.
    let (name, bytes) = encrypted[0].clone();
    let takes_encrypted = upload(&app, &name, bytes).await.is_success();

    writes(&app, &id, &[]).await;
    println!(
        "\na write of a note, ms, {WRITES} writes\n{:<28}{:>9}{:>9}{:>9}{:>9}",
        "", "median", "p95", "longest", "during"
    );
    for round in 1..=3 {
        println!("round {round}");
        row("no upload", writes(&app, &id, &[]).await);
        row("during a plain upload", writes(&app, &id, &plain).await);
        if takes_encrypted {
            row(
                "during an encrypted upload",
                writes(&app, &id, &encrypted).await,
            );
        }
    }
}
