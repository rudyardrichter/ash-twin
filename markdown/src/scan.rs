use crate::tables::{
    CASE_FOLD, CASE_FOLD_LONG, ENTITY_CHARS, ENTITY_CHARS_AT, ENTITY_NAME_AT, ENTITY_NAMES,
    PUNCTUATION, PUNCTUATION_P,
};

pub(crate) fn is_space_or_tab(b: u8) -> bool {
    b == b' ' || b == b'\t'
}

pub(crate) fn is_line_ending(b: u8) -> bool {
    b == b'\n' || b == b'\r'
}

pub(crate) fn is_ascii_punct(b: u8) -> bool {
    b.is_ascii_punctuation()
}

/// Space, tab, line feed, form feed, carriage return, or anything in category Zs.
pub(crate) fn is_unicode_whitespace(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | '\u{c}' | '\r' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}

/// What JavaScript's `String.prototype.trim` removes. A different set would change which note an
/// existing wikilink resolves to.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

pub(crate) fn allowed_scheme(destination: &str) -> bool {
    let Some((scheme, _)) = destination.split_once(':') else {
        return false;
    };
    ["http", "https", "mailto"]
        .iter()
        .any(|s| scheme.eq_ignore_ascii_case(s))
}

/// Anything in the Unicode P or S general categories.
pub(crate) fn is_unicode_punct(c: char) -> bool {
    in_ranges(PUNCTUATION, c)
}

/// What GFM's autolinks count as punctuation.
pub(crate) fn is_gfm_punct(c: char) -> bool {
    c.is_ascii_punctuation() || in_ranges(PUNCTUATION_P, c)
}

fn in_ranges(ranges: &[(u32, u32)], c: char) -> bool {
    let c = u32::from(c);
    ranges
        .binary_search_by(|&(lo, hi)| {
            if hi < c {
                std::cmp::Ordering::Less
            } else if lo > c {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

pub(crate) fn entity(name: &str) -> Option<&'static str> {
    let (mut lo, mut hi) = (0, ENTITY_NAME_AT.len().checked_sub(1)?);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let (key, chars) = entity_at(mid)?;
        match key.as_bytes().cmp(name.as_bytes()) {
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
            std::cmp::Ordering::Equal => return Some(chars),
        }
    }
    None
}

fn entity_at(i: usize) -> Option<(&'static str, &'static str)> {
    let span = |at: &[u16]| Some(usize::from(*at.get(i)?)..usize::from(*at.get(i + 1)?));
    Some((
        ENTITY_NAMES.get(span(ENTITY_NAME_AT)?)?,
        ENTITY_CHARS.get(span(ENTITY_CHARS_AT)?)?,
    ))
}

pub(crate) fn normalize_label(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    let mut pending_space = false;
    for c in label.chars() {
        if matches!(c, ' ' | '\t' | '\n' | '\r') {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        let code = u32::from(c);
        if let Ok(i) = CASE_FOLD.binary_search_by_key(&code, |&(k, _)| k) {
            out.push(
                CASE_FOLD
                    .get(i)
                    .and_then(|&(_, to)| char::from_u32(to))
                    .unwrap_or(c),
            );
        } else if let Ok(i) = CASE_FOLD_LONG.binary_search_by_key(&code, |&(k, _)| k) {
            out.push_str(CASE_FOLD_LONG.get(i).map_or("", |&(_, to)| to));
        } else {
            out.push(c);
        }
    }
    out
}

/// `s[at]` must be `&`.
pub(crate) fn char_ref(s: &[u8], at: usize) -> Option<(usize, String)> {
    let rest = s.get(at + 1..)?;
    if rest.first() == Some(&b'#') {
        let (hex, digits_at) = match rest.get(1) {
            Some(b'x' | b'X') => (true, 2),
            _ => (false, 1),
        };
        let max = if hex { 6 } else { 7 };
        let digits = rest
            .get(digits_at..)?
            .iter()
            .take_while(|b| {
                if hex {
                    b.is_ascii_hexdigit()
                } else {
                    b.is_ascii_digit()
                }
            })
            .count();
        if digits == 0 || digits > max || rest.get(digits_at + digits) != Some(&b';') {
            return None;
        }
        let text = std::str::from_utf8(rest.get(digits_at..digits_at + digits)?).ok()?;
        let code = u32::from_str_radix(text, if hex { 16 } else { 10 }).ok()?;
        let c = if code == 0 {
            '\u{fffd}'
        } else {
            char::from_u32(code).unwrap_or('\u{fffd}')
        };
        return Some((digits_at + digits + 2, c.to_string()));
    }
    let name_len = rest
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric())
        .count();
    if name_len == 0 || name_len > 31 || rest.get(name_len) != Some(&b';') {
        return None;
    }
    let name = std::str::from_utf8(rest.get(..name_len)?).ok()?;
    entity(name).map(|chars| (name_len + 2, chars.to_owned()))
}

pub(crate) fn unescape(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        match bytes.get(i) {
            Some(b'\\') if bytes.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) => {
                out.push_str(s.get(copied..i).unwrap_or_default());
                copied = i + 1;
                i += 2;
            }
            Some(b'&') => {
                if let Some((len, text)) = char_ref(bytes, i) {
                    out.push_str(s.get(copied..i).unwrap_or_default());
                    out.push_str(&text);
                    i += len;
                    copied = i;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    out.push_str(s.get(copied..).unwrap_or_default());
    out
}

pub(crate) fn skip_spaces_and_one_newline(s: &[u8], mut at: usize) -> usize {
    while s.get(at).is_some_and(|&b| is_space_or_tab(b)) {
        at += 1;
    }
    if s.get(at) == Some(&b'\r') {
        at += 1;
        if s.get(at) == Some(&b'\n') {
            at += 1;
        }
    } else if s.get(at) == Some(&b'\n') {
        at += 1;
    } else {
        return at;
    }
    while s.get(at).is_some_and(|&b| is_space_or_tab(b)) {
        at += 1;
    }
    at
}

pub(crate) fn link_destination(s: &[u8], at: usize) -> Option<(usize, std::ops::Range<usize>)> {
    if s.get(at) == Some(&b'<') {
        let mut i = at + 1;
        loop {
            match s.get(i)? {
                b'>' => return Some((i + 1, at + 1..i)),
                b'<' | b'\n' | b'\r' => return None,
                b'\\' if s.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) => i += 2,
                _ => i += 1,
            }
        }
    }
    let mut depth = 0u32;
    let mut i = at;
    while let Some(&b) = s.get(i) {
        match b {
            b'\\' if s.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) => i += 2,
            b'(' => {
                depth += 1;
                if depth > 32 {
                    return None;
                }
                i += 1;
            }
            b')' => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
                i += 1;
            }
            // U+0000 reads as U+FFFD, which isn't a control character.
            b if (b <= b' ' && b != 0) || b == 0x7f => break,
            _ => i += 1,
        }
    }
    (i > at && depth == 0).then_some((i, at..i))
}

pub(crate) fn link_title(s: &[u8], at: usize) -> Option<(usize, std::ops::Range<usize>)> {
    let close = match s.get(at)? {
        b'"' => b'"',
        b'\'' => b'\'',
        b'(' => b')',
        _ => return None,
    };
    let mut i = at + 1;
    let mut line_blank = false;
    loop {
        let b = *s.get(i)?;
        if b == b'\\' && s.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) {
            i += 2;
            line_blank = false;
            continue;
        }
        if b == close {
            return Some((i + 1, at + 1..i));
        }
        if close == b')' && b == b'(' {
            return None;
        }
        if is_line_ending(b) {
            if line_blank {
                return None;
            }
            line_blank = true;
            if b == b'\r' && s.get(i + 1) == Some(&b'\n') {
                i += 1;
            }
        } else if !is_space_or_tab(b) {
            line_blank = false;
        }
        i += 1;
    }
}

pub(crate) fn link_label(s: &[u8], at: usize) -> Option<(usize, std::ops::Range<usize>)> {
    if s.get(at) != Some(&b'[') {
        return None;
    }
    let mut i = at + 1;
    let mut nonblank = false;
    while i - at - 1 <= 1000 {
        let b = *s.get(i)?;
        match b {
            b'\\' if s.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) => {
                nonblank = true;
                i += 2;
                continue;
            }
            b'[' => return None,
            b']' => {
                return (nonblank && i - at - 1 <= 1000).then_some((i + 1, at + 1..i));
            }
            _ => {
                if !b.is_ascii_whitespace() {
                    nonblank = true;
                }
            }
        }
        i += 1;
    }
    None
}

/// `s[at]` must be `<`.
pub(crate) fn uri_autolink(s: &[u8], at: usize) -> Option<usize> {
    let mut i = at + 1;
    if !s.get(i)?.is_ascii_alphabetic() {
        return None;
    }
    i += 1;
    let scheme_start = at + 1;
    while s
        .get(i)
        .is_some_and(|&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
    {
        i += 1;
    }
    let scheme_len = i - scheme_start;
    if !(2..=32).contains(&scheme_len) || s.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    loop {
        match *s.get(i)? {
            b'>' => return Some(i + 1),
            b'<' => return None,
            b if (b <= b' ' && b != 0) || b == 0x7f => return None,
            _ => i += 1,
        }
    }
}

/// `s[at]` must be `<`.
pub(crate) fn email_autolink(s: &[u8], at: usize) -> Option<usize> {
    let mut i = at + 1;
    let local = i;
    while s
        .get(i)
        .is_some_and(|&b| b.is_ascii_alphanumeric() || b".!#$%&'*+/=?^_`{|}~-".contains(&b))
    {
        i += 1;
    }
    if i == local || s.get(i) != Some(&b'@') {
        return None;
    }
    i += 1;
    loop {
        let label = i;
        while s
            .get(i)
            .is_some_and(|&b| b.is_ascii_alphanumeric() || b == b'-')
        {
            i += 1;
        }
        let len = i - label;
        if len == 0 || len > 63 || s.get(label) == Some(&b'-') || s.get(i - 1) == Some(&b'-') {
            return None;
        }
        match s.get(i)? {
            b'.' => i += 1,
            b'>' => return Some(i + 1),
            _ => return None,
        }
    }
}

fn is_tag_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

fn is_tag_name_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

fn html_space(s: &[u8], at: usize) -> (usize, bool) {
    let end = skip_spaces_and_one_newline(s, at);
    (end, end > at)
}

/// `s[at]` must be `<`.
pub(crate) fn open_tag(s: &[u8], at: usize) -> Option<usize> {
    let mut i = at + 1;
    if !is_tag_name_start(*s.get(i)?) {
        return None;
    }
    while s.get(i).is_some_and(|&b| is_tag_name_char(b)) {
        i += 1;
    }
    loop {
        let (after_space, spaced) = html_space(s, i);
        match s.get(after_space)? {
            b'>' => return Some(after_space + 1),
            b'/' => {
                return (s.get(after_space + 1) == Some(&b'>')).then_some(after_space + 2);
            }
            &b if spaced && (b.is_ascii_alphabetic() || b == b'_' || b == b':') => {
                i = after_space + 1;
                while s.get(i).is_some_and(|&b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-')
                }) {
                    i += 1;
                }
                let (before_eq, _) = html_space(s, i);
                if s.get(before_eq) == Some(&b'=') {
                    let (value, _) = html_space(s, before_eq + 1);
                    i = attribute_value(s, value)?;
                }
            }
            _ => return None,
        }
    }
}

fn attribute_value(s: &[u8], at: usize) -> Option<usize> {
    if let q @ (b'"' | b'\'') = *s.get(at)? {
        let mut i = at + 1;
        while *s.get(i)? != q {
            i += 1;
        }
        Some(i + 1)
    } else {
        let mut i = at;
        while s.get(i).is_some_and(|&b| {
            !matches!(
                b,
                b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b'=' | b'<' | b'>' | b'`'
            )
        }) {
            i += 1;
        }
        (i > at).then_some(i)
    }
}

/// `s[at]` must be `<`.
pub(crate) fn closing_tag(s: &[u8], at: usize) -> Option<usize> {
    if s.get(at + 1) != Some(&b'/') || !is_tag_name_start(*s.get(at + 2)?) {
        return None;
    }
    let mut i = at + 3;
    while s.get(i).is_some_and(|&b| is_tag_name_char(b)) {
        i += 1;
    }
    let (i, _) = html_space(s, i);
    (s.get(i) == Some(&b'>')).then_some(i + 1)
}

fn find(s: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    s.get(from..)?
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| from + p)
}

/// Where each of raw HTML's four closers was last found in one subject, so a run of unclosed
/// openers costs one scan of the subject.
#[derive(Default)]
pub(crate) struct HtmlMemo([Closer; 4]);

#[derive(Default, Clone, Copy)]
enum Closer {
    #[default]
    Unsearched,
    At(usize),
    /// Not found from some earlier position to the end, so not from any later one either.
    Absent,
}

impl HtmlMemo {
    fn find(&mut self, s: &[u8], from: usize, closer: usize, needle: &[u8]) -> Option<usize> {
        match self.0[closer] {
            Closer::Absent => return None,
            Closer::At(p) if p >= from => return Some(p),
            _ => {}
        }
        let found = find(s, from, needle);
        self.0[closer] = found.map_or(Closer::Absent, Closer::At);
        found
    }
}

/// `s[at]` must be `<`.
pub(crate) fn inline_html(s: &[u8], at: usize, memo: &mut HtmlMemo) -> Option<usize> {
    match s.get(at + 1)? {
        b'!' => {
            let rest = s.get(at + 2..)?;
            if rest.starts_with(b"--") {
                if rest.get(2) == Some(&b'>') {
                    return Some(at + 5);
                }
                if rest.get(2..4) == Some(b"->") {
                    return Some(at + 6);
                }
                return memo.find(s, at + 4, 0, b"-->").map(|p| p + 3);
            }
            if rest.starts_with(b"[CDATA[") {
                return memo.find(s, at + 9, 1, b"]]>").map(|p| p + 3);
            }
            if rest.first()?.is_ascii_alphabetic() {
                return memo.find(s, at + 3, 2, b">").map(|p| p + 1);
            }
            None
        }
        b'?' => memo.find(s, at + 2, 3, b"?>").map(|p| p + 2),
        b'/' => closing_tag(s, at),
        _ => open_tag(s, at),
    }
}

const BLOCK_TAGS: [&str; 62] = [
    "address",
    "article",
    "aside",
    "base",
    "basefont",
    "blockquote",
    "body",
    "caption",
    "center",
    "col",
    "colgroup",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "frame",
    "frameset",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hr",
    "html",
    "iframe",
    "legend",
    "li",
    "link",
    "main",
    "menu",
    "menuitem",
    "nav",
    "noframes",
    "ol",
    "optgroup",
    "option",
    "p",
    "param",
    "search",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "title",
    "tr",
    "track",
    "ul",
];

const RAW_TAGS: [&str; 4] = ["pre", "script", "style", "textarea"];

fn starts_with_ignore_case(s: &[u8], prefix: &str) -> bool {
    s.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
}

/// Type 7 can't interrupt a paragraph, so `can_be_7` must be false where a paragraph is open.
pub(crate) fn html_block_start(line: &[u8], at: usize, can_be_7: bool) -> Option<u8> {
    let s = line.get(at..)?;
    if s.first() != Some(&b'<') {
        return None;
    }
    let after_name = |name_end: usize, slash_ok: bool| match s.get(name_end) {
        None | Some(b' ' | b'\t' | b'>' | b'\n' | b'\r') => true,
        Some(b'/') => slash_ok && s.get(name_end + 1) == Some(&b'>'),
        _ => false,
    };
    for tag in RAW_TAGS {
        if starts_with_ignore_case(&s[1..], tag) && after_name(1 + tag.len(), false) {
            return Some(1);
        }
    }
    if s.starts_with(b"<!--") {
        return Some(2);
    }
    if s.starts_with(b"<?") {
        return Some(3);
    }
    if s.starts_with(b"<![CDATA[") {
        return Some(5);
    }
    if s.get(1) == Some(&b'!') && s.get(2).is_some_and(u8::is_ascii_alphabetic) {
        return Some(4);
    }
    let name_at = if s.get(1) == Some(&b'/') { 2 } else { 1 };
    let name_len = s.get(name_at..).map_or(0, |r| {
        r.iter().take_while(|&&b| is_tag_name_char(b)).count()
    });
    if name_len > 0 {
        let name = &s[name_at..name_at + name_len];
        if BLOCK_TAGS
            .iter()
            .any(|tag| name.eq_ignore_ascii_case(tag.as_bytes()))
            && after_name(name_at + name_len, true)
        {
            return Some(6);
        }
    }
    if can_be_7 {
        let end = if name_at == 2 {
            closing_tag(s, 0)
        } else {
            let is_raw = RAW_TAGS
                .iter()
                .any(|tag| s[1..=name_len].eq_ignore_ascii_case(tag.as_bytes()));
            if is_raw { None } else { open_tag(s, 0) }
        }?;
        let rest = s.get(end..).unwrap_or_default();
        if rest
            .iter()
            .take_while(|&&b| !is_line_ending(b))
            .all(|&b| is_space_or_tab(b))
        {
            return Some(7);
        }
    }
    None
}

pub(crate) fn html_block_ends(kind: u8, line: &[u8]) -> bool {
    match kind {
        1 => RAW_TAGS.iter().any(|tag| {
            line.windows(tag.len() + 3).any(|w| {
                w.first() == Some(&b'<')
                    && w.get(1) == Some(&b'/')
                    && w.last() == Some(&b'>')
                    && w[2..2 + tag.len()].eq_ignore_ascii_case(tag.as_bytes())
            })
        }),
        2 => find(line, 0, b"-->").is_some(),
        3 => find(line, 0, b"?>").is_some(),
        4 => line.contains(&b'>'),
        5 => find(line, 0, b"]]>").is_some(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_entity_resolves() {
        let count = ENTITY_NAME_AT.len() - 1;
        assert_eq!(
            count, 2125,
            "the WHATWG list has 2125 names that end in `;`"
        );
        let mut last = "";
        for i in 0..count {
            let (name, chars) = entity_at(i).expect("an entry");
            assert!(
                last.as_bytes() < name.as_bytes(),
                "{last} sorts before {name}"
            );
            assert!(!chars.is_empty(), "{name}");
            assert_eq!(entity(name), Some(chars), "{name}");
            last = name;
        }
        assert_eq!(entity("amp"), Some("&"));
        assert_eq!(entity("ngE"), Some("\u{2267}\u{338}"));
        assert_eq!(entity("nope"), None);
    }
}
