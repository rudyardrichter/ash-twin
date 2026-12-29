const CROCKFORD: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";

const LEN: usize = 26;

/// A lowercase ULID, as the server and the web client mint it, with the first character bounded so
/// the 48-bit timestamp can't overflow.
///
/// `parse` must not lowercase an id; the client keys its doc and its IndexedDB entry on the exact
/// string it minted.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct NoteId(String);

impl NoteId {
    #[must_use]
    pub fn mint() -> Self {
        Self(ulid::Ulid::new().to_string().to_ascii_lowercase())
    }

    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        let bytes = text.as_bytes();
        let canonical = bytes.len() == LEN
            && bytes.first().is_some_and(|first| *first <= b'7')
            && bytes.iter().all(|byte| CROCKFORD.contains(byte));
        canonical.then(|| Self(text.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minted_id_parses_back() {
        let id = NoteId::mint();
        assert_eq!(id.as_str().len(), LEN);
        assert_eq!(NoteId::parse(id.as_str()).as_ref(), Some(&id));
    }

    #[test]
    fn ids_outside_the_grammar_are_refused() {
        for bad in [
            "01K0AAAAAAAAAAAAAAAAAAAAAA",
            // 25 and 27 characters
            "01k0aaaaaaaaaaaaaaaaaaaaa",
            "01k0aaaaaaaaaaaaaaaaaaaaaaa",
            "81k0aaaaaaaaaaaaaaaaaaaaaa",
            "01k0iiiiiiiiiiiiiiiiiiiiii",
            "01k0llllllllllllllllllllll",
            "01k0oooooooooooooooooooooo",
            "01k0uuuuuuuuuuuuuuuuuuuuuu",
            "not-a-ulid-at-all",
            "",
        ] {
            assert_eq!(NoteId::parse(bad), None, "{bad} should not parse");
        }
    }
}
