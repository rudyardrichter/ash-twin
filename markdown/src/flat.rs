//! The tree as one array of 32-bit words, for a reader across a language boundary.
//!
//! Layout, in words:
//! - a header: [`FORMAT`], the node count `n`, the record words `r`, the line count `l`, and the
//!   string bytes `s`;
//! - `n` record offsets, counted from the first record;
//! - `r` record words, one record per node in pre-order;
//! - `4 l` line words: `start`, `content`, `end`, `virtual_spaces` per line;
//! - the `s` string bytes, UTF-8, four to a word little-endian, padded with zeros.
//!
//! A record is `kind`, `start`, `end`, `parent`, `after` (one past the last node of its subtree),
//! `first_line`, `line_count`, then the fields listed under its code in [`kind`]. Node `i`'s first
//! child is `i + 1` when `after > i + 1`, and a child's next sibling is its own `after` when that's
//! below its parent's `after`. Every position is in UTF-16 code units. A string is a byte offset
//! and a length, and an absent one has offset [`NONE`]. An absent range has start [`NONE`].

use crate::tree::{Align, Kind, LinkForm, NIL, NodeId, Task, Tree};

pub const FORMAT: u32 = 1;

/// The parent of the document, and the offset of an absent string or range.
pub const NONE: u32 = u32::MAX;

pub const HEADER_WORDS: usize = 5;

/// Each comment lists the fields after the common seven words.
pub mod kind {
    pub const DOCUMENT: u32 = 0;
    pub const BLOCK_QUOTE: u32 = 1;
    /// `flags` (1 ordered, 2 tight), `start`, `marker` (its byte)
    pub const LIST: u32 = 2;
    /// `marker_start`, `marker_end`, `marker_column`, `content_column`, `task` (0 none, 1 open,
    /// 2 done), `task_start`, `task_end`
    pub const ITEM: u32 = 3;
    pub const PARAGRAPH: u32 = 4;
    /// `level`, `setext`
    pub const HEADING: u32 = 5;
    pub const THEMATIC_BREAK: u32 = 6;
    /// `fenced`, `info`
    pub const CODE_BLOCK: u32 = 7;
    pub const HTML_BLOCK: u32 = 8;
    /// the column count, then each column's alignment (0 none, 1 left, 2 center, 3 right)
    pub const TABLE: u32 = 9;
    pub const TABLE_HEAD: u32 = 10;
    pub const TABLE_ROW: u32 = 11;
    pub const TABLE_CELL: u32 = 12;
    /// `label`, `number` (0 when unreferenced), `references`
    pub const FOOTNOTE_DEFINITION: u32 = 13;
    /// `label`, `destination`, `title`
    pub const LINK_DEFINITION: u32 = 14;
    pub const TEXT: u32 = 15;
    pub const ESCAPE: u32 = 16;
    /// `text`
    pub const ENTITY: u32 = 17;
    pub const SOFT_BREAK: u32 = 18;
    pub const HARD_BREAK: u32 = 19;
    /// `text`
    pub const CODE: u32 = 20;
    pub const EMPHASIS: u32 = 21;
    pub const STRONG: u32 = 22;
    pub const STRIKETHROUGH: u32 = 23;
    /// `destination`, `destination_start`, `destination_end`, `title`, `form` (0 inline, 1
    /// reference, 2 autolink, 3 extended), `allowed`
    pub const LINK: u32 = 24;
    /// `destination`, `destination_start`, `destination_end`, `title`, `alone`
    pub const IMAGE: u32 = 25;
    /// `title`, `target_start`, `target_end`, `alias`, `alias_start`, `alias_end`
    pub const WIKI_LINK: u32 = 26;
    /// `label`, `number`, `occurrence`
    pub const FOOTNOTE_REFERENCE: u32 = 27;
    /// `text`
    pub const HTML_INLINE: u32 = 28;
}

pub fn encode(tree: &Tree<'_>, out: &mut Vec<u32>) {
    let units = Utf16::new(tree.source());
    let order = pre_order(tree);
    let n = order.len();
    let mut after: Vec<u32> = (1..=n).map(word).collect();
    for i in (1..n).rev() {
        let parent = order[i].1 as usize;
        after[parent] = after[parent].max(after[i]);
    }

    out.clear();
    out.resize(HEADER_WORDS + n, 0);
    let mut strings = Vec::new();
    for (i, &(id, parent)) in order.iter().enumerate() {
        out[HEADER_WORDS + i] = word(out.len() - HEADER_WORDS - n);
        let node = tree.node(id);
        out.extend_from_slice(&[
            0,
            units.at(node.start),
            units.at(node.end),
            parent,
            after[i],
            node.lines.start,
            node.lines.end - node.lines.start,
        ]);
        let kind_at = out.len() - 7;
        let code = Record {
            out: &mut *out,
            strings: &mut strings,
            units: &units,
        }
        .fields(&node.kind);
        out[kind_at] = code;
    }
    let records = out.len() - HEADER_WORDS - n;
    for line in &tree.lines {
        out.extend_from_slice(&[
            units.at(line.start),
            units.at(line.content),
            units.at(line.end),
            u32::from(line.virtual_spaces),
        ]);
    }
    out.extend(
        strings
            .chunks(4)
            .map(|c| u32::from_le_bytes([0, 1, 2, 3].map(|k| c.get(k).copied().unwrap_or(0)))),
    );
    out[..HEADER_WORDS].copy_from_slice(&[
        FORMAT,
        word(n),
        word(records),
        word(tree.lines.len()),
        word(strings.len()),
    ]);
}

/// Each reachable node with its parent's pre-order index.
fn pre_order(tree: &Tree<'_>) -> Vec<(NodeId, u32)> {
    let mut order = Vec::with_capacity(tree.len());
    let mut stack = vec![(0, NONE)];
    while let Some((id, parent)) = stack.pop() {
        let at = word(order.len());
        order.push((id, parent));
        let mut child = tree.node(id).last_child;
        while child != NIL {
            stack.push((child, at));
            child = tree.node(child).prev;
        }
    }
    order
}

struct Record<'o> {
    out: &'o mut Vec<u32>,
    strings: &'o mut Vec<u8>,
    units: &'o Utf16,
}

impl Record<'_> {
    #[allow(
        clippy::too_many_lines,
        reason = "one arm per node kind reads best as one match"
    )]
    fn fields(&mut self, k: &Kind) -> u32 {
        match k {
            Kind::Document => kind::DOCUMENT,
            Kind::BlockQuote => kind::BLOCK_QUOTE,
            Kind::List(l) => {
                let flags = u32::from(l.ordered) | u32::from(l.tight) << 1;
                self.out
                    .extend_from_slice(&[flags, l.start, u32::from(l.marker)]);
                kind::LIST
            }
            Kind::Item(item) => {
                let (task, range) = match &item.task {
                    Task::None => (0, None),
                    Task::Open(r) => (1, Some(r)),
                    Task::Done(r) => (2, Some(r)),
                };
                self.out.extend_from_slice(&[
                    self.units.at(item.marker.start),
                    self.units.at(item.marker.end),
                    item.marker_column,
                    item.content_column,
                    task,
                ]);
                self.range(range.cloned());
                kind::ITEM
            }
            Kind::Paragraph => kind::PARAGRAPH,
            Kind::Heading { level, setext } => {
                self.out
                    .extend_from_slice(&[u32::from(*level), u32::from(*setext)]);
                kind::HEADING
            }
            Kind::ThematicBreak => kind::THEMATIC_BREAK,
            Kind::CodeBlock(c) => {
                self.out.push(u32::from(c.fenced));
                self.string(Some(&c.info));
                kind::CODE_BLOCK
            }
            Kind::HtmlBlock => kind::HTML_BLOCK,
            Kind::Table(t) => {
                self.out.push(word(t.align.len()));
                self.out.extend(t.align.iter().map(|a| match a {
                    Align::None => 0,
                    Align::Left => 1,
                    Align::Center => 2,
                    Align::Right => 3,
                }));
                kind::TABLE
            }
            Kind::TableHead => kind::TABLE_HEAD,
            Kind::TableRow => kind::TABLE_ROW,
            Kind::TableCell => kind::TABLE_CELL,
            Kind::FootnoteDefinition(d) => {
                self.string(Some(&d.label));
                self.out
                    .extend_from_slice(&[d.number.unwrap_or(0), d.references]);
                kind::FOOTNOTE_DEFINITION
            }
            Kind::LinkDefinition(d) => {
                self.string(Some(&d.label));
                self.string(Some(&d.destination));
                self.string(d.title.as_deref());
                kind::LINK_DEFINITION
            }
            Kind::Text => kind::TEXT,
            Kind::Escape => kind::ESCAPE,
            Kind::Entity(text) => {
                self.string(Some(text));
                kind::ENTITY
            }
            Kind::SoftBreak => kind::SOFT_BREAK,
            Kind::HardBreak => kind::HARD_BREAK,
            Kind::Code(c) => {
                self.string(Some(&c.text));
                kind::CODE
            }
            Kind::Emphasis => kind::EMPHASIS,
            Kind::Strong => kind::STRONG,
            Kind::Strikethrough => kind::STRIKETHROUGH,
            Kind::Link(l) => {
                self.string(Some(&l.destination));
                self.range(Some(l.destination_range.clone()));
                self.string(l.title.as_deref());
                let form = match l.form {
                    LinkForm::Inline => 0,
                    LinkForm::Reference => 1,
                    LinkForm::Autolink => 2,
                    LinkForm::Extended => 3,
                };
                self.out.extend_from_slice(&[form, u32::from(l.allowed)]);
                kind::LINK
            }
            Kind::Image(i) => {
                self.string(Some(&i.destination));
                self.range(Some(i.destination_range.clone()));
                self.string(i.title.as_deref());
                self.out.push(u32::from(i.alone));
                kind::IMAGE
            }
            Kind::WikiLink(w) => {
                self.string(Some(&w.title));
                self.range(Some(w.target.clone()));
                self.string(w.alias.as_deref());
                self.range(w.alias_range.clone());
                kind::WIKI_LINK
            }
            Kind::FootnoteReference(r) => {
                self.string(Some(&r.label));
                self.out.extend_from_slice(&[r.number, r.occurrence]);
                kind::FOOTNOTE_REFERENCE
            }
            Kind::HtmlInline(text) => {
                self.string(Some(text));
                kind::HTML_INLINE
            }
        }
    }

    fn string(&mut self, s: Option<&str>) {
        match s {
            Some(s) => {
                self.out
                    .extend_from_slice(&[word(self.strings.len()), word(s.len())]);
                self.strings.extend_from_slice(s.as_bytes());
            }
            None => self.out.extend_from_slice(&[NONE, 0]),
        }
    }

    fn range(&mut self, r: Option<std::ops::Range<usize>>) {
        match r {
            Some(r) => self
                .out
                .extend_from_slice(&[self.units.at(r.start), self.units.at(r.end)]),
            None => self.out.extend_from_slice(&[NONE, NONE]),
        }
    }
}

struct Utf16(Option<Vec<u32>>);

impl Utf16 {
    fn new(src: &str) -> Self {
        if src.is_ascii() {
            return Utf16(None);
        }
        let mut table = Vec::with_capacity(src.len() + 1);
        let mut units = 0;
        for &b in src.as_bytes() {
            table.push(units);
            if b & 0xC0 != 0x80 {
                units += if b >= 0xF0 { 2 } else { 1 };
            }
        }
        table.push(units);
        Utf16(Some(table))
    }

    fn at(&self, byte: usize) -> u32 {
        match &self.0 {
            Some(table) => table[byte],
            None => word(byte),
        }
    }
}

fn word(n: usize) -> u32 {
    u32::try_from(n).expect("a body under 4 GiB")
}
