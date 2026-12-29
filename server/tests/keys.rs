#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::time::Duration;

use ashtwin_core::keys::encode::{AddKind, Record, Why, b64u, label, sha256};
use axum::http::{Method, StatusCode};
use serde_json::{Value, json};

mod auth_site;
mod common;
mod keys_site;
mod passkey;
use keys_site::{
    Authenticator, Browser, DAY, Fault, KeySite, Keyring, Person, gate, hash_of, key_id, key_site,
    link_bytes, passkey_entry, signed_record, wrap_bytes,
};

const OK: StatusCode = StatusCode::OK;
const UNAUTHORIZED: StatusCode = StatusCode::UNAUTHORIZED;
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const INVALID: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

type Edit = Box<dyn Fn(&mut Record)>;

async fn log_routes(site: &KeySite, user: &str) -> Vec<String> {
    let mut routes = Vec::new();
    for number in 1.. {
        let Some(object) = site.store.logged(user, number).await else {
            break;
        };
        routes.push(object["route"].as_str().unwrap().to_owned());
    }
    routes
}

async fn head(site: &KeySite, who: &Browser) -> (i64, i64) {
    let keys = site.read(who).await;
    let number = |name: &str| keys["head"][name].as_i64().unwrap_or(0);
    (number("version"), number("n"))
}

async fn put_add(
    site: &KeySite,
    who: &Browser,
    by: &Keyring,
    kind: AddKind,
    (key, to): (&str, &str),
    bytes: &str,
) -> (StatusCode, Value) {
    let user = &who.user;
    let body = by.add(user, kind, key, to, bytes, &site.nonce(who).await);
    let route = if kind == AddKind::Wrap {
        "wraps"
    } else {
        "links"
    };
    let path = format!("/api/keys/{route}/{key}/{to}");
    site.send(who, Method::PUT, &path, &body).await
}

async fn next_key(site: &KeySite, person: &mut Person, why: Why) {
    let body = person
        .key_body(site, &person.browser, &person.device, why)
        .await;
    assert_eq!(
        site.post(&person.browser, "/api/keys/user", &body).await,
        OK
    );
    person.took(&body);
}

fn other_bytes(seed: &str, length: usize) -> String {
    b64u(&keys_site::fill(seed, length))
}

#[tokio::test]
async fn each_request_that_got_a_200_has_its_object_in_the_log_at_the_next_number() {
    let s = key_site().await;
    let mut ada = s.person("ada", 10).await;
    let user = ada.user().to_owned();
    for ring in [&ada.opener, &ada.code] {
        assert_eq!(s.put_anchor(&ada.browser, ring).await, OK);
    }
    assert_eq!(s.number(&user).await, 0);
    assert!(s.store.paths("log").await.is_empty());

    let first = ada.first_body(&s).await;
    assert_eq!(s.post(&ada.browser, "/api/keys", &first).await, OK);
    ada.took(&first);
    let logged = s.store.logged(&user, 1).await.unwrap();
    assert_eq!(logged, json!({ "route": "first", "body": first }));
    assert_eq!(s.number(&user).await, 1);

    let key = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/user", &key).await, OK);
    ada.took(&key);
    let logged = s.store.logged(&user, 2).await.unwrap();
    assert_eq!(logged, json!({ "route": "user", "body": key }));

    let new = Keyring::device(50);
    let list = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &list).await, OK);
    ada.took(&list);
    let logged = s.store.logged(&user, 3).await.unwrap();
    assert_eq!(logged, json!({ "route": "list", "body": list }));

    let place = (key_id(2), ada.code.id().to_owned());
    let bytes = other_bytes("another wrap", 80);
    let (status, _) = put_add(
        &s,
        &ada.browser,
        &ada.device,
        AddKind::Wrap,
        (&place.0, &place.1),
        &bytes,
    )
    .await;
    assert_eq!(status, OK);
    let link = other_bytes("another link", 48);
    let (status, _) = put_add(
        &s,
        &ada.browser,
        &ada.device,
        AddKind::Link,
        (&key_id(2), &key_id(1)),
        &link,
    )
    .await;
    assert_eq!(status, OK);
    assert_eq!(
        log_routes(&s, &user).await,
        ["first", "user", "list", "wrap", "link"]
    );
    assert_eq!(s.number(&user).await, 5);
    assert_eq!(head(&s, &ada.browser).await, (2, 2));
}

#[tokio::test]
async fn the_object_is_written_before_the_database() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let (gate, held) = gate();
    s.store.next_put("log/", Fault::LandAndWait(gate));
    let seen = async {
        held.arrived.await.unwrap();
        let logged = s.store.logged(ada.user(), 2).await.unwrap();
        let number = s.number(ada.user()).await;
        held.go.send(()).unwrap();
        (logged, number)
    };
    let request = s.post(&ada.browser, "/api/keys/user", &body);
    let (status, (logged, number)) = tokio::join!(request, seen);
    assert_eq!(status, OK);
    assert_eq!(logged["route"], "user");
    assert_eq!(number, 1);
    assert_eq!(s.number(ada.user()).await, 2);
    ada.took(&body);
}

#[tokio::test]
async fn a_request_that_is_dropped_after_its_write_is_applied_at_the_next_one() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let (gate, held) = gate();
    s.store.next_put("log/", Fault::LandAndWait(gate));
    tokio::select! {
        _ = s.post(&ada.browser, "/api/keys/user", &body) => panic!("the write waits"),
        arrived = held.arrived => arrived.unwrap(),
    }
    assert_eq!(s.number(ada.user()).await, 1);
    assert_eq!(head(&s, &ada.browser).await, (1, 2));
    ada.took(&body);
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "user", "marker"]
    );
}

#[tokio::test]
async fn a_person_who_has_a_list_cannot_send_version_1_again() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let again = ada.first_body(&s).await;
    assert_eq!(s.post(&ada.browser, "/api/keys", &again).await, CONFLICT);
    assert_eq!(log_routes(&s, ada.user()).await, ["first"]);
}

#[tokio::test]
async fn a_version_that_is_not_valid_is_422_and_one_that_is_not_the_next_is_409() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let new = Keyring::device(50);

    let mut unapproved = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    unapproved["approval"] = Value::Null;
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &unapproved).await,
        INVALID
    );

    let mut misapproved = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    misapproved["approval"] = json!({ "assertion": ada.passkey.approve(&["another version"]) });
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &misapproved).await,
        INVALID
    );

    let mut missigned = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    let version = missigned["version"].as_str().unwrap().to_owned();
    missigned["sig"] = json!(new.sign(label::LIST, version.as_bytes()));
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &missigned).await,
        INVALID
    );

    // More anchors than a list can have recipients.
    let mut crowded = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    crowded["anchors"] = (0..65).map(|_| ada.code.anchor_ref()).collect();
    let reads = s.store.counts();
    let status = s.post(&ada.browser, "/api/keys/list", &crowded).await;
    assert_eq!(status, INVALID);
    assert_eq!(s.store.counts(), reads);

    let second = s.second_device(&mut ada, 51).await.0;
    let mut bare = ada
        .remove_body(&s, &ada.browser, &ada.device, &[second.id()], &[], false)
        .await;
    bare["record"] = Value::Null;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &bare).await, INVALID);

    let first = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    let late = ada
        .add_device_body(&s, &ada.browser, &second, &Keyring::device(52))
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &first).await, OK);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &late).await,
        CONFLICT
    );
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "list", "list"]);
}

#[tokio::test]
async fn a_record_that_is_not_the_next_is_409_and_one_that_no_device_signed_is_403() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let first = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let late = ada
        .key_body(&s, &ada.browser, &ada.device, Why::Cannot)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/user", &first).await, OK);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &late).await,
        CONFLICT
    );
    ada.took(&first);

    for stranger in [&ada.code, &Keyring::device(50)] {
        let body = ada.key_body(&s, &ada.browser, stranger, Why::Age).await;
        assert_eq!(
            s.post(&ada.browser, "/api/keys/user", &body).await,
            FORBIDDEN
        );
    }
    let mut forged = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let record = forged["bytes"].as_str().unwrap().to_owned();
    forged["sig"] = json!(ada.code.sign(label::RECORD, record.as_bytes()));
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &forged).await,
        FORBIDDEN
    );
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "user"]);
}

#[tokio::test]
async fn the_server_refuses_a_record_that_leaves_a_recipient_out_or_repeats_a_key() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    next_key(&s, &mut ada, Why::Age).await;
    let list = ada.chain.versions.last().unwrap().clone();
    let first = Record::parse(ada.chain.records[0].as_bytes()).unwrap();
    let edits: [(&str, Edit); 4] = [
        (
            "a recipient with no wrap",
            Box::new(|r| drop(r.wraps.pop())),
        ),
        (
            "the key id of an earlier record",
            Box::new({
                let id = first.key_id.clone();
                move |r| r.key_id.clone_from(&id)
            }),
        ),
        (
            "the check of an earlier record",
            Box::new({
                let check = first.check.clone();
                move |r| r.check.clone_from(&check)
            }),
        ),
        (
            "a removal with no version",
            Box::new(|r| r.why = Why::Removal),
        ),
    ];
    for (why, edit) in edits {
        let keys = s.read(&ada.browser).await;
        let nonce = keys["nonces"][0].as_str().unwrap();
        let time = keys["time"].as_i64().unwrap();
        let record = ada
            .chain
            .record_with(nonce, time, Why::Age, &ada.device, &list, edit);
        let body = signed_record(&record, &ada.device);
        assert_eq!(
            s.post(&ada.browser, "/api/keys/user", &body).await,
            INVALID,
            "{why}"
        );
    }
    assert_eq!(head(&s, &ada.browser).await, (1, 2));
}

#[tokio::test]
async fn a_removal_record_that_names_the_version_before_is_422() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let second = s.second_device(&mut ada, 50).await.0;
    let mut body = ada
        .remove_body(&s, &ada.browser, &ada.device, &[second.id()], &[], false)
        .await;
    let good = body.clone();
    let record = Record::parse(body["record"]["bytes"].as_str().unwrap().as_bytes()).unwrap();
    let before = ada.chain.versions.last().unwrap().clone();
    let old = ada.chain.record(
        &record.nonce,
        record.time,
        Why::Removal,
        &ada.device,
        &before,
    );
    body["record"] = signed_record(&old, &ada.device);
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, INVALID);
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &good).await, OK);
    assert_eq!(head(&s, &ada.browser).await, (3, 2));
}

#[tokio::test]
async fn a_version_that_the_code_or_a_passkeys_recipient_signed_and_approved_is_taken() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    for (seed, anchor) in [(50, "code"), (51, "passkey")] {
        let ring = if anchor == "code" {
            &ada.code
        } else {
            &ada.opener
        };
        let new = Keyring::device(seed);
        let nonce = s.nonce(&ada.browser).await;
        let version = ada
            .chain
            .version(&nonce, ring, |v| v.recipients.push(new.recipient.clone()));
        let key = ada.chain.newest_key();
        let body = json!({
            "sig": ring.sign(label::LIST, version.as_bytes()),
            "approval": { "by": ring.id(), "sig": ring.sign(label::APPROVE, &sha256(version.as_bytes())) },
            "proof": null,
            "anchors": [],
            "wraps": [{ "key": key, "to": new.id(), "bytes": wrap_bytes(&key, new.id()) }],
            "record": null,
            "version": version,
        });
        let mut by_device = body.clone();
        by_device["approval"] = json!({ "by": ada.device.id(), "sig": ada.device.sign(label::APPROVE, &sha256(version.as_bytes())) });
        assert_eq!(
            s.post(&ada.browser, "/api/keys/list", &by_device).await,
            INVALID,
            "{anchor}"
        );
        let mut of_another = body.clone();
        of_another["approval"]["sig"] =
            json!(ring.sign(label::APPROVE, &sha256(b"another version")));
        assert_eq!(
            s.post(&ada.browser, "/api/keys/list", &of_another).await,
            INVALID,
            "{anchor}"
        );

        assert_eq!(
            s.post(&ada.browser, "/api/keys/list", &body).await,
            OK,
            "{anchor}"
        );
        ada.took(&body);
    }
    assert_eq!(head(&s, &ada.browser).await, (3, 1));
}

async fn ask_body(
    s: &KeySite,
    ada: &Person,
    added: &Authenticator,
    opener: &Keyring,
    device: &Keyring,
) -> Value {
    let keys = s.read(&ada.browser).await;
    let nonce = keys["nonces"][0].as_str().unwrap();
    let entry = passkey_entry(&keys["passkeys"], &added.credential());
    let version = ada.chain.version(nonce, &ada.device, |v| {
        v.passkeys.push(entry);
        v.recipients.push(device.recipient.clone());
        v.recipients.push(opener.recipient.clone());
    });
    let key = ada.chain.newest_key();
    let wrap = |to: &str| json!({ "key": key, "to": to, "bytes": wrap_bytes(&key, to) });
    json!({
        "sig": ada.device.sign(label::LIST, version.as_bytes()),
        "approval": { "assertion": ada.passkey.approve(&[&version]) },
        "proof": null,
        "anchors": [],
        "wraps": [wrap(device.id()), wrap(opener.id())],
        "record": null,
        "version": version,
    })
}

#[tokio::test]
async fn a_version_adds_a_passkey_with_no_proof_and_a_proof_that_fails_is_422() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, _) = s.another_passkey("ada", 60).await;
    let opener = Keyring::passkey(61, &second.credential());
    let body = ask_body(&s, &ada, &second, &opener, &Keyring::device(62)).await;
    let version = body["version"].as_str().unwrap().to_owned();

    let mut forged = body.clone();
    forged["proof"] = ada.passkey.approve(&[&version]);
    forged["proof"]["id"] = json!(second.credential());
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &forged).await,
        INVALID
    );
    let mut by_listed = body.clone();
    by_listed["proof"] = ada.passkey.approve(&[&version]);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &by_listed).await,
        INVALID
    );
    let mut self_approved = body.clone();
    self_approved["approval"] = json!({ "assertion": second.approve(&[&version]) });
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &self_approved).await,
        INVALID
    );

    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    let keys = s.get(&ada.browser, "/api/keys?after=1").await.1;
    assert_eq!(keys["versions"][0]["proof"], Value::Null);

    let (third, _) = s.another_passkey("ada", 63).await;
    let keys = s.read(&ada.browser).await;
    let entry = passkey_entry(&keys["passkeys"], &third.credential());
    let nonce = keys["nonces"][0].as_str().unwrap();
    let version = ada
        .chain
        .version(nonce, &ada.device, |v| v.passkeys.push(entry));
    let proof = third.approve(&[&version]);
    let body = json!({
        "sig": ada.device.sign(label::LIST, version.as_bytes()),
        "approval": { "assertion": ada.passkey.approve(&[&version]) },
        "proof": proof,
        "anchors": [],
        "wraps": [],
        "record": null,
        "version": version,
    });
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    let keys = s.get(&ada.browser, "/api/keys?after=2").await.1;
    assert_eq!(keys["versions"][0]["proof"], proof);
    assert_eq!(keys["versions"][0]["approval"], body["approval"]);
}

#[tokio::test]
async fn version_1_is_approved_with_a_challenge_of_two_hashes() {
    let s = key_site().await;
    let mut ada = s.person("ada", 10).await;
    assert_eq!(s.put_anchor(&ada.browser, &ada.code).await, OK);
    let keys = s.read(&ada.browser).await;
    let nonce = keys["nonces"][0].as_str().unwrap();
    let passkey = passkey_entry(&keys["passkeys"], &ada.passkey.credential());
    let candidate = |recipients: &[&Keyring]| {
        ada.chain.version(nonce, &ada.device, |v| {
            v.passkeys = vec![passkey.clone()];
            v.recipients = recipients
                .iter()
                .map(|ring| ring.recipient.clone())
                .collect();
        })
    };
    let with = candidate(&[&ada.device, &ada.opener, &ada.code]);
    let without = candidate(&[&ada.device, &ada.code]);
    let time = keys["time"].as_i64().unwrap();
    let record = ada
        .chain
        .record(nonce, time, Why::First, &ada.device, &without);
    let body = json!({
        "sig": ada.device.sign(label::LIST, without.as_bytes()),
        "approval": { "assertion": ada.passkey.approve(&[&with, &without]) },
        "anchors": [ada.code.anchor_ref()],
        "record": signed_record(&record, &ada.device),
        "version": without,
    });
    assert_eq!(s.post(&ada.browser, "/api/keys", &body).await, OK);
    ada.took(&body);
    assert_eq!(head(&s, &ada.browser).await, (1, 1));
}

#[tokio::test]
async fn a_wrap_or_a_link_that_no_device_of_the_list_signed_is_403() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    next_key(&s, &mut ada, Why::Age).await;
    let wrap = (key_id(2), ada.code.id().to_owned());
    let link = (key_id(2), key_id(1));
    for stranger in [&ada.code, &Keyring::device(50)] {
        let bytes = other_bytes("a wrap", 80);
        let (status, _) = put_add(
            &s,
            &ada.browser,
            stranger,
            AddKind::Wrap,
            (&wrap.0, &wrap.1),
            &bytes,
        )
        .await;
        assert_eq!(status, FORBIDDEN);
        let bytes = other_bytes("a link", 48);
        let (status, _) = put_add(
            &s,
            &ada.browser,
            stranger,
            AddKind::Link,
            (&link.0, &link.1),
            &bytes,
        )
        .await;
        assert_eq!(status, FORBIDDEN);
    }
    let body = ada.device.add(
        ada.user(),
        AddKind::Wrap,
        &wrap.0,
        &wrap.1,
        &other_bytes("a wrap", 80),
        &s.nonce(&ada.browser).await,
    );
    let path = format!("/api/keys/wraps/{}/{}", key_id(1), wrap.1);
    assert_eq!(s.put(&ada.browser, &path, &body).await, INVALID);
    let bytes = other_bytes("a link", 48);
    let (status, _) = put_add(
        &s,
        &ada.browser,
        &ada.device,
        AddKind::Link,
        (&key_id(1), &key_id(2)),
        &bytes,
    )
    .await;
    assert_eq!(status, INVALID);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "user"]);
}

#[tokio::test]
async fn the_server_keeps_four_wraps_or_links_from_one_device_for_one_place() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    next_key(&s, &mut ada, Why::Age).await;
    let places = [
        (AddKind::Wrap, key_id(2), ada.code.id().to_owned(), 80),
        (AddKind::Link, key_id(2), key_id(1), 48),
    ];
    for (kind, key, to, length) in &places {
        for i in 0..4 {
            let bytes = other_bytes(&format!("add {i}"), *length);
            let (status, _) =
                put_add(&s, &ada.browser, &ada.device, *kind, (key, to), &bytes).await;
            assert_eq!(status, OK);
        }
        let fifth = other_bytes("add 4", *length);
        let (status, body) = put_add(&s, &ada.browser, &ada.device, *kind, (key, to), &fifth).await;
        assert_eq!(status, CONFLICT);
        assert_eq!(body["full"], true);
        assert!(body["error"].is_string());
        let first = other_bytes("add 0", *length);
        let (status, _) = put_add(&s, &ada.browser, &ada.device, *kind, (key, to), &first).await;
        assert_eq!(status, OK);
        let in_record = if *kind == AddKind::Wrap {
            wrap_bytes(key, to)
        } else {
            link_bytes(key, to)
        };
        let (status, _) =
            put_add(&s, &ada.browser, &ada.device, *kind, (key, to), &in_record).await;
        assert_eq!(status, OK);
    }
    assert_eq!(s.number(ada.user()).await, 2 + 8);

    let keys = s.read(&ada.browser).await;
    let newest = keys["newest"].as_array().unwrap();
    assert_eq!(newest.len(), 3 + 4);
    let of_code = newest.iter().filter(|w| w["to"] == ada.code.id());
    let mut hashes: Vec<&str> = of_code.map(|w| w["sha256"].as_str().unwrap()).collect();
    let mut expected = vec![hash_wrap(&wrap_bytes(&key_id(2), ada.code.id()))];
    expected.extend((0..4).map(|i| hash_wrap(&other_bytes(&format!("add {i}"), 80))));
    hashes.sort_unstable();
    expected.sort();
    assert_eq!(hashes, expected);
    assert_eq!(keys["links"].as_array().unwrap().len(), 1 + 4);
}

fn hash_wrap(bytes: &str) -> String {
    b64u(&sha256(&ashtwin_core::keys::encode::unb64u(bytes).unwrap()))
}

#[tokio::test]
async fn the_same_wrap_twice_is_200_with_one_object_in_the_log() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let (key, to) = (key_id(1), ada.code.id().to_owned());
    let body = ada.device.add(
        ada.user(),
        AddKind::Wrap,
        &key,
        &to,
        &other_bytes("a wrap", 80),
        &s.nonce(&ada.browser).await,
    );
    let path = format!("/api/keys/wraps/{key}/{to}");
    assert_eq!(s.put(&ada.browser, &path, &body).await, OK);
    // The second copy has a nonce that the server took, and it doesn't require one.
    assert_eq!(s.put(&ada.browser, &path, &body).await, OK);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "wrap"]);
}

#[tokio::test]
async fn a_nonce_is_taken_once_only_from_its_session_and_not_after_five_minutes() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let bind = |nonce: &str| ada.device.word(label::SESSION, &ada.browser.session, nonce);

    let nonce = s.nonce(&ada.browser).await;
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &bind(&nonce))
            .await,
        OK
    );
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &bind(&nonce))
            .await,
        INVALID
    );

    let other = s.sign_in(&ada.passkey).await;
    let nonce = s.nonce(&ada.browser).await;
    let word = ada.device.word(label::SESSION, &other.session, &nonce);
    assert_eq!(s.post(&other, "/api/keys/session", &word).await, INVALID);

    let nonce = s.nonce(&ada.browser).await;
    s.advance(5 * 60);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &bind(&nonce))
            .await,
        OK
    );
    let nonce = s.nonce(&ada.browser).await;
    s.advance(5 * 60 + 1);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &bind(&nonce))
            .await,
        INVALID
    );
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &bind("no nonce"))
            .await,
        INVALID
    );

    // The signature is checked before the nonce.
    let stranger = Keyring::device(50).word(label::SESSION, &ada.browser.session, &nonce);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &stranger).await,
        FORBIDDEN
    );
    let relabeled = ada.device.word(
        label::SIGNOUT,
        &ada.browser.session,
        &s.nonce(&ada.browser).await,
    );
    assert_eq!(
        s.post(&ada.browser, "/api/keys/session", &relabeled).await,
        FORBIDDEN
    );
}

async fn writes(s: &KeySite, ada: &Person, new: &Keyring) -> Vec<(Method, String, Value)> {
    let (key, to) = (key_id(1), ada.code.id().to_owned());
    let nonce = s.nonce(&ada.browser).await;
    let wrap = ada.device.add(
        ada.user(),
        AddKind::Wrap,
        &key,
        &to,
        &other_bytes("a wrap", 80),
        &nonce,
    );
    vec![
        (
            Method::POST,
            "/api/keys/user".into(),
            ada.key_body(s, &ada.browser, &ada.device, Why::Age).await,
        ),
        (
            Method::POST,
            "/api/keys/list".into(),
            ada.add_device_body(s, &ada.browser, &ada.device, new).await,
        ),
        (Method::PUT, format!("/api/keys/wraps/{key}/{to}"), wrap),
    ]
}

#[tokio::test]
async fn every_route_that_writes_answers_503_while_the_store_cannot_be_reached() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let user = ada.user().to_owned();
    for route in 0..3 {
        // Each request is made against what the server has by then.
        let (method, path, body) = writes(&s, &ada, &Keyring::device(50)).await.remove(route);
        s.store.down(true);
        let (status, _) = s.send(&ada.browser, method.clone(), &path, &body).await;
        assert_eq!(status, UNAVAILABLE, "{path}");
        assert_eq!(s.get(&ada.browser, "/api/keys").await.0, UNAVAILABLE);
        s.store.down(false);
        // A request that got a 503 is taken when it's sent again with the same nonce.
        let (status, _) = s.send(&ada.browser, method, &path, &body).await;
        assert_eq!(status, OK, "{path}");
        ada.took(&body);
    }
    let routes = log_routes(&s, &user).await;
    assert_eq!(
        routes,
        [
            "first", "marker", "user", "marker", "list", "marker", "wrap"
        ]
    );
    assert_eq!(s.number(&user).await, 7);

    let bob = s.person("bob", 20).await;
    s.store.down(true);
    assert_eq!(s.put_anchor(&bob.browser, &bob.code).await, UNAVAILABLE);
    s.store.down(false);
    for ring in [&bob.opener, &bob.code] {
        assert_eq!(s.put_anchor(&bob.browser, ring).await, OK);
    }
    let first = bob.first_body(&s).await;
    s.store.down(true);
    assert_eq!(s.post(&bob.browser, "/api/keys", &first).await, UNAVAILABLE);
    s.store.down(false);
    assert_eq!(s.post(&bob.browser, "/api/keys", &first).await, OK);
}

#[tokio::test]
async fn with_no_key_store_every_route_answers_404() {
    let site = auth_site::site().await;
    let (_, invite) = site.apert.admin().add_user("ada", "ada").await.unwrap();
    let mut passkey = Authenticator::new(1);
    let ada = keys_site::enrolled(&site.app, &site.apert, &mut passkey, &invite).await;
    let routes = [
        (Method::GET, "/api/keys"),
        (Method::POST, "/api/keys"),
        (Method::POST, "/api/keys/list"),
        (Method::POST, "/api/keys/user"),
        (Method::POST, "/api/keys/session"),
        (Method::POST, "/api/keys/signout"),
        (
            Method::PUT,
            "/api/keys/anchors/00112233445566778899aabbccddeeff",
        ),
        (
            Method::PUT,
            "/api/keys/wraps/0011223344556677/00112233445566778899aabbccddeeff",
        ),
        (
            Method::PUT,
            "/api/keys/links/0011223344556677/8899aabbccddeeff",
        ),
        (Method::POST, "/api/keys/asks"),
    ];
    for (method, path) in routes {
        let body = json!({ "not": "a body of this route" });
        let (status, answer) = keys_site::send(&site.app, &ada, method.clone(), path, &body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(answer, json!({ "error": "encryption is not offered" }));
    }
    for table in [
        "key_people",
        "key_versions",
        "key_records",
        "key_sessions",
        "key_devices",
    ] {
        let rows: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
            .fetch_one(&site.db.readers)
            .await
            .unwrap();
        assert_eq!(rows, 0, "{table}");
    }
}

#[tokio::test]
async fn a_read_for_a_person_with_no_list_and_a_read_at_the_newest() {
    let s = key_site().await;
    let ada = s.person("ada", 10).await;
    let keys = s.read(&ada.browser).await;
    assert_eq!(keys["head"], Value::Null);
    assert_eq!(keys["device"], Value::Null);
    assert_eq!(keys["time"], s.time());
    for list in [
        "versions", "records", "anchors", "wraps", "newest", "links", "removals", "devices",
    ] {
        assert_eq!(keys[list], json!([]), "{list}");
    }
    assert_eq!(keys["passkeys"][0]["id"], ada.passkey.credential());
    assert_eq!(keys["passkeys"][0]["alg"], -7);
    let mut nonces: Vec<&str> = keys["nonces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n.as_str().unwrap())
        .collect();
    assert_eq!(nonces.len(), 8);
    nonces.sort_unstable();
    nonces.dedup();
    assert_eq!(nonces.len(), 8);
    assert!(s.store.paths("").await.is_empty());

    let mut ada = s.encrypted("ada2", 20).await;
    next_key(&s, &mut ada, Why::Age).await;
    let all = s.read(&ada.browser).await;
    assert_eq!(all["versions"].as_array().unwrap().len(), 1);
    assert_eq!(all["records"].as_array().unwrap().len(), 2);
    let version = all["versions"][0]["bytes"].as_str().unwrap();
    assert_eq!(version, b64u(ada.chain.versions[0].as_bytes()));
    assert_eq!(all["head"]["version_hash"], hash_of(&ada.chain.versions[0]));
    assert_eq!(all["head"]["record_hash"], hash_of(&ada.chain.records[1]));
    let at_newest = s
        .get(&ada.browser, "/api/keys?after=1&keys_after=2")
        .await
        .1;
    assert_eq!(at_newest["versions"], json!([]));
    assert_eq!(at_newest["records"], json!([]));
    assert_eq!(at_newest["head"], all["head"]);
    let after_one = s.get(&ada.browser, "/api/keys?keys_after=1").await.1;
    assert_eq!(after_one["records"][0]["n"], 2);
    assert_eq!(after_one["versions"].as_array().unwrap().len(), 1);
    let devices = json!([{ "recipient": ada.device.id(), "seen": s.time(), "sessions": [ada.browser.session] }]);
    assert_eq!(all["devices"], devices);
    assert_eq!(all["wraps"].as_array().unwrap().len(), 2 * 3);
}

#[tokio::test]
async fn after_a_write_that_failed_the_next_request_catches_up() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    s.store.next_put("log/", Fault::Fail);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        UNAVAILABLE
    );
    assert_eq!(log_routes(&s, ada.user()).await, ["first"]);

    assert_eq!(s.post(&ada.browser, "/api/keys/user", &body).await, OK);
    ada.took(&body);
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "marker", "user"]
    );
    assert_eq!(s.number(ada.user()).await, 3);
    assert_eq!(head(&s, &ada.browser).await, (1, 2));
}

#[tokio::test]
async fn after_a_write_that_timed_out_and_arrived_the_database_has_what_the_log_has() {
    for fault in [Fault::LandAndFail, Fault::LandAndHang] {
        let s = keys_site::key_site_waiting(Duration::from_millis(100)).await;
        let ada = s.encrypted("ada", 10).await;
        let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
        s.store.next_put("log/", fault);
        assert_eq!(
            s.post(&ada.browser, "/api/keys/user", &body).await,
            UNAVAILABLE
        );
        assert_eq!(s.number(ada.user()).await, 1);

        assert_eq!(head(&s, &ada.browser).await, (1, 2));
        assert_eq!(
            log_routes(&s, ada.user()).await,
            ["first", "user", "marker"]
        );
        assert_eq!(s.number(ada.user()).await, 3);
        assert_eq!(
            s.post(&ada.browser, "/api/keys/user", &body).await,
            CONFLICT
        );
    }
}

#[tokio::test]
async fn a_write_that_arrives_late_is_applied_or_finds_the_marker_in_its_place() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    s.store.next_put("log/", Fault::Hold);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        UNAVAILABLE
    );
    assert_eq!(s.store.land().await, [true]);
    assert_eq!(head(&s, &ada.browser).await, (1, 2));
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "user", "marker"]
    );

    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    s.store.next_put("log/", Fault::Hold);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        UNAVAILABLE
    );
    assert_eq!(head(&s, &ada.browser).await, (1, 1));
    assert_eq!(s.store.land().await, [false]);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "marker"]);
    assert_eq!(s.post(&ada.browser, "/api/keys/user", &body).await, OK);
    ada.took(&body);
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "marker", "user"]
    );
    assert_eq!(head(&s, &ada.browser).await, (1, 2));
}

#[tokio::test]
async fn after_a_crash_with_a_write_on_its_way_the_next_start_catches_up() {
    for lands_first in [true, false] {
        let s = key_site().await;
        let ada = s.encrypted("ada", 10).await;
        let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
        s.store.next_put("log/", Fault::Hold);
        assert_eq!(
            s.post(&ada.browser, "/api/keys/user", &body).await,
            UNAVAILABLE
        );

        let started = s.again().await;
        if lands_first {
            assert_eq!(started.store.land().await, [true]);
        }
        let shown = head(&started, &ada.browser).await;
        assert_eq!(shown, (1, if lands_first { 2 } else { 1 }));
        if !lands_first {
            assert_eq!(started.store.land().await, [false]);
        }
        let routes = log_routes(&started, ada.user()).await;
        let expected: &[&str] = if lands_first {
            &["first", "user", "marker"]
        } else {
            &["first", "marker"]
        };
        assert_eq!(routes, expected);
        assert_eq!(
            started.number(ada.user()).await,
            i64::try_from(routes.len()).unwrap()
        );
        assert_eq!(head(&started, &ada.browser).await, shown);
    }
}

#[tokio::test]
async fn after_a_transaction_that_failed_the_next_request_applies_the_object() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    s.keys.fail_next_transaction();
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        UNAVAILABLE
    );
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "user"]);
    assert_eq!(s.number(ada.user()).await, 1);

    assert_eq!(head(&s, &ada.browser).await, (1, 2));
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "user", "marker"]
    );
    assert_eq!(s.number(ada.user()).await, 3);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        CONFLICT
    );
}

#[tokio::test]
async fn after_an_answer_that_was_lost_the_same_request_is_409_and_the_log_has_it_once() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let new = Keyring::device(50);
    let body = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    let _lost = s.post(&ada.browser, "/api/keys/list", &body).await;
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &body).await,
        CONFLICT
    );
    let keys = s.read(&ada.browser).await;
    assert_eq!(
        keys["head"]["version_hash"],
        hash_of(body["version"].as_str().unwrap())
    );
    ada.took(&body);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "list"]);
    assert_eq!(s.number(ada.user()).await, 2);
}

#[tokio::test]
async fn the_look_counts_no_fault_for_a_person_with_no_row_whose_account_is_gone() {
    let s = key_site().await;
    let ada = s.person("ada", 10).await;
    let path = format!("log/{}/1", ada.user());
    s.store.plant(&path, "not an object").await;
    let started = s.again().await;
    assert_eq!(started.get(&ada.browser, "/api/keys").await.0, UNAVAILABLE);
    assert_eq!(started.keys.faults(), 1);
    started.keys.look().await;
    assert_eq!(started.keys.faults(), 1);

    s.apert.admin().delete("ada").await.unwrap();
    started.keys.look().await;
    assert_eq!(started.keys.faults(), 0);
    assert!(started.store.has(&path).await);
}

#[tokio::test]
async fn a_write_whose_path_exists_answers_409_after_a_catch_up() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let path = format!("log/{}/2", ada.user());
    s.store
        .plant(&path, r#"{"route":"marker","body":null}"#)
        .await;
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        CONFLICT
    );
    assert_eq!(s.number(ada.user()).await, 3);
    assert_eq!(
        log_routes(&s, ada.user()).await,
        ["first", "marker", "marker"]
    );
    assert_eq!(head(&s, &ada.browser).await, (1, 1));
    assert_eq!(s.post(&ada.browser, "/api/keys/user", &body).await, OK);
    ada.took(&body);
    assert_eq!(s.number(ada.user()).await, 4);
}

#[tokio::test]
async fn of_two_requests_at_once_one_is_taken() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, other) = s.second_device(&mut ada, 50).await;
    let mine = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    let theirs = ada.key_body(&s, &other, &second, Why::Cannot).await;
    let (first, second) = tokio::join!(
        s.post(&ada.browser, "/api/keys/user", &mine),
        s.post(&other, "/api/keys/user", &theirs)
    );
    let mut both = [first.as_u16(), second.as_u16()];
    both.sort_unstable();
    assert_eq!(both, [200, 409]);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "list", "user"]);
    assert_eq!(head(&s, &ada.browser).await, (2, 2));
}

#[tokio::test]
async fn a_second_process_applies_the_object_before_the_transaction_of_the_first() {
    let first = key_site().await;
    let ada = first.encrypted("ada", 10).await;
    let second = first.again().await;
    let body = ada
        .key_body(&first, &ada.browser, &ada.device, Why::Age)
        .await;
    let (gate, held) = gate();
    first.store.next_put("log/", Fault::LandAndWait(gate));
    let other = async {
        held.arrived.await.unwrap();
        let shown = head(&second, &ada.browser).await;
        held.go.send(()).unwrap();
        shown
    };
    let request = first.post(&ada.browser, "/api/keys/user", &body);
    let (status, shown) = tokio::join!(request, other);
    assert_eq!(shown, (1, 2));
    assert_eq!(status, CONFLICT);
    let routes = log_routes(&first, ada.user()).await;
    assert_eq!(routes, ["first", "user", "marker", "marker"]);
    assert_eq!(first.number(ada.user()).await, 4);
    assert_eq!(head(&first, &ada.browser).await, (1, 2));
}

#[tokio::test]
async fn a_second_process_takes_a_request_between_the_check_and_the_write_of_the_first() {
    let first = key_site().await;
    let mut ada = first.encrypted("ada", 10).await;
    let (device, browser) = first.second_device(&mut ada, 50).await;
    let second = first.again().await;
    assert_eq!(head(&second, &browser).await, (2, 1));
    let mine = ada
        .key_body(&first, &ada.browser, &ada.device, Why::Age)
        .await;
    let theirs = ada.key_body(&second, &browser, &device, Why::Cannot).await;
    let (gate, held) = gate();
    first.store.next_put("log/", Fault::Wait(gate));
    let other = async {
        held.arrived.await.unwrap();
        let status = second.post(&browser, "/api/keys/user", &theirs).await;
        held.go.send(()).unwrap();
        status
    };
    let request = first.post(&ada.browser, "/api/keys/user", &mine);
    let (status, taken) = tokio::join!(request, other);
    assert_eq!(taken, OK);
    assert_eq!(status, CONFLICT);
    let user = ada.user();
    let record = first.store.logged(user, 4).await.unwrap();
    assert_eq!(record, json!({ "route": "user", "body": theirs }));
    let routes = log_routes(&first, user).await;
    assert_eq!(routes, ["first", "list", "marker", "user", "marker"]);
    assert_eq!(head(&first, &ada.browser).await, (2, 2));
}

fn shown(keys: &Value) -> Value {
    let mut parts = json!({});
    for name in [
        "head", "versions", "records", "wraps", "newest", "links", "anchors",
    ] {
        let mut list = keys[name].clone();
        if let Some(items) = list.as_array_mut() {
            items.sort_by_key(Value::to_string);
        }
        parts[name] = list;
    }
    parts
}

#[tokio::test]
async fn a_restore_of_the_database_loses_no_version_record_wrap_or_link() {
    let s = key_site().await;
    let copy_before_version_1 = s.copy_database().await;
    let mut ada = s.encrypted("ada", 10).await;
    let copy_at_version_1 = s.copy_database().await;
    let (_, _) = s.second_device(&mut ada, 50).await;
    next_key(&s, &mut ada, Why::Age).await;
    let (key, to) = (key_id(2), ada.code.id().to_owned());
    let bytes = other_bytes("another wrap", 80);
    assert_eq!(
        put_add(
            &s,
            &ada.browser,
            &ada.device,
            AddKind::Wrap,
            (&key, &to),
            &bytes
        )
        .await
        .0,
        OK
    );
    let link = other_bytes("another link", 48);
    assert_eq!(
        put_add(
            &s,
            &ada.browser,
            &ada.device,
            AddKind::Link,
            (&key, &key_id(1)),
            &link
        )
        .await
        .0,
        OK
    );
    let before = shown(&s.read(&ada.browser).await);
    assert_eq!(before["versions"].as_array().unwrap().len(), 2);
    assert_eq!(before["links"].as_array().unwrap().len(), 2);

    for copy in [&copy_at_version_1, &copy_before_version_1] {
        let restored = s.restored(copy).await;
        // `wraps` isn't compared, since only the copy at version 1 has the first device's
        // session bound.
        let after = shown(&restored.read(&ada.browser).await);
        assert_eq!(after["head"], before["head"]);
        assert_eq!(after["versions"], before["versions"]);
        assert_eq!(after["records"], before["records"]);
        assert_eq!(after["links"], before["links"]);
        assert_eq!(after["newest"], before["newest"]);
        assert_eq!(after["anchors"], before["anchors"]);
        let routes = log_routes(&restored, ada.user()).await;
        assert_eq!(
            restored.number(ada.user()).await,
            i64::try_from(routes.len()).unwrap()
        );
        assert_eq!(routes.last().unwrap(), "marker");
    }
}

#[tokio::test]
async fn a_person_with_no_list_and_no_log_costs_no_read_of_the_store() {
    let s = key_site().await;
    let _ada = s.encrypted("ada", 10).await;
    let bob = s.person("bob", 20).await;
    let started = s.again().await;
    assert_eq!(started.keys.start().await.unwrap().len(), 1);
    let counts = started.store.counts();
    assert_eq!(started.get(&bob.browser, "/api/notes").await.0, OK);
    started.keys.catch_up(bob.user()).await.unwrap();
    assert_eq!(started.store.counts(), counts);
    started.read(&bob.browser).await;
    assert_eq!(started.store.counts(), counts);
}

#[tokio::test]
async fn a_bound_session_waits_for_its_persons_log_and_a_session_that_is_not_bound_does_not() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let unbound = s.sign_in(&ada.passkey).await;
    let body = ada.key_body(&s, &ada.browser, &ada.device, Why::Age).await;
    s.store.next_put("log/", Fault::Fail);
    assert_eq!(
        s.post(&ada.browser, "/api/keys/user", &body).await,
        UNAVAILABLE
    );

    s.store.down(true);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, UNAVAILABLE);
    assert_eq!(s.get(&unbound, "/api/notes").await.0, OK);
    assert_eq!(s.get(&unbound, "/api/keys").await.0, UNAVAILABLE);
    s.store.down(false);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "marker"]);
}

#[tokio::test]
async fn a_bind_answers_200_while_the_store_cannot_be_reached() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let other = s.sign_in(&ada.passkey).await;
    let word = ada
        .device
        .word(label::SESSION, &other.session, &s.nonce(&other).await);
    s.store.down(true);
    assert_eq!(s.post(&other, "/api/keys/session", &word).await, OK);
    assert_eq!(s.get(&other, "/api/notes").await.0, OK);
    s.store.down(false);
    assert_eq!(s.read(&other).await["device"], ada.device.id());
}

#[tokio::test]
async fn the_newest_key_id_is_read_in_a_transaction_before_and_after_a_record() {
    let s = key_site().await;
    let mut ada = s.person("ada", 10).await;
    let newest = |s: &KeySite, user: String| {
        let db = s.db.clone();
        async move {
            let mut tx = db.writer.begin().await.unwrap();
            ashtwin_core::keys::newest_key_id(&mut tx, &user)
                .await
                .unwrap()
        }
    };
    assert_eq!(newest(&s, ada.user().to_owned()).await, None);
    for ring in [&ada.opener, &ada.code] {
        assert_eq!(s.put_anchor(&ada.browser, ring).await, OK);
    }
    assert_eq!(newest(&s, ada.user().to_owned()).await, None);
    let first = ada.first_body(&s).await;
    assert_eq!(s.post(&ada.browser, "/api/keys", &first).await, OK);
    ada.took(&first);
    assert_eq!(newest(&s, ada.user().to_owned()).await, Some(key_id(1)));
    next_key(&s, &mut ada, Why::Age).await;
    assert_eq!(newest(&s, ada.user().to_owned()).await, Some(key_id(2)));
    let (key, to) = (key_id(2), ada.code.id().to_owned());
    let bytes = other_bytes("another wrap", 80);
    assert_eq!(
        put_add(
            &s,
            &ada.browser,
            &ada.device,
            AddKind::Wrap,
            (&key, &to),
            &bytes
        )
        .await
        .0,
        OK
    );
    assert_eq!(newest(&s, ada.user().to_owned()).await, Some(key_id(2)));
    assert_eq!(newest(&s, "nobody".to_owned()).await, None);
}

#[tokio::test]
async fn a_catch_up_applies_a_version_whose_approving_passkey_the_account_no_longer_has() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (_second, other) = s.another_passkey("ada", 60).await;
    let copy = s.copy_database().await;
    let new = Keyring::device(50);
    let body = ada
        .add_device_body(&s, &ada.browser, &ada.device, &new)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);

    let user: apert::UserId = ada.user().parse().unwrap();
    let credential = apert::CredentialID::from(ada.passkey.id.clone());
    s.apert
        .passkeys()
        .delete(user, &credential, None)
        .await
        .unwrap();
    let restored = s.restored(&copy).await;
    assert_eq!(head(&restored, &other).await, (2, 1));
    let again = ada
        .add_device_body(&restored, &other, &ada.device, &Keyring::device(51))
        .await;
    assert_eq!(
        restored.post(&other, "/api/keys/list", &again).await,
        INVALID
    );
}

#[tokio::test]
async fn a_first_write_that_fails_for_a_person_with_no_log_is_caught_up_at_the_next_read() {
    let s = key_site().await;
    let mut ada = s.person("ada", 10).await;
    for ring in [&ada.opener, &ada.code] {
        assert_eq!(s.put_anchor(&ada.browser, ring).await, OK);
    }
    let first = ada.first_body(&s).await;
    s.store.next_put("log/", Fault::LandAndFail);
    assert_eq!(s.post(&ada.browser, "/api/keys", &first).await, UNAVAILABLE);
    assert_eq!(s.number(ada.user()).await, 0);
    assert_eq!(head(&s, &ada.browser).await, (1, 1));
    ada.took(&first);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "marker"]);
    assert_eq!(s.number(ada.user()).await, 2);
}

#[tokio::test]
async fn an_anchor_is_stored_only_with_a_signature_by_its_recipients_key() {
    let s = key_site().await;
    let ada = s.person("ada", 10).await;
    let path = format!("/api/keys/anchors/{}", ada.code.id());
    let bytes = ada.code.anchor();

    let mut forged = ada.code.anchor_body(&bytes, &s.nonce(&ada.browser).await);
    forged["sig"] = ada
        .device
        .anchor_body(&bytes, forged["nonce"].as_str().unwrap())["sig"]
        .clone();
    assert_eq!(s.put(&ada.browser, &path, &forged).await, FORBIDDEN);
    let other = ada.device.anchor_body(&bytes, &s.nonce(&ada.browser).await);
    assert_eq!(s.put(&ada.browser, &path, &other).await, INVALID);
    let mut with_output = ada.code.anchor_body(&bytes, &s.nonce(&ada.browser).await);
    with_output["output"] = json!("0011223344556677");
    assert_eq!(s.put(&ada.browser, &path, &with_output).await, FORBIDDEN);
    assert!(s.store.paths("anchors").await.is_empty());

    let body = ada.code.anchor_body(&bytes, &s.nonce(&ada.browser).await);
    assert_eq!(s.put(&ada.browser, &path, &body).await, OK);
    let stored = format!("anchors/{}/new/{}", ada.user(), ada.code.id());
    assert_eq!(s.store.paths("anchors").await, [stored]);
    // The same bytes again are taken, also with the nonce that the server took.
    assert_eq!(s.put(&ada.browser, &path, &body).await, OK);
    let different = ada
        .code
        .anchor_body(b"other bytes", &s.nonce(&ada.browser).await);
    assert_eq!(s.put(&ada.browser, &path, &different).await, CONFLICT);
    let opener = format!("/api/keys/anchors/{}", ada.opener.id());
    let stale = ada.opener.anchor_body(&ada.opener.anchor(), "no nonce");
    assert_eq!(s.put(&ada.browser, &opener, &stale).await, INVALID);
}

#[tokio::test]
async fn a_version_copies_its_anchors_to_their_own_paths_before_the_log_has_it() {
    let s = key_site().await;
    let mut ada = s.person("ada", 10).await;
    let user = ada.user().to_owned();
    let first = ada.first_body(&s).await;
    assert_eq!(s.post(&ada.browser, "/api/keys", &first).await, CONFLICT);
    for ring in [&ada.opener, &ada.code] {
        assert_eq!(s.put_anchor(&ada.browser, ring).await, OK);
    }
    let own = [&ada.code, &ada.opener].map(|ring| format!("anchors/{user}/{}", ring.id()));
    let waiting = [&ada.code, &ada.opener].map(|ring| format!("anchors/{user}/new/{}", ring.id()));
    let mut sorted = waiting.to_vec();
    sorted.sort();
    assert_eq!(s.store.paths("anchors").await, sorted);

    let (gate, held) = gate();
    s.store.next_put("log/", Fault::Wait(gate));
    let seen = async {
        held.arrived.await.unwrap();
        let paths = s.store.paths("anchors").await;
        let logged = s.store.logged(&user, 1).await;
        held.go.send(()).unwrap();
        (paths, logged)
    };
    let first = ada.first_body(&s).await;
    let request = s.post(&ada.browser, "/api/keys", &first);
    let (status, (paths, logged)) = tokio::join!(request, seen);
    assert_eq!(status, OK);
    ada.took(&first);
    assert_eq!(logged, None);
    for path in own.iter().chain(&waiting) {
        assert!(paths.contains(path), "{path}");
    }
    let mut sorted = own.to_vec();
    sorted.sort();
    assert_eq!(s.store.paths("anchors").await, sorted);
    let anchors = s.read(&ada.browser).await["anchors"].clone();
    assert_eq!(anchors.as_array().unwrap().len(), 2);
    let code = anchors
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["recipient"] == ada.code.id())
        .unwrap();
    assert_eq!(code["bytes"], b64u(&ada.code.anchor()));
    assert_eq!(code["output"], Value::Null);
}

async fn replace_code(s: &KeySite, ada: &mut Person, old: &Keyring, new: &Keyring) {
    assert_eq!(s.put_anchor(&ada.browser, new).await, OK);
    let keys = s.read(&ada.browser).await;
    let nonce = keys["nonces"][0].as_str().unwrap();
    let old = old.id().to_owned();
    let version = ada.chain.version(nonce, &ada.device, |v| {
        v.recipients.retain(|x| x.id != old);
        v.recipients.push(new.recipient.clone());
    });
    let time = keys["time"].as_i64().unwrap();
    let record = ada
        .chain
        .record(nonce, time, Why::Removal, &ada.device, &version);
    let body = json!({
        "sig": ada.device.sign(label::LIST, version.as_bytes()),
        "approval": { "assertion": ada.passkey.approve(&[&version]) },
        "proof": null,
        "anchors": [new.anchor_ref()],
        "wraps": [],
        "record": signed_record(&record, &ada.device),
        "version": version,
    });
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
}

#[tokio::test]
async fn a_removal_deletes_the_recipients_anchor_and_a_catch_up_and_the_look_delete_it_again() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let user = ada.user().to_owned();
    let old = Keyring::code(12);
    assert_eq!(old.id(), ada.code.id());
    let old_path = format!("anchors/{user}/{}", old.id());

    s.store.fail_deletes(true);
    replace_code(&s, &mut ada, &old, &Keyring::code(70)).await;
    assert!(s.store.has(&old_path).await);
    s.store.fail_deletes(false);
    let writes = s.store.counts()[1];
    let before = s.store.paths("").await;
    s.keys.look().await;
    assert_eq!(s.store.counts()[1], writes);
    let after: Vec<String> = before
        .into_iter()
        .filter(|path| *path != old_path)
        .collect();
    assert_eq!(s.store.paths("").await, after);
    assert!(after.contains(&format!("anchors/{user}/{}", Keyring::code(70).id())));
    let copy = format!("anchors/{user}/new/{}", Keyring::code(70).id());
    assert!(after.contains(&copy));

    assert_eq!(s.put_anchor(&ada.browser, &old).await, OK);
    let stored_again = format!("anchors/{user}/new/{}", old.id());
    assert!(s.store.has(&stored_again).await);
    let anchors = s.read(&ada.browser).await["anchors"].clone();
    assert!(
        anchors
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["recipient"] != old.id())
    );
    s.keys.look().await;
    assert!(!s.store.has(&stored_again).await);

    assert_eq!(s.put_anchor(&ada.browser, &old).await, OK);
    s.store
        .plant(&old_path, "an anchor whose delete arrived late")
        .await;
    let started = s.again().await;
    assert_eq!(head(&started, &ada.browser).await, (2, 2));
    assert!(!started.store.has(&stored_again).await);
    assert!(!started.store.has(&old_path).await);
    assert!(!started.store.has(&copy).await);

    replace_code(&s, &mut ada, &Keyring::code(70), &Keyring::code(71)).await;
    assert!(
        !s.store
            .has(&format!("anchors/{user}/{}", Keyring::code(70).id()))
            .await
    );
    assert_eq!(s.store.paths("anchors").await.len(), 2);
}

#[tokio::test]
async fn with_eight_anchors_that_wait_the_next_one_deletes_the_oldest() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let user = ada.user().to_owned();
    let waiting = |seed: u8| format!("anchors/{user}/new/{}", Keyring::code(seed).id());
    for seed in 100..108 {
        assert_eq!(s.put_anchor(&ada.browser, &Keyring::code(seed)).await, OK);
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert_eq!(s.store.paths(&format!("anchors/{user}/new")).await.len(), 8);
    assert_eq!(s.put_anchor(&ada.browser, &Keyring::code(108)).await, OK);
    let paths = s.store.paths(&format!("anchors/{user}/new")).await;
    assert_eq!(paths.len(), 8);
    assert!(!paths.contains(&waiting(100)));
    assert!(paths.contains(&waiting(101)) && paths.contains(&waiting(108)));
    assert_eq!(s.store.paths(&format!("anchors/{user}")).await.len(), 8 + 2);
    assert_eq!(
        s.read(&ada.browser).await["anchors"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn the_anchor_object_of_the_log_has_no_anchor_bytes() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, _) = s.another_passkey("ada", 60).await;
    let opener = Keyring::passkey(61, &second.credential());
    let body = ask_body(&s, &ada, &second, &opener, &Keyring::device(62)).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    let anchors = s.read(&ada.browser).await["anchors"].clone();
    assert!(
        anchors
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["recipient"] != opener.id())
    );

    assert_eq!(s.put_anchor(&ada.browser, &opener).await, OK);
    let logged = s.store.logged(ada.user(), 3).await.unwrap();
    assert_eq!(
        logged,
        json!({ "route": "anchor", "body": opener.anchor_ref() })
    );
    assert!(!logged.to_string().contains(&b64u(&opener.anchor())));
    assert!(
        s.store
            .has(&format!("anchors/{}/{}", ada.user(), opener.id()))
            .await
    );
    let anchors = s.read(&ada.browser).await["anchors"].clone();
    let given = anchors
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["recipient"] == opener.id())
        .unwrap();
    assert_eq!(given["bytes"], b64u(&opener.anchor()));
    assert_eq!(given["output"], opener.anchor_ref()["output"]);
    assert_eq!(s.put_anchor(&ada.browser, &opener).await, OK);
    assert_eq!(s.number(ada.user()).await, 3);
}

/// No request waits for the write that records a use. The sleep lets a write that shouldn't
/// happen update the row before this reads it.
async fn seen(s: &KeySite, user: &str, device: &Keyring) -> Option<i64> {
    tokio::time::sleep(Duration::from_millis(30)).await;
    sqlx::query_scalar("SELECT seen FROM key_devices WHERE user_id = ?1 AND recipient = ?2")
        .bind(user)
        .bind(device.id())
        .fetch_one(&s.db.readers)
        .await
        .unwrap()
}

async fn seen_becomes(s: &KeySite, user: &str, device: &Keyring, want: i64) -> Option<i64> {
    for _ in 0..160 {
        if seen(s, user, device).await == Some(want) {
            break;
        }
    }
    seen(s, user, device).await
}

#[tokio::test]
async fn a_device_that_is_seen_twice_in_ten_minutes_costs_one_write() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let bound_at = s.time();
    assert_eq!(seen(&s, ada.user(), &ada.device).await, Some(bound_at));
    s.advance(60);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(seen(&s, ada.user(), &ada.device).await, Some(bound_at));
    s.advance(10 * 60);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    let recorded = bound_at + 11 * 60;
    assert_eq!(
        seen_becomes(&s, ada.user(), &ada.device, recorded).await,
        Some(recorded)
    );
    s.advance(60);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(
        seen(&s, ada.user(), &ada.device).await,
        Some(bound_at + 11 * 60)
    );
    let started = s.again().await;
    assert_eq!(started.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(
        seen(&s, ada.user(), &ada.device).await,
        Some(bound_at + 11 * 60)
    );
}

#[tokio::test]
async fn a_version_that_removes_a_device_ends_each_session_that_is_bound_to_it() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (_, second_browser) = s.second_device(&mut ada, 50).await;
    let (third, third_browser) = s.second_device(&mut ada, 51).await;
    assert_eq!(head(&s, &ada.browser).await, (3, 1));
    let unbound = s.sign_in(&ada.passkey).await;

    let body = ada
        .remove_body(&s, &ada.browser, &ada.device, &[third.id()], &[], false)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    assert_eq!(s.get(&third_browser, "/api/notes").await.0, UNAUTHORIZED);
    assert!(!s.signed_in(&third_browser).await);
    for other in [&ada.browser, &second_browser, &unbound] {
        assert_eq!(s.get(other, "/api/notes").await.0, OK);
    }
    let keys = s.read(&ada.browser).await;
    assert_eq!(keys["devices"].as_array().unwrap().len(), 2);
    assert_eq!(keys["head"]["n"], 2);
}

async fn remove_through_apert(
    s: &KeySite,
    who: &Browser,
    confirms: &Authenticator,
    credential: &str,
) -> (StatusCode, Value) {
    let (status, begun) = s
        .send(who, Method::POST, "/api/auth/confirm", &Value::Null)
        .await;
    assert_eq!(status, OK, "{begun}");
    let body = json!({
        "challenge_id": begun["challenge_id"],
        "credential": confirms.answer(&begun["options"]),
    });
    let path = format!("/api/auth/passkeys/{credential}/remove");
    s.send(who, Method::POST, &path, &body).await
}

#[tokio::test]
async fn a_passkey_of_the_list_is_removed_only_by_a_version_while_a_device_is_set_up() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, _) = s.another_passkey("ada", 60).await;
    let listed = ada.passkey.credential();

    let (status, answer) = remove_through_apert(&s, &ada.browser, &second, &listed).await;
    assert_eq!(status, CONFLICT);
    assert_eq!(answer["error"], "refused");
    let (third, _) = s.another_passkey("ada", 63).await;
    let (status, _) = remove_through_apert(&s, &ada.browser, &second, &third.credential()).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let unbound = s.sign_in(&second).await;
    s.advance(91 * DAY);
    let (status, _) = remove_through_apert(&s, &unbound, &second, &listed).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!s.signed_in(&ada.browser).await);
    ada.browser = s.sign_in(&second).await;
    s.bind(&ada.browser, &ada.device).await;
    let keys = s.read(&ada.browser).await;
    let anchors = keys["anchors"].as_array().unwrap();
    assert_eq!(anchors.len(), 1);
    assert_eq!(anchors[0]["recipient"], ada.code.id());
    let wraps = keys["wraps"].as_array().unwrap();
    assert!(wraps.iter().all(|w| w["to"] != ada.opener.id()));
    assert!(wraps.iter().any(|w| w["to"] == ada.code.id()));
    let by_assertion = ada
        .add_device_body(&s, &ada.browser, &ada.device, &Keyring::device(50))
        .await;
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &by_assertion).await,
        INVALID
    );
    let version = by_assertion["version"].as_str().unwrap();
    let mut by_its_recipient = by_assertion.clone();
    by_its_recipient["approval"] = json!({
        "by": ada.opener.id(),
        "sig": ada.opener.sign(label::APPROVE, &sha256(version.as_bytes())),
    });
    assert_eq!(
        s.post(&ada.browser, "/api/keys/list", &by_its_recipient)
            .await,
        INVALID
    );
    let mut by_code = by_assertion.clone();
    by_code["approval"] = json!({
        "by": ada.code.id(),
        "sig": ada.code.sign(label::APPROVE, &sha256(version.as_bytes())),
    });
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &by_code).await, OK);
    ada.took(&by_code);
}

async fn account_passkeys(s: &KeySite, user: &str) -> Vec<String> {
    let user: apert::UserId = user.parse().unwrap();
    let passkeys = s.apert.passkeys().list(user).await.unwrap();
    passkeys.iter().map(|p| b64u(p.id.as_ref())).collect()
}

async fn passkey_body(s: &KeySite, ada: &Person, credential: &str, add: bool) -> Value {
    let keys = s.read(&ada.browser).await;
    let nonce = keys["nonces"][0].as_str().unwrap();
    let version = ada.chain.version(nonce, &ada.device, |v| {
        if add {
            v.passkeys
                .push(passkey_entry(&keys["passkeys"], credential));
        } else {
            v.passkeys.retain(|p| p.id != credential);
        }
    });
    let time = keys["time"].as_i64().unwrap();
    let record = ada
        .chain
        .record(nonce, time, Why::Removal, &ada.device, &version);
    json!({
        "sig": ada.device.sign(label::LIST, version.as_bytes()),
        "approval": { "assertion": ada.passkey.approve(&[&version]) },
        "proof": null,
        "anchors": [],
        "wraps": [],
        "record": if add { Value::Null } else { signed_record(&record, &ada.device) },
        "version": version,
    })
}

#[tokio::test]
async fn a_version_that_removes_a_passkey_deletes_it_from_the_account() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, _) = s.another_passkey("ada", 60).await;
    let credential = second.credential();
    let add = passkey_body(&s, &ada, &credential, true).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &add).await, OK);
    ada.took(&add);
    assert_eq!(account_passkeys(&s, ada.user()).await.len(), 2);

    let remove = passkey_body(&s, &ada, &credential, false).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &remove).await, OK);
    ada.took(&remove);
    assert_eq!(
        account_passkeys(&s, ada.user()).await,
        [ada.passkey.credential()]
    );

    let (again, _) = s.another_passkey("ada", 60).await;
    assert_eq!(again.credential(), credential);
    assert_eq!(account_passkeys(&s, ada.user()).await.len(), 2);
    let started = s.again().await;
    assert_eq!(head(&started, &ada.browser).await, (3, 2));
    assert_eq!(
        account_passkeys(&s, ada.user()).await,
        [ada.passkey.credential()]
    );

    s.another_passkey("ada", 60).await;
    let add = passkey_body(&started, &ada, &credential, true).await;
    assert_eq!(started.post(&ada.browser, "/api/keys/list", &add).await, OK);
    ada.took(&add);
    let started = started.again().await;
    assert_eq!(head(&started, &ada.browser).await, (4, 2));
    assert_eq!(account_passkeys(&s, ada.user()).await.len(), 2);
}

#[tokio::test]
async fn a_version_that_removes_a_passkey_ends_its_sessions_but_the_one_that_sent_it() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, lost) = s.another_passkey("ada", 60).await;
    let credential = second.credential();
    let add = passkey_body(&s, &ada, &credential, true).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &add).await, OK);
    ada.took(&add);

    let here = s.sign_in(&second).await;
    let first = std::mem::replace(&mut ada.browser, here);
    let remove = passkey_body(&s, &ada, &credential, false).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &remove).await, OK);
    assert!(s.signed_in(&ada.browser).await);
    assert!(s.signed_in(&first).await);
    assert!(!s.signed_in(&lost).await);
}

#[tokio::test]
async fn a_device_that_signed_out_waits_for_another_device_to_remove_it() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, other) = s.second_device(&mut ada, 50).await;
    assert_eq!(s.read(&ada.browser).await["removals"], json!([]));

    let word = second.word(label::SIGNOUT, &other.session, &s.nonce(&other).await);
    let bind = second.word(
        label::SESSION,
        &other.session,
        word["nonce"].as_str().unwrap(),
    );
    assert_eq!(s.post(&other, "/api/keys/signout", &bind).await, FORBIDDEN);
    assert_eq!(s.post(&other, "/api/keys/signout", &word).await, OK);
    assert!(!s.signed_in(&other).await);
    assert_eq!(log_routes(&s, ada.user()).await, ["first", "list"]);

    let keys = s.read(&ada.browser).await;
    assert_eq!(
        keys["removals"],
        json!([{ "recipient": second.id(), "why": "signout" }])
    );
    let devices = keys["devices"].as_array().unwrap();
    let signed_out = devices
        .iter()
        .find(|d| d["recipient"] == second.id())
        .unwrap();
    assert_eq!(signed_out["sessions"], json!([]));

    let body = ada
        .remove_body(&s, &ada.browser, &ada.device, &[second.id()], &[], false)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    assert_eq!(s.read(&ada.browser).await["removals"], json!([]));
}

#[tokio::test]
async fn a_device_that_was_not_used_for_90_days_is_ended_and_the_one_used_last_never_is() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    s.advance(200 * DAY);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(s.read(&ada.browser).await["removals"], json!([]));

    let (second, other) = s.second_device(&mut ada, 50).await;
    let third = Keyring::device(51);
    let body = ada
        .add_device_body(&s, &ada.browser, &ada.device, &third)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    let second_seen = seen(&s, ada.user(), &second).await;
    assert_eq!(seen(&s, ada.user(), &third).await, None);

    s.advance(90 * DAY - 1);
    assert_eq!(s.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(s.read(&ada.browser).await["removals"], json!([]));
    s.advance(1);
    assert_eq!(s.get(&other, "/api/notes").await.0, UNAUTHORIZED);
    assert!(!s.signed_in(&other).await);
    assert_eq!(seen(&s, ada.user(), &second).await, second_seen);

    let keys = s.read(&ada.browser).await;
    let mut removals = keys["removals"].as_array().unwrap().clone();
    removals.sort_by_key(|r| r["recipient"].as_str().unwrap().to_owned());
    let mut expected = vec![
        json!({ "recipient": second.id(), "why": "unused" }),
        json!({ "recipient": third.id(), "why": "unused" }),
    ];
    expected.sort_by_key(|r| r["recipient"].as_str().unwrap().to_owned());
    assert_eq!(removals, expected);
    let devices = keys["devices"].as_array().unwrap();
    let never = devices
        .iter()
        .find(|d| d["recipient"] == third.id())
        .unwrap();
    assert_eq!(never["seen"], Value::Null);

    let ids = [second.id(), third.id()];
    let body = ada
        .remove_body(&s, &ada.browser, &ada.device, &ids, &[], false)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    assert_eq!(s.read(&ada.browser).await["removals"], json!([]));
}

#[tokio::test]
async fn a_read_of_the_keys_ends_the_sessions_of_an_unused_device() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, other) = s.second_device(&mut ada, 50).await;
    s.advance(90 * DAY);
    assert!(s.signed_in(&other).await);
    let keys = s.read(&ada.browser).await;
    assert_eq!(
        keys["removals"],
        json!([{ "recipient": second.id(), "why": "unused" }])
    );
    assert!(!s.signed_in(&other).await);
    assert!(s.signed_in(&ada.browser).await);
}

#[tokio::test]
async fn the_read_gives_an_anchor_only_from_its_own_path_and_only_for_the_newest_list() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let waiting = Keyring::code(70);
    assert_eq!(s.put_anchor(&ada.browser, &waiting).await, OK);
    let ids = |keys: &Value| -> Vec<String> {
        let anchors = keys["anchors"].as_array().unwrap().iter();
        let mut ids: Vec<String> = anchors
            .map(|a| a["recipient"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        ids
    };
    let mut listed = vec![ada.code.id().to_owned(), ada.opener.id().to_owned()];
    listed.sort();
    assert_eq!(ids(&s.read(&ada.browser).await), listed);

    s.store.fail_deletes(true);
    let opener = ada.opener.id().to_owned();
    let body = ada
        .remove_body(&s, &ada.browser, &ada.device, &[&opener], &[], true)
        .await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    assert!(
        s.store
            .has(&format!("anchors/{}/{opener}", ada.user()))
            .await
    );
    assert_eq!(ids(&s.read(&ada.browser).await), [ada.code.id()]);

    s.store.fail_deletes(false);
    s.store
        .lose(&format!("anchors/{}/{}", ada.user(), ada.code.id()))
        .await;
    assert_eq!(ids(&s.read(&ada.browser).await), [""; 0]);
    s.store.down(true);
    assert_eq!(s.get(&ada.browser, "/api/keys").await.0, UNAVAILABLE);
}

#[tokio::test]
async fn a_start_with_the_store_down_holds_up_nobody_who_has_no_list() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let bob = s.person("bob", 20).await;
    let (second, _) = s.another_passkey("bob", 60).await;
    // Bob's log has a marker and no version.
    for ring in [&bob.opener, &bob.code] {
        assert_eq!(s.put_anchor(&bob.browser, ring).await, OK);
    }
    let first = bob.first_body(&s).await;
    s.store.next_put("log/", Fault::Fail);
    assert_eq!(s.post(&bob.browser, "/api/keys", &first).await, UNAVAILABLE);
    assert_eq!(head(&s, &bob.browser).await, (0, 0));
    assert_eq!(s.number(bob.user()).await, 1);
    s.store.down(true);
    let started = s.again().await;
    let before = started.store.counts()[2];

    assert_eq!(started.get(&bob.browser, "/api/notes").await.0, OK);
    let credential = second.credential();
    let (status, _) = remove_through_apert(&started, &bob.browser, &bob.passkey, &credential).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let lists = started.store.counts()[2];
    assert_eq!(lists, before + 1);
    assert_eq!(started.get(&ada.browser, "/api/notes").await.0, UNAVAILABLE);
    assert_eq!(started.get(&ada.browser, "/api/keys").await.0, UNAVAILABLE);
    assert_eq!(started.store.counts()[2], lists);
    s.store.down(false);
    assert_eq!(started.get(&ada.browser, "/api/notes").await.0, UNAVAILABLE);
    started.advance(5);
    assert_eq!(started.get(&ada.browser, "/api/notes").await.0, OK);
    assert_eq!(head(&started, &ada.browser).await, (1, 1));
}

#[tokio::test]
async fn a_session_that_the_account_ended_is_bound_no_more() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, other) = s.second_device(&mut ada, 50).await;
    let (status, _) = s
        .send(&other, Method::POST, "/api/auth/logout", &Value::Null)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let again = s.sign_in(&ada.passkey).await;
    s.bind(&again, &second).await;

    let keys = s.read(&ada.browser).await;
    let devices = keys["devices"].as_array().unwrap();
    let device = devices.iter().find(|d| d["recipient"] == second.id());
    assert_eq!(device.unwrap()["sessions"], json!([again.session]));
    let bound: Vec<String> =
        sqlx::query_scalar("SELECT session FROM key_sessions WHERE user_id = ?1 ORDER BY session")
            .bind(ada.user())
            .fetch_all(&s.db.readers)
            .await
            .unwrap();
    let mut live = vec![ada.browser.session.clone(), again.session.clone()];
    live.sort();
    assert_eq!(bound, live);
    let started = s.again().await;
    assert_eq!(started.read(&again).await["device"], second.id());
}

#[tokio::test]
async fn a_read_of_the_keys_has_a_session_that_another_process_bound_and_its_next_use_is_recorded()
{
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let new = old.again().await;
    let (second, other) = old.second_device(&mut ada, 50).await;
    let bound_at = old.time();

    let keys = new.read(&other).await;
    assert_eq!(keys["device"], second.id());
    let wraps = keys["wraps"].as_array().unwrap();
    assert!(wraps.iter().any(|w| w["to"] == second.id()));
    let devices = keys["devices"].as_array().unwrap();
    let device = devices.iter().find(|d| d["recipient"] == second.id());
    assert_eq!(device.unwrap()["sessions"], json!([other.session]));

    new.advance(11 * 60);
    assert_eq!(new.get(&other, "/api/notes").await.0, OK);
    let recorded = bound_at + 11 * 60;
    assert_eq!(
        seen_becomes(&new, ada.user(), &second, recorded).await,
        Some(recorded)
    );
}

#[tokio::test]
async fn a_passkey_of_the_list_stays_while_a_session_that_another_process_bound_is_set_up() {
    let old = key_site().await;
    let new = old.again().await;
    let ada = old.encrypted("ada", 10).await;
    let (second, _) = old.another_passkey("ada", 60).await;
    let listed = ada.passkey.credential();

    let (status, answer) = remove_through_apert(&new, &ada.browser, &second, &listed).await;
    assert_eq!(status, CONFLICT);
    assert_eq!(answer["error"], "refused");
    assert_eq!(account_passkeys(&new, ada.user()).await.len(), 2);
}

#[tokio::test]
async fn a_process_does_not_end_a_session_that_another_process_bound_to_a_newer_device() {
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let new = old.again().await;
    let (first, browser) = new.second_device(&mut ada, 50).await;
    // The browser lost its storage and kept its session, so it has a new device.
    let second = Keyring::device(51);
    let body = ada
        .add_device_body(&old, &ada.browser, &ada.device, &second)
        .await;
    assert_eq!(old.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    old.bind(&browser, &second).await;

    let ids = [first.id()];
    let body = ada
        .remove_body(&old, &ada.browser, &ada.device, &ids, &[], false)
        .await;
    assert_eq!(new.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    assert_eq!(new.get(&browser, "/api/notes").await.0, OK);
    assert!(new.signed_in(&browser).await);
    assert_eq!(new.read(&browser).await["device"], second.id());
}

#[tokio::test]
async fn a_use_is_recorded_only_for_the_device_that_the_database_has_the_session_bound_to() {
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let new = old.again().await;
    let (first, browser) = new.second_device(&mut ada, 50).await;
    let bound_at = new.time();
    // The browser lost its storage and kept its session, so it has a new device.
    let second = Keyring::device(51);
    let body = ada
        .add_device_body(&old, &ada.browser, &ada.device, &second)
        .await;
    assert_eq!(old.post(&ada.browser, "/api/keys/list", &body).await, OK);
    ada.took(&body);
    old.bind(&browser, &second).await;

    new.advance(11 * 60);
    assert_eq!(new.get(&browser, "/api/notes").await.0, OK);
    // The writer pool has one connection, so this use is recorded after the one above.
    assert_eq!(new.get(&ada.browser, "/api/notes").await.0, OK);
    let recorded = bound_at + 11 * 60;
    let own = seen_becomes(&new, ada.user(), &ada.device, recorded).await;
    assert_eq!(own, Some(recorded));
    assert_eq!(seen(&new, ada.user(), &first).await, Some(bound_at));
    assert_eq!(seen(&new, ada.user(), &second).await, Some(bound_at));
}

#[tokio::test]
async fn a_bind_that_finds_its_device_removed_is_403_and_binds_nothing() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let other = s.sign_in(&ada.passkey).await;
    let nonce = s.nonce(&other).await;
    let word = ada.device.word(label::SESSION, &other.session, &nonce);
    // Another process applied a version without the device, after the check of the signer.
    sqlx::query("DELETE FROM key_devices WHERE user_id = ?1")
        .bind(ada.user())
        .execute(&s.db.writer)
        .await
        .unwrap();

    assert_eq!(s.post(&other, "/api/keys/session", &word).await, FORBIDDEN);
    let bound: Vec<String> =
        sqlx::query_scalar("SELECT session FROM key_sessions WHERE user_id = ?1")
            .bind(ada.user())
            .fetch_all(&s.db.readers)
            .await
            .unwrap();
    assert_eq!(bound, [ada.browser.session.as_str()]);
}

#[tokio::test]
async fn a_passkey_that_another_process_removed_is_deleted_when_the_account_has_another() {
    let old = key_site().await;
    let mut ada = old.encrypted("ada", 10).await;
    let (second, _) = old.another_passkey("ada", 60).await;
    let add = passkey_body(&old, &ada, &second.credential(), true).await;
    assert_eq!(old.post(&ada.browser, "/api/keys/list", &add).await, OK);
    ada.took(&add);
    let user: apert::UserId = ada.user().parse().unwrap();
    let lost = apert::CredentialID::from(second.id.clone());
    old.apert
        .passkeys()
        .delete(user, &lost, None)
        .await
        .unwrap();
    let new = old.again().await;
    assert_eq!(head(&new, &ada.browser).await, (2, 1));

    let first = ada.passkey.credential();
    let remove = passkey_body(&old, &ada, &first, false).await;
    assert_eq!(old.post(&ada.browser, "/api/keys/list", &remove).await, OK);
    ada.took(&remove);
    assert_eq!(account_passkeys(&old, ada.user()).await, [first]);
    // The second process applies the next object, and has read nothing since the removal.
    let key = ada
        .key_body(&old, &ada.browser, &ada.device, Why::Age)
        .await;
    assert_eq!(new.post(&ada.browser, "/api/keys/user", &key).await, OK);
    ada.took(&key);

    let (third, _) = old.another_passkey("ada", 63).await;
    let keys = new.read(&ada.browser).await;
    assert_eq!(
        account_passkeys(&new, ada.user()).await,
        [third.credential()]
    );
    assert_eq!(keys["passkeys"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn the_accounts_last_passkey_stays_until_the_account_has_another() {
    let s = key_site().await;
    let mut ada = s.encrypted("ada", 10).await;
    let (second, _) = s.another_passkey("ada", 60).await;
    let add = passkey_body(&s, &ada, &second.credential(), true).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &add).await, OK);
    ada.took(&add);
    let user: apert::UserId = ada.user().parse().unwrap();
    let lost = apert::CredentialID::from(second.id.clone());
    s.apert.passkeys().delete(user, &lost, None).await.unwrap();

    let first = ada.passkey.credential();
    let other = s.sign_in(&ada.passkey).await;
    let remove = passkey_body(&s, &ada, &first, false).await;
    assert_eq!(s.post(&ada.browser, "/api/keys/list", &remove).await, OK);
    ada.took(&remove);
    assert_eq!(head(&s, &ada.browser).await, (3, 2));
    assert_eq!(account_passkeys(&s, ada.user()).await, [first]);
    assert!(s.signed_in(&other).await);

    let (third, _) = s.another_passkey("ada", 63).await;
    let keys = s.read(&ada.browser).await;
    assert_eq!(account_passkeys(&s, ada.user()).await, [third.credential()]);
    assert_eq!(keys["passkeys"].as_array().unwrap().len(), 1);
    // Only the session that sent the removal stays.
    assert!(s.signed_in(&ada.browser).await);
    assert!(!s.signed_in(&other).await);
}

/// The account's database can be the wrong one, and the store has the only copy of an anchor.
#[tokio::test]
async fn the_look_counts_no_fault_for_an_account_that_is_gone_and_deletes_none_of_its_anchors() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    s.encrypted("bob", 20).await;
    s.store.lose(&format!("log/{}/1", ada.user())).await;
    s.keys.look().await;
    assert_eq!(s.keys.faults(), 1);
    let anchors = s.store.paths("anchors").await;
    assert_eq!(anchors.len(), 4);

    s.apert.admin().delete("ada").await.unwrap();
    s.keys.look().await;
    assert_eq!(s.keys.faults(), 0);
    assert_eq!(s.healthz().await.0, OK);
    assert_eq!(s.store.paths("anchors").await, anchors);
}

#[tokio::test]
async fn a_deleted_account_loses_its_anchors_and_keeps_its_log() {
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let bob = s.encrypted("bob", 20).await;
    assert_eq!(s.put_anchor(&ada.browser, &Keyring::code(70)).await, OK);
    assert_eq!(
        s.store
            .paths(&format!("anchors/{}", ada.user()))
            .await
            .len(),
        3
    );

    s.apert.admin().delete("ada").await.unwrap();
    let store: &dyn object_store::ObjectStore = s.store.as_ref();
    let deleted = ashtwin_core::keys::forget(store, ada.user()).await.unwrap();
    assert_eq!(deleted, 3);
    assert!(
        s.store
            .paths(&format!("anchors/{}", ada.user()))
            .await
            .is_empty()
    );
    assert_eq!(
        s.store
            .paths(&format!("anchors/{}", bob.user()))
            .await
            .len(),
        2
    );
    assert_eq!(log_routes(&s, ada.user()).await, ["first"]);

    s.keys.look().await;
    assert_eq!(s.keys.faults(), 0);
    let started = s.again().await;
    let mut behind = started.keys.start().await.unwrap();
    behind.sort();
    let mut both = [ada.user().to_owned(), bob.user().to_owned()];
    both.sort();
    assert_eq!(behind, both);
    assert!(!started.keys.has_account(ada.user()).await.unwrap());
    assert!(started.keys.has_account(bob.user()).await.unwrap());
    assert_eq!(started.healthz().await.0, OK);
}

/// Run it by hand: `cargo test -p ashtwin-server --release --test keys -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "a measurement, run by hand"]
async fn time_one_request_through_the_router() {
    const REQUESTS: u32 = 2000;
    const NOTES: &str = "/api/notes?limit=1";
    let s = key_site().await;
    let ada = s.encrypted("ada", 10).await;
    let unbound = s.sign_in(&ada.passkey).await;
    let plain = auth_site::site().await;
    let admin = plain.apert.admin();
    let (_, invite) = admin.add_user("ada", "ada").await.unwrap();
    let mut passkey = Authenticator::new(40);
    let without = keys_site::enrolled(&plain.app, &plain.apert, &mut passkey, &invite).await;
    let time = |name: &'static str, site: axum::Router, who: Browser, path: &'static str| async move {
        let get = || keys_site::send(&site, &who, Method::GET, path, &Value::Null);
        for _ in 0..200 {
            assert_eq!(get().await.0, OK);
        }
        let started = std::time::Instant::now();
        for _ in 0..REQUESTS {
            assert_eq!(get().await.0, OK);
        }
        println!("{name}: {:?} for one request", started.elapsed() / REQUESTS);
    };
    let (keyed, bound) = (s.app.clone(), ada.browser.clone());
    time("no key_store", plain.app.clone(), without, NOTES).await;
    let name = "key_store, a session that is not bound";
    time(name, keyed.clone(), unbound, NOTES).await;
    time(
        "key_store, a bound session",
        keyed.clone(),
        bound.clone(),
        NOTES,
    )
    .await;
    let name = "key_store, a bound session that reads its keys";
    time(name, keyed, bound, "/api/keys").await;
}
