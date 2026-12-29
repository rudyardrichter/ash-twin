//! Change `is_tag_char` and `normalize` together with the web client's `normalizeTag`.

fn is_tag_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':')
}

/// The result never starts with `-`, so it can't collide with `tag:-`, the untagged term.
#[must_use]
pub fn normalize(raw: &str) -> String {
    let kept: String = raw
        .chars()
        .filter(|&c| is_tag_char(c) || c.is_whitespace())
        .collect();
    kept.trim_start_matches(|c: char| c == '-' || c.is_whitespace())
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
}

/// A tag the note already has is kept verbatim, so one stored outside the charset keeps its
/// spelling. A list equal to the held one is kept whole, so a write that resends the held list
/// edits nothing.
#[must_use]
pub fn admit(held: &[String], tags: &[String]) -> Vec<String> {
    if tags == held {
        return held.to_vec();
    }
    let mut out: Vec<String> = Vec::with_capacity(tags.len());
    for tag in tags {
        let tag = if held.contains(tag) {
            tag.clone()
        } else {
            normalize(tag)
        };
        if !tag.is_empty() && !out.contains(&tag) {
            out.push(tag);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The web client's tests check `normalizeTag` against the same vectors.
    #[test]
    fn the_tag_write_vectors() {
        #[derive(serde::Deserialize)]
        struct Vector {
            raw: String,
            tag: String,
        }
        #[derive(serde::Deserialize)]
        struct File {
            #[serde(rename = "tagWrites")]
            tag_writes: Vec<Vector>,
        }
        let file: File =
            serde_json::from_str(include_str!("../../docs/query-language.vectors.json"))
                .expect("query-language vectors parse");
        for v in file.tag_writes {
            assert_eq!(normalize(&v.raw), v.tag, "{:?}", v.raw);
        }
    }

    #[test]
    fn held_tags_pass_and_new_ones_normalize_once() {
        let held = vec!["reading log".to_owned()];
        let tags = ["reading log", "side project", "side-project", "🍄"].map(String::from);
        assert_eq!(admit(&held, &tags), ["reading log", "side-project"]);
    }

    #[test]
    fn a_list_that_changes_nothing_is_kept_whole() {
        let held = ["a", "a", ""].map(String::from).to_vec();
        assert_eq!(admit(&held, &held), held);
    }
}
