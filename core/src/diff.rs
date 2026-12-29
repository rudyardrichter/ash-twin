//! A splice that spans unchanged text deletes and retypes it, which undoes what anyone else wrote
//! in the span and puts the span in the writer's hand. A port of `web/src/lib/notes/diff.ts`.

use std::collections::HashMap;

use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};

use crate::links::js_space;

const CAP: usize = 1 << 20;
/// A call runs under the doc lock, so its tables together compare at most this many token pairs.
const BUDGET: usize = 1 << 22;

/// `del` bytes at `at` in the old body became `insert`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Splice<'a> {
    pub at: u32,
    pub del: u32,
    pub insert: &'a str,
}

/// In order of `at`, with unchanged text between any two. Every cut is a char boundary of both
/// strings.
pub(crate) fn edits<'a>(old: &str, new: &'a str) -> Vec<Splice<'a>> {
    edits_within(old, new, CAP, BUDGET)
}

/// Once the tables would compare more than `budget` token pairs, each run left is one splice.
fn edits_within<'a>(old: &str, new: &'a str, cap: usize, budget: usize) -> Vec<Splice<'a>> {
    let mut out = Vec::new();
    let Some(Splice { at, del, .. }) = diff_splice(old, new) else {
        return out;
    };
    // Only trim whole lines, so a coarse pass tokenizes the middle as it would the whole text.
    let (head, rest) = cut(old, at as usize);
    let start = head.rfind('\n').map_or(0, |i| i + 1);
    let after = cut(rest, del as usize).1;
    let tail = after.find('\n').map_or(0, |i| after.len() - i);
    let mut room = Room { cap, left: budget };
    let (old, new) = (middle(old, start, tail), middle(new, start, tail));
    into(&mut out, old, new, start, 0, &mut room);
    out
}

fn middle(s: &str, start: usize, tail: usize) -> &str {
    let s = cut(s, start).1;
    cut(s, s.len() - tail).0
}

/// Every cut is a sum of whole char or token lengths, so it's a char boundary.
fn cut(s: &str, at: usize) -> (&str, &str) {
    s.split_at_checked(at)
        .expect("cuts fall on char boundaries")
}

/// Offsets and lengths are UTF-8 bytes because a default yrs `Doc` indexes text by them.
#[allow(
    clippy::string_slice,
    reason = "both cuts are walked back to a char boundary of both strings above"
)]
pub(crate) fn diff_splice<'a>(old: &str, new: &'a str) -> Option<Splice<'a>> {
    if old == new {
        return None;
    }
    let mut prefix = old
        .as_bytes()
        .iter()
        .zip(new.as_bytes())
        .take_while(|(a, b)| a == b)
        .count();
    while !(old.is_char_boundary(prefix) && new.is_char_boundary(prefix)) {
        prefix -= 1;
    }
    let limit = old.len().min(new.len()) - prefix;
    let mut suffix = old
        .as_bytes()
        .iter()
        .rev()
        .zip(new.as_bytes().iter().rev())
        .take_while(|(a, b)| a == b)
        .count()
        .min(limit);
    while !(old.is_char_boundary(old.len() - suffix) && new.is_char_boundary(new.len() - suffix)) {
        suffix -= 1;
    }
    Some(Splice {
        at: offset(prefix),
        del: offset(old.len() - prefix - suffix),
        insert: &new[prefix..new.len() - suffix],
    })
}

fn offset(n: usize) -> u32 {
    u32::try_from(n).expect("note bodies fit in u32")
}

struct Room {
    cap: usize,
    left: usize,
}

/// Each token list concatenates back to its text.
const COARSER: [fn(&str) -> Vec<&str>; 2] = [lines, words];

fn into<'a>(
    out: &mut Vec<Splice<'a>>,
    old: &str,
    new: &'a str,
    at: usize,
    coarse: usize,
    room: &mut Room,
) {
    let Some(whole) = diff_splice(old, new) else {
        return;
    };
    let (was, now) = (
        cut(cut(old, whole.at as usize).1, whole.del as usize).0,
        whole.insert,
    );
    let fits = was.chars().count() * now.chars().count() <= room.cap;
    if let Some(split) = COARSER.get(coarse).filter(|_| !fits && room.left > 0) {
        let (a, b) = numbered(&split(old), &split(new));
        for gap in gaps(old, new, &a, &b, room) {
            into(out, gap.was, gap.now, at + gap.at, coarse + 1, room);
        }
    } else if fits && room.left > 0 {
        let at = at + whole.at as usize;
        let (a, b): (Vec<char>, Vec<char>) = (was.chars().collect(), now.chars().collect());
        out.extend(gaps(was, now, &a, &b, room).into_iter().map(|gap| Splice {
            at: offset(at + gap.at),
            del: offset(gap.was.len()),
            insert: gap.now,
        }));
    } else {
        out.push(Splice {
            at: offset(at) + whole.at,
            ..whole
        });
    }
}

/// Equality must take constant time.
trait Token: PartialEq {
    fn bytes(&self) -> usize;
}

impl Token for char {
    fn bytes(&self) -> usize {
        self.len_utf8()
    }
}

#[derive(PartialEq)]
struct Numbered {
    id: usize,
    len: usize,
}

impl Token for Numbered {
    fn bytes(&self) -> usize {
        self.len
    }
}

fn numbered<'s>(a: &[&'s str], b: &[&'s str]) -> (Vec<Numbered>, Vec<Numbered>) {
    let mut ids = HashMap::new();
    let mut number = |token: &&'s str| {
        let next = ids.len();
        Numbered {
            id: *ids.entry(*token).or_insert(next),
            len: token.len(),
        }
    };
    let a = a.iter().map(&mut number).collect();
    let b = b.iter().map(&mut number).collect();
    (a, b)
}

fn lines(s: &str) -> Vec<&str> {
    s.split_inclusive('\n').collect()
}

/// Splits `s` as `WORDS` in diff.ts does.
fn words(s: &str) -> Vec<&str> {
    let word = |c: char| {
        c == '_'
            || matches!(
                c.general_category_group(),
                GeneralCategoryGroup::Letter | GeneralCategoryGroup::Number
            )
    };
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(c) = rest.chars().next() {
        let len = if word(c) {
            rest.find(|d| !word(d))
        } else if js_space(c) {
            rest.find(|d| !js_space(d))
        } else {
            Some(c.len_utf8())
        };
        let (token, tail) = cut(rest, len.unwrap_or(rest.len()));
        out.push(token);
        rest = tail;
    }
    out
}

fn trim<T: PartialEq>(a: &[T], b: &[T]) -> (usize, usize) {
    let pre = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suf = (a.iter().rev().zip(b.iter().rev()))
        .take(a.len().min(b.len()) - pre)
        .take_while(|(x, y)| x == y)
        .count();
    (pre, suf)
}

#[allow(
    clippy::indexing_slicing,
    reason = "x <= rows and y <= cols index a table of (rows + 1) * (cols + 1) cells, and the \
              trimmed slices hold rows and cols tokens"
)]
fn align<T: PartialEq>(a: &[T], b: &[T], room: &mut Room) -> Vec<Option<usize>> {
    let mut to = vec![None; a.len()];
    let (pre, suf) = trim(a, b);
    for (i, j) in to.iter_mut().enumerate().take(pre) {
        *j = Some(i);
    }
    for (k, j) in to.iter_mut().rev().enumerate().take(suf) {
        *j = Some(b.len() - 1 - k);
    }
    let (rows, cols) = (a.len() - pre - suf, b.len() - pre - suf);
    if rows == 0 || cols == 0 || rows * cols > room.cap {
        return to;
    }
    if rows * cols > room.left {
        room.left = 0;
        return to;
    }
    room.left -= rows * cols;
    let (a, b) = (&a[pre..pre + rows], &b[pre..pre + cols]);
    let width = cols + 1;
    let mut lcs = vec![0u32; (rows + 1) * width];
    for x in (0..rows).rev() {
        for y in (0..cols).rev() {
            lcs[x * width + y] = if a[x] == b[y] {
                lcs[(x + 1) * width + y + 1] + 1
            } else {
                lcs[(x + 1) * width + y].max(lcs[x * width + y + 1])
            };
        }
    }
    let (mut x, mut y) = (0, 0);
    while x < rows && y < cols {
        if a[x] == b[y] {
            to[pre + x] = Some(pre + y);
            x += 1;
            y += 1;
        } else if lcs[(x + 1) * width + y] >= lcs[x * width + y + 1] {
            x += 1;
        } else {
            y += 1;
        }
    }
    to
}

struct Gap<'o, 'n> {
    at: usize,
    was: &'o str,
    now: &'n str,
}

/// `a` and `b` must be the tokens of `old` and `new`.
fn gaps<'o, 'n, T: Token>(
    old: &'o str,
    new: &'n str,
    a: &[T],
    b: &[T],
    room: &mut Room,
) -> Vec<Gap<'o, 'n>> {
    let to = align(a, b, room);
    let mut out = Vec::new();
    let (mut old, mut new) = (old, new);
    let (mut at, mut run, mut next) = (0, 0, 0);
    for (token, j) in a.iter().zip(to) {
        let Some(j) = j else {
            run += token.bytes();
            continue;
        };
        let len = b.iter().take(j).skip(next).map(Token::bytes).sum();
        let (was, rest) = cut(old, run);
        let (now, rest_new) = cut(new, len);
        if was != now {
            out.push(Gap { at, was, now });
        }
        old = cut(rest, token.bytes()).1;
        new = cut(rest_new, token.bytes()).1;
        at += run + token.bytes();
        run = 0;
        next = j + 1;
    }
    if old != new {
        out.push(Gap {
            at,
            was: old,
            now: new,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;
    use crate::links::tests::tricky_text;

    fn apply(old: &str, splices: &[Splice<'_>]) -> String {
        let mut out = old.to_owned();
        for s in splices.iter().rev() {
            out.replace_range(s.at as usize..(s.at + s.del) as usize, s.insert);
        }
        out
    }

    fn splice(at: u32, del: u32, insert: &str) -> Splice<'_> {
        Splice { at, del, insert }
    }

    #[test]
    fn edits_turn_one_body_into_the_other() {
        for (old, new) in [
            ("a\nb", "a\nb"),
            ("one two\nthree", "one 2\nthree"),
            ("a\nb\nc\nd\ne", "A\nb\nc\nd\nE"),
            ("a\nc", "a\nb\nc"),
            ("a", "z\na"),
            ("a", "a\nb"),
            ("a", "a\n"),
            ("", "a\nb"),
            ("a\nb", ""),
            ("a\nb\nc", "a\nc"),
            ("x\n\ny\n\nz", "x\n\nnew\n\ny\n\nz"),
            ("a😀b", "a😁b"),
        ] {
            assert_eq!(apply(old, &edits(old, new)), new, "{old:?} to {new:?}");
        }
    }

    #[test]
    fn edits_keep_text_between_two_changes_out_of_every_splice() {
        assert_eq!(
            edits("a\nkeep this\nc", "A\nkeep this\nC"),
            [splice(0, 1, "A"), splice(12, 1, "C")]
        );
    }

    #[test]
    fn edits_trim_a_changed_line_to_the_characters_that_differ() {
        assert_eq!(
            edits("the quick fox", "the slow fox"),
            [splice(4, 5, "slow")]
        );
    }

    #[test]
    fn edits_insert_around_a_word_they_keep() {
        assert_eq!(
            edits("the quick fox", "the fast quick fox, jumping"),
            [splice(4, 0, "fast "), splice(13, 0, ", jumping")]
        );
    }

    #[test]
    fn edits_are_empty_for_equal_bodies() {
        assert_eq!(edits("same\nbody", "same\nbody"), []);
    }

    #[test]
    fn edits_cut_beside_a_four_byte_char() {
        assert_eq!(edits("a😀b", "a😁b"), [splice(1, 4, "😁")]);
        assert_eq!(edits("a😀b", "a😀c"), [splice(5, 1, "c")]);
        assert_eq!(edits("a😀b😀", "a😀😀"), [splice(5, 1, "")]);
    }

    fn far_words(gap: &str, count: usize) -> (String, String) {
        let item = |i: usize, word: &str| format!("item{i} {word}{gap}");
        let old: String = (0..count).map(|i| item(i, "cat")).collect();
        let new: String = (0..count)
            .map(|i| {
                item(
                    i,
                    if i == 1 || i == count - 2 {
                        "dog"
                    } else {
                        "cat"
                    },
                )
            })
            .collect();
        (old, new)
    }

    #[test]
    fn edits_align_lines_of_a_text_over_the_cap() {
        let (old, new) = far_words("\n", 900);
        let at =
            |i: usize| offset(new.find(&format!("item{i} ")).unwrap() + format!("item{i} ").len());
        assert!(old.len() * old.len() > CAP);
        assert_eq!(
            edits(&old, &new),
            [splice(at(1), 3, "dog"), splice(at(898), 3, "dog")]
        );
    }

    #[test]
    fn edits_align_words_of_a_line_over_the_cap() {
        let (old, new) = far_words(" ", 150);
        let at =
            |i: usize| offset(new.find(&format!("item{i} ")).unwrap() + format!("item{i} ").len());
        assert!(!old.contains('\n') && old.len() * old.len() > CAP);
        assert_eq!(
            edits(&old, &new),
            [splice(at(1), 3, "dog"), splice(at(148), 3, "dog")]
        );
    }

    fn scattered(lead: char, end: char) -> String {
        let filler: String = "lorem ipsum dolor sit ".chars().cycle().take(998).collect();
        format!("{lead}{filler}{end}\n--\n").repeat(100)
    }

    #[test]
    fn edits_past_the_budget_make_each_run_one_splice() {
        let (old, new) = (scattered('a', 'b'), scattered('A', 'B'));
        // The line table and two character tables fit, and a third doesn't.
        let got = edits_within(&old, &new, CAP, 2_500_000);
        assert_eq!(apply(&old, &got), new);
        let line = |i: u32| i * 1004;
        assert_eq!(
            got[..4],
            [
                splice(line(0), 1, "A"),
                splice(line(0) + 999, 1, "B"),
                splice(line(1), 1, "A"),
                splice(line(1) + 999, 1, "B"),
            ]
        );
        assert_eq!(got.len(), 4 + 98);
        for (i, s) in (2..).zip(&got[4..]) {
            assert_eq!((s.at, s.del), (line(i), 1000));
        }
    }

    #[test]
    fn diff_splice_finds_the_minimal_edit() {
        assert_eq!(diff_splice("same", "same"), None);
        assert_eq!(diff_splice("", "new"), Some(splice(0, 0, "new")));
        assert_eq!(diff_splice("old", ""), Some(splice(0, 3, "")));
        // The prefix match is greedy, so the splice is at "one t|wo t|hree" rather than at the word
        // boundary.
        assert_eq!(
            diff_splice("one three", "one two three"),
            Some(splice(5, 0, "wo t"))
        );
        assert_eq!(
            diff_splice("one two three", "one three"),
            Some(splice(5, 4, ""))
        );
        assert_eq!(diff_splice("abc", "axc"), Some(splice(1, 1, "x")));
        // The suffix must not count bytes the prefix matched.
        assert_eq!(diff_splice("aa", "aaa"), Some(splice(2, 0, "a")));
        assert_eq!(diff_splice("aaa", "aa"), Some(splice(2, 1, "")));
    }

    #[test]
    fn diff_splice_respects_char_boundaries() {
        // é and è are two bytes each, and only their second bytes differ.
        assert_eq!(diff_splice("café", "cafè"), Some(splice(3, 2, "è")));
        assert_eq!(diff_splice("日本語", "日中語"), Some(splice(3, 3, "中")));
    }

    /// Few chars and many repeats, so alignment is often ambiguous.
    fn small_text() -> impl Strategy<Value = String> {
        let c = proptest::sample::select(vec!['a', 'a', 'b', ' ', '\n', '😀']);
        proptest::collection::vec(c, 0..30).prop_map(String::from_iter)
    }

    proptest! {
        /// A small cap and budget make `edits_within` take the line, word and budget paths too.
        #[test]
        fn edits_rebuild_the_new_body(
            old in small_text(),
            new in small_text(),
            cap in prop_oneof![Just(CAP), 0usize..40],
            budget in prop_oneof![Just(BUDGET), 0usize..200],
        ) {
            let got = edits_within(&old, &new, cap, budget);
            prop_assert_eq!(apply(&old, &got), new.as_str());
            let mut end = None;
            for s in &got {
                let (at, to) = (s.at as usize, (s.at + s.del) as usize);
                prop_assert!(end.is_none_or(|end| end < at), "{got:?}");
                prop_assert!(old.is_char_boundary(at) && old.is_char_boundary(to));
                prop_assert_ne!(old.get(at..to), Some(s.insert));
                end = Some(to);
            }
        }

        /// A shared head and tail put the cut at an arbitrary byte, so it can fall inside a char.
        #[test]
        fn a_splice_reproduces_the_new_body(
            head in tricky_text(),
            old_mid in tricky_text(),
            new_mid in tricky_text(),
            tail in tricky_text(),
        ) {
            let old = format!("{head}{old_mid}{tail}");
            let new = format!("{head}{new_mid}{tail}");
            let Some(Splice { at, del, insert }) = diff_splice(&old, &new) else {
                prop_assert_eq!(&old, &new);
                return Ok(());
            };
            let at = at as usize;
            let del = del as usize;
            prop_assert!(at + del <= old.len());
            prop_assert!(old.is_char_boundary(at));
            prop_assert!(old.is_char_boundary(at + del));
            prop_assert!(new.is_char_boundary(at));
            let mut spliced = old.clone();
            spliced.replace_range(at..at + del, insert);
            prop_assert_eq!(spliced, new);
        }
    }
}
