//! Checks each input in `data/golden/` against the HTML github.com rendered for it, which
//! `markdown/scripts/record_golden.py` records.

mod github;

use markdown::{Options, Render, parse, render_html};
use serde::Deserialize;

#[derive(Deserialize)]
struct Corpus {
    recorded: String,
    repo: String,
    commit: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    file: String,
    about: String,
    differs: Option<String>,
    dialect: Option<String>,
    input: String,
    github: String,
}

const GITHUB: Render = Render {
    tagfilter: true,
    ..Render::SPEC
};

fn corpus() -> Corpus {
    serde_json::from_str(include_str!("data/golden.json")).expect("golden.json parses")
}

fn input(file: &str) -> String {
    let path = format!("{}/tests/data/golden/{file}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read_to_string(path).expect("golden.json only names files in data/golden")
}

#[test]
fn every_case_draws_as_github_com_drew_it() {
    let mut failures = Vec::new();
    for case in &corpus().cases {
        let src = input(&case.file);
        let ours = github::normalize(&render_html(&parse(&src, &Options::GFM), &GITHUB));
        let theirs = github::normalize(&case.github);
        match (&case.differs, ours == theirs) {
            (None, false) => failures.push(format!(
                "{}: {}\n--- github.com\n{theirs}--- crate\n{ours}",
                case.file, case.about
            )),
            (Some(why), true) => failures.push(format!(
                "{} draws as github.com drew it, so its `differs` is stale: {why}",
                case.file
            )),
            _ => {}
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

#[test]
fn every_dialect_case_draws_as_its_record_says() {
    let mut failures = Vec::new();
    for case in &corpus().cases {
        let Some(want) = &case.dialect else {
            continue;
        };
        let got = render_html(
            &parse(&input(&case.file), &Options::NOTES),
            &Render::DIALECT,
        );
        if got != *want {
            failures.push(format!(
                "{}: {}\n  want {want:?}\n  got  {got:?}",
                case.file, case.about
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn the_corpus_lists_each_input_once_and_names_its_recording() {
    let corpus = corpus();
    let mut listed: Vec<&str> = corpus.cases.iter().map(|c| c.file.as_str()).collect();
    listed.sort_unstable();
    let mut files: Vec<String> =
        std::fs::read_dir(format!("{}/tests/data/golden", env!("CARGO_MANIFEST_DIR")))
            .expect("the inputs' directory")
            .map(|entry| {
                entry
                    .expect("an entry")
                    .file_name()
                    .into_string()
                    .expect("UTF-8")
            })
            // Keep this filter the same as record_golden.py's.
            .filter(|name| {
                std::path::Path::new(name)
                    .extension()
                    .is_some_and(|e| e == "md")
                    && !name.starts_with('.')
            })
            .collect();
    files.sort_unstable();
    assert_eq!(listed, files);
    assert!(
        corpus.commit.len() == 40 && corpus.commit.bytes().all(|b| b.is_ascii_hexdigit()),
        "{}",
        corpus.commit
    );
    assert!(corpus.repo.contains('/'), "{}", corpus.repo);
    assert!(
        corpus.recorded.len() == 10 && corpus.recorded.as_bytes().get(4) == Some(&b'-'),
        "{}",
        corpus.recorded
    );
    for case in &corpus.cases {
        assert!(!case.about.is_empty(), "{} says what it pins", case.file);
        assert!(
            input(&case.file) == case.input,
            "{} changed after github.com rendered it: commit, push and run \
             markdown/scripts/record_golden.py",
            case.file
        );
        assert!(
            case.github.contains(&format!(
                "data-path=\"markdown/tests/data/golden/{}\"",
                case.file
            )),
            "{} holds github.com's rendering of its own file",
            case.file
        );
    }
}
