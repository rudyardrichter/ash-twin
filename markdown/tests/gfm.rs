mod common;

use markdown::{Options, Render};

const GFM: Render = Render {
    tagfilter: true,
    ..Render::SPEC
};

#[test]
fn every_gfm_extension_example_renders_as_the_spec_says() {
    let examples = common::examples(include_str!("data/gfm-0.29-extensions.json"));
    assert_eq!(examples.len(), 24);
    // cmark-gfm disables the task list examples. Rewrite them to the checkbox markup
    // that cmark-gfm's extension tests check.
    common::run(&examples, Options::GFM, &GFM, |ex| {
        Some(if ex.tag == "disabled" {
            ex.html
                .replace(
                    "<input checked=\"\" disabled=\"\" type=\"checkbox\">",
                    "<input type=\"checkbox\" checked=\"\" disabled=\"\" />",
                )
                .replace(
                    "<input disabled=\"\" type=\"checkbox\">",
                    "<input type=\"checkbox\" disabled=\"\" />",
                )
        } else {
            ex.html.clone()
        })
    });
}

#[test]
fn every_cmark_gfm_extension_example_renders_as_its_tests_say() {
    let examples = common::examples(include_str!("data/cmark-gfm-extensions.json"));
    assert_eq!(examples.len(), 30);
    // github.com draws example 25, a footnote label containing raw HTML, as text. The golden
    // corpus checks that in `footnote-label-html.md`.
    common::run(&examples, Options::GFM, &GFM, |ex| {
        (ex.html != "<IGNORE>\n").then(|| ex.html.clone())
    });
}
