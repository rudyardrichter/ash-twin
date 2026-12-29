use std::ops::Range;

/// The document is node 0.
pub type NodeId = u32;

pub const NIL: NodeId = u32::MAX;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    Document,
    BlockQuote,
    List(List),
    Item(Item),
    Paragraph,
    Heading {
        level: u8,
        setext: bool,
    },
    ThematicBreak,
    CodeBlock(CodeBlock),
    HtmlBlock,
    Table(Table),
    TableHead,
    TableRow,
    TableCell,
    FootnoteDefinition(FootnoteDefinition),
    LinkDefinition(LinkDefinition),
    Text,
    /// Renders the escaped character, which is the last byte of its source.
    Escape,
    /// A character reference, with the text it decodes to.
    Entity(String),
    SoftBreak,
    HardBreak,
    Code(Code),
    Emphasis,
    Strong,
    Strikethrough,
    Link(Link),
    Image(Image),
    WikiLink(WikiLink),
    FootnoteReference(FootnoteReference),
    /// Only in HTML mode, with its text minus the lines' container prefixes.
    HtmlInline(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct List {
    pub ordered: bool,
    /// The first item's number. Zero for a bullet list.
    pub start: u32,
    /// `.` or `)` for an ordered list, `-`, `+` or `*` for a bullet list.
    pub marker: u8,
    pub tight: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    /// The bullet, or the number and its delimiter.
    pub marker: Range<usize>,
    /// The visual column, tabs expanded, where the marker starts.
    pub marker_column: u32,
    /// The column a line must reach to continue this item.
    pub content_column: u32,
    pub task: Task,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Task {
    None,
    /// The range of the task's `[ ]`, `[x]` or `[X]`, in this variant and in `Done`.
    Open(Range<usize>),
    Done(Range<usize>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeBlock {
    pub fenced: bool,
    /// The info string with escapes and character references decoded.
    pub info: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Table {
    pub align: Vec<Align>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Align {
    None,
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FootnoteDefinition {
    pub label: String,
    /// The definition's number, in order of first reference, counting references in the body
    /// before those in definitions. None when nothing references it.
    pub number: Option<u32>,
    pub references: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkDefinition {
    pub label: String,
    pub destination: String,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Code {
    /// What the span renders, which is its content with line endings as spaces and one padding
    /// space stripped from each end.
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkForm {
    Inline,
    Reference,
    Autolink,
    /// A GFM extended autolink: a bare `www.`, URL or email address.
    Extended,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    pub destination: String,
    /// The destination's raw source bytes, which for a reference link are in its definition.
    pub destination_range: Range<usize>,
    pub title: Option<String>,
    pub form: LinkForm,
    /// Whether the dialect allows the destination's scheme, so the renderer draws it as a link.
    pub allowed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub destination: String,
    pub destination_range: Range<usize>,
    pub title: Option<String>,
    /// Nothing but the container prefix and whitespace shares its lines.
    pub alone: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WikiLink {
    /// The title the link resolves by.
    pub title: String,
    /// The source bytes of the title, from its first character to its last.
    pub target: Range<usize>,
    /// The display text, when the link has a non-blank one.
    pub alias: Option<String>,
    /// The source bytes of the alias, from its first character to its last.
    pub alias_range: Option<Range<usize>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FootnoteReference {
    pub label: String,
    pub number: u32,
    /// Which reference to its definition this is, counting from 1.
    pub occurrence: u32,
}

/// `content` is where the block's text starts on the line, past container markers and any
/// indentation the block strips. `virtual_spaces` counts the columns of a split tab that belong to
/// the content but have no byte of their own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Line {
    pub start: usize,
    pub content: usize,
    pub end: usize,
    pub virtual_spaces: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
    pub parent: NodeId,
    pub first_child: NodeId,
    pub last_child: NodeId,
    pub prev: NodeId,
    pub next: NodeId,
    /// The range of this node's lines in [`Tree::lines`]. Empty for anything but a leaf block.
    pub lines: Range<u32>,
}

pub struct Tree<'a> {
    pub(crate) src: &'a str,
    pub(crate) nodes: Vec<Node>,
    pub(crate) lines: Vec<Line>,
}

impl<'a> Tree<'a> {
    pub(crate) fn new(src: &'a str) -> Self {
        let mut tree = Tree {
            src,
            nodes: Vec::with_capacity(src.len() / 12 + 8),
            lines: Vec::with_capacity(src.len() / 40 + 8),
        };
        tree.push(Kind::Document, 0, src.len());
        tree
    }

    #[must_use]
    pub fn source(&self) -> &'a str {
        self.src
    }

    #[must_use]
    pub fn node(&self, id: NodeId) -> &Node {
        &self.nodes[id as usize]
    }

    pub(crate) fn node_mut(&mut self, id: NodeId) -> &mut Node {
        &mut self.nodes[id as usize]
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.nodes.len() <= 1
    }

    #[must_use]
    pub fn children(&self, id: NodeId) -> Children<'_, 'a> {
        Children {
            tree: self,
            next: self.node(id).first_child,
        }
    }

    #[must_use]
    pub fn lines(&self, id: NodeId) -> &[Line] {
        let range = &self.node(id).lines;
        &self.lines[range.start as usize..range.end as usize]
    }

    #[must_use]
    pub fn text(&self, id: NodeId) -> &'a str {
        let node = self.node(id);
        &self.src[node.start..node.end]
    }

    pub fn descendants(&self, id: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        let mut stack = vec![id];
        std::iter::from_fn(move || {
            let id = stack.pop()?;
            let mut child = self.node(id).last_child;
            while child != NIL {
                stack.push(child);
                child = self.node(child).prev;
            }
            Some(id)
        })
    }

    pub(crate) fn push(&mut self, kind: Kind, start: usize, end: usize) -> NodeId {
        let id = u32::try_from(self.nodes.len()).expect("fewer than 2^32 nodes");
        self.nodes.push(Node {
            kind,
            start,
            end,
            parent: NIL,
            first_child: NIL,
            last_child: NIL,
            prev: NIL,
            next: NIL,
            lines: 0..0,
        });
        id
    }

    pub(crate) fn append(&mut self, parent: NodeId, child: NodeId) {
        let last = self.node(parent).last_child;
        {
            let node = self.node_mut(child);
            node.parent = parent;
            node.prev = last;
            node.next = NIL;
        }
        if last == NIL {
            self.node_mut(parent).first_child = child;
        } else {
            self.node_mut(last).next = child;
        }
        self.node_mut(parent).last_child = child;
    }

    pub(crate) fn add(&mut self, parent: NodeId, kind: Kind, start: usize, end: usize) -> NodeId {
        let id = self.push(kind, start, end);
        self.append(parent, id);
        id
    }

    pub(crate) fn insert_before(&mut self, sibling: NodeId, node: NodeId) {
        let parent = self.node(sibling).parent;
        let prev = self.node(sibling).prev;
        {
            let n = self.node_mut(node);
            n.parent = parent;
            n.prev = prev;
            n.next = sibling;
        }
        self.node_mut(sibling).prev = node;
        if prev == NIL {
            self.node_mut(parent).first_child = node;
        } else {
            self.node_mut(prev).next = node;
        }
    }

    pub(crate) fn insert_after(&mut self, sibling: NodeId, node: NodeId) {
        let next = self.node(sibling).next;
        if next == NIL {
            let parent = self.node(sibling).parent;
            self.append(parent, node);
        } else {
            self.insert_before(next, node);
        }
    }

    pub(crate) fn unlink(&mut self, id: NodeId) {
        let Node {
            parent, prev, next, ..
        } = *self.node_header(id);
        if prev == NIL {
            if parent != NIL {
                self.node_mut(parent).first_child = next;
            }
        } else {
            self.node_mut(prev).next = next;
        }
        if next == NIL {
            if parent != NIL {
                self.node_mut(parent).last_child = prev;
            }
        } else {
            self.node_mut(next).prev = prev;
        }
        let node = self.node_mut(id);
        node.parent = NIL;
        node.prev = NIL;
        node.next = NIL;
    }

    pub(crate) fn adopt_run(&mut self, parent: NodeId, first: NodeId, stop: NodeId) {
        let mut child = first;
        while child != NIL && child != stop {
            let next = self.node(child).next;
            self.unlink(child);
            self.append(parent, child);
            child = next;
        }
    }

    fn node_header(&self, id: NodeId) -> &Node {
        self.node(id)
    }
}

pub struct Children<'t, 'a> {
    tree: &'t Tree<'a>,
    next: NodeId,
}

impl Iterator for Children<'_, '_> {
    type Item = NodeId;

    fn next(&mut self) -> Option<NodeId> {
        if self.next == NIL {
            return None;
        }
        let id = self.next;
        self.next = self.tree.node(id).next;
        Some(id)
    }
}
