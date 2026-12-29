#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::must_use_candidate,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    dead_code,
    reason = "each test crate compiles this module, and not all of them use every helper"
)]

use apert::{Apert, InviteSecret, InviteUrl, SessionSecret, User};
use ashtwin_core::keys::encode::{b64u, label, sha256, signed_bytes, unb64u};
use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer as _;
use serde_json::{Value, json};

pub const ORIGIN: &str = "https://ashtwin.test";
const RP_ID: &str = "ashtwin.test";

pub fn cookie(session: &SessionSecret) -> String {
    format!("__Host-session={}", session.expose())
}

pub async fn enroll(
    apert: &Apert,
    authenticator: &mut Authenticator,
    invite: &InviteUrl,
) -> (SessionSecret, User) {
    let (_, secret) = invite.url.split_once('#').unwrap();
    let secret = InviteSecret::from(secret.to_owned());
    let enroll = apert.enroll();
    let (challenge, options) = enroll.begin(&secret).await.unwrap();
    let credential = authenticator.register(&options);
    let (_, session, user) = enroll
        .finish(&secret, challenge, &credential, "Passkey", "Browser")
        .await
        .unwrap();
    (session, user)
}

pub fn fill(name: &str, length: usize) -> Vec<u8> {
    let blocks = (0..length.div_ceil(32)).map(|i| sha256(format!("{name} {i}").as_bytes()));
    blocks.flatten().take(length).collect()
}

pub struct Authenticator {
    key: SigningKey,
    pub id: Vec<u8>,
    user_handle: Vec<u8>,
}

fn client_data(kind: &str, challenge: &Value) -> Vec<u8> {
    let data = json!({
        "type": kind,
        "challenge": challenge,
        "origin": ORIGIN,
        "crossOrigin": false,
    });
    data.to_string().into_bytes()
}

impl Authenticator {
    pub fn new(seed: u8) -> Self {
        Self {
            key: SigningKey::from_slice(&[seed; 32]).unwrap(),
            id: fill(&format!("credential {seed}"), 16),
            user_handle: Vec::new(),
        }
    }

    pub fn credential(&self) -> String {
        b64u(&self.id)
    }

    pub fn register(
        &mut self,
        options: &apert::CreationChallengeResponse,
    ) -> apert::RegisterPublicKeyCredential {
        let options = serde_json::to_value(options).unwrap();
        let options = &options["publicKey"];
        let handle = options["user"]["id"].as_str().unwrap();
        self.user_handle = unb64u(handle).unwrap();
        let point = self.key.verifying_key().to_encoded_point(false);
        let (x, y) = (point.x().unwrap(), point.y().unwrap());
        // The COSE key {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
        let mut cose = vec![0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20];
        cose.extend_from_slice(x);
        cose.extend_from_slice(&[0x22, 0x58, 0x20]);
        cose.extend_from_slice(y);
        let mut auth_data = sha256(RP_ID.as_bytes()).to_vec();
        auth_data.push(0x45);
        auth_data.extend_from_slice(&[0; 4 + 16]);
        auth_data.extend_from_slice(&u16::try_from(self.id.len()).unwrap().to_be_bytes());
        auth_data.extend_from_slice(&self.id);
        auth_data.extend_from_slice(&cose);
        // The map {"fmt": "none", "attStmt": {}, "authData": bytes}.
        let mut attestation = vec![0xa3, 0x63];
        attestation.extend_from_slice(b"fmt\x64none\x67attStmt\xa0\x68authData\x58");
        attestation.push(u8::try_from(auth_data.len()).unwrap());
        attestation.extend_from_slice(&auth_data);
        let client = client_data("webauthn.create", &options["challenge"]);
        let credential = json!({
            "id": self.credential(),
            "rawId": self.credential(),
            "type": "public-key",
            "response": {
                "attestationObject": b64u(&attestation),
                "clientDataJSON": b64u(&client),
            },
            "extensions": {},
        });
        serde_json::from_value(credential).unwrap()
    }

    fn assert(&self, challenge: &Value) -> [Vec<u8>; 3] {
        let client = client_data("webauthn.get", challenge);
        let mut auth_data = sha256(RP_ID.as_bytes()).to_vec();
        auth_data.push(0x05);
        auth_data.extend_from_slice(&[0; 4]);
        let message = [auth_data.as_slice(), &sha256(&client)].concat();
        let signature: p256::ecdsa::Signature = self.key.sign(&message);
        [auth_data, client, signature.to_der().as_bytes().to_vec()]
    }

    pub fn answer(&self, options: &Value) -> Value {
        let [auth_data, client, signature] = self.assert(&options["publicKey"]["challenge"]);
        json!({
            "id": self.credential(),
            "rawId": self.credential(),
            "type": "public-key",
            "response": {
                "authenticatorData": b64u(&auth_data),
                "clientDataJSON": b64u(&client),
                "signature": b64u(&signature),
                "userHandle": b64u(&self.user_handle),
            },
            "extensions": {},
        })
    }

    pub fn sign_in(&self, options: &apert::RequestChallengeResponse) -> apert::PublicKeyCredential {
        let options = serde_json::to_value(options).unwrap();
        serde_json::from_value(self.answer(&options)).unwrap()
    }

    pub fn approve(&self, versions: &[&str]) -> Value {
        let hashes: Vec<u8> = versions
            .iter()
            .flat_map(|text| sha256(text.as_bytes()))
            .collect();
        let challenge = b64u(&signed_bytes(label::APPROVE, &hashes));
        let [auth_data, client, signature] = self.assert(&json!(challenge));
        json!({
            "id": self.credential(),
            "authenticator_data": b64u(&auth_data),
            "client_data": b64u(&client),
            "signature": b64u(&signature),
        })
    }
}
