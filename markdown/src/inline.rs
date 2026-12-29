use std::collections::HashMap;

use crate::Options;
use crate::block::Definition;
use std::ops::Range;

use crate::scan::{
    HtmlMemo, allowed_scheme, char_ref, email_autolink, inline_html, is_ascii_punct, is_gfm_punct,
    is_js_space, is_space_or_tab, is_unicode_punct, is_unicode_whitespace, link_destination,
    link_title, normalize_label, skip_spaces_and_one_newline, unescape, uri_autolink,
};
use crate::tree::{
    Code, FootnoteReference, Image, Kind, Link, LinkForm, NIL, NodeId, Tree, WikiLink,
};

type LinkTail = (String, Range<usize>, Option<String>, LinkForm, usize);

const NONE: usize = usize::MAX;
const MAX_BACKTICKS: usize = 1000;

pub(crate) struct Context<'r> {
    pub opts: Options,
    pub definitions: &'r HashMap<String, Definition>,
    pub footnotes: &'r HashMap<String, NodeId>,
}

/// One source line's run of the subject. `buf` bytes from `buf_at` come from the source at
/// `src_at`.
#[derive(Clone, Copy)]
struct Seg {
    buf_at: usize,
    src_at: usize,
}

struct Delim {
    node: NodeId,
    ch: u8,
    count: usize,
    orig: usize,
    can_open: bool,
    can_close: bool,
    prev: usize,
    next: usize,
}

struct Bracket {
    node: NodeId,
    at: usize,
    image: bool,
    /// When set, its text can't be a reference label.
    opened_after: bool,
    delim_bottom: usize,
}

#[derive(Default)]
pub(crate) struct Scratch {
    buf: Vec<u8>,
    segs: Vec<Seg>,
    delims: Vec<Delim>,
    brackets: Vec<Bracket>,
    /// Where the last run of each length of backticks starts, by length. A length past its end
    /// wasn't seen.
    backticks: Vec<usize>,
}

struct Subject<'s, 't, 'a, 'r> {
    tree: &'t mut Tree<'a>,
    ctx: &'r Context<'r>,
    leaf: NodeId,
    s: &'s mut Scratch,
    pos: usize,
    text_start: usize,
    last_delim: usize,
    in_cell: bool,
    scanned_backticks: bool,
    html_memo: HtmlMemo,
    /// Every link opener below this index in the bracket stack is inactive.
    link_floor: usize,
}

pub(crate) fn parse_leaf(
    tree: &mut Tree<'_>,
    leaf: NodeId,
    ctx: &Context<'_>,
    scratch: &mut Scratch,
) {
    let lines = tree.lines(leaf);
    if lines.is_empty() {
        return;
    }
    scratch.buf.clear();
    scratch.segs.clear();
    scratch.delims.clear();
    scratch.brackets.clear();
    scratch.backticks.clear();
    let src = tree.source().as_bytes();
    let count = lines.len();
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            scratch.buf.push(b'\n');
        }
        let mut end = line.end;
        if i + 1 == count {
            while end > line.content && is_space_or_tab(src[end - 1]) {
                end -= 1;
            }
        }
        scratch.segs.push(Seg {
            buf_at: scratch.buf.len(),
            src_at: line.content,
        });
        scratch.buf.extend_from_slice(&src[line.content..end]);
    }
    let in_cell = matches!(tree.node(leaf).kind, Kind::TableCell);
    let mut subject = Subject {
        tree,
        ctx,
        leaf,
        s: scratch,
        pos: 0,
        text_start: 0,
        last_delim: NONE,
        in_cell,
        scanned_backticks: false,
        html_memo: HtmlMemo::default(),
        link_floor: 0,
    };
    subject.run();
}

impl Subject<'_, '_, '_, '_> {
    fn src(&self, b: usize) -> usize {
        let segs = &self.s.segs;
        let i = segs
            .partition_point(|seg| seg.buf_at <= b)
            .saturating_sub(1);
        let seg = segs[i];
        seg.src_at + (b - seg.buf_at)
    }

    fn at(&self, i: usize) -> Option<u8> {
        self.s.buf.get(i).copied()
    }

    fn add(&mut self, kind: Kind, from: usize, to: usize) -> NodeId {
        let (start, end) = (self.src(from), self.src(to));
        self.tree.add(self.leaf, kind, start, end)
    }

    fn flush_text(&mut self, to: usize) {
        if to > self.text_start {
            self.add(Kind::Text, self.text_start, to);
        }
        self.text_start = to;
    }

    fn run(&mut self) {
        let len = self.s.buf.len();
        while self.pos < len {
            let c = self.s.buf[self.pos];
            let handled = match c {
                b'\n' => self.newline(),
                b'\\' => self.backslash(),
                b'`' => self.backticks(),
                b'*' | b'_' => self.delim_run(c),
                b'~' if self.ctx.opts.strikethrough => self.delim_run(c),
                b'[' => self.open_bracket(),
                b'!' => self.bang(),
                b']' => self.close_bracket(),
                b'<' => self.angle(),
                b'&' => self.entity(),
                b':' if self.ctx.opts.autolinks => self.url_autolink(),
                b'w' if self.ctx.opts.autolinks => self.www_autolink(),
                _ => false,
            };
            if !handled {
                self.pos += 1;
            }
        }
        self.flush_text(len);
        self.process_emphasis(NONE);
        merge_text(self.tree, self.leaf);
        if self.ctx.opts.autolinks {
            text_links(self.tree, self.leaf);
        }
        if matches!(self.tree.node(self.leaf).kind, Kind::Paragraph) {
            mark_alone_images(self.tree, self.leaf);
        }
    }

    fn newline(&mut self) -> bool {
        let nl = self.pos;
        let buf = &self.s.buf;
        let mut trimmed = nl;
        while trimmed > self.text_start && is_space_or_tab(buf[trimmed - 1]) {
            trimmed -= 1;
        }
        let hard = nl >= 2 && buf[nl - 1] == b' ' && buf[nl - 2] == b' ';
        self.flush_text(trimmed);
        let kind = if hard {
            Kind::HardBreak
        } else {
            Kind::SoftBreak
        };
        self.add(kind, trimmed, nl + 1);
        self.pos = nl + 1;
        self.text_start = self.pos;
        true
    }

    fn backslash(&mut self) -> bool {
        let at = self.pos;
        match self.at(at + 1) {
            Some(b'\n') => {
                self.flush_text(at);
                self.add(Kind::HardBreak, at, at + 2);
                self.pos = at + 2;
                self.text_start = self.pos;
                true
            }
            Some(b) if is_ascii_punct(b) => {
                self.flush_text(at);
                self.add(Kind::Escape, at, at + 2);
                self.pos = at + 2;
                self.text_start = self.pos;
                true
            }
            _ => false,
        }
    }

    fn backticks(&mut self) -> bool {
        let start = self.pos;
        let buf = &self.s.buf;
        let ticks = buf[start..].iter().take_while(|&&b| b == b'`').count();
        let after_open = start + ticks;
        let close = self.closing_backticks(after_open, ticks);
        let Some(close) = close else {
            self.pos = after_open;
            return true;
        };
        self.flush_text(start);
        let raw = &self.s.buf[after_open..close];
        let mut text: String = String::from_utf8_lossy(raw)
            .chars()
            .map(|c| if c == '\n' { ' ' } else { c })
            .collect();
        if self.in_cell {
            text = text.replace("\\|", "|");
        }
        if text.len() >= 2
            && text.starts_with(' ')
            && text.ends_with(' ')
            && text.bytes().any(|b| b != b' ')
        {
            text.pop();
            text.remove(0);
        }
        self.add(Kind::Code(Code { text }), start, close + ticks);
        self.pos = close + ticks;
        self.text_start = self.pos;
        true
    }

    fn closing_backticks(&mut self, from: usize, ticks: usize) -> Option<usize> {
        if ticks > MAX_BACKTICKS {
            return None;
        }
        if self.scanned_backticks && self.s.backticks.get(ticks).is_none_or(|&last| last <= from) {
            return None;
        }
        let buf = &self.s.buf;
        let mut i = from;
        while i < buf.len() {
            if buf[i] != b'`' {
                i += 1;
                continue;
            }
            let run = buf[i..].iter().take_while(|&&b| b == b'`').count();
            // A search that returns early must never lower the last start of a run length, so
            // take the max.
            if run <= MAX_BACKTICKS {
                let memo = &mut self.s.backticks;
                if memo.len() <= run {
                    memo.resize(run + 1, 0);
                }
                memo[run] = memo[run].max(i);
            }
            if run == ticks {
                return Some(i);
            }
            i += run;
        }
        self.scanned_backticks = true;
        None
    }

    fn char_before(&self, at: usize) -> char {
        if at == 0 {
            return '\n';
        }
        let buf = &self.s.buf;
        let mut start = at - 1;
        while start > 0 && (buf[start] & 0xC0) == 0x80 {
            start -= 1;
        }
        std::str::from_utf8(&buf[start..at])
            .ok()
            .and_then(|s| s.chars().next())
            .map_or('\n', replace_nul)
    }

    fn char_after(&self, at: usize) -> char {
        let buf = &self.s.buf;
        if at >= buf.len() {
            return '\n';
        }
        let len = match buf[at] {
            b if b < 0x80 => 1,
            b if b >= 0xF0 => 4,
            b if b >= 0xE0 => 3,
            _ => 2,
        };
        std::str::from_utf8(&buf[at..(at + len).min(buf.len())])
            .ok()
            .and_then(|s| s.chars().next())
            .map_or('\n', replace_nul)
    }

    fn delim_run(&mut self, c: u8) -> bool {
        let start = self.pos;
        let count = self.s.buf[start..].iter().take_while(|&&b| b == c).count();
        let before = self.char_before(start);
        let after = self.char_after(start + count);
        let space_after = is_unicode_whitespace(after);
        let space_before = is_unicode_whitespace(before);
        let punct_after = is_unicode_punct(after);
        let punct_before = is_unicode_punct(before);
        let left = !space_after && (!punct_after || space_before || punct_before);
        let right = !space_before && (!punct_before || space_after || punct_after);
        let (can_open, can_close) = if c == b'_' {
            (
                left && (!right || punct_before),
                right && (!left || punct_after),
            )
        } else {
            (left, right)
        };
        self.flush_text(start);
        let node = self.add(Kind::Text, start, start + count);
        self.pos = start + count;
        self.text_start = self.pos;
        let usable = c != b'~' || ((can_open || can_close) && count <= 2);
        if usable && (can_open || can_close) {
            let index = self.s.delims.len();
            self.s.delims.push(Delim {
                node,
                ch: c,
                count,
                orig: count,
                can_open,
                can_close,
                prev: self.last_delim,
                next: NONE,
            });
            if self.last_delim != NONE {
                self.s.delims[self.last_delim].next = index;
            }
            self.last_delim = index;
        }
        true
    }

    fn remove_delim(&mut self, index: usize) {
        let (prev, next) = (self.s.delims[index].prev, self.s.delims[index].next);
        if prev != NONE {
            self.s.delims[prev].next = next;
        }
        if next == NONE {
            self.last_delim = prev;
        } else {
            self.s.delims[next].prev = prev;
        }
    }

    fn process_emphasis(&mut self, bottom: usize) {
        // Without this return, the walk below would cross every delimiter under `bottom`.
        if self.last_delim == bottom {
            return;
        }
        let mut openers_bottom = [bottom; 18];
        let mut closer = self.last_delim;
        while closer != NONE && self.s.delims[closer].prev != bottom {
            closer = self.s.delims[closer].prev;
        }
        if closer != NONE && closer == bottom {
            closer = NONE;
        }
        while closer != NONE {
            let (ch, can_close, can_open, orig) = {
                let d = &self.s.delims[closer];
                (d.ch, d.can_close, d.can_open, d.orig)
            };
            if !can_close {
                closer = self.s.delims[closer].next;
                continue;
            }
            let base = match ch {
                b'_' => 0,
                b'*' => 6,
                _ => 12,
            };
            let slot = base + if can_open { 3 } else { 0 } + orig % 3;
            let mut opener = self.s.delims[closer].prev;
            let mut found = false;
            while opener != NONE && opener != bottom && opener != openers_bottom[slot] {
                let o = &self.s.delims[opener];
                let odd =
                    (can_open || o.can_close) && orig % 3 != 0 && (o.orig + orig).is_multiple_of(3);
                if o.ch == ch && o.can_open && !odd {
                    found = true;
                    break;
                }
                opener = o.prev;
            }
            let old_closer = closer;
            if found {
                closer = if ch == b'~' {
                    self.insert_strikethrough(opener, closer)
                } else {
                    self.insert_emphasis(opener, closer)
                };
            } else {
                closer = self.s.delims[closer].next;
                openers_bottom[slot] = self.s.delims[old_closer].prev;
                if !self.s.delims[old_closer].can_open {
                    self.remove_delim(old_closer);
                }
            }
        }
        while self.last_delim != NONE && self.last_delim != bottom {
            self.remove_delim(self.last_delim);
        }
    }

    fn insert_emphasis(&mut self, opener: usize, closer: usize) -> usize {
        let use_delims = if self.s.delims[closer].count >= 2 && self.s.delims[opener].count >= 2 {
            2
        } else {
            1
        };
        let opener_node = self.s.delims[opener].node;
        let closer_node = self.s.delims[closer].node;
        self.s.delims[opener].count -= use_delims;
        self.s.delims[closer].count -= use_delims;
        self.tree.node_mut(opener_node).end -= use_delims;
        let start = self.tree.node(opener_node).end;
        let end = self.tree.node(closer_node).start + use_delims;
        self.tree.node_mut(closer_node).start += use_delims;
        let kind = if use_delims == 1 {
            Kind::Emphasis
        } else {
            Kind::Strong
        };
        let emph = self.tree.push(kind, start, end);
        let first = self.tree.node(opener_node).next;
        self.tree.insert_after(opener_node, emph);
        self.tree.adopt_run(emph, first, closer_node);
        let mut d = self.s.delims[closer].prev;
        while d != NONE && d != opener {
            let prev = self.s.delims[d].prev;
            self.remove_delim(d);
            d = prev;
        }
        if self.s.delims[opener].count == 0 {
            self.tree.unlink(opener_node);
            self.remove_delim(opener);
        }
        if self.s.delims[closer].count == 0 {
            self.tree.unlink(closer_node);
            let next = self.s.delims[closer].next;
            self.remove_delim(closer);
            next
        } else {
            closer
        }
    }

    fn insert_strikethrough(&mut self, opener: usize, closer: usize) -> usize {
        let next = self.s.delims[closer].next;
        let opener_node = self.s.delims[opener].node;
        let closer_node = self.s.delims[closer].node;
        if self.s.delims[opener].count == self.s.delims[closer].count {
            let start = self.tree.node(opener_node).start;
            let end = self.tree.node(closer_node).end;
            let strike = self.tree.push(Kind::Strikethrough, start, end);
            let first = self.tree.node(opener_node).next;
            self.tree.insert_after(opener_node, strike);
            self.tree.adopt_run(strike, first, closer_node);
            self.tree.unlink(opener_node);
            self.tree.unlink(closer_node);
        }
        let mut d = closer;
        while d != NONE && d != opener {
            let prev = self.s.delims[d].prev;
            self.remove_delim(d);
            d = prev;
        }
        self.remove_delim(opener);
        next
    }

    fn push_bracket(&mut self, node: NodeId, at: usize, image: bool) {
        if let Some(last) = self.s.brackets.last_mut() {
            last.opened_after = true;
        }
        self.s.brackets.push(Bracket {
            node,
            at,
            image,
            opened_after: false,
            delim_bottom: self.last_delim,
        });
    }

    fn open_bracket(&mut self) -> bool {
        let at = self.pos;
        if self.ctx.opts.wikilinks && self.at(at + 1) == Some(b'[') && self.wikilink() {
            return true;
        }
        self.flush_text(at);
        let node = self.add(Kind::Text, at, at + 1);
        self.pos = at + 1;
        self.text_start = self.pos;
        self.push_bracket(node, at, false);
        true
    }

    fn bang(&mut self) -> bool {
        let at = self.pos;
        if self.at(at + 1) != Some(b'[') {
            return false;
        }
        // As in cmark-gfm's footnote extension, `![^` is the text `!` followed by a bracket.
        if self.ctx.opts.footnotes && self.at(at + 2) == Some(b'^') {
            return false;
        }
        if self.ctx.opts.wikilinks && self.at(at + 2) == Some(b'[') {
            self.pos = at + 1;
            if self.wikilink() {
                return true;
            }
            self.pos = at;
        }
        self.flush_text(at);
        let node = self.add(Kind::Text, at, at + 2);
        self.pos = at + 2;
        self.text_start = self.pos;
        self.push_bracket(node, at + 1, true);
        true
    }

    fn close_bracket(&mut self) -> bool {
        let close = self.pos;
        let Some(opener) = self.s.brackets.last() else {
            return false;
        };
        if !opener.image && self.s.brackets.len() <= self.link_floor {
            self.pop_bracket();
            return false;
        }
        let (opener_node, opener_at, image, opened_after, delim_bottom) = (
            opener.node,
            opener.at,
            opener.image,
            opener.opened_after,
            opener.delim_bottom,
        );
        let after = close + 1;
        let mut matched: Option<LinkTail> = None;

        if self.at(after) == Some(b'(') {
            matched = self.inline_link_tail(after + 1);
        }
        if matched.is_none() {
            let label = reference_label(&self.s.buf, after);
            let reference = match &label {
                Some((_, inner)) if !inner.is_empty() => Some(inner.clone()),
                _ if !opened_after && close - opener_at - 1 <= 1000 => Some(opener_at + 1..close),
                _ => None,
            };
            let end = match &label {
                Some((end, _)) => *end,
                None => after,
            };
            if let Some(range) = reference {
                let raw = self.cell_text(&self.s.buf[range]);
                if let Some(def) = self.ctx.definitions.get(&normalize_label(&raw)) {
                    matched = Some((
                        def.destination.clone(),
                        def.range.clone(),
                        def.title.clone(),
                        LinkForm::Reference,
                        end,
                    ));
                }
            }
        }

        if let Some((destination, destination_range, title, form, end)) = matched {
            self.flush_text(close);
            let kind = if image {
                Kind::Image(Image {
                    destination,
                    destination_range,
                    title,
                    alone: false,
                })
            } else {
                let allowed = allowed_scheme(&destination);
                Kind::Link(Link {
                    destination,
                    destination_range,
                    title,
                    form,
                    allowed,
                })
            };
            let start = self.tree.node(opener_node).start;
            let node = self.tree.push(kind, start, self.src(end));
            let first = self.tree.node(opener_node).next;
            self.tree.append(self.leaf, node);
            self.tree.adopt_run(node, first, node);
            self.process_emphasis(delim_bottom);
            self.pop_bracket();
            self.tree.unlink(opener_node);
            if !image {
                self.deactivate_link_openers();
            }
            self.pos = end;
            self.text_start = end;
            return true;
        }

        if self.ctx.opts.footnotes
            && !image
            && self.footnote_reference(opener_node, opener_at, close)
        {
            return true;
        }
        self.pop_bracket();
        false
    }

    fn pop_bracket(&mut self) {
        self.s.brackets.pop();
        self.link_floor = self.link_floor.min(self.s.brackets.len());
    }

    fn deactivate_link_openers(&mut self) {
        self.link_floor = self.s.brackets.len();
    }

    fn cell_text(&self, raw: &[u8]) -> String {
        let text = String::from_utf8_lossy(raw);
        if self.in_cell {
            text.replace("\\|", "|")
        } else {
            text.into_owned()
        }
    }

    fn link_text(&mut self, link: NodeId, from: usize, to: usize) {
        let mut start = from;
        if self.in_cell {
            let mut i = from;
            while i + 1 < to {
                if self.s.buf[i] == b'\\' && self.s.buf[i + 1] == b'|' {
                    if i > start {
                        let text = self.tree.push(Kind::Text, self.src(start), self.src(i));
                        self.tree.append(link, text);
                    }
                    let escape = self.tree.push(Kind::Escape, self.src(i), self.src(i + 2));
                    self.tree.append(link, escape);
                    i += 2;
                    start = i;
                } else {
                    i += 1;
                }
            }
        }
        if to > start {
            let text = self.tree.push(Kind::Text, self.src(start), self.src(to));
            self.tree.append(link, text);
        }
    }

    fn inline_link_tail(&self, from: usize) -> Option<LinkTail> {
        let buf = &self.s.buf;
        let mut i = skip_spaces_and_one_newline(buf, from);
        let (destination, raw) = if buf.get(i) == Some(&b')') {
            (String::new(), i..i)
        } else {
            let (end, range) = link_destination(buf, i)?;
            i = end;
            (
                unescape(std::str::from_utf8(&buf[range.clone()]).ok()?),
                range,
            )
        };
        let raw = self.src(raw.start)..self.src(raw.end);
        let before_title = i;
        i = skip_spaces_and_one_newline(buf, i);
        let mut title = None;
        if i > before_title
            && let Some((end, range)) = link_title(buf, i)
        {
            title = Some(unescape(std::str::from_utf8(&buf[range]).ok()?));
            i = skip_spaces_and_one_newline(buf, end);
        }
        (buf.get(i) == Some(&b')')).then(|| (destination, raw, title, LinkForm::Inline, i + 1))
    }

    fn footnote_reference(&mut self, opener_node: NodeId, opener_at: usize, close: usize) -> bool {
        if self.at(opener_at + 1) != Some(b'^') || close <= opener_at + 2 {
            return false;
        }
        let label = String::from_utf8_lossy(&self.s.buf[opener_at + 2..close]).into_owned();
        if !self.ctx.footnotes.contains_key(&normalize_label(&label)) {
            return false;
        }
        let delim_bottom = self.s.brackets.last().map_or(NONE, |b| b.delim_bottom);
        self.flush_text(close);
        let start = self.src(opener_at);
        // Everything parsed since the opener is part of the label, delimiters included.
        while self.last_delim != NONE && self.last_delim != delim_bottom {
            self.remove_delim(self.last_delim);
        }
        let mut child = self.tree.node(opener_node).next;
        while child != NIL {
            let next = self.tree.node(child).next;
            self.tree.unlink(child);
            child = next;
        }
        self.tree.unlink(opener_node);
        self.pop_bracket();
        let node = self.tree.push(
            Kind::FootnoteReference(FootnoteReference {
                label,
                number: 0,
                occurrence: 0,
            }),
            start,
            self.src(close + 1),
        );
        self.tree.append(self.leaf, node);
        self.pos = close + 1;
        self.text_start = self.pos;
        true
    }

    fn wikilink(&mut self) -> bool {
        let at = self.pos;
        let buf = &self.s.buf;
        let inner = at + 2;
        let mut i = inner;
        let close = loop {
            match buf.get(i) {
                None => return false,
                Some(b']') => break i,
                Some(b'[') if buf.get(i + 1) == Some(&b'[') => return false,
                _ => i += 1,
            }
        };
        if close == inner || buf.get(close + 1) != Some(&b']') {
            return false;
        }
        // In a table cell, the alias separator is written `\|`.
        let bar = buf[inner..close]
            .iter()
            .position(|&b| b == b'|')
            .map(|p| inner + p);
        let (target, alias) = match bar {
            None => (inner..close, None),
            Some(p) => {
                let target_end = if self.in_cell && buf[p - 1] == b'\\' {
                    p - 1
                } else {
                    p
                };
                let target = trim_js(buf, inner..target_end);
                if target.is_empty() {
                    return false;
                }
                let alias = trim_js(buf, p + 1..close);
                (target, (!alias.is_empty()).then_some(alias))
            }
        };
        let title = title_text(&buf[target.clone()], self.in_cell);
        let alias_text = alias.clone().map(|r| title_text(&buf[r], self.in_cell));
        let target_src = self.src(target.start)..self.src(target.end);
        let alias_range = alias.map(|r| self.src(r.start)..self.src(r.end));
        self.flush_text(at);
        self.add(
            Kind::WikiLink(WikiLink {
                title,
                target: target_src,
                alias: alias_text,
                alias_range,
            }),
            at,
            close + 2,
        );
        self.deactivate_link_openers();
        self.pos = close + 2;
        self.text_start = self.pos;
        true
    }

    fn angle(&mut self) -> bool {
        let at = self.pos;
        let buf = &self.s.buf;
        if let Some(end) = uri_autolink(buf, at) {
            let destination = String::from_utf8_lossy(&buf[at + 1..end - 1]).into_owned();
            self.autolink(at, end, &destination);
            return true;
        }
        if let Some(end) = email_autolink(buf, at) {
            let address = String::from_utf8_lossy(&buf[at + 1..end - 1]).into_owned();
            self.autolink(at, end, &format!("mailto:{address}"));
            return true;
        }
        if self.ctx.opts.html
            && let Some(end) = inline_html(buf, at, &mut self.html_memo)
        {
            let literal = self.cell_text(&buf[at..end]);
            self.flush_text(at);
            self.add(Kind::HtmlInline(literal), at, end);
            self.pos = end;
            self.text_start = end;
            return true;
        }
        false
    }

    fn autolink(&mut self, at: usize, end: usize, destination: &str) {
        self.flush_text(at);
        let (a, b) = (self.src(at + 1), self.src(end - 1));
        let destination = self.cell_text(destination.as_bytes());
        let allowed = allowed_scheme(&destination);
        let link = self.add(
            Kind::Link(Link {
                destination,
                destination_range: a..b,
                title: None,
                form: LinkForm::Autolink,
                allowed,
            }),
            at,
            end,
        );
        self.link_text(link, at + 1, end - 1);
        self.pos = end;
        self.text_start = end;
    }

    fn entity(&mut self) -> bool {
        let at = self.pos;
        let Some((len, text)) = char_ref(&self.s.buf, at) else {
            return false;
        };
        self.flush_text(at);
        self.add(Kind::Entity(text), at, at + len);
        self.pos = at + len;
        self.text_start = self.pos;
        true
    }

    fn in_bracket(&self) -> bool {
        !self.s.brackets.is_empty()
    }

    fn url_autolink(&mut self) -> bool {
        let colon = self.pos;
        let buf = &self.s.buf;
        if self.in_bracket()
            || buf.get(colon + 1) != Some(&b'/')
            || buf.get(colon + 2) != Some(&b'/')
        {
            return false;
        }
        let mut start = colon;
        while start > self.text_start && buf[start - 1].is_ascii_alphabetic() {
            start -= 1;
        }
        let scheme = &buf[start..colon];
        let known = [b"http".as_slice(), b"https", b"ftp"]
            .iter()
            .any(|s| scheme.eq_ignore_ascii_case(s));
        if !known || colon + 3 >= buf.len() || !is_host_char(&buf[colon + 3..]) {
            return false;
        }
        let domain = check_domain(&buf[colon + 3..], true);
        if domain == 0 {
            return false;
        }
        let mut end = colon + 3 + domain;
        while end < buf.len() && !buf[end].is_ascii_whitespace() && buf[end] != b'<' {
            end += 1;
        }
        let end = start + autolink_delim(&buf[start..end]);
        if end <= colon + 3 {
            return false;
        }
        let destination = String::from_utf8_lossy(&buf[start..end]).into_owned();
        self.extended_link(start, end, &destination);
        true
    }

    fn www_autolink(&mut self) -> bool {
        let at = self.pos;
        let buf = &self.s.buf;
        if self.in_bracket() || !buf[at..].starts_with(b"www.") {
            return false;
        }
        if at > 0 {
            let before = buf[at - 1];
            if !before.is_ascii_whitespace() && !matches!(before, b'*' | b'_' | b'~' | b'(') {
                return false;
            }
        }
        let domain = check_domain(&buf[at..], false);
        if domain == 0 {
            return false;
        }
        let mut end = at + domain;
        while end < buf.len() && !buf[end].is_ascii_whitespace() && buf[end] != b'<' {
            end += 1;
        }
        let end = at + autolink_delim(&buf[at..end]);
        if end == at {
            return false;
        }
        let destination = format!("http://{}", String::from_utf8_lossy(&buf[at..end]));
        self.extended_link(at, end, &destination);
        true
    }

    fn extended_link(&mut self, start: usize, end: usize, destination: &str) {
        self.flush_text(start);
        let (a, b) = (self.src(start), self.src(end));
        let destination = self.cell_text(destination.as_bytes());
        let allowed = allowed_scheme(&destination);
        let link = self.add(
            Kind::Link(Link {
                destination,
                destination_range: a..b,
                title: None,
                form: LinkForm::Extended,
                allowed,
            }),
            start,
            end,
        );
        self.link_text(link, start, end);
        self.pos = end;
        self.text_start = end;
    }
}

/// For a blank label it returns an empty range, and the caller uses the link text as the label.
fn reference_label(buf: &[u8], at: usize) -> Option<(usize, std::ops::Range<usize>)> {
    if buf.get(at) != Some(&b'[') {
        return None;
    }
    let mut i = at + 1;
    loop {
        match *buf.get(i)? {
            b'[' => return None,
            b']' => break,
            b'\\' if buf.get(i + 1).is_some_and(|&b| is_ascii_punct(b)) => i += 2,
            _ => i += 1,
        }
        if i - at - 1 > 1000 {
            return None;
        }
    }
    let (a, b) = trim(buf, at + 1, i);
    Some((i + 1, a..b))
}

fn trim(buf: &[u8], mut a: usize, mut b: usize) -> (usize, usize) {
    while a < b && buf[a].is_ascii_whitespace() {
        a += 1;
    }
    while b > a && buf[b - 1].is_ascii_whitespace() {
        b -= 1;
    }
    (a, b)
}

/// CommonMark replaces U+0000 with U+FFFD before parsing.
fn replace_nul(c: char) -> char {
    if c == '\0' { '\u{fffd}' } else { c }
}

fn trim_js(buf: &[u8], range: Range<usize>) -> Range<usize> {
    let text = String::from_utf8_lossy(&buf[range.clone()]);
    let start = range.start + (text.len() - text.trim_start_matches(is_js_space).len());
    let end = range.start + text.trim_end_matches(is_js_space).len();
    start..end.max(start)
}

fn title_text(raw: &[u8], in_cell: bool) -> String {
    let text = String::from_utf8_lossy(raw);
    let text = if in_cell && text.contains("\\|") {
        std::borrow::Cow::Owned(text.replace("\\|", "|"))
    } else {
        text
    };
    if !text.contains('\n') {
        return text.into_owned();
    }
    let parts: Vec<&str> = text.split('\n').collect();
    let mut out = String::with_capacity(text.len());
    for (i, part) in parts.iter().enumerate() {
        let mut part = *part;
        if i > 0 {
            out.push(' ');
            part = part.trim_start_matches([' ', '\t']);
        }
        if i + 1 < parts.len() {
            part = part.trim_end_matches([' ', '\t']);
        }
        out.push_str(part);
    }
    out
}

/// GFM rejects an underscore in either of the domain's last two labels, unless the domain has more
/// than 10 dots.
fn check_domain(data: &[u8], allow_short: bool) -> usize {
    let mut i = 1;
    let mut dots = 0;
    let mut underscore_last = 0;
    let mut underscore_this = 0;
    let len = data.len();
    while i + 1 < len {
        if data[i] == b'\\' && i + 2 < len {
            i += 1;
        }
        let b = data[i];
        if b == b'_' {
            underscore_this += 1;
        } else if b == b'.' {
            underscore_last = underscore_this;
            underscore_this = 0;
            dots += 1;
        } else if !is_host_char(&data[i..]) && b != b'-' {
            break;
        }
        i += 1;
    }
    if (underscore_last > 0 || underscore_this > 0) && dots <= 10 {
        return 0;
    }
    if allow_short || dots > 0 {
        i.min(len)
    } else {
        0
    }
}

/// Matches cmark-gfm's `is_valid_hostchar`, which rejects a UTF-8 continuation byte.
fn is_host_char(rest: &[u8]) -> bool {
    let c = std::str::from_utf8(&rest[..utf8_len(rest[0]).min(rest.len())])
        .ok()
        .and_then(|s| s.chars().next())
        .unwrap_or(' ');
    !is_unicode_whitespace(c) && !is_gfm_punct(c)
}

fn utf8_len(b: u8) -> usize {
    match b {
        b if b < 0x80 => 1,
        b if b >= 0xF0 => 4,
        b if b >= 0xE0 => 3,
        _ => 2,
    }
}

#[allow(clippy::naive_bytecount, reason = "the crate has no dependencies")]
fn autolink_delim(data: &[u8]) -> usize {
    let mut end = data.len();
    if let Some(lt) = data.iter().position(|&b| b == b'<') {
        end = lt;
    }
    let opening = data[..end].iter().filter(|&&b| b == b'(').count();
    let mut closing = data[..end].iter().filter(|&&b| b == b')').count();
    while end > 0 {
        match data[end - 1] {
            b')' => {
                if closing <= opening {
                    return end;
                }
                closing -= 1;
                end -= 1;
            }
            b'?' | b'!' | b'.' | b',' | b':' | b'*' | b'_' | b'~' | b'\'' | b'"' => end -= 1,
            b';' => {
                let mut new_end = end.saturating_sub(2);
                while new_end > 0 && data[new_end].is_ascii_alphabetic() {
                    new_end -= 1;
                }
                if new_end + 2 < end && data[new_end] == b'&' {
                    end = new_end;
                } else {
                    end -= 1;
                }
            }
            _ => return end,
        }
    }
    end
}

fn merge_text(tree: &mut Tree<'_>, leaf: NodeId) {
    let mut parents = vec![leaf];
    while let Some(parent) = parents.pop() {
        let mut child = tree.node(parent).first_child;
        while child != NIL {
            let next = tree.node(child).next;
            if matches!(tree.node(child).kind, Kind::Text) {
                let mut run_end = tree.node(child).end;
                let mut sibling = next;
                while sibling != NIL
                    && matches!(tree.node(sibling).kind, Kind::Text)
                    && tree.node(sibling).start == run_end
                {
                    run_end = tree.node(sibling).end;
                    let after = tree.node(sibling).next;
                    tree.unlink(sibling);
                    sibling = after;
                }
                tree.node_mut(child).end = run_end;
                if tree.node(child).start == run_end {
                    tree.unlink(child);
                }
                child = sibling;
                continue;
            }
            if tree.node(child).first_child != NIL {
                parents.push(child);
            }
            child = next;
        }
    }
}

/// After it parses links, github.com searches the joined text outside any link for extended
/// autolinks again. That's where it finds every email address, so an address may span escapes and
/// entities. It also finds the web addresses `url_autolink` and `www_autolink` skip: inside
/// brackets that form no link, after a character they reject, and `www.` in any case.
fn text_links(tree: &mut Tree<'_>, leaf: NodeId) {
    let mut parents = vec![(leaf, 0usize)];
    while let Some((parent, mut held)) = parents.pop() {
        let mut child = tree.node(parent).first_child;
        while child != NIL {
            match &tree.node(child).kind {
                // github.com links nothing inside raw `<a>`, `<code>`, `<kbd>` or `<pre>`.
                Kind::Text | Kind::Escape | Kind::Entity(_) if held == 0 => {
                    child = links_in_run(tree, child);
                    continue;
                }
                Kind::HtmlInline(html) => held = holding(html, held),
                Kind::Text
                | Kind::Escape
                | Kind::Entity(_)
                | Kind::Link(_)
                | Kind::Image(_)
                | Kind::Code(_)
                | Kind::WikiLink(_) => {}
                _ => parents.push((child, held)),
            }
            child = tree.node(child).next;
        }
    }
}

fn holding(html: &str, held: usize) -> usize {
    let (close, name) = match html.strip_prefix("</") {
        Some(rest) => (true, rest),
        None => (false, html.strip_prefix('<').unwrap_or_default()),
    };
    let name = &name[..name
        .find(|c: char| !c.is_ascii_alphanumeric())
        .unwrap_or(name.len())];
    if !["a", "code", "kbd", "pre"]
        .iter()
        .any(|tag| name.eq_ignore_ascii_case(tag))
    {
        held
    } else if close {
        held.saturating_sub(1)
    } else if html.ends_with("/>") {
        held
    } else {
        held + 1
    }
}

fn rendered<'a>(tree: &'a Tree<'_>, id: NodeId) -> &'a str {
    match &tree.node(id).kind {
        Kind::Text => tree.text(id),
        Kind::Escape => tree.text(id).get(1..).unwrap_or_default(),
        Kind::Entity(text) => text,
        _ => "",
    }
}

fn split_text(tree: &mut Tree<'_>, id: NodeId, at: usize) -> NodeId {
    let (start, end) = (tree.node(id).start, tree.node(id).end);
    let rest = tree.push(Kind::Text, start + at, end);
    tree.node_mut(id).end = start + at;
    tree.insert_after(id, rest);
    rest
}

fn links_in_run(tree: &mut Tree<'_>, first: NodeId) -> NodeId {
    let mut units = Vec::new();
    let mut text = String::new();
    let mut id = first;
    while id != NIL
        && matches!(
            tree.node(id).kind,
            Kind::Text | Kind::Escape | Kind::Entity(_)
        )
    {
        units.push((id, text.len()));
        text.push_str(rendered(tree, id));
        id = tree.node(id).next;
    }
    let after = id;
    let unit = |at: usize| units[units.partition_point(|&(_, start)| start <= at) - 1];

    let mut found = Vec::new();
    let mut from = 0;
    // Keep the next email address after `from` until a web address ends past its start, so that
    // find_email doesn't rescan the text for each web address.
    let mut email: Option<Option<(usize, usize, bool)>> = None;
    loop {
        if email.is_none_or(|next| next.is_some_and(|(a, _, _)| a < from)) {
            email =
                Some(find_email(&text.as_bytes()[from..]).map(|(a, b, p)| (a + from, b + from, p)));
        }
        let web = find_web(&text[from..], text[..from].chars().next_back())
            .map(|(a, b, destination)| (a + from, b + from, destination));
        let next = match (email.flatten(), web) {
            (Some((a, b, protocol)), web) if web.as_ref().is_none_or(|w| a < w.0) => {
                let address = &text[a..b];
                let destination = if protocol {
                    address.to_owned()
                } else {
                    format!("mailto:{address}")
                };
                Some((a, b, destination))
            }
            (_, web) => web,
        };
        let Some((a, b, destination)) = next else {
            break;
        };
        let splits = |id: NodeId, at: usize| at == 0 || matches!(tree.node(id).kind, Kind::Text);
        let ((na, sa), (nb, sb)) = (unit(a), unit(b - 1));
        if !splits(na, a - sa) || !(b - sb == rendered(tree, nb).len() || splits(nb, b - sb)) {
            break;
        }
        found.push((a, b, destination));
        from = b;
    }

    // From the last link back, so that each earlier link's units keep their offsets.
    for (a, b, destination) in found.into_iter().rev() {
        let ((na, sa), (nb, sb)) = (unit(a), unit(b - 1));
        let first_in = if a > sa {
            split_text(tree, na, a - sa)
        } else {
            na
        };
        let last_in = if nb == na { first_in } else { nb };
        let last_offset = if nb == na { b - a } else { b - sb };
        if last_offset < rendered(tree, last_in).len() {
            split_text(tree, last_in, last_offset);
        }
        let (start, end) = (tree.node(first_in).start, tree.node(last_in).end);
        let allowed = allowed_scheme(&destination);
        let link = tree.push(
            Kind::Link(Link {
                destination,
                destination_range: start..end,
                title: None,
                form: LinkForm::Extended,
                allowed,
            }),
            start,
            end,
        );
        let stop = tree.node(last_in).next;
        tree.insert_before(first_in, link);
        tree.adopt_run(link, first_in, stop);
    }
    after
}

/// After it parses links, github.com starts an address after any character but a letter or digit.
/// This accepts whitespace or punctuation instead, because `char::is_alphanumeric` would add 2 KB
/// of tables to the WebAssembly build. The two tests only differ on characters in categories M, C,
/// Zl and Zp, and on symbols such as Ⓐ that `char::is_alphanumeric` accepts.
fn find_web(text: &str, before: Option<char>) -> Option<(usize, usize, String)> {
    let data = text.as_bytes();
    let starts = |at: usize| {
        text[..at]
            .chars()
            .next_back()
            .or(if at == 0 { before } else { None })
            .is_none_or(|c| is_unicode_whitespace(c) || is_unicode_punct(c))
    };
    let extent = |from: usize| {
        let mut end = from;
        while end < data.len() && !data[end].is_ascii_whitespace() && data[end] != b'<' {
            end += 1;
        }
        end
    };
    for (at, &b) in data.iter().enumerate() {
        if matches!(b, b'w' | b'W')
            && data
                .get(at..at + 4)
                .is_some_and(|w| w.eq_ignore_ascii_case(b"www."))
            && starts(at)
        {
            let domain = check_domain(&data[at..], false);
            if domain > 0 {
                let end = at + text_link_delim(&data[at..extent(at + domain)]);
                return Some((at, end, format!("http://{}", &text[at..end])));
            }
        }
        if b == b':' && data.get(at + 1..at + 3) == Some(b"//") && at + 3 < data.len() {
            let mut start = at;
            while start > 0 && data[start - 1].is_ascii_alphabetic() {
                start -= 1;
            }
            let known = [b"http".as_slice(), b"https", b"ftp"]
                .iter()
                .any(|s| data[start..at].eq_ignore_ascii_case(s));
            if known && starts(start) && is_host_char(&data[at + 3..]) {
                let domain = check_domain(&data[at + 3..], true);
                if domain > 0 {
                    let end = start + text_link_delim(&data[start..extent(at + 3 + domain)]);
                    return Some((start, end, text[start..end].to_owned()));
                }
            }
        }
    }
    None
}

/// After it parses links, github.com trims an address differently from `autolink_delim`: it
/// balances `]` as it does `)`, and drops a `;` alone, not the entity it may end.
#[allow(clippy::naive_bytecount, reason = "the crate has no dependencies")]
fn text_link_delim(data: &[u8]) -> usize {
    let count = |b: u8| data.iter().filter(|&&c| c == b).count();
    let (open_paren, mut close_paren) = (count(b'('), count(b')'));
    let (open_bracket, mut close_bracket) = (count(b'['), count(b']'));
    let mut end = data.len();
    while end > 0 {
        match data[end - 1] {
            b')' if close_paren > open_paren => close_paren -= 1,
            b']' if close_bracket > open_bracket => close_bracket -= 1,
            b'?' | b'!' | b'.' | b',' | b':' | b';' | b'*' | b'_' | b'~' | b'\'' | b'"' => {}
            _ => return end,
        }
        end -= 1;
    }
    end
}

/// The first email address in `data` as cmark-gfm finds it, and whether it starts with `mailto:` or
/// `xmpp:`.
fn find_email(data: &[u8]) -> Option<(usize, usize, bool)> {
    let next = |from: usize| {
        data[from..]
            .iter()
            .position(|&b| b == b'@')
            .map(|p| from + p)
    };
    let mut from = 0;
    let mut at = next(from)?;
    // When a second `@` restarts the rewind, these keep their values, as in cmark-gfm.
    let (mut protocol, mut xmpp, mut dots) = (false, false, 0);
    loop {
        let mut rewind = 0;
        while at - rewind > from {
            let c = data[at - rewind - 1];
            if c.is_ascii_alphanumeric() || b".+-_".contains(&c) {
                rewind += 1;
                continue;
            }
            if c == b':' {
                let end = at - rewind;
                let scheme = |name: &[u8]| {
                    end >= from + name.len()
                        && &data[end - name.len()..end] == name
                        && (end == from + name.len()
                            || !data[end - name.len() - 1].is_ascii_alphanumeric())
                };
                if scheme(b"mailto:") || scheme(b"xmpp:") {
                    protocol = true;
                    // cmark-gfm never clears it once set, even for a `mailto:` before.
                    xmpp |= scheme(b"xmpp:");
                    rewind += 1;
                    continue;
                }
            }
            break;
        }
        if rewind == 0 {
            from = at + 1;
            at = next(from)?;
            (protocol, xmpp, dots) = (false, false, 0);
            continue;
        }
        let mut link_end = 1;
        let mut another = None;
        while at + link_end < data.len() {
            let c = data[at + link_end];
            if c == b'@' {
                another = Some(at + link_end);
                break;
            }
            if c == b'.'
                && data
                    .get(at + link_end + 1)
                    .is_some_and(u8::is_ascii_alphanumeric)
            {
                dots += 1;
            } else if !(c.is_ascii_alphanumeric() || (c == b'/' && xmpp) || c == b'-' || c == b'_')
            {
                break;
            }
            link_end += 1;
        }
        if let Some(second) = another {
            from = at + 1;
            at = second;
            continue;
        }
        let last = data[at + link_end - 1];
        if link_end < 2 || dots == 0 || (!last.is_ascii_alphabetic() && last != b'.') {
            from = at + link_end;
            at = next(from)?;
            (protocol, xmpp, dots) = (false, false, 0);
            continue;
        }
        let link_end = autolink_delim(&data[at..at + link_end]);
        if link_end == 0 {
            from = at + 1;
            at = next(from)?;
            (protocol, xmpp, dots) = (false, false, 0);
            continue;
        }
        return Some((at - rewind, at + link_end, protocol));
    }
}

fn mark_alone_images(tree: &mut Tree<'_>, paragraph: NodeId) {
    let is_edge = |tree: &Tree<'_>, id: NodeId| {
        id == NIL || matches!(tree.node(id).kind, Kind::SoftBreak | Kind::HardBreak)
    };
    let mut child = tree.node(paragraph).first_child;
    while child != NIL {
        let node = tree.node(child);
        let (prev, next) = (node.prev, node.next);
        if matches!(node.kind, Kind::Image(_))
            && is_edge(tree, prev)
            && is_edge(tree, next)
            && let Kind::Image(image) = &mut tree.node_mut(child).kind
        {
            image.alone = true;
        }
        child = next;
    }
}
