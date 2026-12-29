mod common;

use markdown::{Options, Render};

#[test]
fn every_commonmark_example_renders_as_the_spec_says() {
    let examples = common::examples(include_str!("data/commonmark-0.31.2.json"));
    assert_eq!(examples.len(), 652);
    common::run(&examples, Options::COMMONMARK, &Render::SPEC, |ex| {
        Some(ex.html.clone())
    });
}
