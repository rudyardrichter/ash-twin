#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

mod auth_site;
mod common;
mod passkey;

use apert::axum::Auth;
use ashtwin_core::keys::encode::{b64u, sha256};
use ashtwin_core::notes::{self, NewNote};
use ashtwin_server::{AppState, router_with_web};
use auth_site::{ORIGIN, Site, site};
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::test_media;
use http_body_util::BodyExt;
use passkey::{Authenticator, cookie, enroll};
use serde_json::{Value, json};
use tower::ServiceExt;

const VERIFIER: &str = "a-code-verifier-has-43-characters-or-more-in-it";
const CALLBACK: &str = "http://127.0.0.1:5000/callback";

async fn send(s: &Site, req: Request<Body>) -> (StatusCode, Value) {
    let response = s.app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

struct Ada {
    id: String,
    cookie: String,
    device: Authenticator,
}

impl Ada {
    async fn enroll(s: &Site) -> Self {
        let mut device = Authenticator::new(9);
        let (_, invite) = s.apert.admin().add_user("ada", "Ada").await.unwrap();
        let (session, user) = enroll(&s.apert, &mut device, &invite).await;
        Self {
            id: user.id.to_string(),
            cookie: cookie(&session),
            device,
        }
    }

    async fn post(&self, s: &Site, step: &str, body: Value) -> Value {
        let req = Request::post(format!("/api/auth/oauth/{step}"))
            .header(header::COOKIE, &self.cookie)
            .header(header::ORIGIN, ORIGIN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let (status, answer) = send(s, req).await;
        assert_eq!(status, StatusCode::OK, "{step}: {answer}");
        answer
    }

    async fn connect(&self, s: &Site) -> String {
        let admin = s.apert.admin();
        let redirects = ["http://127.0.0.1/callback".to_owned()];
        let app = admin.add_client("Reader", &redirects, false, None).await;
        let app = app.unwrap().id;
        let challenge = b64u(&sha256(VERIFIER.as_bytes()));
        let query = format!(
            "?response_type=code&client_id={app}&redirect_uri={CALLBACK}&state=s\
             &code_challenge={challenge}&code_challenge_method=S256&resource={ORIGIN}/mcp"
        );
        let shown = self.post(s, "inspect", json!({ "query": query })).await;
        let begin = json!({ "query": query, "shown": shown["ask"] });
        let begun = self.post(s, "begin", begin).await;
        let finish = json!({
            "challenge_id": begun["challenge_id"],
            "credential": self.device.answer(&begun["options"]),
        });
        let done = self.post(s, "finish", finish).await;
        let url = done["return"]["url"].as_str().unwrap();
        let code = url.split_once("code=").unwrap().1.split('&').next();
        let form = format!(
            "grant_type=authorization_code&client_id={app}&redirect_uri={CALLBACK}\
             &code={}&code_verifier={VERIFIER}",
            code.unwrap()
        );
        let req = Request::post("/oauth/token")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from(form))
            .unwrap();
        let (status, tokens) = send(s, req).await;
        assert_eq!(status, StatusCode::OK, "{tokens}");
        tokens["access_token"].as_str().unwrap().to_owned()
    }
}

fn message(auth: (header::HeaderName, &str), body: &Value) -> Request<Body> {
    Request::post("/mcp")
        .header(auth.0, auth.1)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn rpc(s: &Site, token: &str, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": params });
    let bearer = format!("Bearer {token}");
    let (status, answer) = send(s, message((header::AUTHORIZATION, &bearer), &body)).await;
    assert_eq!((status, &answer["id"]), (StatusCode::OK, &json!(7)));
    answer
}

async fn tool(s: &Site, token: &str, name: &str, arguments: Value) -> (String, bool) {
    let params = json!({ "name": name, "arguments": arguments });
    let answer = rpc(s, token, "tools/call", params).await;
    let result = &answer["result"];
    let text = result["content"][0]["text"].as_str().unwrap().to_owned();
    (text, result["isError"].as_bool().unwrap())
}

async fn list(s: &Site, token: &str, name: &str, arguments: Value) -> Value {
    let (text, refused) = tool(s, token, name, arguments).await;
    assert!(!refused, "{text}");
    serde_json::from_str(&text).unwrap()
}

async fn write(s: &Site, owner: &str, title: &str, private: bool) -> String {
    let new = NewNote {
        owner: owner.to_owned(),
        title: title.to_owned(),
        body: format!("A walrus in {title}\nsecond line"),
        tags: vec!["sea".to_owned()],
    };
    notes::create_as(&s.db, new, private).await.unwrap().id
}

#[tokio::test]
async fn a_connected_app_searches_lists_and_reads() {
    let s = site().await;
    let ada = Ada::enroll(&s).await;
    let token = ada.connect(&s).await;
    let id = write(&s, &ada.id, "Tides", false).await;
    let secret = write(&s, &ada.id, "Secret", true).await;

    let found = list(&s, &token, "search_notes", json!({ "query": "walrus" })).await;
    assert_eq!(found["notes"].as_array().unwrap().len(), 1);
    let note = &found["notes"][0];
    assert_eq!(
        (&note["id"], &note["title"], &note["tags"], &note["url"]),
        (
            &json!(id),
            &json!("Tides"),
            &json!(["sea"]),
            &json!(format!("{ORIGIN}/n/{id}"))
        )
    );
    assert_eq!(note.get("by"), None);

    let (text, refused) = tool(&s, &token, "read_note", json!({ "id": id })).await;
    assert!(!refused);
    assert!(text.contains("title: Tides\n"), "{text}");
    assert!(text.ends_with("A walrus in Tides\nsecond line"), "{text}");

    let (text, refused) = tool(&s, &token, "read_note", json!({ "id": secret })).await;
    assert!(refused);
    assert!(!text.contains("walrus"), "{text}");

    write(&s, &ada.id, "Currents", false).await;
    let first = list(&s, &token, "recent_notes", json!({ "limit": 1 })).await;
    assert_eq!(first["notes"][0]["title"], "Currents");
    let next = json!({ "limit": 5, "before": first["next"] });
    let second = list(&s, &token, "recent_notes", next).await;
    assert_eq!(second["notes"][0]["title"], "Tides");
    assert_eq!(second["notes"].as_array().unwrap().len(), 1);
    assert_eq!(second.get("next"), None);
}

#[tokio::test]
async fn a_note_of_another_person_says_whose_it_is() {
    let s = site().await;
    let ada = Ada::enroll(&s).await;
    let (bob, _) = s.user("bob").await;
    let token = ada.connect(&s).await;
    let bobs = write(&s, &bob.id.to_string(), "Reefs", false).await;

    let (_, refused) = tool(&s, &token, "read_note", json!({ "id": bobs })).await;
    assert!(refused, "Ada hasn't found the note yet");

    let mut txn = s.db.writer.begin().await.unwrap();
    let via = ashtwin_core::access::Via::Follow;
    ashtwin_core::access::grant(&mut txn, &bobs, &ada.id, via, None)
        .await
        .unwrap();
    txn.commit().await.unwrap();
    let found = list(&s, &token, "search_notes", json!({ "query": "walrus" })).await;
    assert_eq!(found["notes"][0]["by"], "bob");
    let (text, _) = tool(&s, &token, "read_note", json!({ "id": bobs })).await;
    assert!(text.contains("\nby: bob\n"), "{text}");

    s.apert.admin().delete("bob").await.unwrap();
    let found = list(&s, &token, "search_notes", json!({ "query": "walrus" })).await;
    assert_eq!(found["notes"][0]["by"], "a deleted account");
}

#[tokio::test]
async fn no_other_site_can_frame_or_cache_the_approval_page() {
    let s = site().await;
    let dist = tempfile::tempdir().unwrap();
    std::fs::write(dist.path().join("index.html"), "the app").unwrap();
    let mut state = AppState::new(s.db.clone(), test_media());
    state.auth = Some(Auth::new(s.apert.clone()));
    let app = router_with_web(state, dist.path()).unwrap();

    let req = Request::get("/authorize?client_id=x").body(Body::empty());
    let page = app.oneshot(req.unwrap()).await.unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    let header = |name| page.headers()[name].to_str().unwrap();
    assert!(header(header::CONTENT_SECURITY_POLICY).contains("frame-ancestors 'none'"));
    assert_eq!(header(header::CACHE_CONTROL), "no-store");
    assert_eq!(header(header::REFERRER_POLICY), "no-referrer");
}

#[tokio::test]
async fn a_session_does_not_open_the_endpoint_and_a_token_opens_nothing_else() {
    let s = site().await;
    let ada = Ada::enroll(&s).await;
    let token = ada.connect(&s).await;
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    let (status, _) = send(&s, message((header::COOKIE, &ada.cookie), &ping)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let req = Request::get("/api/notes")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&s, req).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_client_can_start_and_a_wrong_call_says_what_is_wrong() {
    let s = site().await;
    let ada = Ada::enroll(&s).await;
    let token = ada.connect(&s).await;

    for (asked, answered) in [
        ("2025-06-18", "2025-06-18"),
        ("2025-11-25", "2025-11-25"),
        ("1999-01-01", "2025-11-25"),
    ] {
        let params = json!({ "protocolVersion": asked });
        let started = rpc(&s, &token, "initialize", params).await;
        assert_eq!(started["result"]["protocolVersion"], answered);
    }
    let started = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let bearer = format!("Bearer {token}");
    let (status, _) = send(&s, message((header::AUTHORIZATION, &bearer), &started)).await;
    assert_eq!(status, StatusCode::ACCEPTED);

    let unknown = rpc(&s, &token, "server/discover", json!({})).await;
    assert_eq!(unknown["error"]["code"], -32601);
    let unknown = rpc(&s, &token, "tools/call", json!({ "name": "delete_note" })).await;
    assert_eq!(unknown["error"]["code"], -32602);

    for (name, arguments, says) in [
        ("search_notes", json!({}), "query"),
        (
            "search_notes",
            json!({ "query": "\"walrus" }),
            "double quote",
        ),
        ("recent_notes", json!({ "before": "yesterday" }), "UTC date"),
        (
            "recent_notes",
            json!({ "before": "2026-05-01T09:00:00-07:00" }),
            "UTC date",
        ),
        (
            "recent_notes",
            json!({ "before": "2026-05-01 09:00:00.000Z" }),
            "UTC date",
        ),
    ] {
        let (text, refused) = tool(&s, &token, name, arguments).await;
        assert!(refused && text.contains(says), "{name}: {text}");
    }

    let listed = rpc(&s, &token, "tools/list", json!({})).await;
    for tool in listed["result"]["tools"].as_array().unwrap() {
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{tool}");
    }
}
