//! The blob-name grammar shared with the web client.
//!
//! ```text
//! name   = hash32 "-" w "x" h "." ext
//! hash32 = 32 lowercase hex chars: the first half of sha256(bytes)
//! w, h   = decimal, no leading zeros, 1..99999: CSS-pixel display size
//! ext    = png | jpg | jpeg | gif | webp
//! ```
//!
//! An encrypted image has a second kind of name, `hash32 ".enc"`, with the hash of the encrypted
//! bytes.

use sha2::{Digest, Sha256};

/// Clients check a paste against this cap, so `media_max_bytes` may only raise it.
pub const DEFAULT_MAX_BLOB_BYTES: usize = 10_485_760;

const HASH_LEN: usize = 32;

const DIM_DIGITS_MAX: usize = 5;

/// The first byte of an encrypted value. None of the formats `sniff` accepts starts with it.
pub const ENCRYPTED_FORMAT: u8 = 0x01;

/// The format byte, the key id, the nonce and the tag.
pub const ENCRYPTED_OVERHEAD: usize = 1 + 8 + 12 + 16;

const ENCRYPTED_SUFFIX: &str = ".enc";

#[derive(Debug, thiserror::Error)]
pub enum BlobsError {
    #[error("blob exceeds the {max} byte cap")]
    TooLarge { max: usize },
    #[error("malformed blob name")]
    BadName,
    #[error("bytes do not hash to the name")]
    HashMismatch,
    #[error("bytes are not a {expected} image")]
    FormatMismatch { expected: &'static str },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl Format {
    #[must_use]
    pub fn mime(self) -> &'static str {
        match self {
            Format::Png => "image/png",
            Format::Jpeg => "image/jpeg",
            Format::Gif => "image/gif",
            Format::Webp => "image/webp",
        }
    }

    /// The spelling a minted name uses.
    #[must_use]
    pub fn ext(self) -> &'static str {
        match self {
            Format::Png => "png",
            Format::Jpeg => "jpg",
            Format::Gif => "gif",
            Format::Webp => "webp",
        }
    }

    fn from_ext(ext: &str) -> Option<Self> {
        match ext {
            "png" => Some(Format::Png),
            "jpg" | "jpeg" => Some(Format::Jpeg),
            "gif" => Some(Format::Gif),
            "webp" => Some(Format::Webp),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobName {
    pub hash: String,
    pub w: u32,
    pub h: u32,
    pub format: Format,
}

impl BlobName {
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        let (stem, ext) = name.rsplit_once('.')?;
        let (hash, dims) = stem.split_once('-')?;
        let (w, h) = dims.split_once('x')?;
        if !is_hash(hash) {
            return None;
        }
        Some(Self {
            hash: hash.to_owned(),
            w: dim(w)?,
            h: dim(h)?,
            format: Format::from_ext(ext)?,
        })
    }
}

fn is_hash(text: &str) -> bool {
    text.len() == HASH_LEN
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[must_use]
pub fn encrypted_hash(name: &str) -> Option<&str> {
    name.strip_suffix(ENCRYPTED_SUFFIX)
        .filter(|hash| is_hash(hash))
}

fn dim(text: &str) -> Option<u32> {
    let digits = text.as_bytes();
    if digits.len() > DIM_DIGITS_MAX
        || digits.first() == Some(&b'0')
        || !digits.iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    text.parse().ok()
}

/// An image is a top-level block, so an indented reference stays literal text.
fn image_line(line: &str) -> Option<BlobName> {
    let body = line
        .strip_prefix("![")?
        .trim_end_matches([' ', '\t'])
        .strip_suffix(')')?;
    let (alt, name) = body.split_once("](")?;
    if alt.contains(']') {
        return None;
    }
    BlobName::parse(name)
}

#[must_use]
pub fn is_image_line(line: &str) -> bool {
    image_line(line).is_some()
}

#[must_use]
pub fn sniff(bytes: &[u8]) -> Option<Format> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(Format::Png)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(Format::Jpeg)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(Format::Gif)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) {
        Some(Format::Webp)
    } else {
        None
    }
}

/// Everything an upload must pass before any byte is stored anywhere.
pub fn verify(name: &str, bytes: &[u8], max_bytes: usize) -> Result<BlobName, BlobsError> {
    if bytes.len() > max_bytes {
        return Err(BlobsError::TooLarge { max: max_bytes });
    }
    let parsed = BlobName::parse(name).ok_or(BlobsError::BadName)?;
    if hash_prefix(bytes) != parsed.hash {
        return Err(BlobsError::HashMismatch);
    }
    if sniff(bytes) != Some(parsed.format) {
        return Err(BlobsError::FormatMismatch {
            expected: parsed.format.ext(),
        });
    }
    Ok(parsed)
}

/// The caller must also check the key.
pub fn verify_encrypted<'a>(
    name: &'a str,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<&'a str, BlobsError> {
    let max = max_bytes + ENCRYPTED_OVERHEAD;
    if bytes.len() > max {
        return Err(BlobsError::TooLarge { max });
    }
    let hash = encrypted_hash(name).ok_or(BlobsError::BadName)?;
    if hash_prefix(bytes) != hash {
        return Err(BlobsError::HashMismatch);
    }
    Ok(hash)
}

fn hash_prefix(bytes: &[u8]) -> String {
    use std::fmt::Write;

    let mut hex = String::with_capacity(HASH_LEN);
    for byte in Sha256::digest(bytes).iter().take(HASH_LEN / 2) {
        write!(hex, "{byte:02x}").expect("writing to a String");
    }
    hex
}

/// The conformance vectors the Rust, TypeScript, and Python implementations of the grammar are all
/// tested against, decoded. Never enable `test-util` outside dev-dependencies.
#[cfg(any(test, feature = "test-util"))]
#[allow(
    clippy::panic,
    clippy::must_use_candidate,
    clippy::cast_possible_truncation,
    reason = "test fixtures; cfg(test) does not reach here through the test-util feature"
)]
pub mod vectors {
    pub struct Vector {
        pub bytes: Vec<u8>,
        pub mime: String,
        pub dpr: u32,
        pub bitmap: [u32; 2],
        pub name: String,
    }

    #[derive(serde::Deserialize)]
    struct Raw {
        bytes_b64: String,
        r#type: String,
        dpr: u32,
        bitmap: [u32; 2],
        expected_name: String,
    }

    #[derive(serde::Deserialize)]
    struct File {
        vectors: Vec<Raw>,
    }

    pub fn all() -> Vec<Vector> {
        let file: File = serde_json::from_str(include_str!("../../docs/blob-name.vectors.json"))
            .expect("blob-name vectors parse");
        file.vectors
            .into_iter()
            .map(|raw| Vector {
                bytes: base64(&raw.bytes_b64),
                mime: raw.r#type,
                dpr: raw.dpr,
                bitmap: raw.bitmap,
                name: raw.expected_name,
            })
            .collect()
    }

    pub fn of_ext(ext: &str) -> Vector {
        let suffix = format!(".{ext}");
        all()
            .into_iter()
            .find(|vector| vector.name.ends_with(&suffix))
            .unwrap_or_else(|| panic!("no {ext} vector"))
    }

    fn base64(text: &str) -> Vec<u8> {
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = Vec::new();
        let (mut acc, mut bits) = (0u32, 0u32);
        for byte in text.bytes().filter(|b| *b != b'=') {
            let value = ALPHABET
                .iter()
                .position(|c| *c == byte)
                .expect("base64 alphabet") as u32;
            acc = (acc << 6) | value;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((acc >> bits) as u8);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png() -> (String, Vec<u8>) {
        let vector = vectors::of_ext("png");
        (vector.name, vector.bytes)
    }

    #[test]
    #[allow(clippy::float_cmp, reason = "round() leaves both sides integral")]
    fn vectors_mint_the_names_they_claim() {
        let all = vectors::all();
        assert!(all.len() >= 4, "every accepted format requires a vector");
        for vector in all {
            let name = BlobName::parse(&vector.name)
                .unwrap_or_else(|| panic!("{} does not parse", vector.name));
            assert_eq!(name.hash, hash_prefix(&vector.bytes), "{}", vector.name);
            assert_eq!(sniff(&vector.bytes), Some(name.format), "{}", vector.name);
            assert_eq!(name.format.mime(), vector.mime);
            let css = |bitmap: u32| (f64::from(bitmap) / f64::from(vector.dpr)).round().max(1.0);
            assert_eq!(f64::from(name.w), css(vector.bitmap[0]), "{}", vector.name);
            assert_eq!(f64::from(name.h), css(vector.bitmap[1]), "{}", vector.name);
        }
    }

    #[test]
    fn names_outside_the_grammar_are_rejected() {
        let hash = "a".repeat(32);
        assert!(BlobName::parse(&format!("{hash}-4x2.png")).is_some());
        assert!(BlobName::parse(&format!("{hash}-4x2.jpeg")).is_some());
        for bad in [
            format!("{hash}-4x2.heic"),
            format!("{hash}-4x2.svg"),
            format!("{}-4x2.png", "a".repeat(31)),
            format!("{}-4x2.png", "a".repeat(33)),
            format!("{}-4x2.png", "A".repeat(32)),
            format!("{hash}-04x2.png"),
            format!("{hash}-0x2.png"),
            format!("{hash}-4x0.png"),
            format!("{hash}-123456x2.png"),
            format!("{hash}-4x.png"),
            format!("{hash}-4.png"),
            format!("{hash}-4x2"),
            format!("{hash}-4x2.png "),
        ] {
            assert!(BlobName::parse(&bad).is_none(), "{bad} should not parse");
        }
    }

    #[test]
    fn only_a_whole_top_level_line_is_an_image() {
        let name = format!("{}-4x2.png", "a".repeat(32));
        for line in [
            format!("![alt]({name})"),
            format!("![]({name})"),
            format!("![a (b) c]({name})"),
            format!("![alt]({name})   \t"),
        ] {
            assert!(is_image_line(&line), "{line} should be an image line");
        }
        for line in [
            format!(" ![alt]({name})"),
            format!("- ![alt]({name})"),
            format!("> ![alt]({name})"),
            format!("text ![alt]({name})"),
            format!("![alt]({name}) trailing"),
            format!("![a]t]({name})"),
            format!("!![alt]({name})"),
            format!("[alt]({name})"),
            format!("![alt](https://example.com/{name})"),
        ] {
            assert!(!is_image_line(&line), "{line} should stay literal");
        }
    }

    #[test]
    fn sniffing_reads_magic_bytes_only() {
        assert_eq!(sniff(b""), None);
        assert_eq!(sniff(b"RIFF"), None);
        assert_eq!(sniff(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), None);
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8L"), Some(Format::Webp));
        assert_eq!(sniff(b"GIF89a\0\0"), Some(Format::Gif));
    }

    #[test]
    fn bytes_must_match_the_name() {
        let (_, bytes) = png();

        let lying = format!("{}-4x2.png", "b".repeat(32));
        assert!(matches!(
            verify(&lying, &bytes, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::HashMismatch)
        ));

        let not_an_image = b"not an image at all".to_vec();
        let honest = format!("{}-4x2.png", hash_prefix(&not_an_image));
        assert!(matches!(
            verify(&honest, &not_an_image, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::FormatMismatch { expected: "png" })
        ));

        let mislabelled = format!("{}-4x2.gif", hash_prefix(&bytes));
        assert!(matches!(
            verify(&mislabelled, &bytes, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::FormatMismatch { expected: "gif" })
        ));

        assert!(matches!(
            verify("nonsense.png", &bytes, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::BadName)
        ));

        // The cap comes first; an oversized body is refused before it's hashed or sniffed.
        let huge = vec![0u8; DEFAULT_MAX_BLOB_BYTES + 1];
        assert!(matches!(
            verify("nonsense.png", &huge, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::TooLarge { .. })
        ));
    }

    #[test]
    fn an_encrypted_name_is_a_hash_and_the_suffix() {
        let hash = "a".repeat(32);
        assert_eq!(encrypted_hash(&format!("{hash}.enc")), Some(hash.as_str()));
        for bad in [
            format!("{hash}-4x2.png.enc"),
            format!("{hash}.ENC"),
            format!("{}.enc", "a".repeat(31)),
            format!("{}.enc", "A".repeat(32)),
            format!("{hash}.enc "),
            ".enc".to_owned(),
        ] {
            assert_eq!(encrypted_hash(&bad), None, "{bad}");
        }
        assert!(BlobName::parse(&format!("{hash}.enc")).is_none());
    }

    #[test]
    fn an_encrypted_upload_is_checked_by_its_size_and_its_hash_alone() {
        let bytes = b"\x01 not an image, and the server cannot tell".to_vec();
        let name = format!("{}.enc", hash_prefix(&bytes));
        assert_eq!(
            verify_encrypted(&name, &bytes, DEFAULT_MAX_BLOB_BYTES).ok(),
            Some(name.split_at(32).0)
        );
        let lying = format!("{}.enc", "b".repeat(32));
        assert!(matches!(
            verify_encrypted(&lying, &bytes, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::HashMismatch)
        ));
        assert!(matches!(
            verify_encrypted("nonsense.enc", &bytes, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::BadName)
        ));

        let largest = vec![1u8; DEFAULT_MAX_BLOB_BYTES + ENCRYPTED_OVERHEAD];
        let name = format!("{}.enc", hash_prefix(&largest));
        assert!(verify_encrypted(&name, &largest, DEFAULT_MAX_BLOB_BYTES).is_ok());
        let over = vec![1u8; DEFAULT_MAX_BLOB_BYTES + ENCRYPTED_OVERHEAD + 1];
        assert!(matches!(
            verify_encrypted(&name, &over, DEFAULT_MAX_BLOB_BYTES),
            Err(BlobsError::TooLarge { .. })
        ));
    }
}
