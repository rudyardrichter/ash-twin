//! The web tests check both browser builds against the committed tree hashes.

#[path = "source/mod.rs"]
mod source;

use std::fmt::Write;
use std::fs;

use markdown::{Options, parse};
use markdown_wasm::bits;
use serde_json::{Value, json};

const BUILD: &str = "web/src/lib/markdown/build";
const TREES: &str = "markdown/wasm/tests/data/trees.json";

const FIXTURES: &[(&str, &str)] = &[
    ("commonmark-0.31.2.json", "markdown"),
    ("gfm-0.29-extensions.json", "markdown"),
    ("cmark-gfm-extensions.json", "markdown"),
    ("wikilinks.json", "input"),
    ("dialect.json", "input"),
];

const OPTIONS: [Options; 3] = [Options::COMMONMARK, Options::GFM, Options::NOTES];

const STALE: &str = "run web/scripts/build-markdown.sh and commit what it writes";

#[test]
fn the_browser_builds_are_built_from_these_sources() {
    let root = source::root();
    let want = source::source_hash(&root).expect("the sources read");
    let committed = fs::read_to_string(root.join(BUILD).join("source-hash")).unwrap_or_default();
    assert_eq!(
        committed.trim(),
        want,
        "the browser builds are stale: {STALE}"
    );
    let wasm = fs::read(root.join(BUILD).join("markdown.wasm")).expect("the .wasm reads");
    assert!(
        wasm.windows(64).any(|w| w == want.as_bytes()),
        "markdown.wasm was not built with the committed hash: {STALE}"
    );
}

#[test]
fn the_committed_tree_hashes_are_the_native_trees() {
    let root = source::root();
    let mut files = serde_json::Map::new();
    for (file, field) in FIXTURES {
        let path = root.join("markdown/tests/data").join(file);
        let cases: Vec<Value> =
            serde_json::from_str(&fs::read_to_string(path).expect("a fixture reads"))
                .expect("a fixture parses");
        let hashes: Vec<Value> = cases
            .iter()
            .map(|case| {
                let input = case[field].as_str().expect("an input");
                json!(OPTIONS.map(|o| tree_hash(input, o)))
            })
            .collect();
        files.insert((*file).to_string(), json!(hashes));
    }
    let want = serde_json::to_string(&json!({
        "options": OPTIONS.map(|o| bits(&o)),
        "fixtures": files,
    }))
    .expect("JSON serializes")
        + "\n";
    let path = root.join(TREES);
    if std::env::var_os("ASHTWIN_MARKDOWN_BLESS").is_some() {
        fs::write(&path, &want).expect("the hashes write");
        return;
    }
    let committed = fs::read_to_string(&path).unwrap_or_default();
    assert!(committed == want, "{TREES} is stale: {STALE}");
}

/// Must match the hash `web/src/lib/markdown/markdown.spec.ts` computes.
fn tree_hash(input: &str, options: Options) -> String {
    let mut words = Vec::new();
    markdown::flat::encode(&parse(input, &options), &mut words);
    let mut hash: u32 = 0x811c_9dc5;
    for byte in words.iter().flat_map(|w| w.to_le_bytes()) {
        hash = (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193);
    }
    let mut hex = String::new();
    let _ = write!(hex, "{hash:08x}");
    hex
}
