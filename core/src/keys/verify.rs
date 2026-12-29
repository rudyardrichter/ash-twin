use ed25519_dalek::pkcs8::DecodePublicKey as _;
use hmac::{Hmac, Mac};
use p256::ecdsa::signature::Verifier as _;
use rand::RngCore as _;
use sha2::Sha256;

use super::encode::{b64u, label, sha256, signed_bytes, unb64u};

const ES256: i64 = -7;
const EDDSA: i64 = -8;
const RS256: i64 = -257;

const USER_PRESENT: u8 = 0x01;
const USER_VERIFIED: u8 = 0x04;

/// `sig` is the 64 bytes of `r` and then `s`, and `key` is the 65 bytes of the P-256 point.
#[must_use]
pub fn signed(key: &[u8], label: &str, bytes: &[u8], sig: &[u8]) -> bool {
    let Ok(key) = p256::ecdsa::VerifyingKey::from_sec1_bytes(key) else {
        return false;
    };
    let Ok(sig) = p256::ecdsa::Signature::from_slice(sig) else {
        return false;
    };
    key.verify(&signed_bytes(label, bytes), &sig).is_ok()
}

#[derive(Debug, Clone)]
pub struct Site {
    pub origins: Vec<String>,
    pub rp_id: String,
}

#[derive(Debug, Clone)]
pub struct Assertion {
    pub authenticator_data: Vec<u8>,
    pub client_data: Vec<u8>,
    pub signature: Vec<u8>,
}

/// This accepts what the browser's check accepts.
fn der_to_raw(der: &[u8]) -> Option<[u8; 64]> {
    let (&[tag, length], mut rest) = der.split_first_chunk::<2>()?;
    if tag != 0x30 || usize::from(length) != rest.len() {
        return None;
    }
    let mut out = [0; 64];
    for half in out.chunks_exact_mut(32) {
        let (&[tag, length], after) = rest.split_first_chunk::<2>()?;
        let (mut number, after) = after.split_at_checked(usize::from(length))?;
        if tag != 0x02 {
            return None;
        }
        while let [0, more @ ..] = number
            && !more.is_empty()
        {
            number = more;
        }
        let start = 32usize.checked_sub(number.len())?;
        half.get_mut(start..)?.copy_from_slice(number);
        rest = after;
    }
    rest.is_empty().then_some(out)
}

fn signature_verifies(alg: i64, spki: &[u8], signature: &[u8], bytes: &[u8]) -> bool {
    match alg {
        ES256 => {
            let key = p256::ecdsa::VerifyingKey::from_public_key_der(spki);
            let sig = der_to_raw(signature).map(|raw| p256::ecdsa::Signature::from_slice(&raw));
            matches!((key, sig), (Ok(key), Some(Ok(sig))) if key.verify(bytes, &sig).is_ok())
        }
        RS256 => {
            let key = rsa::RsaPublicKey::from_public_key_der(spki)
                .map(rsa::pkcs1v15::VerifyingKey::<Sha256>::new);
            let sig = rsa::pkcs1v15::Signature::try_from(signature);
            matches!((key, sig), (Ok(key), Ok(sig)) if key.verify(bytes, &sig).is_ok())
        }
        EDDSA => {
            let key = ed25519_dalek::VerifyingKey::from_public_key_der(spki);
            let sig = ed25519_dalek::Signature::from_slice(signature);
            matches!((key, sig), (Ok(key), Ok(sig)) if key.verify_strict(bytes, &sig).is_ok())
        }
        _ => false,
    }
}

/// An assertion whose challenge has two candidates of a version approves each of them.
fn challenge_approves(challenge: &[u8], hash: &[u8; 32]) -> bool {
    let prefix = signed_bytes(label::APPROVE, &[]);
    let Some(hashes) = challenge.strip_prefix(prefix.as_slice()) else {
        return false;
    };
    let (each, rest) = hashes.as_chunks::<32>();
    rest.is_empty() && matches!(each.len(), 1 | 2) && each.contains(hash)
}

fn client_data_fits(client_data: &[u8], site: &Site, hash: &[u8; 32]) -> bool {
    // A browser strips a byte order mark from the client data before it parses it.
    let text = client_data
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(client_data);
    let Ok(serde_json::Value::Object(data)) = serde_json::from_slice(text) else {
        return false;
    };
    let text_of = |name: &str| data.get(name).and_then(serde_json::Value::as_str);
    let challenge = text_of("challenge").and_then(unb64u);
    text_of("type") == Some("webauthn.get")
        && text_of("origin").is_some_and(|origin| site.origins.iter().any(|o| o == origin))
        && challenge.is_some_and(|c| challenge_approves(&c, hash))
        && data.get("crossOrigin") != Some(&serde_json::Value::Bool(true))
        && !data.contains_key("topOrigin")
}

#[must_use]
pub fn approved(a: &Assertion, site: &Site, hash: &[u8; 32], alg: i64, spki: &[u8]) -> bool {
    let flags = a.authenticator_data.get(32).copied().unwrap_or(0);
    let signed = [a.authenticator_data.as_slice(), &sha256(&a.client_data)].concat();
    flags & USER_PRESENT != 0
        && flags & USER_VERIFIED != 0
        && a.authenticator_data.get(..32) == Some(&sha256(site.rp_id.as_bytes())[..])
        && client_data_fits(&a.client_data, site, hash)
        && signature_verifies(alg, spki, &a.signature, &signed)
}

const TIME_BYTES: usize = 8;
const RANDOM_BYTES: usize = 8;
const MAC_BYTES: usize = 32;

fn mac(secret: &[u8], body: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes a key of any length");
    mac.update(body);
    mac
}

#[must_use]
pub fn mint(secret: &[u8], time: i64, session: &str) -> String {
    let mut random = [0; RANDOM_BYTES];
    rand::rng().fill_bytes(&mut random);
    let mut body = [&time.to_be_bytes()[..], &random, session.as_bytes()].concat();
    let tag = mac(secret, &body).finalize().into_bytes();
    body.extend_from_slice(&tag);
    b64u(&body)
}

#[must_use]
pub fn minted(secret: &[u8], nonce: &str, session: &str) -> Option<i64> {
    let bytes = unb64u(nonce)?;
    let (body, tag) = bytes.split_at_checked(bytes.len().checked_sub(MAC_BYTES)?)?;
    mac(secret, body).verify_slice(tag).ok()?;
    let (time, rest) = body.split_first_chunk::<TIME_BYTES>()?;
    let named = rest.get(RANDOM_BYTES..)?;
    (named == session.as_bytes()).then(|| i64::from_be_bytes(*time))
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::Signer as _;
    use ed25519_dalek::pkcs8::EncodePublicKey as _;
    use serde_json::{Value, json};

    use super::*;
    use crate::keys::encode::{Record, Version};

    fn kat() -> Value {
        serde_json::from_str(include_str!("../../../docs/keys.kat.json")).unwrap()
    }

    fn bytes(value: &Value) -> Vec<u8> {
        unb64u(value.as_str().unwrap()).unwrap()
    }

    fn text(value: &Value) -> &[u8] {
        value.as_str().unwrap().as_bytes()
    }

    fn changed(original: &[u8]) -> Vec<Vec<u8>> {
        [0, original.len() / 2, original.len() - 1]
            .into_iter()
            .map(|at| {
                let mut other = original.to_vec();
                other[at] ^= 1;
                other
            })
            .collect()
    }

    fn ecdsa_of(kat: &Value, id: &str) -> Vec<u8> {
        let recipients = kat["recipients"].as_object().unwrap();
        let found = recipients.values().find(|r| r["id"] == id).unwrap();
        bytes(&found["ecdsa"])
    }

    #[test]
    fn the_signed_versions_and_the_signed_record_verify() {
        let kat = kat();
        let mut signed_things = vec![(label::RECORD, &kat["record"])];
        for version in kat["versions"].as_array().unwrap() {
            signed_things.push((label::LIST, version));
        }
        for (label, thing) in signed_things {
            let message = text(&thing["bytes"]);
            let by = match label {
                label::LIST => Version::parse(message).unwrap().by,
                _ => Record::parse(message).unwrap().by,
            };
            let key = ecdsa_of(&kat, &by);
            let sig = bytes(&thing["sig"]);
            assert!(signed(&key, label, message, &sig));
            assert_eq!(b64u(&sha256(message)), thing["sha256"]);
            for other in changed(message) {
                assert!(!signed(&key, label, &other, &sig));
            }
            for other in changed(&sig) {
                assert!(!signed(&key, label, message, &other));
            }
            for other in [label::ADD, label::APPROVE] {
                assert!(!signed(&key, other, message, &sig));
            }
        }
    }

    #[test]
    fn the_approval_by_the_codes_key_verifies() {
        let kat = kat();
        let version = &kat["versions"][1];
        let approval = &version["approval"];
        let key = ecdsa_of(&kat, approval["by"].as_str().unwrap());
        let hash = sha256(text(&version["bytes"]));
        let sig = bytes(&approval["sig"]);
        assert!(signed(&key, label::APPROVE, &hash, &sig));
        for other in changed(&hash) {
            assert!(!signed(&key, label::APPROVE, &other, &sig));
        }
        for other in changed(&sig) {
            assert!(!signed(&key, label::APPROVE, &hash, &other));
        }
        let device = ecdsa_of(&kat, &Version::parse(text(&version["bytes"])).unwrap().by);
        assert!(!signed(&device, label::APPROVE, &hash, &sig));
    }

    fn site(origin: &str, rp_id: &str) -> Site {
        Site {
            origins: vec![origin.to_owned()],
            rp_id: rp_id.to_owned(),
        }
    }

    #[test]
    fn the_two_assertions_verify() {
        let kat = kat();
        let assertions = kat["assertions"].as_array().unwrap();
        assert_eq!(
            assertions
                .iter()
                .map(|a| a["alg"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            [ES256, RS256]
        );
        for kat in assertions {
            let site = site(
                kat["origin"].as_str().unwrap(),
                kat["rp_id"].as_str().unwrap(),
            );
            let hash = sha256(text(&kat["version"]));
            let alg = kat["alg"].as_i64().unwrap();
            let key = bytes(&kat["key"]);
            let assertion = Assertion {
                authenticator_data: bytes(&kat["authenticator_data"]),
                client_data: bytes(&kat["client_data"]),
                signature: bytes(&kat["signature"]),
            };
            assert!(approved(&assertion, &site, &hash, alg, &key), "{alg}");

            for other in changed(&assertion.authenticator_data) {
                let a = Assertion {
                    authenticator_data: other,
                    ..assertion.clone()
                };
                assert!(!approved(&a, &site, &hash, alg, &key));
            }
            for other in changed(&assertion.client_data) {
                let a = Assertion {
                    client_data: other,
                    ..assertion.clone()
                };
                assert!(!approved(&a, &site, &hash, alg, &key));
            }
            for other in changed(&assertion.signature) {
                let a = Assertion {
                    signature: other,
                    ..assertion.clone()
                };
                assert!(!approved(&a, &site, &hash, alg, &key));
            }
            for other in changed(&hash) {
                let other = <[u8; 32]>::try_from(other).unwrap();
                assert!(!approved(&assertion, &site, &other, alg, &key));
            }
            for other in changed(&key) {
                assert!(!approved(&assertion, &site, &hash, alg, &other));
            }
            assert!(!approved(&assertion, &site, &hash, EDDSA, &key));
            assert!(!approved(&assertion, &site, &hash, -35, &key));
            let elsewhere = self::site("https://ashtwin.net.example", "ashtwin.net");
            assert!(!approved(&assertion, &elsewhere, &hash, alg, &key));
            let other_rp = self::site("https://ashtwin.net", "example.net");
            assert!(!approved(&assertion, &other_rp, &hash, alg, &key));
        }
    }

    struct Passkey(ed25519_dalek::SigningKey);

    impl Passkey {
        fn spki(&self) -> Vec<u8> {
            self.0
                .verifying_key()
                .to_public_key_der()
                .unwrap()
                .into_vec()
        }

        fn assert(&self, client: &Value, flags: u8) -> Assertion {
            let client_data = client.to_string().into_bytes();
            let mut authenticator_data = sha256(b"ashtwin.test").to_vec();
            authenticator_data.push(flags);
            authenticator_data.extend_from_slice(&[0; 4]);
            let message = [authenticator_data.as_slice(), &sha256(&client_data)].concat();
            Assertion {
                signature: self.0.sign(&message).to_bytes().to_vec(),
                authenticator_data,
                client_data,
            }
        }
    }

    fn client(challenge: &[u8]) -> Value {
        json!({
            "type": "webauthn.get",
            "challenge": b64u(challenge),
            "origin": "https://ashtwin.test",
            "crossOrigin": false,
        })
    }

    #[test]
    fn an_eddsa_assertion_verifies_and_each_part_of_it_is_checked() {
        let passkey = Passkey(ed25519_dalek::SigningKey::from_bytes(&[7; 32]));
        let key = passkey.spki();
        let site = site("https://ashtwin.test", "ashtwin.test");
        let hash = sha256(b"a version");
        let other = sha256(b"its other candidate");
        let one = signed_bytes(label::APPROVE, &hash);
        let present = USER_PRESENT | USER_VERIFIED;
        let ok = |a: &Assertion| approved(a, &site, &hash, EDDSA, &key);

        assert_eq!(one.len(), 51);
        assert!(ok(&passkey.assert(&client(&one), present)));
        for two in [[hash, other].concat(), [other, hash].concat()] {
            let challenge = signed_bytes(label::APPROVE, &two);
            assert_eq!(challenge.len(), 83);
            assert!(ok(&passkey.assert(&client(&challenge), present)));
        }

        let three = signed_bytes(label::APPROVE, &[hash, other, other].concat());
        let another = signed_bytes(label::APPROVE, &[other, other].concat());
        let relabeled = signed_bytes(label::LIST, &hash);
        for challenge in [&three, &another, &relabeled, &one[..50].to_vec()] {
            assert!(!ok(&passkey.assert(&client(challenge), present)));
        }

        for flags in [0, USER_PRESENT, USER_VERIFIED] {
            assert!(!ok(&passkey.assert(&client(&one), flags)));
        }

        let with = |name: &str, value: Value| {
            let mut data = client(&one);
            data[name] = value;
            data
        };
        for refused in [
            with("type", json!("webauthn.create")),
            with("origin", json!("https://ashtwin.test.example")),
            with("crossOrigin", json!(true)),
            with("topOrigin", json!("https://ashtwin.test")),
            with("topOrigin", Value::Null),
            json!([]),
        ] {
            assert!(!ok(&passkey.assert(&refused, present)), "{refused}");
        }
        // A browser that leaves `crossOrigin` out isn't in a frame.
        let mut bare = client(&one);
        bare.as_object_mut().unwrap().remove("crossOrigin");
        assert!(ok(&passkey.assert(&bare, present)));

        let stranger = Passkey(ed25519_dalek::SigningKey::from_bytes(&[8; 32]));
        assert!(!ok(&stranger.assert(&client(&one), present)));
        assert!(!approved(
            &passkey.assert(&client(&one), present),
            &site,
            &hash,
            ES256,
            &key
        ));
    }

    #[test]
    fn a_der_signature_gives_r_and_s() {
        let der = [0x30, 0x08, 0x02, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02];
        let raw = der_to_raw(&der).unwrap();
        assert_eq!(raw[31], 0x81);
        assert_eq!(raw[62..], [0x01, 0x02]);
        assert_eq!(raw.iter().filter(|b| **b != 0).count(), 3);
        for bad in [
            &der[..9],
            &[
                0x30, 0x09, 0x02, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02, 0x00,
            ][..],
            &[0x31, 0x08, 0x02, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02][..],
            &[0x30, 0x08, 0x03, 0x02, 0x00, 0x81, 0x02, 0x02, 0x01, 0x02][..],
        ] {
            assert_eq!(der_to_raw(bad), None);
        }
    }

    #[test]
    fn a_nonce_names_its_time_and_its_session() {
        let secret = b"0123456789abcdef0123456789abcdef";
        let nonce = mint(secret, 1_795_000_000, "session one");
        assert_eq!(minted(secret, &nonce, "session one"), Some(1_795_000_000));
        assert_eq!(minted(secret, &nonce, "session two"), None);
        assert_eq!(
            minted(b"another secret of the same length", &nonce, "session one"),
            None
        );
        assert_ne!(nonce, mint(secret, 1_795_000_000, "session one"));
        for other in changed(&unb64u(&nonce).unwrap()) {
            assert_eq!(minted(secret, &b64u(&other), "session one"), None);
        }
        assert_eq!(minted(secret, "", "session one"), None);
        assert_eq!(minted(secret, "good@0", "session one"), None);
    }
}
