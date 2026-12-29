//! With HTML off, the spec examples render as markdown-it renders them with `html: false`, which
//! draws raw HTML as text.

mod common;

use markdown::{Options, Render};

const HTML_OFF: Options = Options {
    html: false,
    ..Options::COMMONMARK
};

#[test]
fn every_commonmark_example_with_html_off_renders_as_markdown_it_does() {
    let examples = common::examples(include_str!("data/commonmark-0.31.2-html-off.json"));
    assert_eq!(examples.len(), 652);
    // markdown-it writes an empty quote on one line, where commonmark.js doesn't.
    common::run(&examples, HTML_OFF, &Render::SPEC, |ex| {
        Some(
            ex.html
                .replace("<blockquote></blockquote>", "<blockquote>\n</blockquote>"),
        )
    });
}
