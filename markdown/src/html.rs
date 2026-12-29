//! Output for the spec examples is the same as the spec's HTML, so the spec suites
//! compare without normalizing.

use std::fmt::Write as _;

use crate::tree::{Align, Image, Kind, NIL, NodeId, Task, Tree};

/// Resolves an image to the address to load, given the image and its destination's raw source text.
/// On `None`, an http or https image draws as a link, and any other as its alt text.
pub type ResolveImage = dyn Fn(&Image, &str) -> Option<String>;

#[derive(Clone, Copy)]
pub struct Render<'r> {
    /// On, raw HTML draws as text, only http, https and mailto links draw as anchors, footnote and
    /// link definitions draw where they are written, and a soft break draws as a line break. Off,
    /// the output matches the spec suites.
    pub dialect: bool,
    pub tagfilter: bool,
    /// The renderer only calls it when `dialect` is on.
    pub resolve_image: &'r ResolveImage,
}

fn resolve_nothing(_: &Image, _: &str) -> Option<String> {
    None
}

impl Render<'static> {
    /// The GFM suites also require `tagfilter` on.
    pub const SPEC: Render<'static> = Render {
        dialect: false,
        tagfilter: false,
        resolve_image: &resolve_nothing,
    };

    pub const DIALECT: Render<'static> = Render {
        dialect: true,
        tagfilter: false,
        resolve_image: &resolve_nothing,
    };
}

#[must_use]
pub fn render_html(tree: &Tree<'_>, render: &Render<'_>) -> String {
    let mut r = Renderer {
        tree,
        render: *render,
        out: String::with_capacity(tree.source().len() * 2),
        disable_tags: 0,
        in_head: false,
        cell: 0,
        section: NIL,
        backrefs: String::new(),
        labels: Vec::new(),
        anchors: Vec::new(),
        block_image: NIL,
    };
    for id in tree.descendants(0) {
        if let Kind::FootnoteDefinition(def) = &tree.node(id).kind
            && let Some(n) = def.number
        {
            let at = n as usize - 1;
            if r.labels.len() <= at {
                r.labels.resize(at + 1, String::new());
            }
            r.labels[at].clone_from(&def.label);
        }
    }
    r.walk(0);
    if !render.dialect {
        r.footnote_section();
    }
    r.out
}

struct Renderer<'t, 'a, 'r> {
    tree: &'t Tree<'a>,
    render: Render<'r>,
    out: String,
    disable_tags: u32,
    in_head: bool,
    cell: usize,
    /// The footnote definition the footnote section is drawing.
    section: NodeId,
    backrefs: String,
    labels: Vec<String>,
    /// For each open link, whether it drew an anchor. In the dialect, the renderer doesn't draw an
    /// anchor inside another, which a browser would close early.
    anchors: Vec<bool>,
    /// The last image drawn as a block. A line break after it would start the next text with an
    /// empty line.
    block_image: NodeId,
}

fn escape_into(out: &mut String, text: &str) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\0' => out.push('\u{fffd}'),
            c => out.push(c),
        }
    }
}

/// Percent-encodes a URL the way commonmark.js does.
pub(crate) fn normalize_url(url: &str) -> String {
    const KEEP: &[u8] = b";/?:@&=+$,-_.!~*'()#";
    let bytes = url.as_bytes();
    let mut out = String::with_capacity(url.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%'
            && bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
            && bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit)
        {
            out.push_str(&url[i..i + 3]);
            i += 3;
            continue;
        }
        if b == 0 {
            out.push_str("%EF%BF%BD");
        } else if b.is_ascii_alphanumeric() || KEEP.contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
        i += 1;
    }
    out
}

const FILTERED_TAGS: [&str; 9] = [
    "title",
    "textarea",
    "style",
    "xmp",
    "iframe",
    "noembed",
    "noframes",
    "script",
    "plaintext",
];

fn filtered_tag(html: &[u8]) -> bool {
    let name_at = if html.get(1) == Some(&b'/') { 2 } else { 1 };
    FILTERED_TAGS.iter().any(|name| {
        let end = name_at + name.len();
        html.len() > end
            && html[name_at..end].eq_ignore_ascii_case(name.as_bytes())
            && (html[end].is_ascii_whitespace()
                || html[end] == b'>'
                || (html[end] == b'/' && html.get(end + 1) == Some(&b'>')))
    })
}

impl Renderer<'_, '_, '_> {
    fn lit(&mut self, s: &str) {
        self.out.push_str(s);
    }

    fn raw_html(&mut self, s: &str) {
        if self.render.dialect {
            self.esc(s);
            return;
        }
        let bytes = s.as_bytes();
        let mut last = 0;
        for (i, &b) in bytes.iter().enumerate() {
            let replace = match b {
                b'<' if self.render.tagfilter && filtered_tag(&bytes[i..]) => "&lt;",
                0 => "\u{fffd}",
                _ => continue,
            };
            self.out.push_str(&s[last..i]);
            self.out.push_str(replace);
            last = i + 1;
        }
        self.out.push_str(&s[last..]);
    }

    fn cr(&mut self) {
        if !self.out.is_empty() && !self.out.ends_with('\n') {
            self.out.push('\n');
        }
    }

    fn tag(&mut self, s: &str) {
        if self.disable_tags == 0 {
            self.out.push_str(s);
        }
    }

    fn esc(&mut self, s: &str) {
        escape_into(&mut self.out, s);
    }

    /// Walks with a stack of its own, so deep nesting can't overflow the call stack.
    fn walk(&mut self, root: NodeId) {
        let mut stack = vec![(root, true)];
        while let Some((id, entering)) = stack.pop() {
            if !entering {
                self.exit(id);
                continue;
            }
            if self.enter(id) {
                stack.push((id, false));
                let mut child = self.tree.node(id).last_child;
                while child != NIL {
                    stack.push((child, true));
                    child = self.tree.node(child).prev;
                }
            }
        }
    }

    /// github.com draws a loose item's checkbox inside its first paragraph, and keeps a tab written
    /// after its `]`.
    fn checkbox(&self, item: NodeId) -> Option<String> {
        let Kind::Item(item) = &self.tree.node(item).kind else {
            return None;
        };
        let (marker, checked) = match &item.task {
            Task::None => return None,
            Task::Open(marker) => (marker, ""),
            Task::Done(marker) => (marker, " checked=\"\""),
        };
        let space = if self.tree.source().as_bytes().get(marker.end) == Some(&b'\t') {
            '\t'
        } else {
            ' '
        };
        Some(format!(
            "<input type=\"checkbox\"{checked} disabled=\"\" />{space}"
        ))
    }

    fn tight_paragraph(&self, id: NodeId) -> bool {
        let parent = self.tree.node(id).parent;
        if parent == NIL || !matches!(self.tree.node(parent).kind, Kind::Item(_)) {
            return false;
        }
        let list = self.tree.node(parent).parent;
        list != NIL && matches!(&self.tree.node(list).kind, Kind::List(l) if l.tight)
    }

    /// Whether `id` is the last paragraph of a footnote definition in the section, not counting the
    /// footnote and link definitions after it, which the renderer skips in the section.
    fn last_in_section(&self, id: NodeId) -> bool {
        let node = self.tree.node(id);
        if node.parent != self.section {
            return false;
        }
        let mut next = node.next;
        while next != NIL {
            if !matches!(
                self.tree.node(next).kind,
                Kind::FootnoteDefinition(_) | Kind::LinkDefinition(_)
            ) {
                return false;
            }
            next = self.tree.node(next).next;
        }
        true
    }

    fn content_lines(&self, id: NodeId) -> String {
        let src = self.tree.source();
        let mut text = String::new();
        for line in self.tree.lines(id) {
            for _ in 0..line.virtual_spaces {
                text.push(' ');
            }
            text.push_str(src.get(line.content..line.end).unwrap_or_default());
            text.push('\n');
        }
        text
    }

    #[allow(
        clippy::too_many_lines,
        reason = "one arm per node kind reads best as one match"
    )]
    fn enter(&mut self, id: NodeId) -> bool {
        let tree = self.tree;
        let node = tree.node(id);
        match &node.kind {
            Kind::Document => true,
            Kind::BlockQuote => {
                self.cr();
                self.tag("<blockquote>");
                self.cr();
                true
            }
            Kind::List(list) => {
                self.cr();
                if !list.ordered {
                    self.tag("<ul>");
                } else if list.start == 1 {
                    self.tag("<ol>");
                } else {
                    self.tag(&format!("<ol start=\"{}\">", list.start));
                }
                self.cr();
                true
            }
            Kind::Item(_) => {
                self.tag("<li>");
                let first = node.first_child;
                let in_paragraph = first != NIL
                    && matches!(tree.node(first).kind, Kind::Paragraph)
                    && !self.tight_paragraph(first);
                if !in_paragraph && let Some(checkbox) = self.checkbox(id) {
                    self.tag(&checkbox);
                }
                true
            }
            Kind::Paragraph => {
                if !self.tight_paragraph(id) {
                    self.cr();
                    self.tag("<p>");
                    if node.prev == NIL
                        && let Some(checkbox) = self.checkbox(node.parent)
                    {
                        self.tag(&checkbox);
                    }
                }
                true
            }
            Kind::Heading { level, .. } => {
                self.cr();
                self.tag(&format!("<h{level}>"));
                true
            }
            Kind::ThematicBreak => {
                self.cr();
                self.tag("<hr />");
                self.cr();
                false
            }
            Kind::CodeBlock(code) => {
                let text = self.content_lines(id);
                self.cr();
                let lang = code
                    .info
                    .split([' ', '\t', '\n'])
                    .next()
                    .unwrap_or_default();
                if lang.is_empty() {
                    self.tag("<pre><code>");
                } else {
                    let mut open = String::from("<pre><code class=\"language-");
                    escape_into(&mut open, lang);
                    open.push_str("\">");
                    self.tag(&open);
                }
                self.esc(&text);
                self.tag("</code></pre>");
                self.cr();
                false
            }
            Kind::HtmlBlock => {
                // As commonmark.js has it, every line keeps its line ending, blank ones too.
                let text = self.content_lines(id);
                self.cr();
                self.raw_html(&text);
                self.cr();
                false
            }
            Kind::Table(_) => {
                self.cr();
                self.tag("<table>");
                self.cr();
                true
            }
            Kind::TableHead => {
                self.tag("<thead>");
                self.cr();
                self.in_head = true;
                true
            }
            Kind::TableRow => {
                let prev = node.prev;
                if !self.in_head && prev != NIL && matches!(tree.node(prev).kind, Kind::TableHead) {
                    self.tag("<tbody>");
                    self.cr();
                }
                self.tag("<tr>");
                self.cr();
                self.cell = 0;
                true
            }
            Kind::TableCell => {
                let name = if self.in_head { "th" } else { "td" };
                let attr = match self.align(id) {
                    Align::Left => " align=\"left\"",
                    Align::Center => " align=\"center\"",
                    Align::Right => " align=\"right\"",
                    Align::None => "",
                };
                self.tag(&format!("<{name}{attr}>"));
                true
            }
            Kind::FootnoteDefinition(def) => {
                if self.render.dialect {
                    self.cr();
                    // Only a numbered definition is a reference's target, and only one
                    // definition of a label is numbered, so ids stay unique.
                    let mut open = String::from("<div class=\"footnote\"");
                    if let Some(n) = def.number {
                        open.push_str(" id=\"fn-");
                        escape_into(&mut open, &normalize_url(&def.label));
                        let _ = write!(open, "\" data-number=\"{n}\"");
                    }
                    open.push('>');
                    self.tag(&open);
                    self.cr();
                    true
                } else if id == self.section {
                    self.tag(&format!("<li id=\"fn-{}\">\n", footnote_id(&def.label)));
                    true
                } else {
                    false
                }
            }
            Kind::LinkDefinition(_) => {
                if self.render.dialect {
                    let text = self.content_lines(id);
                    self.cr();
                    self.tag("<p class=\"link-definition\">");
                    self.esc(text.trim_end_matches('\n'));
                    self.tag("</p>");
                    self.cr();
                }
                false
            }
            Kind::Text => {
                self.esc(tree.text(id));
                false
            }
            Kind::Escape => {
                self.esc(tree.text(id).get(1..).unwrap_or_default());
                false
            }
            Kind::Entity(text) => {
                self.esc(text);
                false
            }
            Kind::SoftBreak
                if !self.render.dialect
                    || (self.block_image != NIL && tree.node(id).prev == self.block_image) =>
            {
                self.lit("\n");
                false
            }
            Kind::SoftBreak | Kind::HardBreak => {
                self.tag("<br />");
                self.cr();
                false
            }
            Kind::Code(code) => {
                self.tag("<code>");
                self.esc(&code.text);
                self.tag("</code>");
                false
            }
            Kind::Emphasis => {
                self.tag("<em>");
                true
            }
            Kind::Strong => {
                self.tag("<strong>");
                true
            }
            Kind::Strikethrough => {
                self.tag("<del>");
                true
            }
            Kind::Link(link) => {
                let draw = !self.render.dialect || (link.allowed && !self.in_anchor());
                if draw {
                    self.anchor(&link.destination, link.title.as_deref());
                }
                self.anchors.push(draw);
                true
            }
            Kind::Image(image) => {
                let src = if self.render.dialect {
                    let raw = tree
                        .source()
                        .get(image.destination_range.clone())
                        .unwrap_or_default();
                    if let Some(url) = (self.render.resolve_image)(image, raw) {
                        url
                    } else {
                        self.unresolved_image(id, &image.destination);
                        return false;
                    }
                } else {
                    image.destination.clone()
                };
                if self.disable_tags == 0 {
                    let open = if self.render.dialect && image.alone {
                        self.block_image = id;
                        "<img class=\"block\" src=\""
                    } else {
                        "<img src=\""
                    };
                    self.lit(open);
                    let url = normalize_url(&src);
                    self.esc(&url);
                    self.lit("\" alt=\"");
                }
                self.disable_tags += 1;
                true
            }
            Kind::WikiLink(wiki) => {
                let mut open = String::from("<a class=\"wikilink\" data-title=\"");
                escape_into(&mut open, &wiki.title);
                open.push_str("\">");
                self.tag(&open);
                let shown = wiki.alias.clone().unwrap_or_else(|| wiki.title.clone());
                self.esc(&shown);
                self.tag("</a>");
                false
            }
            Kind::FootnoteReference(r) => {
                let label = self.labels.get(r.number as usize - 1).unwrap_or(&r.label);
                let id = footnote_id(label);
                let suffix = if r.occurrence > 1 {
                    format!("-{}", r.occurrence)
                } else {
                    String::new()
                };
                if self.render.dialect && self.in_anchor() {
                    self.tag(&format!("<sup class=\"footnote-ref\">{}</sup>", r.number));
                    return false;
                }
                self.tag(&format!(
                    "<sup class=\"footnote-ref\"><a href=\"#fn-{id}\" id=\"fnref-{id}{suffix}\" \
                     data-footnote-ref>{}</a></sup>",
                    r.number
                ));
                false
            }
            // Inside alt text, raw HTML could end the attribute, so escape it.
            Kind::HtmlInline(literal) if self.disable_tags > 0 => {
                self.esc(literal);
                false
            }
            Kind::HtmlInline(literal) => {
                self.raw_html(literal);
                false
            }
        }
    }

    fn exit(&mut self, id: NodeId) {
        let tree = self.tree;
        let node = tree.node(id);
        match &node.kind {
            Kind::BlockQuote => {
                self.cr();
                self.tag("</blockquote>");
                self.cr();
            }
            Kind::List(list) => {
                self.cr();
                self.tag(if list.ordered { "</ol>" } else { "</ul>" });
                self.cr();
            }
            Kind::Item(_) => {
                self.tag("</li>");
                self.cr();
            }
            Kind::Paragraph => {
                if !self.tight_paragraph(id) {
                    if self.last_in_section(id) {
                        let backrefs = std::mem::take(&mut self.backrefs);
                        self.tag(" ");
                        self.tag(&backrefs);
                    }
                    self.tag("</p>");
                    self.cr();
                }
            }
            Kind::Heading { level, .. } => {
                self.tag(&format!("</h{level}>"));
                self.cr();
            }
            Kind::Table(_) => {
                self.tag("</table>");
                self.cr();
            }
            Kind::TableHead => {
                self.in_head = false;
                self.tag("</thead>");
                self.cr();
            }
            Kind::TableRow => {
                self.tag("</tr>");
                self.cr();
                if !self.in_head && node.next == NIL {
                    self.tag("</tbody>");
                    self.cr();
                }
            }
            Kind::TableCell => {
                let name = if self.in_head { "th" } else { "td" };
                self.tag(&format!("</{name}>"));
                self.cr();
                self.cell += 1;
            }
            Kind::FootnoteDefinition(_) => {
                if self.render.dialect {
                    self.cr();
                    self.tag("</div>");
                    self.cr();
                } else {
                    // Empty when the backrefs were drawn at the end of the last paragraph.
                    if !self.backrefs.is_empty() {
                        let backrefs = std::mem::take(&mut self.backrefs);
                        self.cr();
                        self.tag(&backrefs);
                        self.tag("\n");
                    }
                    self.tag("</li>\n");
                }
            }
            Kind::Emphasis => self.tag("</em>"),
            Kind::Strong => self.tag("</strong>"),
            Kind::Strikethrough => self.tag("</del>"),
            Kind::Link(_) => {
                if self.anchors.pop() == Some(true) {
                    self.tag("</a>");
                }
            }
            Kind::Image(image) => {
                self.disable_tags -= 1;
                if self.disable_tags == 0 {
                    if let Some(title) = image.title.as_deref().filter(|t| !t.is_empty()) {
                        self.lit("\" title=\"");
                        self.esc(title);
                    }
                    self.lit("\" />");
                }
            }
            _ => {}
        }
    }

    fn align(&self, cell: NodeId) -> Align {
        let row = self.tree.node(cell).parent;
        let mut table = self.tree.node(row).parent;
        if matches!(self.tree.node(table).kind, Kind::TableHead) {
            table = self.tree.node(table).parent;
        }
        match &self.tree.node(table).kind {
            Kind::Table(t) => t.align.get(self.cell).copied().unwrap_or(Align::None),
            _ => Align::None,
        }
    }

    fn in_anchor(&self) -> bool {
        self.anchors.contains(&true)
    }

    fn anchor(&mut self, destination: &str, title: Option<&str>) {
        let mut open = String::from("<a href=\"");
        escape_into(&mut open, &normalize_url(destination));
        open.push('"');
        if let Some(title) = title.filter(|t| !t.is_empty()) {
            open.push_str(" title=\"");
            escape_into(&mut open, title);
            open.push('"');
        }
        open.push('>');
        self.tag(&open);
    }

    fn unresolved_image(&mut self, id: NodeId, destination: &str) {
        let alt = self.tree.plain_text(id);
        let remote = destination.split_once("://").filter(|(scheme, _)| {
            ["http", "https"]
                .iter()
                .any(|s| scheme.eq_ignore_ascii_case(s))
        });
        let Some((_, rest)) = remote else {
            self.esc(&alt);
            return;
        };
        let label = if alt.is_empty() {
            rest.split(['/', '?', '#']).next().unwrap_or_default()
        } else {
            &alt
        };
        if self.in_anchor() {
            self.esc(label);
            return;
        }
        self.anchor(destination, None);
        self.esc(label);
        self.tag("</a>");
    }

    fn footnote_section(&mut self) {
        let mut defs: Vec<(u32, NodeId)> = self
            .tree
            .descendants(0)
            .filter_map(|id| match &self.tree.node(id).kind {
                Kind::FootnoteDefinition(def) => def.number.map(|n| (n, id)),
                _ => None,
            })
            .collect();
        if defs.is_empty() {
            return;
        }
        defs.sort_unstable();
        self.cr();
        self.tag("<section class=\"footnotes\" data-footnotes>\n<ol>\n");
        for (number, id) in defs {
            let Kind::FootnoteDefinition(def) = &self.tree.node(id).kind else {
                continue;
            };
            self.backrefs = backrefs(&footnote_id(&def.label), number, def.references);
            self.section = id;
            self.walk(id);
        }
        self.section = NIL;
        self.tag("</ol>\n</section>\n");
    }
}

fn footnote_id(label: &str) -> String {
    let mut out = String::new();
    escape_into(&mut out, &normalize_url(label));
    out
}

fn backrefs(label: &str, number: u32, references: u32) -> String {
    let mut out = format!(
        "<a href=\"#fnref-{label}\" class=\"footnote-backref\" data-footnote-backref \
         data-footnote-backref-idx=\"{number}\" aria-label=\"Back to reference {number}\">↩</a>"
    );
    for k in 2..=references {
        let _ = write!(
            out,
            " <a href=\"#fnref-{label}-{k}\" class=\"footnote-backref\" data-footnote-backref \
             data-footnote-backref-idx=\"{number}-{k}\" aria-label=\"Back to reference \
             {number}-{k}\">↩<sup class=\"footnote-ref\">{k}</sup></a>"
        );
    }
    out
}
