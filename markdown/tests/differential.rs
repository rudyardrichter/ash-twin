//! Compares with pulldown-cmark on CommonMark alone, because pulldown-cmark's GFM extensions
//! differ from cmark-gfm's.

#![allow(
    clippy::indexing_slicing,
    clippy::string_slice,
    reason = "the normalizer walks bytes and lines it bounds itself"
)]

mod common;

use markdown::{Options, Render, parse, render_html};
use proptest::prelude::*;

fn ours(src: &str) -> String {
    render_html(&parse(src, &Options::COMMONMARK), &Render::SPEC)
}

fn theirs(src: &str) -> String {
    let mut out = String::new();
    pulldown_cmark::html::push_html(&mut out, pulldown_cmark::Parser::new(src));
    out
}

fn percent_decode(html: &str) -> String {
    let bytes = html.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes
            .get(i + 1..i + 3)
            .and_then(|h| std::str::from_utf8(h).ok());
        if bytes[i] == b'%'
            && let Some(b) = hex.and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

const BLOCK_TAGS: [&str; 16] = [
    "blockquote",
    "div",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "li",
    "ol",
    "p",
    "pre",
    "table",
    "ul",
    "tr",
];

fn is_block_tag(tag: &str) -> bool {
    let name = tag.trim_start_matches('<').trim_start_matches('/');
    let end = name
        .find(|c: char| !c.is_ascii_alphanumeric())
        .unwrap_or(name.len());
    BLOCK_TAGS.contains(&name[..end].to_ascii_lowercase().as_str())
}

/// Only normalizes what two renderers may write differently for the same tree.
fn normalize(html: &str) -> String {
    let html = percent_decode(html)
        .replace("<br />", "<br>")
        .replace("<hr />", "<hr>")
        .replace("&#39;", "'")
        .replace("&#x27;", "'");
    let mut text = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut rest = html.as_str();
    while let Some(c) = rest.chars().next() {
        if !in_tag && rest.starts_with("&quot;") {
            text.push('"');
            rest = &rest[6..];
            continue;
        }
        in_tag = (in_tag || c == '<') && c != '>';
        text.push(c);
        rest = &rest[c.len_utf8()..];
    }
    let mut out = String::with_capacity(text.len());
    let mut in_pre = 0usize;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            let rest: String = chars.clone().take(5).collect();
            if rest.starts_with("pre") {
                in_pre += 1;
            } else if rest.starts_with("/pre") {
                in_pre = in_pre.saturating_sub(1);
            }
        }
        if in_pre == 0 && c.is_ascii_whitespace() {
            while chars.peek().is_some_and(char::is_ascii_whitespace) {
                chars.next();
            }
            let next = chars.peek().copied();
            let after_block = out.ends_with('>')
                && out
                    .rfind('<')
                    .is_some_and(|open| is_block_tag(&out[open..]));
            let before_block = next == Some('<') && {
                let rest: String = chars.clone().take_while(|&c| c != '>').collect();
                is_block_tag(&rest)
            };
            let between_tags = out.ends_with('>') && next == Some('<');
            if between_tags || after_block || before_block || next.is_none() || out.is_empty() {
                continue;
            }
            out.push(' ');
            continue;
        }
        out.push(c);
    }
    out
}

#[test]
fn pulldown_cmark_agrees_on_every_commonmark_example() {
    let examples = common::examples(include_str!("data/commonmark-0.31.2.json"));
    let differ: Vec<u32> = examples
        .iter()
        .filter(|ex| normalize(&ours(&ex.markdown)) != normalize(&theirs(&ex.markdown)))
        .map(|ex| ex.number)
        .collect();
    assert!(
        differ.is_empty(),
        "examples where pulldown-cmark differs: {differ:?}"
    );
}

/// Shapes where pulldown-cmark departs from the spec and commonmark.js matches this parser.
/// Each has a case in tests/regressions.rs.
fn pulldown_cmark_is_wrong(src: &str) -> Option<&'static str> {
    let lines: Vec<&str> = src.lines().collect();
    // A tab in an opening fence's info string, which it doesn't end the language word at.
    let fence_tab = |line: &&str| {
        let rest = line.trim_start_matches(|c: char| c.is_ascii_digit() || " \t>-+*.)".contains(c));
        (rest.starts_with("```") || rest.starts_with("~~~")) && rest.contains('\t')
    };
    // A tab among the spaces before an ATX heading's closing hashes, which it keeps as text.
    let closing_tab = |line: &&str| {
        let content = line.trim_end_matches([' ', '\t']);
        let before = content.trim_end_matches('#');
        before.len() < content.len()
            && before[before.trim_end_matches([' ', '\t']).len()..].contains('\t')
    };
    // A tab in a line's trailing whitespace. pulldown-cmark keeps one at the end of a heading, and
    // reads a space and a tab as a hard break.
    let trailing_tab =
        |line: &&str| line[line.trim_end_matches([' ', '\t']).len()..].contains('\t');
    // An indented line inside a code span that crosses lines, where pulldown-cmark keeps the
    // indentation.
    let in_code_span = |i: usize| {
        let before = lines[..i].join("\n");
        let mut open = None;
        for run in before.split(|c| c != '`').filter(|run| !run.is_empty()) {
            open = match open {
                Some(len) if len == run.len() => None,
                Some(len) => Some(len),
                None => Some(run.len()),
            };
        }
        open.is_some()
    };
    if lines.windows(2).any(|pair| {
        pair[0].contains("]: ") && (pair[1].starts_with('\t') || pair[1].starts_with("    "))
    }) {
        return Some("an indented line after a link reference definition, which it drops");
    }
    let quote = |line: &&str| line.trim_start().starts_with('>');
    if lines.iter().enumerate().skip(1).any(|(i, line)| {
        (line.starts_with('\t') || line.starts_with("    "))
            && (quote(&lines[i - 1]) || (quote(line) && lines[..i].iter().any(quote)))
    }) {
        return Some(
            "a line indented four columns in a quote, after a quote line or as a lazy line \
             with a `>`, whose `>` it reads as a marker",
        );
    }
    if lines
        .iter()
        .enumerate()
        .any(|(i, line)| line.starts_with([' ', '\t']) && in_code_span(i))
    {
        return Some("an indented line in a code span");
    }
    if src.match_indices("](").any(|(at, _)| {
        let dest = src[at + 2..].trim_start();
        dest.strip_prefix('<')
            .and_then(|inner| inner.find('>').map(|close| &inner[close + 1..]))
            .is_some_and(|after| !after.starts_with([' ', '\t', '\n', ')']))
    }) {
        return Some("an angle-bracket destination with more after its `>`, which it accepts");
    }
    if src.contains("]\\[") {
        return Some("an escaped bracket right after a reference link, whose text it drops");
    }
    if lines.windows(2).any(|pair| {
        let next = pair[1].trim_start();
        !pair[0].trim().is_empty()
            && pair[1].starts_with([' ', '\t'])
            && (next.starts_with("<!") || next.starts_with("<?"))
    }) {
        return Some(
            "a comment or declaration that ends a tight item's paragraph, before which it drops \
             the line break",
        );
    }
    let fence = |line: &&str| {
        let rest = line.trim_start_matches(|c: char| c.is_ascii_digit() || " \t>-+*.)".contains(c));
        rest.starts_with("```") || rest.starts_with("~~~")
    };
    if lines.iter().enumerate().any(|(i, line)| {
        !line.is_empty()
            && line.trim().is_empty()
            && lines[..i].iter().filter(|line| fence(line)).count() % 2 == 1
    }) && src.contains(['-', '+', '*', '.', ')'])
    {
        return Some(
            "a whitespace-only line in an item's fenced code, whose spaces past the item's indent \
             it keeps",
        );
    }
    if lines.iter().any(fence_tab) {
        return Some("a tab in a fence's info string");
    }
    if lines.iter().any(closing_tab) {
        return Some("a tab before an ATX heading's closing hashes");
    }
    if lines.iter().any(trailing_tab) {
        return Some("a tab at a line's end");
    }
    None
}

fn markdown_text() -> impl Strategy<Value = String> {
    let fragment = prop_oneof![
        6 => proptest::sample::select(vec![
            "[", "]", "(", ")", "\\", "`", "``", "```", "~~~", "*", "**", "_", "__", "#", "# ",
            "- ", "+ ", "* ", "1. ", "2) ", "> ", "    ", "  ", " ", "\t", "\n", "\n\n", "---",
            "===", "[a]: /u \"t\"\n", "[a]", "![", "](", "<", ">", "&amp;", "&#35;", "&nbsp;",
            "<http://e.com>", "<a@b.co>", "<div>", "</div>", "<!-- c -->", "word", "x",
        ])
        .prop_map(str::to_owned),
        1 => proptest::char::range(' ', '~').prop_map(|c| c.to_string()),
        // pulldown-cmark misses a lone `\r` as a line ending after a fence, so the set leaves it
        // out.
        1 => proptest::sample::select(vec!['\u{a0}', 'é', '🌱', '\u{300}'])
            .prop_map(|c| c.to_string()),
    ];
    // pulldown-cmark drops the newline of a code block's last line at the end of the input.
    proptest::collection::vec(fragment, 0..40).prop_map(|parts| parts.concat() + "\n")
}

/// A long run before a parser change merges sets `MARKDOWN_FUZZ_CASES`.
fn cases() -> u32 {
    std::env::var("MARKDOWN_FUZZ_CASES")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(3000)
}

/// Fixed inputs, so a pulldown-cmark bug that no rule covers yet can't fail the ordinary run at
/// random.
fn config() -> ProptestConfig {
    let config = ProptestConfig::with_cases(cases());
    if std::env::var_os("MARKDOWN_FUZZ_CASES").is_some() {
        return config;
    }
    ProptestConfig {
        rng_seed: proptest::test_runner::RngSeed::Fixed(0x6d61_726b),
        ..config
    }
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn pulldown_cmark_agrees_on_generated_markdown(text in markdown_text()) {
        if pulldown_cmark_is_wrong(&text).is_some() {
            return Ok(());
        }
        let (a, b) = (normalize(&ours(&text)), normalize(&theirs(&text)));
        prop_assert_eq!(&a, &b, "input {:?}", text);
    }
}

/// The skip list must stay narrow, or it hides the divergences the fuzzing is for.
#[test]
fn the_skip_list_passes_most_generated_markdown() {
    use proptest::strategy::ValueTree as _;
    let mut runner = proptest::test_runner::TestRunner::deterministic();
    let strategy = markdown_text();
    let total = 2000;
    let mut skipped = std::collections::BTreeMap::new();
    for _ in 0..total {
        let text = strategy.new_tree(&mut runner).expect("a value").current();
        if let Some(rule) = pulldown_cmark_is_wrong(&text) {
            *skipped.entry(rule).or_insert(0) += 1;
        }
    }
    let count: usize = skipped.values().sum();
    assert!(
        count * 10 < total,
        "{count} of {total} inputs skipped: {skipped:#?}"
    );
}
