//! The `[[…]]` grammar: what counts as a link, and which body bytes a rename splices.
//!
//! The web client parses the same text (`web/src/lib/notes/md.ts`), and the two must agree, or a
//! rewrite edits text the reader is shown as code and leaves alone text the reader follows as a
//! link. `web/src/lib/notes/wikilink-fixtures.json` is the contract; both sides run it.

use std::ops::Range;

use crate::blobs;

/// One `[[…]]` span's target half: the anchor the links table keys on. The range covers the title
/// alone, so the splice leaves the brackets and any `|alias` where the author put them.
#[derive(Debug, PartialEq, Eq)]
pub struct Span {
    pub title: String,
    pub range: Range<usize>,
}

/// A run of body bytes that inline parsing treats as contiguous.
#[derive(Clone, Copy)]
struct Seg<'a> {
    raw: usize,
    text: &'a str,
}

impl<'a> Seg<'a> {
    fn tail(self, at: usize) -> Seg<'a> {
        Seg {
            raw: self.raw + at,
            text: self.text.get(at..).unwrap_or_default(),
        }
    }
}

/// A `]` or a `[[` breaks the `[[…]]` around a title, and a `|` opens a display alias.
pub const BANNED_IN_TITLE: [char; 4] = ['[', ']', '|', '\n'];

#[must_use]
pub fn unlinkable(title: &str) -> bool {
    title.contains(BANNED_IN_TITLE)
}

/// Matches `cleanTitle` (`web/src/lib/notes/title.ts`), which doesn't trim.
#[must_use]
pub fn clean_title(title: &str) -> String {
    let mut clean = String::with_capacity(title.len());
    let mut spaced = false;
    for c in title.chars() {
        if BANNED_IN_TITLE.contains(&c) {
            continue;
        }
        if js_space(c) {
            if !spaced {
                clean.push(' ');
            }
        } else {
            clean.push(c);
        }
        spaced = js_space(c);
    }
    clean
}

/// Bump it with any change to what [`scan`] extracts, so the boot pass (`docs::backfill_links`)
/// rescans every note.
pub(crate) const GRAMMAR: &str = "4";

/// Every `[[…]]` span's target half, in body order.
///
/// Walks blocks the way `parseBlocks` walks them. A paragraph's and a quote's lines join with a
/// space, so a span broken across a soft line break is a link. Its title has the space and its
/// range the raw bytes, so renaming such a link unwraps it.
#[must_use]
pub fn scan(body: &str) -> Vec<Span> {
    let mut lines = Vec::new();
    let mut raw = 0;
    for text in body.split('\n') {
        lines.push(Seg { raw, text });
        raw += text.len() + 1;
    }
    let after = |i: usize| lines.get(i + 1).map(|line| line.text);

    let mut segs = Vec::new();
    let mut joined = String::new();
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(line) = lines.get(i).copied() {
        if is_blank(line.text) {
            i += 1;
        } else if let Some(open) = fence_open(line.text) {
            i += 1;
            while lines
                .get(i)
                .is_some_and(|l| fence_close(l.text).is_none_or(|close| close < open))
            {
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
        } else if let Some(at) = fndef_body(line.text) {
            scan_seg(line.tail(at), &mut out);
            i += 1;
        } else if blobs::is_image_line(line.text) || is_hr(line.text) {
            i += 1;
        } else if let Some(at) = heading_body(line.text) {
            scan_seg(line.tail(at), &mut out);
            i += 1;
        } else if quote_body(line.text).is_some() {
            while let Some(quoted) = lines
                .get(i)
                .and_then(|l| quote_body(l.text).map(|at| l.tail(at)))
            {
                // The lines on either side of a blank quote line join.
                if !is_blank(quoted.text) {
                    segs.push(quoted);
                }
                i += 1;
            }
            scan_join(&segs, &mut joined, &mut out);
            segs.clear();
        } else if list_line(line.text).is_some() {
            while let Some(item) = lines
                .get(i)
                .and_then(|l| list_line(l.text).map(|(at, _)| l.tail(at)))
            {
                let item = task_body(item.text).map_or(item, |at| item.tail(at));
                scan_seg(item, &mut out);
                i += 1;
            }
        } else if let Some(cols) = table_cols(line.text, after(i)) {
            for cell in cells(line) {
                scan_seg(cell, &mut out);
            }
            i += 2;
            while let Some(row) = lines.get(i).copied() {
                if is_blank(row.text) || !row.text.contains('|') || starts_block(row.text, after(i))
                {
                    break;
                }
                for cell in cells(row).into_iter().take(cols) {
                    scan_seg(cell, &mut out);
                }
                i += 1;
            }
        } else {
            segs.push(line);
            i += 1;
            while let Some(more) = lines.get(i).copied() {
                if is_blank(more.text) || starts_block(more.text, after(i)) {
                    break;
                }
                segs.push(more);
                i += 1;
            }
            scan_join(&segs, &mut joined, &mut out);
            segs.clear();
        }
    }
    out
}

fn scan_seg(seg: Seg<'_>, out: &mut Vec<Span>) {
    let raw = seg.raw;
    scan_text(seg.text, &mut |off| raw + off, out);
}

/// A block whose lines join with a space before parsing.
fn scan_join(segs: &[Seg<'_>], joined: &mut String, out: &mut Vec<Span>) {
    let Some((first, rest)) = segs.split_first() else {
        return;
    };
    if rest.is_empty() {
        scan_seg(*first, out);
        return;
    }
    joined.clear();
    joined.push_str(first.text);
    for seg in rest {
        joined.push(' ');
        joined.push_str(seg.text);
    }
    let mut cursor = Cursor::default();
    scan_text(joined, &mut |off| raw_at(segs, off, &mut cursor), out);
}

/// How far into the joined text and its segment list the last offset landed.
#[derive(Default)]
struct Cursor {
    seg: usize,
    joined: usize,
}

/// The body offset a joined offset stands for. The space between two segments maps to the end of
/// the first, so a title that starts or ends at a line break gets the offset of the break. Callers
/// must pass offsets in body order.
fn raw_at(segs: &[Seg<'_>], off: usize, cursor: &mut Cursor) -> usize {
    let Some((last, before)) = segs.split_last() else {
        return off;
    };
    while let Some(seg) = before.get(cursor.seg) {
        if off <= cursor.joined + seg.text.len() {
            return seg.raw + (off - cursor.joined);
        }
        cursor.joined += seg.text.len() + 1;
        cursor.seg += 1;
    }
    last.raw + (off - cursor.joined)
}

/// Mirrors `matchAt`. Code spans, footnote refs, mdlinks and bare URLs are atoms, so a `[[…]]`
/// inside one isn't a link.
///
/// A styled span's body is parsed as a string of its own, so nothing inside one can reach past the
/// closing delimiter.
#[allow(
    clippy::string_slice,
    reason = "every bound is a delimiter position or the end of the text, and delimiters are ASCII"
)]
fn scan_text(text: &str, raw: &mut dyn FnMut(usize) -> usize, out: &mut Vec<Span>) {
    let mut marks = Marks::new(text);
    let mut nested: Vec<(usize, usize)> = Vec::new();
    let mut end = text.len();
    let mut i = 0;
    loop {
        let bounded = &text[..end];
        let mut opened = None;
        let bytes = bounded.as_bytes();
        while i < end {
            let Some(&byte) = bytes.get(i) else {
                break;
            };
            if !opens_inline(byte) {
                i += 1;
                continue;
            }
            match byte {
                b'`' => i = code_end(bounded, i),
                b'[' => {
                    i = match bracket(bounded, i, &mut marks) {
                        Bracket::Link(title, span_end) => {
                            let start = raw(title.start);
                            let stop = raw(title.end);
                            out.push(Span {
                                title: bounded[title].to_owned(),
                                range: start..stop,
                            });
                            span_end
                        }
                        Bracket::Atom(span_end) => span_end,
                        Bracket::Text => i + 1,
                    };
                }
                b'h' => i = url_end(bounded, i).unwrap_or(i + 1),
                _ => match styled(bounded, i, &mut marks) {
                    Some(span) => {
                        opened = Some(span);
                        break;
                    }
                    None => i += 1,
                },
            }
        }
        if let Some((body, span_end)) = opened {
            nested.push((end, span_end));
            end = body.end;
            i = body.start;
        } else if let Some((outer, resume)) = nested.pop() {
            end = outer;
            i = resume;
        } else {
            return;
        }
    }
}

#[allow(
    clippy::indexing_slicing,
    reason = "every index is a byte literal into a 256-entry table"
)]
const OPENS: [bool; 256] = {
    let mut table = [false; 256];
    table[b'`' as usize] = true;
    table[b'[' as usize] = true;
    table[b'h' as usize] = true;
    table[b'*' as usize] = true;
    table[b'_' as usize] = true;
    table[b'~' as usize] = true;
    table
};

fn opens_inline(byte: u8) -> bool {
    OPENS.get(usize::from(byte)).copied().unwrap_or(false)
}

/// Cached so that a run of `[` with nothing closing it costs one scan of the block, not one per
/// bracket.
struct Marks<'a> {
    text: &'a str,
    close: Mark,
    open: Mark,
    paren: Mark,
    space: Mark,
}

#[derive(Default)]
struct Mark {
    from: Option<usize>,
    at: Option<usize>,
}

impl<'a> Marks<'a> {
    /// Pass the whole block, never a styled span's slice of it, so the cache stays valid when the
    /// bound moves. Callers must drop a mark past their own end.
    fn new(text: &'a str) -> Self {
        Self {
            text,
            close: Mark::default(),
            open: Mark::default(),
            paren: Mark::default(),
            space: Mark::default(),
        }
    }

    fn close(&mut self, from: usize) -> Option<usize> {
        seek(self.text, &mut self.close, from, |rest| rest.find(']'))
    }

    fn open(&mut self, from: usize) -> Option<usize> {
        seek(self.text, &mut self.open, from, |rest| rest.find("[["))
    }

    fn paren(&mut self, from: usize) -> Option<usize> {
        seek(self.text, &mut self.paren, from, |rest| rest.find(')'))
    }

    fn space(&mut self, from: usize) -> Option<usize> {
        seek(self.text, &mut self.space, from, |rest| rest.find(js_space))
    }
}

fn seek(
    text: &str,
    mark: &mut Mark,
    from: usize,
    find: impl FnOnce(&str) -> Option<usize>,
) -> Option<usize> {
    if mark.from.is_none_or(|start| from < start) || mark.at.is_some_and(|at| at < from) {
        mark.from = Some(from);
        mark.at = text.get(from..).and_then(find).map(|rel| from + rel);
    }
    mark.at
}

/// The body's range and where the whole span ends.
fn styled(text: &str, at: usize, marks: &mut Marks<'_>) -> Option<(Range<usize>, usize)> {
    let bytes = text.as_bytes();
    let delim = *bytes.get(at)?;
    let doubled = bytes.get(at + 1) == Some(&delim);
    if delim == b'~' {
        return doubled.then(|| span(text, at, delim, 2, marks)).flatten();
    }
    if doubled {
        return span(text, at, delim, 2, marks);
    }
    if delim == b'_' && before(text, at).is_some_and(is_word) {
        return None;
    }
    span(text, at, delim, 1, marks)
}

fn span(
    text: &str,
    at: usize,
    delim: u8,
    width: usize,
    marks: &mut Marks<'_>,
) -> Option<(Range<usize>, usize)> {
    let from = at + width;
    let em = width == 1;
    if em && after(text, from).is_none_or(js_space) {
        return None;
    }
    let close = find_closer(text, from, delim, width, marks)?;
    if close == from || (em && before(text, close).is_some_and(js_space)) {
        return None;
    }
    if em && delim == b'_' && after(text, close + 1).is_some_and(is_word) {
        return None;
    }
    Some((from..close, close + width))
}

/// Code spans and bracketed runs are atoms, so a `**` or `~~` inside one can't cut a link in half.
/// A lone `delim` byte that doesn't open the closer aborts the search, so `**a * b**` stays
/// literal.
fn find_closer(
    text: &str,
    from: usize,
    delim: u8,
    width: usize,
    marks: &mut Marks<'_>,
) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        match bytes.get(i) {
            Some(&c) if c == delim => {
                return (width == 1 || bytes.get(i + 1) == Some(&delim)).then_some(i);
            }
            Some(b'[') => i = bracket_end(text, i, marks).max(i + 1),
            Some(b'`') => {
                let end = code_end(text, i);
                i = if end > i + 1 { end } else { i + 1 };
            }
            _ => i += 1,
        }
    }
    None
}

/// Index just past the bracketed run at `at`, or `at` when the bracket opens nothing. A span skips
/// any bracketed run, not only a link, or `**a [x](javascript:alert**1) b**` would close inside the
/// target.
fn bracket_end(text: &str, at: usize, marks: &mut Marks<'_>) -> usize {
    let bytes = text.as_bytes();
    let end = text.len();
    if bytes.get(at + 1) == Some(&b'[') {
        return wiki_span(text, at, marks).map_or(at, |(_, span_end)| span_end);
    }
    let Some(close) = marks.close(at + 1).filter(|&close| close < end) else {
        return at;
    };
    if find_from(text, at + 1, '[').is_some_and(|nested| nested < close) {
        return at;
    }
    if bytes.get(close + 1) != Some(&b'(') {
        return close + 1;
    }
    match marks.paren(close + 2).filter(|&paren| paren < end) {
        Some(paren) if marks.space(close + 2).is_none_or(|space| space > paren) => paren + 1,
        _ => close + 1,
    }
}

fn find_from(text: &str, at: usize, needle: char) -> Option<usize> {
    Some(at + text.get(at..)?.find(needle)?)
}

fn before(text: &str, at: usize) -> Option<char> {
    text.get(..at)?.chars().next_back()
}

fn after(text: &str, at: usize) -> Option<char> {
    text.get(at..)?.chars().next()
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

enum Bracket {
    /// The target half's range, and where the whole span ends.
    Link(Range<usize>, usize),
    /// A run that parses as something else, with no link in it.
    Atom(usize),
    /// Nothing opens here, so the scan resumes one byte on.
    Text,
}

/// The first match wins, as in the client, so a matched `[[…]]` with no target half is plain text,
/// never an mdlink.
fn bracket(text: &str, at: usize, marks: &mut Marks<'_>) -> Bracket {
    if let Some((inner, end)) = wiki_span(text, at, marks) {
        return title_of(text, inner).map_or(Bracket::Text, |title| Bracket::Link(title, end));
    }
    if let Some(end) = fnref_end(text, at, marks) {
        return Bracket::Atom(end);
    }
    mdlink_end(text, at, marks).map_or(Bracket::Text, Bracket::Atom)
}

/// The inner text of the `[[…]]` at `at` and the byte just past it. The target may contain `[` but
/// not `[[`, so an unclosed `[[` doesn't swallow the link after it.
fn wiki_span(text: &str, at: usize, marks: &mut Marks<'_>) -> Option<(Range<usize>, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(at + 1) != Some(&b'[') {
        return None;
    }
    let inner = at + 2;
    let close = marks.close(inner).filter(|&close| close < text.len())?;
    (close > inner
        && bytes.get(close + 1) == Some(&b']')
        && marks.open(inner).is_none_or(|open| open > close))
    .then_some((inner..close, close + 2))
}

/// A piped target is trimmed, so a rename keeps the author's spacing. An unpiped span is taken
/// verbatim, because trimming it would change the anchors of existing links.
#[allow(
    clippy::string_slice,
    reason = "the pipe is ASCII and trim only cuts whole chars"
)]
fn title_of(text: &str, inner: Range<usize>) -> Option<Range<usize>> {
    let span = &text[inner.clone()];
    let Some(bar) = span.find('|') else {
        return Some(inner);
    };
    let target = &span[..bar];
    let trimmed = target.trim_matches(js_space);
    if trimmed.is_empty() {
        return None;
    }
    let start = inner.start + (target.len() - target.trim_start_matches(js_space).len());
    Some(start..start + trimmed.len())
}

fn code_end(text: &str, at: usize) -> usize {
    text.get(at + 1..)
        .and_then(|rest| rest.find('`'))
        .filter(|&rel| rel > 0)
        .map_or(at + 1, |rel| at + rel + 2)
}

/// A trailing `:` makes it a definition instead, which is a block, not an inline atom.
fn fnref_end(text: &str, at: usize, marks: &mut Marks<'_>) -> Option<usize> {
    if text.as_bytes().get(at + 1) != Some(&b'^') {
        return None;
    }
    let label = at + 2;
    let close = marks.close(label).filter(|&close| close < text.len())?;
    (close > label
        && marks.space(label).is_none_or(|space| space > close)
        && text.as_bytes().get(close + 1) != Some(&b':'))
    .then_some(close + 1)
}

fn mdlink_end(text: &str, at: usize, marks: &mut Marks<'_>) -> Option<usize> {
    let text_end = text.len();
    let close = marks.close(at + 1).filter(|&close| close < text_end)?;
    if text.get(at + 1..close)?.contains('[') {
        return None;
    }
    let url = text.get(close + 1..)?.strip_prefix('(')?;
    let from = close + 2 + scheme_len(url)?;
    let paren = marks.paren(from).filter(|&paren| paren < text_end)?;
    (close > at + 1 && paren > from && marks.space(from).is_none_or(|space| space > paren))
        .then_some(paren + 1)
}

/// The client leaves trailing punctuation out of the URL, but that tail can't contain `[`, so
/// skipping the whole match finds the same links.
fn url_end(text: &str, at: usize) -> Option<usize> {
    let url = text.get(at..)?;
    let scheme = scheme_len(url)?;
    let rest = url.get(scheme..)?;
    let len = rest
        .find(|c: char| js_space(c) || c == '<' || c == '>' || c == '`')
        .unwrap_or(rest.len());
    (len > 0).then_some(at + scheme + len)
}

fn scheme_len(url: &str) -> Option<usize> {
    ["https://", "http://"]
        .into_iter()
        .find(|scheme| url.starts_with(scheme))
        .map(str::len)
}

/// JS `\s` and `String.trim`, which every client pattern uses. The BOM is space there and U+0085
/// isn't, the other way round from Rust. `derived_title` in docs.rs splits a first line on this
/// set, so a change here also changes note titles.
pub(crate) fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn is_blank(text: &str) -> bool {
    text.chars().all(js_space)
}

/// JS `.` matches none of these characters, so a block pattern ending in `(.*)$` doesn't match a
/// line that contains one, and the line stays prose.
fn has_terminator(text: &str) -> bool {
    text.contains(['\r', '\u{2028}', '\u{2029}'])
}

/// Mirrors `FENCE_RE` in `web/src/lib/notes/md.ts`, where "``` lang" (with a space) is prose.
#[allow(
    clippy::string_slice,
    reason = "ticks counts leading ASCII backticks, so it is a char boundary"
)]
fn fence_open(line: &str) -> Option<usize> {
    let ticks = line.bytes().take_while(|&b| b == b'`').count();
    if ticks < 3 {
        return None;
    }
    let rest = &line[ticks..];
    let info_end = rest
        .find(|c: char| c == '`' || js_space(c))
        .unwrap_or(rest.len());
    rest[info_end..].chars().all(js_space).then_some(ticks)
}

/// Mirrors `FENCE_CLOSE_RE`.
#[allow(
    clippy::string_slice,
    reason = "ticks counts leading ASCII backticks, so it is a char boundary"
)]
fn fence_close(line: &str) -> Option<usize> {
    let ticks = line.bytes().take_while(|&b| b == b'`').count();
    (ticks >= 3 && line[ticks..].chars().all(js_space)).then_some(ticks)
}

fn heading_body(line: &str) -> Option<usize> {
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let spaces = line
        .get(hashes..)?
        .bytes()
        .take_while(|&b| b == b' ')
        .count();
    let at = hashes + spaces;
    (spaces > 0 && !has_terminator(line.get(at..)?)).then_some(at)
}

/// A thematic break, which has no text to link from.
fn is_hr(line: &str) -> bool {
    let indent = line.bytes().take_while(|&b| b == b' ').count();
    let Some(rest) = line.get(indent..) else {
        return false;
    };
    let Some(marker) = rest.bytes().next() else {
        return false;
    };
    let run = rest.bytes().take_while(|&b| b == marker).count();
    indent <= 3
        && matches!(marker, b'-' | b'*' | b'_')
        && run >= 3
        && rest.get(run..).is_some_and(is_blank)
}

fn quote_body(line: &str) -> Option<usize> {
    let indent = line.bytes().take_while(|&b| b == b' ').count();
    let bytes = line.as_bytes();
    if indent > 3 || bytes.get(indent) != Some(&b'>') {
        return None;
    }
    let at = indent + 1 + usize::from(bytes.get(indent + 1) == Some(&b' '));
    (!has_terminator(line.get(at..)?)).then_some(at)
}

/// Where a list item's text starts, with the ordered marker's digits when it has them.
fn list_line(line: &str) -> Option<(usize, Option<&str>)> {
    let indent = line.find(|c: char| !js_space(c)).unwrap_or(line.len());
    let rest = line.get(indent..)?;
    let (marker, ord) = match rest.bytes().next()? {
        b'-' | b'*' | b'+' => (1, None),
        b'0'..=b'9' => {
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            if !matches!(rest.as_bytes().get(digits), Some(b'.' | b')')) {
                return None;
            }
            (digits + 1, Some(rest.get(..digits)?))
        }
        _ => return None,
    };
    let at = indent + marker + 1;
    (rest.as_bytes().get(marker) == Some(&b' ') && !has_terminator(line.get(at..)?))
        .then_some((at, ord))
}

/// Where a task item's text starts, past its `[ ]` or `[x]` marker.
fn task_body(item: &str) -> Option<usize> {
    let bytes = item.as_bytes();
    if bytes.first() != Some(&b'[')
        || !matches!(bytes.get(1), Some(b' ' | b'x' | b'X'))
        || bytes.get(2) != Some(&b']')
    {
        return None;
    }
    let tail = match bytes.get(3) {
        None => return Some(item.len()),
        Some(b' ') => item.get(4..)?,
        Some(_) => return None,
    };
    (!has_terminator(tail)).then_some(4)
}

/// Where a footnote definition's text starts.
fn fndef_body(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    if bytes.first() != Some(&b'[') || bytes.get(1) != Some(&b'^') {
        return None;
    }
    let rest = line.get(2..)?;
    let label = rest.find(|c: char| c == ']' || js_space(c))?;
    if label == 0
        || rest.as_bytes().get(label) != Some(&b']')
        || rest.as_bytes().get(label + 1) != Some(&b':')
    {
        return None;
    }
    let at = 2 + label + 2 + usize::from(rest.as_bytes().get(label + 2) == Some(&b' '));
    (!has_terminator(line.get(at..)?)).then_some(at)
}

/// Pipes can't be escaped and split a cell wherever they are, so a `[[Title|alias]]` in a table
/// isn't a link.
fn cells(row: Seg<'_>) -> Vec<Seg<'_>> {
    let mut at = row.text.len() - row.text.trim_start_matches(js_space).len();
    let mut body = row.text.trim_matches(js_space);
    if let Some(rest) = body.strip_prefix('|') {
        body = rest;
        at += 1;
    }
    let mut out = Vec::new();
    for cell in body.strip_suffix('|').unwrap_or(body).split('|') {
        out.push(Seg {
            raw: row.raw + at + (cell.len() - cell.trim_start_matches(js_space).len()),
            text: cell.trim_matches(js_space),
        });
        at += cell.len() + 1;
    }
    out
}

fn table_cols(line: &str, next: Option<&str>) -> Option<usize> {
    let next = next?;
    if !line.contains('|') || !next.contains('-') {
        return None;
    }
    let delim = cells(Seg { raw: 0, text: next });
    let cols = cells(Seg { raw: 0, text: line }).len();
    (delim.len() == cols && delim.iter().all(|cell| is_delim_cell(cell.text))).then_some(cols)
}

fn is_delim_cell(cell: &str) -> bool {
    let dashes = cell.strip_prefix(':').unwrap_or(cell);
    let dashes = dashes.strip_suffix(':').unwrap_or(dashes);
    !dashes.is_empty() && dashes.bytes().all(|b| b == b'-')
}

/// Every block marker is ASCII.
fn opens_anything(line: &str) -> bool {
    match line.as_bytes().first() {
        Some(byte) if byte.is_ascii() => {
            matches!(
                byte,
                b'-' | b'*' | b'+' | b'0'..=b'9' | b'`' | b'#' | b'>' | b'[' | b'_' | b'!' | b'|'
            ) || js_space(char::from(*byte))
        }
        Some(_) => line.chars().next().is_some_and(js_space),
        None => false,
    }
}

/// Whether this line ends the paragraph above it.
fn starts_block(line: &str, next: Option<&str>) -> bool {
    if !opens_anything(line) {
        return false;
    }
    if table_cols(line, next).is_some() {
        return true;
    }
    // Of the ordered markers, only `1.` or `1)` may interrupt a paragraph, so a line starting
    // "1984. " stays prose.
    if let Some((_, ord)) = list_line(line) {
        return ord.is_none_or(|digits| digits == "1");
    }
    fence_open(line).is_some()
        || heading_body(line).is_some()
        || is_hr(line)
        || quote_body(line).is_some()
        || fndef_body(line).is_some()
        || blobs::is_image_line(line)
}

#[cfg(test)]
pub(crate) mod tests {
    use proptest::prelude::*;

    use super::*;

    #[test]
    fn a_title_is_unlinkable_when_no_span_can_target_it() {
        for title in ["a[b", "a]b", "a|b", "a\nb"] {
            assert!(unlinkable(title), "{title}");
        }
        assert!(!unlinkable("Two registers · one surface"));
    }

    #[test]
    fn cleaning_a_title_matches_the_client() {
        assert_eq!(clean_title("a | b"), "a b");
        assert_eq!(clean_title("a|b"), "ab");
        assert_eq!(clean_title("TODO [urgent] | later"), "TODO urgent later");
        assert_eq!(clean_title("two\nlines"), "twolines");
        assert_eq!(clean_title("a \n b"), "a b");
        assert_eq!(clean_title("  a  "), " a ");
        assert_eq!(clean_title("|||"), "");
        assert_eq!(
            clean_title("Two registers · one surface"),
            "Two registers · one surface"
        );
    }

    #[derive(serde::Deserialize)]
    struct Fixture {
        name: String,
        input: String,
        links: Vec<Link>,
    }

    #[derive(serde::Deserialize)]
    struct Link {
        title: String,
        start: usize,
        end: usize,
    }

    /// The client runs these too (`wikilink-fixtures.spec.ts`). Only this side checks byte ranges.
    #[test]
    fn the_shared_fixtures_pin_every_title_and_range() {
        let fixtures: Vec<Fixture> = serde_json::from_str(include_str!(
            "../../web/src/lib/notes/wikilink-fixtures.json"
        ))
        .expect("wikilink fixtures parse");
        assert!(fixtures.len() > 40);
        for fixture in fixtures {
            let found: Vec<(String, usize, usize)> = scan(&fixture.input)
                .into_iter()
                .map(|span| (span.title, span.range.start, span.range.end))
                .collect();
            let want: Vec<(String, usize, usize)> = fixture
                .links
                .into_iter()
                .map(|link| (link.title, link.start, link.end))
                .collect();
            assert_eq!(found, want, "{}", fixture.name);
        }
    }

    #[test]
    fn splicing_a_range_renames_the_title_alone() {
        let body = "see [[Design\nNotes|the notes]] here";
        let span = scan(body).pop().expect("one link");
        assert_eq!(span.title, "Design Notes");
        let mut renamed = body.to_owned();
        renamed.replace_range(span.range, "Plans");
        assert_eq!(renamed, "see [[Plans|the notes]] here");
    }

    /// Delimiters are whole fragments, because a closed `[[…]]` span assembled one char at a time
    /// occurs too rarely to test anything.
    pub(crate) fn tricky_text() -> impl Strategy<Value = String> {
        let fragment = prop_oneof![
            4 => proptest::sample::select(vec![
                "[[", "]]", "[", "]", "|", "`", "```", "*", "#", "- ", " ", "\n", "note",
            ])
            .prop_map(str::to_owned),
            1 => proptest::sample::select(vec![
                '\r', '\t', '\u{85}', '\u{a0}', '\u{feff}', '\u{2028}', '\u{300}', '\u{5bf}',
                '…', '🌱', '\u{10ffff}',
            ])
            .prop_map(|c| c.to_string()),
            1 => proptest::char::range(' ', '~').prop_map(|c| c.to_string()),
            1 => any::<char>().prop_map(|c| c.to_string()),
        ];
        proptest::collection::vec(fragment, 0..40).prop_map(|parts| parts.concat())
    }

    /// A line that closes a fence occurs too rarely in [`tricky_text`] alone to test.
    fn fence_line() -> impl Strategy<Value = String> {
        let tail = prop_oneof![
            1 => proptest::sample::select(vec![
                "", " ", "  \t", "rust", " rust", "rust ", "`", "``` ", "\u{a0}", "\u{feff}",
                "\u{85}",
            ])
            .prop_map(str::to_owned),
            1 => tricky_text(),
        ];
        (0usize..6, tail).prop_map(|(ticks, tail)| format!("{}{tail}", "`".repeat(ticks)))
    }

    proptest! {
        /// The scan must consume a fence's closing line.
        #[test]
        fn a_fence_close_is_also_a_fence_open(line in fence_line()) {
            let ticks = line.bytes().take_while(|&b| b == b'`').count();
            if let Some(open) = fence_open(&line) {
                prop_assert!(open >= 3);
                prop_assert_eq!(open, ticks);
            }
            if let Some(close) = fence_close(&line) {
                prop_assert_eq!(close, ticks);
                prop_assert_eq!(fence_open(&line), Some(close));
            }
        }

        /// The links table keys on each span's title.
        #[test]
        fn spans_are_whole_targets(body in tricky_text()) {
            let spans = scan(&body);
            prop_assert!(spans.len() <= body.matches("[[").count());
            for span in spans {
                prop_assert!(!span.title.is_empty());
                prop_assert!(!span.title.contains('\n'));
                prop_assert!(!span.title.contains(']'));
                prop_assert!(!span.title.contains("[["));
                prop_assert!(!span.title.contains('|'));
                prop_assert!(span.range.end <= body.len());
                prop_assert!(body.is_char_boundary(span.range.start));
                prop_assert!(body.is_char_boundary(span.range.end));
                // A joined space stands for a line break and whatever marker followed it, so the
                // raw span is never shorter than its title.
                let raw = body.get(span.range).map(|raw| raw.chars().count());
                prop_assert!(raw.is_some_and(|raw| raw >= span.title.chars().count()));
            }
        }
    }
}
