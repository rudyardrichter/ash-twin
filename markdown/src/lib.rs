//! CommonMark 0.31.2 with the GFM extensions and wikilinks.

#![allow(
    clippy::indexing_slicing,
    clippy::string_slice,
    reason = "a byte-scanning parser checks each bound against the line it scans; .get() at every \
              step would double the code"
)]

mod block;
pub mod flat;
mod html;
mod inline;
mod scan;
mod tables;
mod tree;

use std::collections::HashMap;

pub use html::{Render, ResolveImage, render_html};
pub use tree::{
    Align, Children, Code, CodeBlock, FootnoteDefinition, FootnoteReference, Image, Item, Kind,
    Line, Link, LinkDefinition, LinkForm, List, NIL, Node, NodeId, Table, Task, Tree, WikiLink,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "each flag is one independent extension"
)]
pub struct Options {
    /// Off, a `<` is text unless it opens an autolink.
    pub html: bool,
    pub tables: bool,
    pub tasks: bool,
    pub strikethrough: bool,
    /// GFM's extended autolinks: bare `www.`, URLs and email addresses.
    pub autolinks: bool,
    pub footnotes: bool,
    pub wikilinks: bool,
    /// `- [ ]` followed by nothing is a task, which GFM doesn't allow.
    pub empty_tasks: bool,
}

impl Options {
    pub const COMMONMARK: Options = Options {
        html: true,
        tables: false,
        tasks: false,
        strikethrough: false,
        autolinks: false,
        footnotes: false,
        wikilinks: false,
        empty_tasks: false,
    };

    pub const GFM: Options = Options {
        html: true,
        tables: true,
        tasks: true,
        strikethrough: true,
        autolinks: true,
        footnotes: true,
        wikilinks: false,
        empty_tasks: false,
    };

    pub const NOTES: Options = Options {
        html: false,
        tables: true,
        tasks: true,
        strikethrough: true,
        autolinks: true,
        footnotes: true,
        wikilinks: true,
        empty_tasks: true,
    };
}

/// The tree's ranges index `src`.
#[must_use]
pub fn parse<'a>(src: &'a str, options: &Options) -> Tree<'a> {
    let blocks = block::parse(src, *options);
    let mut tree = blocks.tree;
    let ctx = inline::Context {
        opts: *options,
        definitions: &blocks.definitions,
        footnotes: &blocks.footnotes,
    };
    let leaves: Vec<NodeId> = tree
        .descendants(0)
        .filter(|&id| {
            matches!(
                tree.node(id).kind,
                Kind::Paragraph | Kind::Heading { .. } | Kind::TableCell
            )
        })
        .collect();
    let mut scratch = inline::Scratch::default();
    for leaf in leaves {
        inline::parse_leaf(&mut tree, leaf, &ctx, &mut scratch);
    }
    if options.footnotes {
        number_footnotes(&mut tree, &blocks.footnotes);
    }
    tree
}

fn number_footnotes(tree: &mut Tree<'_>, defs: &HashMap<String, NodeId>) {
    let mut body = Vec::new();
    let mut nested = Vec::new();
    let mut stack = vec![(0, false)];
    while let Some((id, in_def)) = stack.pop() {
        let node = tree.node(id);
        let in_def = in_def || matches!(node.kind, Kind::FootnoteDefinition(_));
        if matches!(node.kind, Kind::FootnoteReference(_)) {
            if in_def {
                nested.push(id);
            } else {
                body.push(id);
            }
        }
        let mut child = node.last_child;
        while child != NIL {
            stack.push((child, in_def));
            child = tree.node(child).prev;
        }
    }
    let mut next = 0;
    for id in body.into_iter().chain(nested) {
        let Kind::FootnoteReference(r) = &tree.node(id).kind else {
            continue;
        };
        let Some(&def) = defs.get(&scan::normalize_label(&r.label)) else {
            continue;
        };
        let (number, occurrence) = match &mut tree.node_mut(def).kind {
            Kind::FootnoteDefinition(d) => {
                d.references += 1;
                let number = *d.number.get_or_insert_with(|| {
                    next += 1;
                    next
                });
                (number, d.references)
            }
            _ => continue,
        };
        if let Kind::FootnoteReference(r) = &mut tree.node_mut(id).kind {
            r.number = number;
            r.occurrence = occurrence;
        }
    }
}

impl Tree<'_> {
    /// Every wikilink the renderer draws as a link.
    #[must_use]
    pub fn wikilinks(&self) -> Vec<&WikiLink> {
        let mut out = Vec::new();
        let mut stack = vec![0];
        while let Some(id) = stack.pop() {
            let node = self.node(id);
            match &node.kind {
                Kind::WikiLink(w) => out.push(w),
                Kind::Image(_) => continue,
                _ => {}
            }
            let mut child = node.last_child;
            while child != NIL {
                stack.push(child);
                child = self.node(child).prev;
            }
        }
        out
    }

    /// The innermost node whose range contains `offset`. An offset where two siblings meet belongs
    /// to the later one, and one in a gap between children to their parent.
    #[must_use]
    pub fn node_at(&self, offset: usize) -> NodeId {
        let mut at = 0;
        'descend: loop {
            let mut child = self.node(at).last_child;
            while child != NIL {
                let node = self.node(child);
                if node.start <= offset && offset < node.end.max(node.start + 1) {
                    at = child;
                    continue 'descend;
                }
                child = node.prev;
            }
            return at;
        }
    }

    #[must_use]
    pub fn plain_text(&self, id: NodeId) -> String {
        let mut out = String::new();
        self.plain_into(id, &mut out);
        out
    }

    fn plain_into(&self, id: NodeId, out: &mut String) {
        for id in self.descendants(id) {
            match &self.node(id).kind {
                Kind::Text => out.push_str(self.text(id)),
                Kind::Escape => out.push_str(self.text(id).get(1..).unwrap_or_default()),
                Kind::Entity(text) => out.push_str(text),
                Kind::SoftBreak | Kind::HardBreak => out.push(' '),
                Kind::Code(code) => out.push_str(&code.text),
                Kind::WikiLink(w) => out.push_str(w.alias.as_deref().unwrap_or(&w.title)),
                Kind::FootnoteReference(r) => out.push_str(&r.number.to_string()),
                Kind::HtmlInline(literal) => out.push_str(literal),
                _ => {}
            }
        }
    }
}
