use std::collections::HashMap;

use crate::Options;
use crate::scan::{
    html_block_ends, html_block_start, is_line_ending, is_space_or_tab, link_destination,
    link_label, link_title, normalize_label, skip_spaces_and_one_newline, unescape,
};
use crate::tree::{
    Align, CodeBlock, FootnoteDefinition, Item, Kind, Line, LinkDefinition, List, NIL, NodeId,
    Table, Task, Tree,
};

const CODE_INDENT: usize = 4;
/// Containers nested deeper than this read as text, so input can't exhaust the stack.
const MAX_DEPTH: usize = 100;
const DOC: NodeId = 0;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Continue {
    Matched,
    Failed,
    Consumed,
}

enum Start {
    None,
    Container(NodeId),
    Leaf(NodeId),
    /// A task marker. The rest of the line starts the item's paragraph, whatever it looks like.
    Text,
}

#[derive(Clone, Copy, Default)]
struct ListData {
    ordered: bool,
    marker: u8,
    start: u32,
    marker_offset: usize,
    padding: usize,
}

#[derive(Clone, Default)]
struct State {
    open: bool,
    start_line: u32,
    end_line: u32,
    depth: usize,
    list: ListData,
    fence_char: u8,
    fence_len: usize,
    fence_offset: usize,
    html_type: u8,
    columns: usize,
}

pub(crate) struct Definition {
    pub destination: String,
    /// The destination's raw bytes, as offsets into the joined lines until `take_definitions` maps
    /// them to the source.
    pub range: std::ops::Range<usize>,
    pub title: Option<String>,
}

pub(crate) struct Blocks<'a> {
    pub tree: Tree<'a>,
    pub definitions: HashMap<String, Definition>,
    pub footnotes: HashMap<String, NodeId>,
}

#[allow(
    clippy::struct_excessive_bools,
    reason = "the line state of commonmark.js's parser, flag for flag"
)]
struct Parser<'a> {
    s: &'a [u8],
    opts: Options,
    tree: Tree<'a>,
    state: Vec<State>,
    definitions: HashMap<String, Definition>,
    footnotes: HashMap<String, NodeId>,
    line_no: u32,
    line_start: usize,
    line_end: usize,
    prev_line_end: usize,
    offset: usize,
    column: usize,
    next_nonspace: usize,
    next_nonspace_column: usize,
    indent: usize,
    indented: bool,
    blank: bool,
    partially_consumed_tab: bool,
    all_closed: bool,
    tip: NodeId,
    oldtip: NodeId,
    last_matched_container: NodeId,
}

pub(crate) fn parse(src: &str, opts: Options) -> Blocks<'_> {
    let mut p = Parser {
        s: src.as_bytes(),
        opts,
        tree: Tree::new(src),
        state: {
            let mut state = Vec::with_capacity(src.len() / 30 + 8);
            state.push(State {
                open: true,
                ..State::default()
            });
            state
        },
        definitions: HashMap::new(),
        footnotes: HashMap::new(),
        line_no: 0,
        line_start: 0,
        line_end: 0,
        prev_line_end: 0,
        offset: 0,
        column: 0,
        next_nonspace: 0,
        next_nonspace_column: 0,
        indent: 0,
        indented: false,
        blank: false,
        partially_consumed_tab: false,
        all_closed: true,
        tip: DOC,
        oldtip: DOC,
        last_matched_container: DOC,
    };
    let len = p.s.len();
    let mut pos = if src.starts_with('\u{feff}') { 3 } else { 0 };
    p.tree.node_mut(DOC).start = pos;
    while pos < len {
        let end = p.s[pos..]
            .iter()
            .position(|&b| is_line_ending(b))
            .map_or(len, |i| pos + i);
        p.process_line(pos, end);
        p.prev_line_end = end;
        pos = match p.s.get(end) {
            Some(b'\r') if p.s.get(end + 1) == Some(&b'\n') => end + 2,
            Some(_) => end + 1,
            None => len,
        };
        p.line_no += 1;
    }
    let last_line = p.line_no.saturating_sub(1);
    while p.tip != NIL {
        p.finalize(p.tip, last_line, p.prev_line_end);
    }
    p.tree.node_mut(DOC).end = len;
    Blocks {
        tree: p.tree,
        definitions: p.definitions,
        footnotes: p.footnotes,
    }
}

impl<'a> Parser<'a> {
    fn kind(&self, id: NodeId) -> &Kind {
        &self.tree.node(id).kind
    }

    fn st(&self, id: NodeId) -> &State {
        &self.state[id as usize]
    }

    fn st_mut(&mut self, id: NodeId) -> &mut State {
        &mut self.state[id as usize]
    }

    fn peek(&self, at: usize) -> Option<u8> {
        if at < self.line_end {
            self.s.get(at).copied()
        } else {
            None
        }
    }

    fn line(&self) -> &'a [u8] {
        &self.s[self.line_start..self.line_end]
    }

    fn find_next_nonspace(&mut self) {
        let mut i = self.offset;
        let mut cols = self.column;
        while let Some(b) = self.peek(i) {
            match b {
                b' ' => {
                    i += 1;
                    cols += 1;
                }
                b'\t' => {
                    i += 1;
                    cols += 4 - cols % 4;
                }
                _ => break,
            }
        }
        self.blank = i >= self.line_end;
        self.next_nonspace = i;
        self.next_nonspace_column = cols;
        self.indent = cols - self.column;
        self.indented = self.indent >= CODE_INDENT;
    }

    fn advance_offset(&mut self, mut count: usize, columns: bool) {
        while count > 0 {
            let Some(b) = self.peek(self.offset) else {
                break;
            };
            if b == b'\t' {
                let to_tab = 4 - self.column % 4;
                if columns {
                    self.partially_consumed_tab = to_tab > count;
                    let step = to_tab.min(count);
                    self.column += step;
                    if !self.partially_consumed_tab {
                        self.offset += 1;
                    }
                    count -= step;
                } else {
                    self.partially_consumed_tab = false;
                    self.column += to_tab;
                    self.offset += 1;
                    count -= 1;
                }
            } else {
                self.partially_consumed_tab = false;
                self.offset += 1;
                self.column += 1;
                count -= 1;
            }
        }
    }

    fn advance_next_nonspace(&mut self) {
        self.offset = self.next_nonspace;
        self.column = self.next_nonspace_column;
        self.partially_consumed_tab = false;
    }

    fn advance_to_end(&mut self) {
        self.offset = self.line_end;
        self.partially_consumed_tab = false;
    }

    fn process_line(&mut self, start: usize, end: usize) {
        self.line_start = start;
        self.line_end = end;
        self.offset = start;
        self.column = 0;
        self.blank = false;
        self.partially_consumed_tab = false;
        self.oldtip = self.tip;

        let mut container = DOC;
        loop {
            let last = self.tree.node(container).last_child;
            if last == NIL || !self.st(last).open {
                break;
            }
            container = last;
            self.find_next_nonspace();
            match self.continues(container) {
                Continue::Matched => {}
                Continue::Failed => {
                    container = self.tree.node(container).parent;
                    break;
                }
                Continue::Consumed => return,
            }
        }

        self.all_closed = container == self.oldtip;
        self.last_matched_container = container;

        let mut matched_leaf = matches!(self.kind(container), Kind::CodeBlock(_) | Kind::HtmlBlock);
        while !matched_leaf {
            self.find_next_nonspace();
            if !self.indented && !self.peek(self.next_nonspace).is_some_and(maybe_special) {
                self.advance_next_nonspace();
                break;
            }
            match self.try_starts(container) {
                Start::None => {
                    self.advance_next_nonspace();
                    break;
                }
                Start::Container(c) => container = c,
                Start::Leaf(c) => {
                    container = c;
                    matched_leaf = true;
                }
                Start::Text => {
                    container = self.tip;
                    self.find_next_nonspace();
                    self.advance_next_nonspace();
                    break;
                }
            }
        }

        if !self.all_closed && !self.blank && matches!(self.kind(self.tip), Kind::Paragraph) {
            self.add_line();
            return;
        }
        self.close_unmatched_blocks();
        match self.kind(container) {
            Kind::Paragraph | Kind::Table(_) => self.add_line(),
            Kind::CodeBlock(_) => {
                if self.st(container).start_line != self.line_no || !self.is_fenced(container) {
                    self.add_line();
                }
            }
            Kind::HtmlBlock => {
                self.add_line();
                let kind = self.st(container).html_type;
                if (1..=5).contains(&kind)
                    && html_block_ends(kind, &self.s[self.offset.min(self.line_end)..self.line_end])
                {
                    self.finalize(container, self.line_no, self.line_end);
                }
            }
            Kind::Heading { .. } | Kind::ThematicBreak => {}
            _ => {
                if self.offset < self.line_end && !self.blank {
                    self.add_child(Kind::Paragraph, self.next_nonspace);
                    self.advance_next_nonspace();
                    self.add_line();
                }
            }
        }
    }

    fn is_fenced(&self, id: NodeId) -> bool {
        self.st(id).fence_len > 0
    }

    fn continues(&mut self, id: NodeId) -> Continue {
        match self.kind(id) {
            Kind::BlockQuote => {
                if !self.indented && self.peek(self.next_nonspace) == Some(b'>') {
                    self.advance_next_nonspace();
                    self.advance_offset(1, false);
                    if self.peek(self.offset).is_some_and(is_space_or_tab) {
                        self.advance_offset(1, true);
                    }
                    Continue::Matched
                } else {
                    Continue::Failed
                }
            }
            Kind::Item(_) => {
                let data = self.st(id).list;
                if self.blank {
                    if self.tree.node(id).first_child == NIL {
                        return Continue::Failed;
                    }
                    self.advance_next_nonspace();
                } else if self.indent >= data.marker_offset + data.padding {
                    self.advance_offset(data.marker_offset + data.padding, true);
                } else {
                    return Continue::Failed;
                }
                Continue::Matched
            }
            Kind::FootnoteDefinition(_) => {
                if self.indent >= CODE_INDENT {
                    self.advance_offset(CODE_INDENT, true);
                    Continue::Matched
                } else if self.blank {
                    self.advance_next_nonspace();
                    Continue::Matched
                } else {
                    Continue::Failed
                }
            }
            Kind::CodeBlock(_) => {
                if self.is_fenced(id) {
                    let st = self.st(id);
                    let (fence_char, fence_len, fence_offset) =
                        (st.fence_char, st.fence_len, st.fence_offset);
                    if self.indent <= 3 && self.peek(self.next_nonspace) == Some(fence_char) {
                        let run = self.line()[self.next_nonspace - self.line_start..]
                            .iter()
                            .take_while(|&&b| b == fence_char)
                            .count();
                        let rest_blank = self.s[self.next_nonspace + run..self.line_end]
                            .iter()
                            .all(|&b| is_space_or_tab(b));
                        if run >= fence_len && rest_blank {
                            self.finalize(id, self.line_no, self.line_end);
                            return Continue::Consumed;
                        }
                    }
                    let mut i = fence_offset;
                    while i > 0 && self.peek(self.offset).is_some_and(is_space_or_tab) {
                        self.advance_offset(1, true);
                        i -= 1;
                    }
                    Continue::Matched
                } else if self.indent >= CODE_INDENT {
                    self.advance_offset(CODE_INDENT, true);
                    Continue::Matched
                } else if self.blank {
                    self.advance_next_nonspace();
                    Continue::Matched
                } else {
                    Continue::Failed
                }
            }
            Kind::HtmlBlock => {
                let kind = self.st(id).html_type;
                if self.blank && (kind == 6 || kind == 7) {
                    Continue::Failed
                } else {
                    Continue::Matched
                }
            }
            Kind::Paragraph => {
                if self.blank {
                    Continue::Failed
                } else {
                    Continue::Matched
                }
            }
            Kind::Table(_) => {
                if self.blank || row_cells(&self.s[self.next_nonspace..self.line_end]).is_empty() {
                    Continue::Failed
                } else {
                    Continue::Matched
                }
            }
            Kind::Document | Kind::List(_) => Continue::Matched,
            _ => Continue::Failed,
        }
    }

    fn container_depth(&self, container: NodeId) -> usize {
        self.st(container).depth
    }

    #[allow(
        clippy::too_many_lines,
        reason = "the block starts in the spec's order of precedence, one after another"
    )]
    fn try_starts(&mut self, container: NodeId) -> Start {
        let nn = self.next_nonspace;
        let c = self.peek(nn);
        let rest = &self.s[nn..self.line_end];
        let is_paragraph = matches!(self.kind(container), Kind::Paragraph);
        let deep = self.container_depth(container) >= MAX_DEPTH;

        if !self.indented && c == Some(b'>') && !deep {
            self.advance_next_nonspace();
            self.advance_offset(1, false);
            if self.peek(self.offset).is_some_and(is_space_or_tab) {
                self.advance_offset(1, true);
            }
            self.close_unmatched_blocks();
            return Start::Container(self.add_child(Kind::BlockQuote, nn));
        }

        if !self.indented && c == Some(b'#') {
            let level = rest.iter().take_while(|&&b| b == b'#').count();
            let after = rest.get(level).copied();
            if level <= 6 && after.is_none_or(is_space_or_tab) {
                self.advance_next_nonspace();
                self.advance_offset(level, false);
                self.close_unmatched_blocks();
                let heading = self.add_child(
                    Kind::Heading {
                        level: u8::try_from(level).expect("at most 6"),
                        setext: false,
                    },
                    nn,
                );
                let (from, to) = atx_content(self.s, self.offset, self.line_end);
                self.push_line(heading, from, to, 0);
                self.advance_to_end();
                return Start::Leaf(heading);
            }
        }

        if !self.indented && matches!(c, Some(b'`' | b'~')) {
            let fence_char = c.unwrap_or(b'`');
            let run = rest.iter().take_while(|&&b| b == fence_char).count();
            let info = &rest[run..];
            if run >= 3 && !(fence_char == b'`' && info.contains(&b'`')) {
                let fence_offset = self.indent;
                self.close_unmatched_blocks();
                let info_text = std::str::from_utf8(info)
                    .unwrap_or_default()
                    .trim_matches([' ', '\t']);
                let code = self.add_child(
                    Kind::CodeBlock(CodeBlock {
                        fenced: true,
                        info: unescape(info_text),
                    }),
                    nn,
                );
                let st = self.st_mut(code);
                st.fence_char = fence_char;
                st.fence_len = run;
                st.fence_offset = fence_offset;
                self.advance_to_end();
                return Start::Leaf(code);
            }
        }

        if self.opts.html && !self.indented && c == Some(b'<') {
            let lazy_paragraph =
                !self.all_closed && !self.blank && matches!(self.kind(self.tip), Kind::Paragraph);
            let can_be_7 = !is_paragraph && !lazy_paragraph;
            if let Some(kind) = html_block_start(&self.s[..self.line_end], nn, can_be_7)
                .filter(|_| nn < self.line_end)
            {
                self.close_unmatched_blocks();
                let html = self.add_child(Kind::HtmlBlock, self.offset);
                self.st_mut(html).html_type = kind;
                return Start::Leaf(html);
            }
        }

        if !self.indented && is_paragraph && matches!(c, Some(b'=' | b'-')) {
            let marker = c.unwrap_or(b'=');
            let run = rest.iter().take_while(|&&b| b == marker).count();
            if rest[run..].iter().all(|&b| is_space_or_tab(b)) {
                self.close_unmatched_blocks();
                self.take_definitions(container);
                // Under a paragraph of definitions alone, the line isn't a setext underline. It may
                // still be a thematic break.
                if !self.tree.node(container).lines.is_empty() {
                    let level = if marker == b'=' { 1 } else { 2 };
                    self.tree.node_mut(container).kind = Kind::Heading {
                        level,
                        setext: true,
                    };
                    self.tree.node_mut(container).end = self.line_end;
                    self.st_mut(container).end_line = self.line_no;
                    self.advance_to_end();
                    return Start::Leaf(container);
                }
            }
        }

        if !self.indented && thematic_break(rest) {
            self.close_unmatched_blocks();
            let hr = self.add_child(Kind::ThematicBreak, nn);
            self.tree.node_mut(hr).end = self.line_end;
            self.advance_to_end();
            return Start::Leaf(hr);
        }

        if self.opts.footnotes
            && !self.indented
            && !deep
            && c == Some(b'[')
            && let Some((label, len)) = footnote_label(rest)
        {
            self.close_unmatched_blocks();
            let label = label.to_owned();
            let def = self.add_child(
                Kind::FootnoteDefinition(FootnoteDefinition {
                    label: label.clone(),
                    number: None,
                    references: 0,
                }),
                nn,
            );
            self.footnotes.entry(normalize_label(&label)).or_insert(def);
            self.advance_next_nonspace();
            self.advance_offset(len, false);
            return Start::Container(def);
        }

        if (!self.indented || matches!(self.kind(container), Kind::List(_)))
            && let Some(start) = self.list_item(container)
        {
            return start;
        }

        if self.indented && !matches!(self.kind(self.tip), Kind::Paragraph) && !self.blank {
            self.advance_offset(CODE_INDENT, true);
            self.close_unmatched_blocks();
            let code = self.add_child(
                Kind::CodeBlock(CodeBlock {
                    fenced: false,
                    info: String::new(),
                }),
                self.offset,
            );
            return Start::Leaf(code);
        }

        if self.opts.tables
            && !self.indented
            && is_paragraph
            && let Some(table) = self.table_start(container)
        {
            return Start::Leaf(table);
        }

        Start::None
    }

    #[allow(
        clippy::too_many_lines,
        reason = "a list marker's rules and its item's columns read best in one place"
    )]
    fn list_item(&mut self, container: NodeId) -> Option<Start> {
        let nn = self.next_nonspace;
        let rest = &self.s[nn..self.line_end];
        let is_paragraph = matches!(self.kind(container), Kind::Paragraph);
        if self.indent >= 4 {
            return None;
        }
        let first = *rest.first()?;
        let (mut data, marker_len) = if matches!(first, b'*' | b'+' | b'-') {
            (
                ListData {
                    ordered: false,
                    marker: first,
                    ..ListData::default()
                },
                1,
            )
        } else {
            let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
            let delim = rest.get(digits).copied();
            if !(1..=9).contains(&digits) || !matches!(delim, Some(b'.' | b')')) {
                return None;
            }
            let start: u32 = std::str::from_utf8(&rest[..digits]).ok()?.parse().ok()?;
            if is_paragraph && start != 1 {
                return None;
            }
            (
                ListData {
                    ordered: true,
                    marker: delim.unwrap_or(b'.'),
                    start,
                    ..ListData::default()
                },
                digits + 1,
            )
        };
        match rest.get(marker_len) {
            None | Some(b' ' | b'\t') => {}
            _ => return None,
        }
        if is_paragraph && rest[marker_len..].iter().all(|&b| is_space_or_tab(b)) {
            return None;
        }
        let joins = matches!(self.kind(container), Kind::List(_)) && {
            let list = self.st(container).list;
            list.ordered == data.ordered && list.marker == data.marker
        };
        if self.container_depth(container) + if joins { 1 } else { 2 } > MAX_DEPTH {
            return None;
        }

        data.marker_offset = self.indent;
        self.advance_next_nonspace();
        let marker_column = self.column;
        self.advance_offset(marker_len, true);
        let spaces_start_col = self.column;
        let spaces_start_offset = self.offset;
        loop {
            self.advance_offset(1, true);
            let next = self.peek(self.offset);
            if !(self.column - spaces_start_col < 5 && next.is_some_and(is_space_or_tab)) {
                break;
            }
        }
        let blank_item = self.peek(self.offset).is_none();
        let spaces_after = self.column - spaces_start_col;
        if !(1..5).contains(&spaces_after) || blank_item {
            data.padding = marker_len + 1;
            self.column = spaces_start_col;
            self.offset = spaces_start_offset;
            self.partially_consumed_tab = false;
            if self.peek(self.offset).is_some_and(is_space_or_tab) {
                self.advance_offset(1, true);
            }
        } else {
            data.padding = marker_len + spaces_after;
        }

        self.close_unmatched_blocks();
        let tip_list = match &self.tree.node(self.tip).kind {
            Kind::List(_) => Some(self.st(self.tip).list),
            _ => None,
        };
        if !tip_list.is_some_and(|l| l.ordered == data.ordered && l.marker == data.marker) {
            let list = self.add_child(
                Kind::List(List {
                    ordered: data.ordered,
                    start: data.start,
                    marker: data.marker,
                    tight: true,
                }),
                nn,
            );
            self.st_mut(list).list = data;
        }
        let content_column = u32::try_from(self.column).unwrap_or(u32::MAX);
        let mut task = Task::None;
        let mut stop = false;
        if self.opts.tasks
            && let Some((range, done, empty)) = self.task_marker()
        {
            task = if done {
                Task::Done(range)
            } else {
                Task::Open(range)
            };
            if empty && self.opts.empty_tasks {
                self.advance_to_end();
            } else {
                self.advance_offset(3, false);
            }
            stop = true;
        }
        let marker_end = match &task {
            Task::Open(range) | Task::Done(range) => range.end,
            Task::None => nn + marker_len,
        };
        let item = self.add_child(
            Kind::Item(Item {
                marker: nn..nn + marker_len,
                marker_column: u32::try_from(marker_column).unwrap_or(u32::MAX),
                content_column,
                task,
            }),
            nn,
        );
        self.st_mut(item).list = data;
        self.tree.node_mut(item).end = marker_end;
        Some(if stop {
            Start::Text
        } else {
            Start::Container(item)
        })
    }

    fn task_marker(&self) -> Option<(std::ops::Range<usize>, bool, bool)> {
        let at = self.offset;
        let bytes = self.s.get(at..self.line_end)?;
        if bytes.first() != Some(&b'[') || bytes.get(2) != Some(&b']') {
            return None;
        }
        let done = match bytes.get(1)? {
            b' ' => false,
            b'x' | b'X' => true,
            _ => return None,
        };
        let after = &bytes[3..];
        let empty = after.iter().all(|&b| is_space_or_tab(b));
        if empty {
            return self.opts.empty_tasks.then_some((at..at + 3, done, true));
        }
        let gap = after.iter().take_while(|&&b| is_space_or_tab(b)).count();
        (gap > 0).then_some((at..at + 3, done, false))
    }

    fn table_start(&mut self, paragraph: NodeId) -> Option<NodeId> {
        let delimiter = &self.s[self.next_nonspace..self.line_end];
        let align = delimiter_row(delimiter)?;
        let lines = self.tree.node(paragraph).lines.clone();
        let last = *self.tree.lines.get(lines.end.checked_sub(1)? as usize)?;
        let header = row_cells(&self.s[last.content..last.end]);
        if header.len() != align.len() {
            return None;
        }
        self.close_unmatched_blocks();
        let start_line = self.st(paragraph).start_line + (lines.end - lines.start - 1);
        let table = if lines.end - lines.start > 1 {
            self.tree.node_mut(paragraph).lines.end -= 1;
            let kept = self.tree.lines[(lines.end - 2) as usize];
            self.tree.node_mut(paragraph).end = kept.end;
            // Keeps `ends_with_blank_line` false.
            self.st_mut(paragraph).end_line = start_line - 1;
            self.finalize(
                paragraph,
                self.line_no - 2,
                self.line_end_before(last.start),
            );
            let table = self.add_child(Kind::Table(Table { align: Vec::new() }), last.content);
            self.tree.node_mut(table).lines = lines.end - 1..lines.end;
            table
        } else {
            let table = paragraph;
            self.tree.node_mut(table).kind = Kind::Table(Table { align: Vec::new() });
            table
        };
        if let Kind::Table(t) = &mut self.tree.node_mut(table).kind {
            t.align = align;
        }
        let st = self.st_mut(table);
        st.start_line = start_line;
        st.columns = header.len();
        self.advance_next_nonspace();
        Some(table)
    }

    fn line_end_before(&self, start: usize) -> usize {
        let mut end = start;
        if end > 0 && self.s.get(end - 1) == Some(&b'\n') {
            end -= 1;
        }
        if end > 0 && self.s.get(end - 1) == Some(&b'\r') {
            end -= 1;
        }
        end
    }

    fn close_unmatched_blocks(&mut self) {
        if !self.all_closed {
            while self.oldtip != self.last_matched_container {
                let parent = self.tree.node(self.oldtip).parent;
                self.finalize(
                    self.oldtip,
                    self.line_no.saturating_sub(1),
                    self.prev_line_end,
                );
                self.oldtip = parent;
            }
            self.all_closed = true;
        }
    }

    fn add_child(&mut self, kind: Kind, start: usize) -> NodeId {
        while !can_contain(self.kind(self.tip), &kind) {
            self.finalize(self.tip, self.line_no.saturating_sub(1), self.prev_line_end);
        }
        let depth = self.st(self.tip).depth + usize::from(is_container(&kind));
        let id = self.tree.add(self.tip, kind, start, self.line_end);
        let id_index = id as usize;
        if self.state.len() <= id_index {
            self.state.resize(id_index + 1, State::default());
        }
        self.state[id_index] = State {
            open: true,
            start_line: self.line_no,
            end_line: self.line_no,
            depth,
            ..State::default()
        };
        self.tip = id;
        id
    }

    fn push_line(&mut self, id: NodeId, content: usize, end: usize, virtual_spaces: u8) {
        let index = u32::try_from(self.tree.lines.len()).expect("fewer than 2^32 lines");
        self.tree.lines.push(Line {
            start: self.line_start,
            content,
            end,
            virtual_spaces,
        });
        let node = self.tree.node_mut(id);
        if node.lines.is_empty() {
            node.lines = index..index + 1;
        } else {
            node.lines.end = index + 1;
        }
    }

    fn add_line(&mut self) {
        let tip = self.tip;
        let mut content = self.offset.min(self.line_end);
        let mut virtual_spaces = 0;
        if self.partially_consumed_tab {
            content += 1;
            virtual_spaces = u8::try_from(4 - self.column % 4).unwrap_or(0);
        }
        if matches!(self.kind(tip), Kind::Paragraph | Kind::Table(_)) {
            while self.peek(content).is_some_and(is_space_or_tab) {
                content += 1;
            }
            virtual_spaces = 0;
            // Definitions taken off the front may have emptied it.
            if self.tree.node(tip).lines.is_empty() {
                self.tree.node_mut(tip).start = content;
                self.st_mut(tip).start_line = self.line_no;
            }
        }
        self.push_line(tip, content, self.line_end, virtual_spaces);
        self.tree.node_mut(tip).end = self.line_end;
        self.st_mut(tip).end_line = self.line_no;
    }

    fn finalize(&mut self, id: NodeId, line_no: u32, end: usize) {
        let parent = self.tree.node(id).parent;
        self.st_mut(id).open = false;
        if !matches!(self.kind(id), Kind::Paragraph) || self.tree.node(id).end < end {
            self.st_mut(id).end_line = line_no.max(self.st(id).start_line);
        }
        match self.kind(id) {
            Kind::Paragraph => {
                self.take_definitions(id);
                if self.tree.node(id).lines.is_empty() {
                    self.tree.unlink(id);
                }
            }
            Kind::CodeBlock(_) => {
                if self.is_fenced(id) {
                    self.tree.node_mut(id).end = end.max(self.tree.node(id).start);
                } else {
                    self.trim_trailing_blank_lines(id);
                }
            }
            Kind::HtmlBlock | Kind::BlockQuote => {
                let node_end = self.tree.node(id).end;
                self.tree.node_mut(id).end = node_end.max(end.min(self.s.len()));
                self.end_at_last_child(id);
            }
            // Blank lines may continue either, but each ends with its last child.
            Kind::FootnoteDefinition(_) | Kind::Item(_) => {
                let last = self.tree.node(id).last_child;
                if last == NIL {
                    self.st_mut(id).end_line = self.st(id).start_line;
                } else {
                    self.st_mut(id).end_line = self.st(last).end_line;
                    self.tree.node_mut(id).end = self.tree.node(last).end;
                }
            }
            Kind::List(_) => {
                let last = self.tree.node(id).last_child;
                if last != NIL {
                    self.st_mut(id).end_line = self.st(last).end_line;
                    self.tree.node_mut(id).end = self.tree.node(last).end;
                }
                let tight = self.list_is_tight(id);
                if let Kind::List(list) = &mut self.tree.node_mut(id).kind {
                    list.tight = tight;
                }
            }
            Kind::Table(_) => self.split_table(id),
            _ => {}
        }
        self.tip = parent;
    }

    fn end_at_last_child(&mut self, id: NodeId) {
        let last = self.tree.node(id).last_child;
        if last != NIL {
            let child_end = self.tree.node(last).end;
            let node = self.tree.node_mut(id);
            node.end = node.end.max(child_end);
        }
    }

    fn ends_with_blank_line(&self, id: NodeId) -> bool {
        let next = self.tree.node(id).next;
        next != NIL && self.st(id).end_line + 1 != self.st(next).start_line
    }

    fn list_is_tight(&self, list: NodeId) -> bool {
        let mut item = self.tree.node(list).first_child;
        while item != NIL {
            if self.tree.node(item).next != NIL && self.ends_with_blank_line(item) {
                return false;
            }
            let mut sub = self.tree.node(item).first_child;
            while sub != NIL {
                if self.tree.node(sub).next != NIL && self.ends_with_blank_line(sub) {
                    return false;
                }
                sub = self.tree.node(sub).next;
            }
            item = self.tree.node(item).next;
        }
        true
    }

    fn trim_trailing_blank_lines(&mut self, id: NodeId) {
        let mut lines = self.tree.node(id).lines.clone();
        while lines.end > lines.start {
            let line = self.tree.lines[lines.end as usize - 1];
            if self.s[line.content..line.end]
                .iter()
                .all(|&b| is_space_or_tab(b))
            {
                lines.end -= 1;
            } else {
                break;
            }
        }
        if let Some(last) = lines.end.checked_sub(1).filter(|_| lines.end > lines.start) {
            let end = self.tree.lines[last as usize].end;
            self.tree.node_mut(id).end = end;
            // One line per source line, so the trimmed lines leave a gap that `list_is_tight`
            // counts as blank.
            let start_line = self.st(id).start_line;
            self.st_mut(id).end_line = start_line + (lines.end - lines.start) - 1;
        }
        self.tree.node_mut(id).lines = lines;
    }

    fn take_definitions(&mut self, paragraph: NodeId) {
        let lines = self.tree.node(paragraph).lines.clone();
        if lines.is_empty()
            || self.s.get(self.tree.lines[lines.start as usize].content) != Some(&b'[')
        {
            return;
        }
        // Rebuilding the lines per definition would be quadratic in the number of definitions.
        let mut buf = Vec::new();
        let mut ends = Vec::new();
        for i in lines.clone() {
            let line = self.tree.lines[i as usize];
            buf.extend_from_slice(&self.s[line.content..line.end]);
            buf.push(b'\n');
            ends.push(buf.len());
        }
        let to_src = |tree: &Tree<'_>, at: usize| {
            let i = ends.partition_point(|&e| e <= at).min(ends.len() - 1);
            let line_start = if i == 0 { 0 } else { ends[i - 1] };
            tree.lines[lines.start as usize + i].content + (at - line_start)
        };
        let count = lines.end - lines.start;
        let start_line = self.st(paragraph).start_line;
        let mut taken = 0;
        while taken < count {
            let offset = if taken == 0 {
                0
            } else {
                ends[taken as usize - 1]
            };
            if buf.get(offset) != Some(&b'[') {
                break;
            }
            let Some((consumed, label, mut def)) = definition(&buf[offset..]) else {
                break;
            };
            def.range = to_src(&self.tree, offset + def.range.start)
                ..to_src(&self.tree, offset + def.range.end);
            let through = ends.partition_point(|&e| e < offset + consumed) + 1;
            let through = u32::try_from(through).unwrap_or(u32::MAX).min(count);
            let first = self.tree.lines[(lines.start + taken) as usize];
            let last = self.tree.lines[(lines.start + through - 1) as usize];
            let node = self.tree.push(
                Kind::LinkDefinition(LinkDefinition {
                    label: label.clone(),
                    destination: def.destination.clone(),
                    title: def.title.clone(),
                }),
                first.content,
                last.end,
            );
            self.tree.node_mut(node).lines = lines.start + taken..lines.start + through;
            self.tree.insert_before(paragraph, node);
            let id_index = node as usize;
            if self.state.len() <= id_index {
                self.state.resize(id_index + 1, State::default());
            }
            self.state[id_index] = State {
                start_line: start_line + taken,
                end_line: start_line + through - 1,
                ..State::default()
            };
            self.definitions
                .entry(normalize_label(&label))
                .or_insert(def);
            taken = through;
        }
        if taken == 0 {
            return;
        }
        let rest = lines.start + taken;
        self.tree.node_mut(paragraph).lines.start = rest;
        if rest < lines.end {
            let content = self.tree.lines[rest as usize].content;
            self.tree.node_mut(paragraph).start = content;
            self.st_mut(paragraph).start_line = start_line + taken;
        }
    }

    fn split_table(&mut self, table: NodeId) {
        let lines = self.tree.node(table).lines.clone();
        let columns = self.st(table).columns;
        let rows: Vec<Line> = self.tree.lines[lines.start as usize..lines.end as usize].to_vec();
        self.tree.node_mut(table).lines = 0..0;
        for (index, line) in rows.iter().enumerate() {
            if index == 1 {
                continue;
            }
            let parent = if index == 0 {
                let head = self
                    .tree
                    .add(table, Kind::TableHead, line.content, line.end);
                self.tree.add(head, Kind::TableRow, line.content, line.end)
            } else {
                self.tree.add(table, Kind::TableRow, line.content, line.end)
            };
            let cells = row_cells(&self.s[line.content..line.end]);
            for c in 0..columns {
                let (from, to) = cells.get(c).map_or((line.end, line.end), |&(a, b)| {
                    (line.content + a, line.content + b)
                });
                let cell = self.tree.add(parent, Kind::TableCell, from, to);
                let index = u32::try_from(self.tree.lines.len()).expect("fewer than 2^32 lines");
                self.tree.lines.push(Line {
                    start: line.start,
                    content: from,
                    end: to,
                    virtual_spaces: 0,
                });
                self.tree.node_mut(cell).lines = index..index + 1;
            }
        }
        let end = rows.last().map_or(self.tree.node(table).end, |l| l.end);
        self.tree.node_mut(table).end = end;
        let state_len = self.tree.len();
        if self.state.len() < state_len {
            self.state.resize(state_len, State::default());
        }
    }
}

fn maybe_special(b: u8) -> bool {
    matches!(
        b,
        b'#' | b'`' | b'~' | b'*' | b'+' | b'_' | b'=' | b'<' | b'>' | b'-' | b'[' | b'|' | b':'
    ) || b.is_ascii_digit()
}

fn is_container(kind: &Kind) -> bool {
    matches!(
        kind,
        Kind::BlockQuote | Kind::List(_) | Kind::Item(_) | Kind::FootnoteDefinition(_)
    )
}

fn can_contain(parent: &Kind, child: &Kind) -> bool {
    match parent {
        Kind::Document | Kind::BlockQuote | Kind::Item(_) | Kind::FootnoteDefinition(_) => {
            !matches!(child, Kind::Item(_))
        }
        Kind::List(_) => matches!(child, Kind::Item(_)),
        _ => false,
    }
}

fn thematic_break(rest: &[u8]) -> bool {
    let Some(&marker) = rest.first() else {
        return false;
    };
    if !matches!(marker, b'*' | b'-' | b'_') {
        return false;
    }
    let mut count = 0;
    for &b in rest {
        if b == marker {
            count += 1;
        } else if !is_space_or_tab(b) {
            return false;
        }
    }
    count >= 3
}

fn atx_content(s: &[u8], from: usize, to: usize) -> (usize, usize) {
    let mut start = from;
    while start < to && is_space_or_tab(s[start]) {
        start += 1;
    }
    let mut end = to;
    while end > start && is_space_or_tab(s[end - 1]) {
        end -= 1;
    }
    let mut hashes = end;
    while hashes > start && s[hashes - 1] == b'#' {
        hashes -= 1;
    }
    if hashes < end && (hashes == start || is_space_or_tab(s[hashes - 1])) {
        end = hashes;
        while end > start && is_space_or_tab(s[end - 1]) {
            end -= 1;
        }
    }
    (start, end)
}

fn footnote_label(rest: &[u8]) -> Option<(&str, usize)> {
    if !rest.starts_with(b"[^") {
        return None;
    }
    let len = rest[2..]
        .iter()
        .take_while(|&&b| !matches!(b, b']' | b' ' | b'\t' | b'\r' | b'\n' | 0))
        .count();
    if len == 0 || rest.get(2 + len) != Some(&b']') || rest.get(3 + len) != Some(&b':') {
        return None;
    }
    let label = std::str::from_utf8(&rest[2..2 + len]).ok()?;
    let mut end = 4 + len;
    while rest.get(end).is_some_and(|&b| is_space_or_tab(b)) {
        end += 1;
    }
    Some((label, end))
}

fn delimiter_row(line: &[u8]) -> Option<Vec<Align>> {
    let cells = row_cells(line);
    if cells.is_empty() {
        return None;
    }
    let mut align = Vec::with_capacity(cells.len());
    for (a, b) in cells {
        let cell = &line[a..b];
        let left = cell.first() == Some(&b':');
        let right = cell.len() > 1 && cell.last() == Some(&b':');
        let dashes = &cell[usize::from(left)..cell.len() - usize::from(right)];
        if dashes.is_empty() || !dashes.iter().all(|&b| b == b'-') {
            return None;
        }
        align.push(match (left, right) {
            (true, true) => Align::Center,
            (true, false) => Align::Left,
            (false, true) => Align::Right,
            (false, false) => Align::None,
        });
    }
    let has_pipe = line.contains(&b'|');
    (has_pipe || align.len() > 1).then_some(align)
}

pub(crate) fn row_cells(line: &[u8]) -> Vec<(usize, usize)> {
    let mut cells = Vec::new();
    let mut i = 0;
    while i < line.len() && is_space_or_tab(line[i]) {
        i += 1;
    }
    if line.get(i) == Some(&b'|') {
        i += 1;
    }
    let mut start = i;
    let mut trailing_pipe = false;
    while i < line.len() {
        match line[i] {
            b'\\' if i + 1 < line.len() => i += 2,
            b'|' => {
                cells.push(trim_cell(line, start, i));
                i += 1;
                start = i;
                trailing_pipe = true;
            }
            _ => {
                i += 1;
                if !is_space_or_tab(line[i - 1]) {
                    trailing_pipe = false;
                }
            }
        }
    }
    let last = trim_cell(line, start, line.len());
    if last.0 < last.1 || (!trailing_pipe && cells.is_empty()) {
        cells.push(last);
    }
    if cells.len() == 1 && cells[0].0 == cells[0].1 && !line.contains(&b'|') {
        cells.clear();
    }
    cells
}

fn trim_cell(line: &[u8], mut a: usize, mut b: usize) -> (usize, usize) {
    while a < b && is_space_or_tab(line[a]) {
        a += 1;
    }
    while b > a && is_space_or_tab(line[b - 1]) {
        b -= 1;
    }
    (a, b)
}

/// `buf` must be a paragraph's lines joined with `\n`.
fn definition(buf: &[u8]) -> Option<(usize, String, Definition)> {
    let (after_label, label) = link_label(buf, 0)?;
    if buf.get(after_label) != Some(&b':') {
        return None;
    }
    let raw_label = std::str::from_utf8(&buf[label]).ok()?.to_owned();
    let dest_at = skip_spaces_and_one_newline(buf, after_label + 1);
    let (after_dest, dest) = link_destination(buf, dest_at)?;
    let angle = buf.get(dest_at) == Some(&b'<');
    if !angle && dest.is_empty() {
        return None;
    }
    let range = dest.clone();
    let destination = unescape(std::str::from_utf8(&buf[dest]).ok()?);
    let line_end = |at: usize| {
        let mut i = at;
        while buf.get(i).is_some_and(|&b| is_space_or_tab(b)) {
            i += 1;
        }
        match buf.get(i) {
            None => Some(i),
            Some(b'\n') => Some(i + 1),
            _ => None,
        }
    };
    let title_at = skip_spaces_and_one_newline(buf, after_dest);
    if title_at > after_dest
        && let Some((after_title, title)) = link_title(buf, title_at)
        && let Some(end) = line_end(after_title)
    {
        let title = unescape(std::str::from_utf8(&buf[title]).ok()?);
        return Some((
            end,
            raw_label,
            Definition {
                destination,
                range,
                title: Some(title),
            },
        ));
    }
    let end = line_end(after_dest)?;
    if normalize_label(&raw_label).is_empty() {
        return None;
    }
    Some((
        end,
        raw_label,
        Definition {
            destination,
            range,
            title: None,
        },
    ))
}
