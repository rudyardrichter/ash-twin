//! Check each case's expected output against commonmark.js or cmark.

use markdown::{Kind, Options, Render, parse, render_html};

fn html(src: &str, options: Options) -> String {
    render_html(&parse(src, &options), &Render::SPEC)
}

/// commonmark.js also prints an empty `<p></p>` before the rule; cmark doesn't.
#[test]
fn a_dash_line_under_definitions_alone_is_a_thematic_break() {
    assert_eq!(
        html("[a]: /u \"t\"\n---\n", Options::COMMONMARK),
        "<hr />\n"
    );
}

#[test]
fn an_equals_line_under_definitions_alone_is_a_paragraph_of_its_own() {
    let src = "[a]: /u \"t\"\n===\n";
    assert_eq!(html(src, Options::COMMONMARK), "<p>===</p>\n");
    let tree = parse(src, &Options::COMMONMARK);
    let paragraph = tree
        .descendants(0)
        .find(|&id| matches!(tree.node(id).kind, Kind::Paragraph))
        .expect("a paragraph");
    assert_eq!(tree.text(paragraph), "===");
}

#[test]
fn a_table_that_takes_a_paragraph_s_last_line_leaves_the_paragraph_its_own_lines() {
    let tree = parse("===\n| a | b |\n|---|:-:|\n", &Options::GFM);
    let paragraph = tree
        .descendants(0)
        .find(|&id| matches!(tree.node(id).kind, Kind::Paragraph))
        .expect("a paragraph");
    assert_eq!(tree.text(paragraph), "===");
}

/// pulldown-cmark reads the `[` as an info string.
#[test]
fn a_lone_carriage_return_ends_a_fence_line() {
    assert_eq!(
        html("```\r[", Options::COMMONMARK),
        "<pre><code>[\n</code></pre>\n"
    );
}

/// pulldown-cmark keeps the tab in the language.
#[test]
fn a_tab_ends_a_fence_s_language_word() {
    assert_eq!(
        html("```[\t[\n", Options::COMMONMARK),
        "<pre><code class=\"language-[\"></code></pre>\n"
    );
}

#[test]
fn a_blank_line_after_indented_code_in_an_item_loosens_the_list() {
    assert_eq!(
        html("-     x\n\n  y\n", Options::COMMONMARK),
        "<ul>\n<li>\n<pre><code>x\n</code></pre>\n<p>y</p>\n</li>\n</ul>\n"
    );
}

/// pulldown-cmark keeps the continuation line's indent in the span.
#[test]
fn a_code_span_across_lines_drops_the_continuation_indent() {
    assert_eq!(
        html("``\n    # ``\n", Options::COMMONMARK),
        "<p><code>#</code></p>\n"
    );
}

/// pulldown-cmark takes `<http://e.com>()` as the destination.
#[test]
fn an_angle_bracket_destination_ends_at_its_closing_bracket() {
    assert_eq!(
        html("![](<http://e.com>())\n", Options::COMMONMARK),
        "<p>![](<a href=\"http://e.com\">http://e.com</a>())</p>\n"
    );
}

/// pulldown-cmark drops the `[a]` after the link.
#[test]
fn an_escaped_bracket_after_a_shortcut_reference_is_text() {
    assert_eq!(
        html("[a]: /u\n\n[a]\\[a]\n", Options::COMMONMARK),
        "<p><a href=\"/u\">a</a>[a]</p>\n"
    );
}

/// pulldown-cmark keeps the tab in the heading's text.
#[test]
fn a_trailing_tab_is_not_part_of_a_heading() {
    assert_eq!(html("# !\t\n", Options::COMMONMARK), "<h1>!</h1>\n");
}

/// pulldown-cmark reads the indented `>` as a marker and drops it.
#[test]
fn an_indented_quote_marker_on_a_lazy_line_is_text() {
    assert_eq!(
        html(">a\n    > b\n", Options::COMMONMARK),
        "<blockquote>\n<p>a\n&gt; b</p>\n</blockquote>\n"
    );
}

/// pulldown-cmark puts the indented line in the quote.
#[test]
fn an_indented_line_after_an_empty_quote_is_code() {
    assert_eq!(
        html(">\n\t>\n", Options::COMMONMARK),
        "<blockquote>\n</blockquote>\n<pre><code>&gt;\n</code></pre>\n"
    );
}

/// pulldown-cmark keeps a `#` in both.
#[test]
fn a_space_and_a_tab_before_the_closing_sequence_end_an_atx_heading() {
    assert_eq!(html("# # \t#    \n", Options::COMMONMARK), "<h1>#</h1>\n");
}

/// pulldown-cmark keeps the `##` as text.
#[test]
fn a_tab_before_closing_hashes_ends_an_atx_heading() {
    assert_eq!(html("# [\t##\n", Options::COMMONMARK), "<h1>[</h1>\n");
}

/// cmark and cmark-gfm strip trailing tabs before a soft break, as this does; commonmark.js
/// keeps them. pulldown-cmark reads a space and a tab as a hard break.
#[test]
fn trailing_spaces_and_tabs_before_a_soft_break_are_stripped() {
    assert_eq!(html("a \t\nb\n", Options::COMMONMARK), "<p>a\nb</p>\n");
}

/// cmark and pulldown-cmark escape it; commonmark.js writes it raw, which a `"` could end.
#[test]
fn raw_html_in_alt_text_is_escaped() {
    assert_eq!(
        html("![<a title=\"x\">]()\n", Options::COMMONMARK),
        "<p><img src=\"\" alt=\"&lt;a title=&quot;x&quot;&gt;\" /></p>\n"
    );
}

#[test]
fn a_backtick_run_closes_after_an_earlier_span_of_the_same_length() {
    assert_eq!(
        html("`~~~```~~~```~~~```[```\n", Options::COMMONMARK),
        "<p>`~~~<code>~~~</code>~~~<code>[</code></p>\n"
    );
}

/// pulldown-cmark drops the indented line.
#[test]
fn an_indented_line_after_a_definition_in_a_quote_is_its_text() {
    assert_eq!(
        html(">[a]: /u \"t\"\n\t>\n", Options::COMMONMARK),
        "<blockquote>\n<p>&gt;</p>\n</blockquote>\n"
    );
}

fn gfm(src: &str) -> String {
    let render = Render {
        tagfilter: true,
        ..Render::SPEC
    };
    render_html(&parse(src, &Options::GFM), &render)
}

fn first_text<'a>(tree: &markdown::Tree<'a>, pick: impl Fn(&Kind) -> bool) -> &'a str {
    let id = tree
        .descendants(0)
        .find(|&id| pick(&tree.node(id).kind))
        .expect("a node of that kind");
    tree.text(id)
}

#[test]
fn a_table_under_a_paragraph_line_in_an_item_leaves_the_list_tight() {
    assert!(gfm("- a\n  b | c\n  |-|-|\n- d\n").contains("<li>d</li>"));
}

#[test]
fn a_line_after_a_definition_only_paragraph_keeps_the_list_tight() {
    assert_eq!(
        html("- [a]: /u\n  ===\n", Options::COMMONMARK),
        "<ul>\n<li>===</li>\n</ul>\n"
    );
}

#[test]
fn a_footnote_definition_ends_with_its_last_child() {
    assert!(gfm("- [^1]: a\n\n- b\n").contains("<li>\n<p>b</p>"));
    let tree = parse("[^1]: a\n\n\nb\n", &Options::GFM);
    assert_eq!(
        first_text(&tree, |k| matches!(k, Kind::FootnoteDefinition(_))),
        "[^1]: a"
    );
}

#[test]
fn indented_code_drops_a_last_line_of_spaces_after_a_split_tab() {
    assert_eq!(
        html(">     a\n>\t\t  ", Options::COMMONMARK),
        "<blockquote>\n<pre><code>a\n</code></pre>\n</blockquote>\n"
    );
}

/// A list item nests a list and an item, so at depth 99 neither the first item nor its sibling
/// fits, and at 98 both do.
#[test]
fn the_depth_limit_treats_sibling_items_alike() {
    let at = |depth: usize| {
        let quotes = ">".repeat(depth);
        html(&format!("{quotes}- a\n{quotes}- b\n"), Options::COMMONMARK)
    };
    assert_eq!(at(99).matches("<li>").count(), 0);
    assert_eq!(at(98).matches("<li>").count(), 2);
}

#[test]
fn an_empty_task_item_covers_its_task_marker() {
    let tree = parse("- [ ]\n- [x]   \n", &Options::NOTES);
    assert_eq!(first_text(&tree, |k| matches!(k, Kind::Item(_))), "- [ ]");
    assert!(matches!(tree.node(tree.node_at(3)).kind, Kind::Item(_)));
}

#[test]
fn an_html_block_keeps_its_trailing_spaces() {
    assert_eq!(html("<!-- a -->  ", Options::COMMONMARK), "<!-- a -->  \n");
}

/// cmark-gfm filters an HTML block before trimming it.
#[test]
fn the_tag_filter_catches_a_tag_that_ends_an_html_block() {
    let out = gfm("> <script\n\nalert(1)//\n");
    assert!(out.contains("&lt;script"), "{out}");
    assert!(!out.contains("<script"), "{out}");
}

/// cmark-gfm doesn't keep a node for a nested definition or a link definition in the section.
#[test]
fn backrefs_stay_in_a_last_paragraph_before_nested_definitions() {
    let nested = gfm("x[^a] y[^b]\n\n[^a]: para\n    [^b]: inner\n");
    assert!(nested.contains("<p>para <a href=\"#fnref-a\""), "{nested}");
    let link = gfm("x[^a]\n\n[^a]: para\n\n    [r]: /u\n");
    assert!(link.contains("<p>para <a href=\"#fnref-a\""), "{link}");
}

#[test]
fn nul_in_raw_html_and_urls_renders_as_the_replacement_character() {
    let block = html("<div>a\u{0}b</div>\n", Options::COMMONMARK);
    assert!(
        !block.contains('\u{0}') && block.contains('\u{fffd}'),
        "{block:?}"
    );
    let link = html("<https://x\u{0}y>\n", Options::COMMONMARK);
    assert!(!link.contains('\u{0}') && !link.contains("%00"), "{link:?}");
}

/// cmark-gfm joins escapes and entities into the text before it scans for addresses.
#[test]
fn an_email_address_runs_through_escapes_and_entities() {
    assert_eq!(
        gfm("foo\\_bar@example.com\n"),
        "<p><a href=\"mailto:foo_bar@example.com\">foo_bar@example.com</a></p>\n"
    );
    assert_eq!(
        gfm("x a&#64;b.com\n"),
        "<p>x <a href=\"mailto:a@b.com\">a@b.com</a></p>\n"
    );
}

/// cmark-gfm keeps `xmpp:` once it has matched it.
#[test]
fn an_xmpp_address_after_mailto_keeps_its_resource() {
    assert_eq!(
        gfm("mailto:xmpp:a@b.c/d\n"),
        "<p><a href=\"mailto:xmpp:a@b.c/d\">mailto:xmpp:a@b.c/d</a></p>\n"
    );
}

/// cmark-gfm reads `![^` as the text `!`.
#[test]
fn a_bang_before_a_caret_bracket_is_text() {
    assert_eq!(gfm("![^x](u)\n"), "<p>!<a href=\"u\">^x</a></p>\n");
}

/// GFM unescapes `\|` in a cell before inline parsing.
#[test]
fn a_cell_s_escaped_pipe_is_a_pipe_in_autolinks_and_labels() {
    let autolink = gfm("| <http://a.com/x\\|y> |\n|---|\n| x |\n");
    assert!(
        autolink.contains("<a href=\"http://a.com/x%7Cy\">http://a.com/x|y</a>"),
        "{autolink}"
    );
    let label = gfm("| [a\\|b] |\n|---|\n| x |\n\n[a|b]: /u\n");
    assert!(label.contains("<a href=\"/u\">a|b</a>"), "{label}");
}

/// CommonMark replaces U+0000 before parsing.
#[test]
fn nul_in_a_destination_is_the_replacement_character() {
    let out = html("[a](https://x\u{0}y)\n", Options::COMMONMARK);
    assert_eq!(out, "<p><a href=\"https://x%EF%BF%BDy\">a</a></p>\n");
}

/// pulldown-cmark drops the line break between the paragraph and the comment.
#[test]
fn a_comment_that_ends_a_tight_item_s_paragraph_keeps_its_line_break() {
    assert_eq!(
        html("- [\n  <!-- c -->\n", Options::COMMONMARK),
        "<ul>\n<li>[\n<!-- c -->\n</li>\n</ul>\n"
    );
}

/// pulldown-cmark reads the `>` of the tab-indented lazy line as a quote marker.
#[test]
fn a_lazy_line_s_indented_angle_bracket_is_text() {
    assert_eq!(
        html(">[a]: /u \"t\"\n**\n\t>\n", Options::COMMONMARK),
        "<blockquote>\n<p>**\n&gt;</p>\n</blockquote>\n"
    );
}

/// pulldown-cmark keeps the spaces past the item's indent on the whitespace-only line.
#[test]
fn a_whitespace_only_line_in_an_item_s_fence_is_empty() {
    assert_eq!(
        html("- ~~~\n    \n", Options::COMMONMARK),
        "<ul>\n<li>\n<pre><code>\n</code></pre>\n</li>\n</ul>\n"
    );
}
