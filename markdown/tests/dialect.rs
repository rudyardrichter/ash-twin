#![allow(
    clippy::string_slice,
    reason = "the helpers slice by ranges the parser produced, which fall on char boundaries"
)]

use markdown::{Kind, NodeId, Options, Render, Task, Tree, parse, render_html};
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    name: String,
    input: String,
    html: String,
}

#[test]
fn every_dialect_case_renders_as_its_fixture_says() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("data/dialect.json")).expect("dialect cases parse");
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let html = render_html(&parse(&case.input, &Options::NOTES), &Render::DIALECT);
            (html != case.html)
                .then(|| format!("{}\n  want {:?}\n  got  {:?}", case.name, case.html, html))
        })
        .collect();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn find(tree: &Tree<'_>, pred: impl Fn(&Kind) -> bool) -> Vec<NodeId> {
    tree.descendants(0)
        .filter(|&id| pred(&tree.node(id).kind))
        .collect()
}

fn source<'a>(tree: &Tree<'a>, range: &std::ops::Range<usize>) -> &'a str {
    &tree.source()[range.clone()]
}

#[test]
fn an_image_alone_on_its_lines_is_marked_and_one_beside_text_is_not() {
    let tree = parse(
        "text\n![a](x.png)\n![b](y.png) after\n> ![c](z.png)\n",
        &Options::NOTES,
    );
    let alone: Vec<(String, bool)> = find(&tree, |k| matches!(k, Kind::Image(_)))
        .into_iter()
        .map(|id| match &tree.node(id).kind {
            Kind::Image(image) => (image.destination.clone(), image.alone),
            _ => panic!("find returned another kind"),
        })
        .collect();
    assert_eq!(
        alone,
        [
            ("x.png".to_owned(), true),
            ("y.png".to_owned(), false),
            ("z.png".to_owned(), true)
        ]
    );
}

#[test]
fn a_destination_range_holds_the_raw_bytes_wherever_the_destination_was_written() {
    let src = "[a](<b\\-c>) [d][r] <http://e.com> www.f.com g@h.co\n\n[r]: /i&amp;j\n";
    let tree = parse(src, &Options::NOTES);
    let raw: Vec<(&str, &str)> = find(&tree, |k| matches!(k, Kind::Link(_)))
        .into_iter()
        .map(|id| match &tree.node(id).kind {
            Kind::Link(link) => (
                source(&tree, &link.destination_range),
                link.destination.as_str(),
            ),
            _ => panic!("find returned another kind"),
        })
        .collect();
    assert_eq!(
        raw,
        [
            ("b\\-c", "b-c"),
            ("/i&amp;j", "/i&j"),
            ("http://e.com", "http://e.com"),
            ("www.f.com", "http://www.f.com"),
            ("g@h.co", "mailto:g@h.co"),
        ]
    );
}

#[test]
fn a_wikilink_records_its_alias_range() {
    let src = "[[ Target | the alias ]] and [[Plain]]";
    let tree = parse(src, &Options::NOTES);
    let links: Vec<(String, &str, Option<&str>)> = find(&tree, |k| matches!(k, Kind::WikiLink(_)))
        .into_iter()
        .map(|id| match &tree.node(id).kind {
            Kind::WikiLink(w) => (
                w.title.clone(),
                source(&tree, &w.target),
                w.alias_range.as_ref().map(|r| source(&tree, r)),
            ),
            _ => panic!("find returned another kind"),
        })
        .collect();
    assert_eq!(
        links,
        [
            ("Target".to_owned(), "Target", Some("the alias")),
            ("Plain".to_owned(), "Plain", None)
        ]
    );
}

#[test]
fn an_empty_task_is_a_task_only_in_the_dialect() {
    let task = |options: &Options| {
        let tree = parse("- [ ]\n", options);
        find(&tree, |k| matches!(k, Kind::Item(_)))
            .into_iter()
            .map(|id| match &tree.node(id).kind {
                Kind::Item(item) => !matches!(item.task, Task::None),
                _ => panic!("find returned another kind"),
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(task(&Options::NOTES), [true]);
    assert_eq!(task(&Options::GFM), [false]);
}

#[test]
fn an_empty_task_holds_no_paragraph() {
    let tree = parse("- [ ]\n", &Options::NOTES);
    assert!(find(&tree, |k| matches!(k, Kind::Paragraph)).is_empty());
}

#[test]
fn a_leading_byte_order_mark_belongs_to_no_node() {
    let tree = parse("\u{feff}# Title\n", &Options::NOTES);
    let heading = find(&tree, |k| matches!(k, Kind::Heading { .. }))[0];
    assert_eq!(tree.node(heading).start, 3);
    assert_eq!(tree.plain_text(heading), "Title");
}

#[test]
fn node_at_finds_the_innermost_node_holding_an_offset() {
    let src = "> a *b* [[C]]\n";
    let tree = parse(src, &Options::NOTES);
    let at = |c: char| tree.node_at(src.find(c).expect("in the source"));
    assert!(matches!(tree.node(at('a')).kind, Kind::Text));
    assert!(matches!(tree.node(at('b')).kind, Kind::Text));
    assert!(matches!(
        tree.node(tree.node(at('b')).parent).kind,
        Kind::Emphasis
    ));
    assert!(matches!(tree.node(at('C')).kind, Kind::WikiLink(_)));
    assert_eq!(tree.node_at(src.len()), 0);
}

#[test]
fn the_crate_has_no_dependencies() {
    let manifest = include_str!("../Cargo.toml");
    for table in manifest.split("\n[").skip(1) {
        let (header, body) = table.split_once(']').expect("a table header");
        if header.contains("dependencies") && !header.contains("dev-dependencies") {
            assert!(
                body.lines().all(|line| line.trim().is_empty()),
                "[{header}] lists {body}"
            );
        }
        assert!(
            !header.starts_with("dependencies."),
            "[{header}] adds a dependency"
        );
    }
}

#[test]
fn an_image_resolves_through_the_application() {
    let resolve = |image: &markdown::Image, raw: &str| {
        (raw == "x.png").then(|| format!("/blob/{}", image.destination))
    };
    let render = Render {
        resolve_image: &resolve,
        ..Render::DIALECT
    };
    let html = |src: &str| render_html(&parse(src, &Options::NOTES), &render);
    assert_eq!(
        html("![a cat](x.png)\n"),
        "<p><img class=\"block\" src=\"/blob/x.png\" alt=\"a cat\" /></p>\n"
    );
    assert_eq!(
        html("see ![a cat](x.png) here\n"),
        "<p>see <img src=\"/blob/x.png\" alt=\"a cat\" /> here</p>\n"
    );
    assert_eq!(html("![a cat](x\\.png)\n"), "<p>a cat</p>\n");
    // A pasted image between two lines: no line break after the block, which would draw an empty
    // line before "more".
    assert_eq!(
        html("text\n![](x.png)\nmore\n"),
        "<p>text<br />\n<img class=\"block\" src=\"/blob/x.png\" alt=\"\" />\nmore</p>\n"
    );
}

#[test]
fn numeric_references_and_punctuation_follow_commonmark_0_31_not_github_com() {
    let html = |src: &str| render_html(&parse(src, &Options::NOTES), &Render::DIALECT);
    assert_eq!(
        html("&#1234567; &#12345678;\n"),
        "<p>\u{fffd} &amp;#12345678;</p>\n"
    );
    assert_eq!(
        html("&#x10FFFF; &#x000041; &#x0000041;\n"),
        "<p>\u{10ffff} A &amp;#x0000041;</p>\n"
    );
    assert_eq!(html("*£*bravo\n"), "<p>*£*bravo</p>\n");
}

#[test]
fn the_dialect_draws_raw_html_as_text() {
    let tree = parse("<div>\n<b>x</b>\n</div>\n\n<i>y</i>\n", &Options::GFM);
    let out = render_html(&tree, &Render::DIALECT);
    assert!(!out.contains("<div>") && !out.contains("<i>"), "{out}");
    assert!(
        out.contains("&lt;div&gt;") && out.contains("&lt;i&gt;"),
        "{out}"
    );
}

#[test]
fn containers_nest_at_most_100_deep() {
    for src in [
        format!("{}a\n", "> ".repeat(150)),
        format!("{}a\n", "- ".repeat(150)),
    ] {
        let tree = parse(&src, &Options::NOTES);
        let depth = |mut id: NodeId| {
            let mut n = 0;
            while id != 0 {
                let kind = &tree.node(id).kind;
                n += usize::from(matches!(
                    kind,
                    Kind::BlockQuote | Kind::List(_) | Kind::Item(_)
                ));
                id = tree.node(id).parent;
            }
            n
        };
        let deepest = tree.descendants(0).map(depth).max().unwrap_or(0);
        assert!((99..=100).contains(&deepest), "{deepest} deep");
        let paragraph = tree
            .descendants(0)
            .find(|&id| matches!(tree.node(id).kind, Kind::Paragraph))
            .expect("the text past the limit");
        assert!(tree.plain_text(paragraph).ends_with(" a"));
        assert!(tree.plain_text(paragraph).len() > 2);
    }
}
