#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::net::SocketAddr;

use ashtwin_core::db::{self, Db};
use ashtwin_server::{AppState, router};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

mod common;
mod keys_site;
mod passkey;
use common::test_media;
use keys_site::key_site;

const OWNER: &str = ashtwin_server::NO_AUTH_OWNER;

async fn get_healthz(db: Db) -> (StatusCode, serde_json::Value) {
    get_healthz_from(AppState::new(db, test_media())).await
}

async fn get_healthz_from(state: AppState) -> (StatusCode, serde_json::Value) {
    let response = router(state)
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap())
}

/// A one-shot stand-in for litestream's metrics listener.
async fn metrics_stub(metrics: &'static str) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0u8; 1024];
        let _ = socket.read(&mut request).await;
        let response = format!("HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\n{metrics}");
        socket.write_all(response.as_bytes()).await.unwrap();
    });
    addr
}

async fn replicated_state(shadow_index: u64, replica_index: u64) -> AppState {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    // The TempDir guard must outlive the request.
    std::mem::forget(guard);
    let metrics = format!(
        "litestream_shadow_wal_index{{db=\"/x/ashtwin.db\"}} {shadow_index}\n\
         litestream_replica_wal_index{{db=\"/x/ashtwin.db\",name=\"gcs\"}} {replica_index}\n"
    );
    let mut state = AppState::new(db, test_media());
    state.litestream_metrics_addr = Some(metrics_stub(metrics.leak()).await);
    state
}

#[tokio::test]
async fn healthz_fails_on_a_stuck_rename_rewrite() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let note = ashtwin_core::notes::create(
        &db,
        ashtwin_core::notes::NewNote {
            owner: OWNER.to_owned(),
            title: "Renamed".into(),
            body: String::new(),
            tags: Vec::new(),
        },
    )
    .await
    .unwrap();

    for (created_ts, status, check) in [
        (ashtwin_core::notes::TIMESTAMP_NOW, StatusCode::OK, "ok"),
        (
            "'2026-01-01T00:00:00.000Z'",
            StatusCode::SERVICE_UNAVAILABLE,
            "rename rewrites pending: 1",
        ),
    ] {
        sqlx::query("DELETE FROM renames")
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query(&format!(
            "INSERT INTO renames (note_id, old_title, new_title, created_ts) \
             VALUES (?1, 'Old', 'Renamed', {created_ts})"
        ))
        .bind(&note.id)
        .execute(&db.writer)
        .await
        .unwrap();

        let (code, health) = get_healthz(db.clone()).await;
        assert_eq!(code, status);
        assert_eq!(health["checks"]["renames_pending"], check);
    }
}

#[tokio::test]
async fn healthz_reports_ok() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();

    let (status, health) = get_healthz(db).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(health["commit"], ashtwin_server::COMMIT);
    assert_eq!(health["checks"]["database"], "ok");
    assert_eq!(health["checks"]["renames_pending"], "ok");
    assert_eq!(health["checks"]["media"], "ok");
}

#[cfg(unix)]
#[tokio::test]
async fn healthz_fails_when_the_media_store_is_unreachable() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();

    // The probe accepts NotFound, so a missing directory doesn't fail it,
    // and root can read a mode 000 directory. A file at that path fails it.
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("store");
    std::fs::create_dir(&root).unwrap();
    let media = object_store::local::LocalFileSystem::new_with_prefix(&root).unwrap();
    std::fs::remove_dir(&root).unwrap();
    std::fs::write(&root, b"").unwrap();

    let state = AppState::new(db, std::sync::Arc::new(media));
    let (status, health) = get_healthz_from(state).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(health["status"], "fail");
    assert_ne!(health["checks"]["media"], "ok");
}

#[tokio::test]
async fn healthz_reports_replication_ok_when_caught_up() {
    let state = replicated_state(5, 5).await;
    let (status, health) = get_healthz_from(state).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["checks"]["replication"], "ok (wal index 5/5)");
}

#[tokio::test]
async fn healthz_fails_when_replication_is_stale() {
    let state = replicated_state(7, 5).await;
    let (status, health) = get_healthz_from(state).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(health["status"], "fail");
    let replication = health["checks"]["replication"].as_str().unwrap();
    assert!(replication.contains("stale"), "{replication}");
}

#[tokio::test]
async fn healthz_fails_when_litestream_is_unresponsive() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();

    // Never accepted from, so the scrape stalls until its timeout. Dropping
    // the listener would free a port that another test's stub could bind.
    let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();

    let mut state = AppState::new(db, test_media());
    state.litestream_metrics_addr = Some(stalled.local_addr().unwrap());
    let (status, health) = get_healthz_from(state).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(health["status"], "fail");
    let replication = health["checks"]["replication"].as_str().unwrap();
    assert!(replication.contains("timed out"), "{replication}");
}

#[tokio::test]
async fn healthz_failure_has_a_body() {
    let (db, _guard) = Db::connect_temp().await;
    db.readers.close().await;

    let (status, health) = get_healthz(db).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(health["status"], "fail");
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
    let database = health["checks"]["database"].as_str().unwrap();
    assert_ne!(database, "ok");
}

const MARKER: &str = r#"{"route":"marker","body":null}"#;

#[tokio::test]
async fn healthz_has_no_key_store_checks_without_a_key_store() {
    let (db, _guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let (_, health) = get_healthz(db).await;
    let checks = health["checks"].as_object().unwrap();
    assert!(!checks.contains_key("key_store") && !checks.contains_key("keys"));
}

#[tokio::test]
async fn healthz_fails_on_key_store_while_the_store_cannot_be_reached() {
    let s = key_site().await;
    let (status, health) = s.healthz().await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["checks"]["key_store"], "ok");
    assert_eq!(health["checks"]["keys"], "ok");

    s.store.down(true);
    let (status, health) = s.healthz().await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_ne!(health["checks"]["key_store"], "ok");
    assert_eq!(health["checks"]["keys"], "ok");
    s.store.down(false);
    assert_eq!(s.healthz().await.0, StatusCode::OK);
}

#[tokio::test]
async fn healthz_fails_on_keys_when_the_store_lacks_an_anchor_or_a_log_object() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let user = ada.user();
    let lost = [
        format!("anchors/{user}/{}", ada.code.id()),
        format!("log/{user}/1"),
    ];
    for path in lost {
        let object = s.store.text(&path).await.unwrap();
        s.store.lose(&path).await;
        assert_eq!(s.healthz().await.0, StatusCode::OK);
        let writes = s.store.counts()[1];
        s.keys.look().await;
        assert_eq!(s.store.counts()[1], writes);
        let (status, health) = s.healthz().await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}");
        assert_eq!(health["checks"]["keys"], "1 people with a key store fault");
        assert_eq!(health["checks"]["key_store"], "ok");

        let started = s.again().await;
        assert_eq!(started.healthz().await.0, StatusCode::OK);
        started.keys.catch_up(user).await.unwrap();
        let (status, _) = started.healthz().await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}");

        s.store.plant(&path, &object).await;
        s.keys.look().await;
        assert_eq!(s.healthz().await.0, StatusCode::OK, "{path}");
    }
}

#[tokio::test]
async fn healthz_fails_on_keys_while_a_log_object_does_not_apply() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let first = s
        .store
        .text(&format!("log/{}/1", ada.user()))
        .await
        .unwrap();
    let broken = [
        "not an object of the log",
        r#"{"body":null}"#,
        first.as_str(),
    ];
    for (at, object) in broken.into_iter().enumerate() {
        let path = format!("log/{}/{}", ada.user(), 2 + 2 * at);
        s.store.plant(&path, object).await;
        let started = s.again().await;
        let (status, _) = started.get(&ada.browser, "/api/keys").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{object}");
        let (status, _) = started.get(&ada.browser, "/api/notes").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        let (status, health) = started.healthz().await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(health["checks"]["keys"], "1 people with a key store fault");
        started.keys.look().await;
        assert_eq!(started.healthz().await.0, StatusCode::SERVICE_UNAVAILABLE);

        s.store.plant(&path, MARKER).await;
        let (status, keys) = started.get(&ada.browser, "/api/keys").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(keys["head"]["version"], 1);
        assert_eq!(started.healthz().await.0, StatusCode::OK);
    }
}
