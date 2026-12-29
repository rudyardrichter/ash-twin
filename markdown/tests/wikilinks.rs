use markdown::{Options, parse};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    name: String,
    input: String,
    links: Vec<Expected>,
}

#[derive(Deserialize, Debug, PartialEq, Eq)]
struct Expected {
    title: String,
    start: usize,
    end: usize,
    alias_start: Option<usize>,
    alias_end: Option<usize>,
}

#[test]
fn every_fixture_finds_its_titles_and_ranges() {
    let fixtures: Vec<Fixture> =
        serde_json::from_str(include_str!("data/wikilinks.json")).expect("fixtures parse");
    let mut failures = Vec::new();
    for fixture in &fixtures {
        let tree = parse(&fixture.input, &Options::NOTES);
        let found: Vec<Expected> = tree
            .wikilinks()
            .into_iter()
            .map(|w| Expected {
                title: w.title.clone(),
                start: w.target.start,
                end: w.target.end,
                alias_start: w.alias_range.as_ref().map(|r| r.start),
                alias_end: w.alias_range.as_ref().map(|r| r.end),
            })
            .collect();
        if found != fixture.links {
            failures.push(format!(
                "{}\n  input {:?}\n  want  {:?}\n  got   {:?}",
                fixture.name, fixture.input, fixture.links, found
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} fixtures differ:\n{}",
        failures.len(),
        fixtures.len(),
        failures.join("\n")
    );
}
