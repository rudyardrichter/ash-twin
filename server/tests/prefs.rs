#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use ashtwin_core::db::{self, Db};
use ashtwin_server::{AppState, router};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

mod auth_site;
mod common;
mod passkey;
use auth_site::{ORIGIN, Site, site};

async fn send(
    app: &Router,
    cookie: Option<&str>,
    method: Method,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header(header::ORIGIN, ORIGIN)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(cookie) = cookie {
        req = req.header(header::COOKIE, cookie);
    }
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let res = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn with_users(handles: &[&str]) -> (Site, Vec<String>) {
    let site = site().await;
    let mut cookies = Vec::new();
    for handle in handles {
        cookies.push(site.user(handle).await.1);
    }
    (site, cookies)
}

async fn titles(app: &Router, cookie: Option<&str>) -> Vec<String> {
    let (status, list) = send(app, cookie, Method::GET, "/api/notes", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    list["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["title"].as_str().unwrap().to_owned())
        .collect()
}

/// The exact text, which the user worded.
const WELCOME: &str = "[[Ash Twin]] works a little differently from a normal notes or wiki app. You may create notes freely, link them to each other, and search your notes. To begin, you can only read your own notes. As you connect pages with links (using brackets `[[...]]`), you may end up creating a connection to another person's page, if it already exists! That link gives you access to view and edit their page. The goal of Ash Twin is to facilitate a shared experience of discovery as everyone adds and connects their notes together.\n\
\n\
To familiarize yourself with the app, try out these actions.\n\
\n\
- [ ] Click inside the note and type something. It saves by itself.\n\
- [ ] Press \u{2318}K (Ctrl+K on Windows and Linux), type a title, and press enter to create.\n\
- [ ] Back on this note, type `[[` and type the title of the new note to link to it.\n\
- [ ] Click that link, and the note opens in a pane to the right.\n\
- [ ] Press \u{2318}K (Ctrl+K on Windows and Linux) and type part of a title to find a note again.\n\
- [ ] Press ? on desktop to see available keyboard shortcuts.\n\
\n\
If you find bugs or there's any features you'd like to request, add them to [[Ash Twin feedback]]!\n";

#[tokio::test]
async fn onboard_writes_the_hue_and_one_welcome_note() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());

    let (status, prefs) = send(&site.app, ada, Method::GET, "/api/me/prefs", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs, json!({ "hue": null, "toured": false, "pins": [] }));

    let (status, prefs) = send(
        &site.app,
        ada,
        Method::POST,
        "/api/me/onboard",
        json!({ "hue": 25 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs["hue"], 25);
    assert_eq!(prefs["toured"], false);
    let welcome = prefs["welcome"].as_str().unwrap();
    let (status, note) = send(
        &site.app,
        ada,
        Method::GET,
        &format!("/api/notes/{welcome}"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["title"], "Welcome, @ada!");
    assert_eq!(note["body"], WELCOME);

    let (status, prefs) = send(
        &site.app,
        ada,
        Method::POST,
        "/api/me/onboard",
        json!({ "hue": 140 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs["hue"], 25);
    assert_eq!(prefs["welcome"], Value::Null);
    assert_eq!(titles(&site.app, ada).await, ["Welcome, @ada!"]);
}

#[tokio::test]
async fn each_user_gets_their_own_welcome_note() {
    let (site, cookies) = with_users(&["ada", "bob"]).await;
    let [ada, bob] = [Some(cookies[0].as_str()), Some(cookies[1].as_str())];
    for cookie in [ada, bob] {
        let (status, _) = send(
            &site.app,
            cookie,
            Method::POST,
            "/api/me/onboard",
            json!({ "hue": 0 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    assert_eq!(titles(&site.app, ada).await, ["Welcome, @ada!"]);
    assert_eq!(titles(&site.app, bob).await, ["Welcome, @bob!"]);
}

#[tokio::test]
async fn a_welcome_title_another_user_holds_gets_a_suffix() {
    let (site, cookies) = with_users(&["ada", "bob"]).await;
    let [ada, bob] = [Some(cookies[0].as_str()), Some(cookies[1].as_str())];
    let (status, _) = send(
        &site.app,
        bob,
        Method::POST,
        "/api/notes",
        json!({ "title": "welcome, @ADA!", "body": "", "tags": [] }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, prefs) = send(
        &site.app,
        ada,
        Method::POST,
        "/api/me/onboard",
        json!({ "hue": 300 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(prefs["welcome"].is_string());
    assert_eq!(titles(&site.app, ada).await, ["Welcome, @ada! \u{b7} 2"]);
}

#[tokio::test]
async fn racing_onboards_write_one_note_and_one_hue() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());
    let onboard = |hue: u16| {
        send(
            &site.app,
            ada,
            Method::POST,
            "/api/me/onboard",
            json!({ "hue": hue }),
        )
    };
    let ((_, a), (_, b)) = tokio::join!(onboard(25), onboard(140));
    assert_eq!(a["hue"], b["hue"]);
    assert_eq!(
        [&a["welcome"], &b["welcome"]]
            .iter()
            .filter(|w| w.is_string())
            .count(),
        1
    );
    assert_eq!(titles(&site.app, ada).await, ["Welcome, @ada!"]);
}

#[tokio::test]
async fn hues_out_of_range_or_in_the_machinery_band_are_refused() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());
    for hue in [210, 230, 250, 360] {
        let (status, _) = send(
            &site.app,
            ada,
            Method::POST,
            "/api/me/onboard",
            json!({ "hue": hue }),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "hue {hue}");
    }
    for hue in [209, 251, 359] {
        let (status, _) = send(
            &site.app,
            ada,
            Method::PUT,
            "/api/me/prefs",
            json!({ "hue": hue }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "hue {hue}");
    }
}

#[tokio::test]
async fn toured_needs_a_row_and_never_unsets() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());
    let (status, _) = send(
        &site.app,
        ada,
        Method::PUT,
        "/api/me/prefs",
        json!({ "toured": true }),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    send(
        &site.app,
        ada,
        Method::POST,
        "/api/me/onboard",
        json!({ "hue": 45 }),
    )
    .await;
    let (status, prefs) = send(
        &site.app,
        ada,
        Method::PUT,
        "/api/me/prefs",
        json!({ "toured": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs, json!({ "hue": 45, "toured": true, "pins": [] }));

    let (_, prefs) = send(
        &site.app,
        ada,
        Method::PUT,
        "/api/me/prefs",
        json!({ "hue": 65 }),
    )
    .await;
    assert_eq!(prefs, json!({ "hue": 65, "toured": true, "pins": [] }));
}

#[tokio::test]
async fn a_color_set_without_onboarding_skips_the_tour() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());
    let (status, prefs) = send(
        &site.app,
        ada,
        Method::PUT,
        "/api/me/prefs",
        json!({ "hue": 140 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs, json!({ "hue": 140, "toured": true, "pins": [] }));
    assert!(titles(&site.app, ada).await.is_empty());
}

#[tokio::test]
async fn prefs_need_a_signed_in_user() {
    let (site, _) = with_users(&[]).await;
    let (status, _) = send(&site.app, None, Method::GET, "/api/me/prefs", Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn without_auth_onboard_writes_no_welcome_note() {
    let (db, _dir) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let app = router(AppState::new(db, common::test_media()));

    let (status, prefs) = send(
        &app,
        None,
        Method::POST,
        "/api/me/onboard",
        json!({ "hue": 170 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs["hue"], 170);
    assert!(titles(&app, None).await.is_empty());
}

#[tokio::test]
async fn pins_need_no_onboarding_and_leave_the_rest_alone() {
    let (site, cookies) = with_users(&["ada", "bob"]).await;
    let (ada, bob) = (Some(cookies[0].as_str()), Some(cookies[1].as_str()));
    let put = |cookie, body| send(&site.app, cookie, Method::PUT, "/api/me/prefs", body);

    let (status, prefs) = put(ada, json!({ "pins": ["tag:moss", "lichen"] })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        prefs,
        json!({ "hue": null, "toured": false, "pins": ["tag:moss", "lichen"] })
    );

    put(ada, json!({ "hue": 45 })).await;
    let (_, prefs) = put(ada, json!({ "pins": ["lichen"] })).await;
    assert_eq!(
        prefs,
        json!({ "hue": 45, "toured": true, "pins": ["lichen"] })
    );

    let (_, prefs) = send(&site.app, bob, Method::GET, "/api/me/prefs", Value::Null).await;
    assert_eq!(prefs["pins"], json!([]));

    let (status, prefs) = put(bob, json!({ "pins": ["moss\u{a0}"] })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(prefs["pins"], json!(["moss\u{a0}"]));
}

#[tokio::test]
async fn pins_are_refused_blank_padded_repeated_or_too_many() {
    let (site, cookies) = with_users(&["ada"]).await;
    let ada = Some(cookies[0].as_str());
    let many: Vec<String> = (0..25).map(|i| format!("q{i}")).collect();
    for pins in [
        json!([""]),
        json!(["  "]),
        json!([" moss"]),
        json!(["moss", "moss"]),
        json!(many),
        json!(["x".repeat(201)]),
    ] {
        let (status, _) = send(
            &site.app,
            ada,
            Method::PUT,
            "/api/me/prefs",
            json!({ "pins": pins }),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "pins {pins}");
    }
}

#[tokio::test]
async fn without_auth_pins_are_kept_for_the_one_owner() {
    let (db, _dir) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let app = router(AppState::new(db, common::test_media()));
    let (status, _) = send(
        &app,
        None,
        Method::PUT,
        "/api/me/prefs",
        json!({ "pins": ["tag:moss"] }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, prefs) = send(&app, None, Method::GET, "/api/me/prefs", Value::Null).await;
    assert_eq!(prefs["pins"], json!(["tag:moss"]));
}
