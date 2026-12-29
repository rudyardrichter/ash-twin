#![allow(dead_code, reason = "each suite reads the parts it needs")]

use markdown::{Options, Render, parse, render_html};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Example {
    pub markdown: String,
    pub html: String,
    #[serde(rename = "example")]
    pub number: u32,
    pub section: String,
    #[serde(default)]
    pub tag: String,
}

pub fn examples(json: &str) -> Vec<Example> {
    serde_json::from_str(json).expect("spec examples parse")
}

pub fn run(
    examples: &[Example],
    options: Options,
    render: &Render,
    expected: impl Fn(&Example) -> Option<String>,
) {
    let mut failures = Vec::new();
    for ex in examples {
        let tree = parse(&ex.markdown, &options);
        let html = render_html(&tree, render);
        let Some(want) = expected(ex) else {
            continue;
        };
        if html != want {
            failures.push(format!(
                "example {} ({}):\n--- markdown\n{:?}\n--- expected\n{:?}\n--- got\n{:?}",
                ex.number, ex.section, ex.markdown, want, html
            ));
        }
    }
    let passed = examples.len() - failures.len();
    let shown: Vec<&str> = failures.iter().take(40).map(String::as_str).collect();
    assert!(
        failures.is_empty(),
        "{passed}/{} examples pass\n\n{}",
        examples.len(),
        shown.join("\n\n")
    );
}
