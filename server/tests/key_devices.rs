#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use axum::http::{Method, StatusCode};
use serde_json::{Value, json};

mod common;
mod keys_site;
mod passkey;
use keys_site::{DAY, Keyring, key_site};

const OK: StatusCode = StatusCode::OK;
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const ASKS: &str = "/api/keys/asks";

fn ask() -> Value {
    json!({
        "x25519": "x25519 of the new device",
        "ecdsa": "ecdsa of the new device",
        "label": "Chrome on Android",
        "sid": "sid of the new device",
        "message": "message of the new device",
        "passkey": null,
    })
}

#[tokio::test]
async fn a_removal_that_one_server_process_applies_ends_a_session_that_another_process_bound() {
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let new = old.again().await;
    let (d2, browser2) = old.second_device(&mut ada, 20).await;
    assert!(old.signed_in(&browser2).await);
    assert_eq!(old.read(&browser2).await["device"], d2.id());

    let body = ada
        .remove_body(&new, &ada.browser, &ada.device, &[d2.id()], &[], false)
        .await;
    assert_eq!(new.post(&ada.browser, "/api/keys/list", &body).await, OK);
    let devices = new.read(&ada.browser).await["devices"].clone();
    let devices = devices.as_array().unwrap();
    assert!(devices.iter().all(|d| d["recipient"] != d2.id()));

    let _ = new.get(&browser2, "/api/keys").await;
    assert!(!new.signed_in(&browser2).await);
}

#[tokio::test]
async fn a_device_that_another_server_process_added_keeps_its_bound_session() {
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let new = old.again().await;
    let d2 = Keyring::device(20);
    let body = ada
        .add_device_body(&old, &ada.browser, &ada.device, &d2)
        .await;
    assert_eq!(old.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);

    let browser2 = new.sign_in(&ada.passkey).await;
    new.bind(&browser2, &d2).await;
    assert!(new.signed_in(&browser2).await);

    let (status, keys) = new.get(&browser2, "/api/keys").await;
    assert_eq!(status, OK, "{keys}");
}

#[tokio::test]
async fn a_session_that_is_not_bound_to_a_device_of_the_list_cannot_answer_an_ask() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let asking = s.sign_in(&ada.passkey).await;
    let thief = s.sign_in(&ada.passkey).await;

    let (status, made) = s.send(&asking, Method::POST, ASKS, &ask()).await;
    assert_eq!(status, OK, "{made}");
    let id = made["id"].as_str().unwrap().to_owned();
    let (status, listed) = s.get(&thief, ASKS).await;
    assert_eq!(status, OK, "{listed}");
    assert_eq!(listed["asks"][0]["id"], id.as_str());
    assert_eq!(s.read(&ada.browser).await["device"], ada.device.id());
    assert!(s.read(&thief).await["device"].is_null());

    let path = format!("{ASKS}/{id}/answer");
    let status = s.put(&thief, &path, &json!({ "bytes": "a guess" })).await;
    assert_eq!(status, FORBIDDEN);
}

#[tokio::test]
async fn a_device_that_was_never_used_does_not_make_the_device_used_last_unused() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    s.advance(1);
    let d2 = Keyring::device(20);
    let body = ada
        .add_device_body(&s, &ada.browser, &ada.device, &d2)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    let devices = s.read(&ada.browser).await["devices"].clone();
    let devices = devices.as_array().unwrap();
    let never = devices.iter().find(|d| d["recipient"] == d2.id());
    assert!(never.unwrap()["seen"].is_null());

    s.advance(91 * DAY);
    let (status, keys) = s.get(&ada.browser, "/api/keys").await;
    assert_eq!(status, OK, "{keys}");
}
