//! The tree's range invariants, checked on generated input.

use markdown::{Kind, NIL, NodeId, Options, Render, Tree, parse, render_html};
use proptest::prelude::*;

/// Markdown made of whole syntax fragments, so containers, delimiters and links appear often.
fn markdown_text() -> impl Strategy<Value = String> {
    let fragment = prop_oneof![
        6 => proptest::sample::select(vec![
            "[[", "]]", "[", "]", "(", ")", "|", "\\", "`", "```", "~~~", "*", "**", "_", "~",
            "#", "# ", "- ", "+ ", "1. ", "2) ", "> ", "- [ ] ", "[x] ", "    ", "  ", " ", "\t",
            "\n", "\n\n", "---\n", "===\n", "| a | b |\n|---|:-:|\n", "[^1]", "[^1]: ",
            "[a]: /u \"t\"\n", "![", "](", "<", ">", "&amp;", "&#35;", "http://", "www.", "@",
            "a@b.co", "<div>", "note", "word",
        ])
        .prop_map(str::to_owned),
        1 => proptest::sample::select(vec![
            '\r', '\0', '\u{85}', '\u{a0}', '\u{feff}', '\u{2028}', '\u{300}', '…', '🌱',
        ])
        .prop_map(|c| c.to_string()),
        1 => proptest::char::range(' ', '~').prop_map(|c| c.to_string()),
        1 => any::<char>().prop_map(|c| c.to_string()),
    ];
    proptest::collection::vec(fragment, 0..60).prop_map(|parts| parts.concat())
}

const ALL: [Options; 3] = [Options::COMMONMARK, Options::GFM, Options::NOTES];

fn is_inline(kind: &Kind) -> bool {
    matches!(
        kind,
        Kind::Text
            | Kind::Escape
            | Kind::Entity(_)
            | Kind::SoftBreak
            | Kind::HardBreak
            | Kind::Code(_)
            | Kind::Emphasis
            | Kind::Strong
            | Kind::Strikethrough
            | Kind::Link(_)
            | Kind::Image(_)
            | Kind::WikiLink(_)
            | Kind::FootnoteReference(_)
            | Kind::HtmlInline(_)
    )
}

fn check(tree: &Tree<'_>) -> Result<(), String> {
    let src = tree.source();
    for id in tree.descendants(0) {
        let node = tree.node(id);
        let here = || format!("node {id} {:?} {}..{}", node.kind, node.start, node.end);
        if node.start > node.end || node.end > src.len() {
            return Err(format!("{}: range outside the source", here()));
        }
        if !src.is_char_boundary(node.start) || !src.is_char_boundary(node.end) {
            return Err(format!("{}: range splits a character", here()));
        }
        let mut prev_end = node.start;
        let mut prev = NIL;
        for child in tree.children(id) {
            let c = tree.node(child);
            if c.parent != id || c.prev != prev {
                return Err(format!("{}: child {child} has broken links", here()));
            }
            if c.start < node.start || c.end > node.end {
                return Err(format!(
                    "{}: child {child} {}..{} outside",
                    here(),
                    c.start,
                    c.end
                ));
            }
            if c.start < prev_end {
                return Err(format!("{}: child {child} overlaps the one before", here()));
            }
            prev_end = c.end;
            prev = child;
        }
        if node.last_child != prev {
            return Err(format!("{}: last child is not the last", here()));
        }
        for line in tree.lines(id) {
            if !(line.start <= line.content && line.content <= line.end && line.end <= src.len()) {
                return Err(format!("{}: line {line:?} out of order", here()));
            }
        }
        if !is_inline(&node.kind) && tree.children(id).any(|c| is_inline(&tree.node(c).kind)) {
            inline_tiling(tree, id).map_err(|e| format!("{}: {e}", here()))?;
        }
    }
    Ok(())
}

fn inline_tiling(tree: &Tree<'_>, leaf: NodeId) -> Result<(), String> {
    let first = tree
        .lines(leaf)
        .first()
        .map_or(tree.node(leaf).start, |l| l.content);
    let mut at = first;
    for child in tree.children(leaf) {
        let c = tree.node(child);
        if c.start != at {
            return Err(format!(
                "inline child {child} {:?} starts at {}, not {at}",
                c.kind, c.start
            ));
        }
        at = c.end;
        if matches!(c.kind, Kind::Emphasis | Kind::Strong | Kind::Strikethrough) {
            let mut inner = None;
            for g in tree.children(child) {
                let n = tree.node(g);
                if inner.is_some_and(|end| n.start != end) {
                    return Err(format!("children of {child} leave a gap before {g}"));
                }
                inner = Some(n.end);
            }
        }
    }
    Ok(())
}

fn drawn_wikilinks(tree: &Tree<'_>) -> Vec<String> {
    const OPEN: &str = "<a class=\"wikilink\" data-title=\"";
    let html = render_html(tree, &Render::DIALECT);
    html.split(OPEN)
        .skip(1)
        .map(|rest| {
            let title = rest.split('"').next().unwrap_or_default();
            title
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&amp;", "&")
        })
        .collect()
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2000, ..ProptestConfig::default() })]

    #[test]
    fn every_tree_keeps_the_invariants(text in markdown_text()) {
        for options in &ALL {
            let tree = parse(&text, options);
            if let Err(e) = check(&tree) {
                return Err(TestCaseError::fail(format!("{e}\noptions {options:?}\ninput {text:?}")));
            }
            std::hint::black_box(render_html(&tree, &Render::SPEC));
            std::hint::black_box(render_html(&tree, &Render::DIALECT));
        }
    }

    #[test]
    fn the_wikilink_query_returns_exactly_the_drawn_wikilinks(text in markdown_text()) {
        let tree = parse(&text, &Options::NOTES);
        // The renderer writes U+0000 as U+FFFD, so the query's titles are compared that way.
        let queried: Vec<String> = tree
            .wikilinks()
            .into_iter()
            .map(|w| w.title.replace('\0', "\u{fffd}"))
            .collect();
        prop_assert_eq!(queried, drawn_wikilinks(&tree), "input {:?}", text);
    }
}
