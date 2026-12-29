//! The browser's encoder and this one must give the same bytes for one value, so each `parse`
//! here encodes the value again and refuses bytes that differ.

use std::fmt::Write as _;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::de::{DeserializeOwned, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

pub const WRAP_BYTES: usize = 80;
pub const LINK_BYTES: usize = 48;
const HASH_BYTES: usize = 32;
const KEY_ID_BYTES: usize = 8;
const RECIPIENT_ID_BYTES: usize = 16;

/// The browser's encoder can't write an integer past this one exactly.
const MAX_INT: i64 = (1 << 53) - 1;

#[must_use]
pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

#[must_use]
pub fn unb64u(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

#[must_use]
pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Refuses uppercase digits, so an id has one spelling.
#[must_use]
pub fn unhex(text: &str) -> Option<Vec<u8>> {
    let digit = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let (pairs, rest) = text.as_bytes().as_chunks::<2>();
    if !rest.is_empty() {
        return None;
    }
    pairs
        .iter()
        .map(|[high, low]| Some(digit(*high)? << 4 | digit(*low)?))
        .collect()
}

#[must_use]
pub fn is_hex(text: &str, bytes: usize) -> bool {
    unhex(text).is_some_and(|b| b.len() == bytes)
}

#[must_use]
pub fn is_bytes(text: &str, bytes: usize) -> bool {
    unb64u(text).is_some_and(|b| b.len() == bytes)
}

#[must_use]
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[must_use]
pub fn recipient_id(x25519: &[u8], ecdsa: &[u8]) -> String {
    let hash = Sha256::new()
        .chain_update(x25519)
        .chain_update(ecdsa)
        .finalize();
    hex(hash.get(..RECIPIENT_ID_BYTES).unwrap_or_default())
}

/// The u-coordinates below 2^255 that are a point of low order, as the hex of their
/// little-endian bytes. The last two are 0 and 1 with the field's prime added.
const LOW_ORDER: [&str; 7] = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

/// X25519 ignores the top bit of a public key, so this does too.
#[must_use]
pub fn low_order(x25519: &[u8]) -> bool {
    let Ok(mut point) = <[u8; 32]>::try_from(x25519) else {
        return false;
    };
    point[31] &= 0x7f;
    LOW_ORDER.contains(&hex(&point).as_str())
}

/// A key never signs bare bytes.
pub mod label {
    pub const LIST: &str = "ashtwin list v1";
    pub const RECORD: &str = "ashtwin record v1";
    pub const SESSION: &str = "ashtwin session v1";
    pub const APPROVE: &str = "ashtwin approve v1";
    pub const ADD: &str = "ashtwin add v1";
    pub const ANCHOR: &str = "ashtwin anchor v1";
    pub const SIGNOUT: &str = "ashtwin signout v1";
}

#[must_use]
pub fn signed_bytes(label: &str, bytes: &[u8]) -> Vec<u8> {
    [label.as_bytes(), &[0], bytes].concat()
}

#[must_use]
pub fn parts(each: &[&[u8]]) -> Vec<u8> {
    each.join(&0)
}

#[derive(Default)]
struct Writer(String);

impl Writer {
    fn raw(&mut self, text: &str) -> &mut Self {
        self.0.push_str(text);
        self
    }

    fn quoted(&mut self, text: &str) {
        self.0.push('"');
        self.0.push_str(text);
        self.0.push('"');
    }

    fn text(&mut self, text: &str) -> Option<()> {
        let plain = !text.chars().any(|c| c == '"' || c == '\\' || c < ' ');
        plain.then(|| self.quoted(text))
    }

    fn int(&mut self, value: i64) -> Option<()> {
        (-MAX_INT..=MAX_INT)
            .contains(&value)
            .then(|| self.0.push_str(&value.to_string()))
    }

    fn bytes(&mut self, text: &str, length: Option<usize>) -> Option<()> {
        let decoded = unb64u(text)?;
        length
            .is_none_or(|n| decoded.len() == n)
            .then(|| self.quoted(text))
    }

    fn hex(&mut self, text: &str, length: usize) -> Option<()> {
        (unhex(text)?.len() == length).then(|| self.quoted(text))
    }

    fn or_null<T: ?Sized>(
        &mut self,
        value: Option<&T>,
        write: impl FnOnce(&mut Self, &T) -> Option<()>,
    ) -> Option<()> {
        if let Some(value) = value {
            return write(self, value);
        }
        self.0.push_str("null");
        Some(())
    }

    fn list<T>(
        &mut self,
        (open, close): (char, char),
        items: &[T],
        mut write: impl FnMut(&mut Self, &T) -> Option<()>,
    ) -> Option<()> {
        self.0.push(open);
        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                self.0.push(',');
            }
            write(self, item)?;
        }
        self.0.push(close);
        Some(())
    }
}

fn parse<T: DeserializeOwned>(bytes: &[u8], encode: impl Fn(&T) -> Option<Vec<u8>>) -> Option<T> {
    let value: T = serde_json::from_slice(bytes).ok()?;
    (encode(&value)? == bytes).then_some(value)
}

pub(super) fn twice<'a>(items: impl IntoIterator<Item = &'a str>) -> bool {
    let mut seen = std::collections::HashSet::new();
    !items.into_iter().all(|item| seen.insert(item))
}

/// `key` is the passkey's public key as SPKI.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Passkey {
    pub id: String,
    pub alg: i64,
    pub key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Device,
    Passkey,
    Code,
}

impl Kind {
    const fn text(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::Passkey => "passkey",
            Self::Code => "code",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recipient {
    pub id: String,
    pub kind: Kind,
    pub x25519: String,
    pub ecdsa: String,
    pub label: Option<String>,
    pub passkey: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Version {
    pub user: String,
    pub version: i64,
    pub prev: Option<String>,
    pub nonce: String,
    pub by: String,
    pub passkeys: Vec<Passkey>,
    pub recipients: Vec<Recipient>,
}

impl Version {
    #[must_use]
    pub fn encode(&self) -> Option<Vec<u8>> {
        let mut w = Writer::default();
        w.raw("{\"user\":").text(&self.user)?;
        w.raw(",\"version\":").int(self.version)?;
        w.raw(",\"prev\":")
            .or_null(self.prev.as_deref(), |w, hash| {
                w.bytes(hash, Some(HASH_BYTES))
            })?;
        w.raw(",\"nonce\":").text(&self.nonce)?;
        w.raw(",\"by\":").hex(&self.by, RECIPIENT_ID_BYTES)?;
        w.raw(",\"passkeys\":")
            .list(('[', ']'), &self.passkeys, |w, p| {
                w.raw("{\"id\":").bytes(&p.id, None)?;
                w.raw(",\"alg\":").int(p.alg)?;
                w.raw(",\"key\":").bytes(&p.key, None)?;
                w.raw("}");
                Some(())
            })?;
        w.raw(",\"recipients\":")
            .list(('[', ']'), &self.recipients, |w, r| {
                let fits = r.label.is_some() == (r.kind == Kind::Device)
                    && r.passkey.is_some() == (r.kind == Kind::Passkey);
                if !fits {
                    return None;
                }
                w.raw("{\"id\":").hex(&r.id, RECIPIENT_ID_BYTES)?;
                w.raw(",\"kind\":").quoted(r.kind.text());
                w.raw(",\"x25519\":").bytes(&r.x25519, Some(32))?;
                w.raw(",\"ecdsa\":").bytes(&r.ecdsa, Some(65))?;
                w.raw(",\"label\":")
                    .or_null(r.label.as_deref(), Writer::text)?;
                w.raw(",\"passkey\":")
                    .or_null(r.passkey.as_deref(), |w, id| w.bytes(id, None))?;
                w.raw("}");
                Some(())
            })?;
        w.raw("}");
        Some(w.0.into_bytes())
    }

    #[must_use]
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        parse(bytes, Self::encode)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Why {
    First,
    Removal,
    Age,
    Cannot,
}

impl Why {
    const fn text(self) -> &'static str {
        match self {
            Self::First => "first",
            Self::Removal => "removal",
            Self::Age => "age",
            Self::Cannot => "cannot",
        }
    }
}

/// `wraps` has one wrap for each recipient of the record's list version, in that version's
/// order.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub user: String,
    pub n: i64,
    pub key_id: String,
    pub check: String,
    pub from: Option<String>,
    pub list: i64,
    pub list_hash: String,
    pub prev: Option<String>,
    pub nonce: String,
    pub time: i64,
    pub why: Why,
    pub by: String,
    pub link: Option<String>,
    #[serde(deserialize_with = "pairs")]
    pub wraps: Vec<(String, String)>,
}

/// Keeps the order of the text, and a key that is there twice.
fn pairs<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<(String, String)>, D::Error> {
    struct Pairs;

    impl<'de> Visitor<'de> for Pairs {
        type Value = Vec<(String, String)>;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an object of wraps")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(pair) = map.next_entry()? {
                out.push(pair);
            }
            Ok(out)
        }
    }

    deserializer.deserialize_map(Pairs)
}

impl Record {
    #[must_use]
    pub fn encode(&self) -> Option<Vec<u8>> {
        if twice(self.wraps.iter().map(|(id, _)| id.as_str())) {
            return None;
        }
        let mut w = Writer::default();
        w.raw("{\"user\":").text(&self.user)?;
        w.raw(",\"n\":").int(self.n)?;
        w.raw(",\"key_id\":").hex(&self.key_id, KEY_ID_BYTES)?;
        w.raw(",\"check\":").bytes(&self.check, Some(HASH_BYTES))?;
        w.raw(",\"from\":")
            .or_null(self.from.as_deref(), |w, id| w.hex(id, KEY_ID_BYTES))?;
        w.raw(",\"list\":").int(self.list)?;
        w.raw(",\"list_hash\":")
            .bytes(&self.list_hash, Some(HASH_BYTES))?;
        w.raw(",\"prev\":")
            .or_null(self.prev.as_deref(), |w, hash| {
                w.bytes(hash, Some(HASH_BYTES))
            })?;
        w.raw(",\"nonce\":").text(&self.nonce)?;
        w.raw(",\"time\":").int(self.time)?;
        w.raw(",\"why\":").quoted(self.why.text());
        w.raw(",\"by\":").hex(&self.by, RECIPIENT_ID_BYTES)?;
        w.raw(",\"link\":")
            .or_null(self.link.as_deref(), |w, link| {
                w.bytes(link, Some(LINK_BYTES))
            })?;
        w.raw(",\"wraps\":")
            .list(('{', '}'), &self.wraps, |w, (id, wrap)| {
                w.hex(id, RECIPIENT_ID_BYTES)?;
                w.raw(":").bytes(wrap, Some(WRAP_BYTES))
            })?;
        w.raw("}");
        Some(w.0.into_bytes())
    }

    #[must_use]
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        parse(bytes, Self::encode)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AddKind {
    Wrap,
    Link,
}

/// `key` is the key that is wrapped, or the newer key of a link. `to` is the recipient id, or
/// the id of the older key.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Add {
    pub user: String,
    pub kind: AddKind,
    pub key: String,
    pub to: String,
    pub nonce: String,
    pub by: String,
    pub bytes: String,
}

impl Add {
    #[must_use]
    pub fn encode(&self) -> Option<Vec<u8>> {
        let (kind, to, length) = match self.kind {
            AddKind::Wrap => ("wrap", RECIPIENT_ID_BYTES, WRAP_BYTES),
            AddKind::Link => ("link", KEY_ID_BYTES, LINK_BYTES),
        };
        let mut w = Writer::default();
        w.raw("{\"user\":").text(&self.user)?;
        w.raw(",\"kind\":").quoted(kind);
        w.raw(",\"key\":").hex(&self.key, KEY_ID_BYTES)?;
        w.raw(",\"to\":").hex(&self.to, to)?;
        w.raw(",\"nonce\":").text(&self.nonce)?;
        w.raw(",\"by\":").hex(&self.by, RECIPIENT_ID_BYTES)?;
        w.raw(",\"bytes\":").bytes(&self.bytes, Some(length))?;
        w.raw("}");
        Some(w.0.into_bytes())
    }

    #[must_use]
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        parse(bytes, Self::encode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_has_one_spelling() {
        assert_eq!(unhex("00ff10").unwrap(), [0, 255, 16]);
        assert_eq!(hex(&[0, 255, 16]), "00ff10");
        for bad in ["0", "0G", "FF", "0x"] {
            assert_eq!(unhex(bad), None, "{bad}");
        }
    }

    #[test]
    fn parts_have_a_zero_byte_between_them() {
        assert_eq!(parts(&[b"a", b"", b"bc"]), b"a\0\0bc");
        assert_eq!(signed_bytes("l", b"x"), b"l\0x");
    }

    #[test]
    fn low_order_ignores_the_top_bit() {
        let mut one = [0; 32];
        one[0] = 1;
        assert!(low_order(&one));
        one[31] |= 0x80;
        assert!(low_order(&one));
        one[0] = 9;
        assert!(!low_order(&one));
        assert!(!low_order(&[0; 31]));
    }

    #[test]
    fn an_integer_past_the_browsers_range_is_refused() {
        let record = |n: i64| {
            format!(
                "{{\"user\":\"u\",\"n\":{n},\"key_id\":\"0011223344556677\",\"check\":\"{h}\",\
                 \"from\":null,\"list\":1,\"list_hash\":\"{h}\",\"prev\":null,\"nonce\":\"n\",\
                 \"time\":0,\"why\":\"first\",\"by\":\"00112233445566778899aabbccddeeff\",\
                 \"link\":null,\"wraps\":{{}}}}",
                h = b64u(&[7; 32]),
            )
        };
        assert!(Record::parse(record(MAX_INT).as_bytes()).is_some());
        assert!(Record::parse(record(MAX_INT + 1).as_bytes()).is_none());
        assert!(Record::parse(record(-MAX_INT).as_bytes()).is_some());
    }
}
