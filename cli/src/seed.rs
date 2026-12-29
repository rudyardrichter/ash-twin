use reqwest::StatusCode;

struct SeedNote {
    title: &'static str,
    tags: &'static [&'static str],
    body: &'static [&'static str],
}

pub async fn run(client: &reqwest::Client, server: &str) -> anyhow::Result<()> {
    let url = format!("{server}/api/notes");
    let listing: serde_json::Value = client
        .get(&url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let mine: Vec<String> = listing
        .get("notes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|note| note.get("title")?.as_str().map(str::to_lowercase))
        .collect();
    for note in SEED_NOTES {
        let payload = serde_json::json!({
            "title": note.title,
            "body": unwrapped(note.body),
            "tags": note.tags,
        });
        let response = client.post(&url).json(&payload).send().await?;
        match response.status() {
            StatusCode::CREATED => println!("created  {}", note.title),
            StatusCode::CONFLICT if mine.contains(&note.title.to_lowercase()) => {
                println!("exists   {}  (skipped)", note.title);
            }
            StatusCode::CONFLICT => anyhow::bail!(
                "\"{}\" belongs to another owner: this database was seeded with a different \
                 [auth] setting. Wipe it (scripts/dev/stack.sh reset).",
                note.title,
            ),
            status => anyhow::bail!(
                "POST {url} for \"{}\" failed: {status}: {}",
                note.title,
                response.text().await.unwrap_or_default(),
            ),
        }
    }
    Ok(())
}

/// A newline inside a paragraph is a line break, so the reader would show every wrap in a body sent
/// as written. The notes must only contain prose and `- ` lists.
fn unwrapped(lines: &[&str]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut prose_before = false;
    for &line in lines {
        let prose = !line.trim().is_empty() && !line.starts_with(['-', ' ']);
        match out.last_mut() {
            Some(last) if prose && prose_before => {
                last.push(' ');
                last.push_str(line);
            }
            _ => out.push(line.to_owned()),
        }
        prose_before = prose;
    }
    out.join("\n")
}

const SEED_NOTES: &[SeedNote] = &[
    SeedNote {
        title: "Evergreen notes",
        tags: &[],
        body: &[
            "Notes should be written to evolve, not to be filed. A note earns",
            "its keep by being linked, revisited, and rewritten — the garden",
            "metaphor over the archive metaphor.",
            "",
            "The failure mode of every notes app is the write-only append log.",
            "[[Capture friction]] pushes everything toward the inbox; the",
            "question is what pulls it back out. See [[Pane systems in note apps]]",
            "for how the reading surface participates.",
            "",
            "- Properties worth defending",
            "  - atomic: one idea per note",
            "    - splitting late is harder than merging late",
            "  - concept-oriented titles, so links read as claims",
            "  - densely linked: [[Two registers, one surface]] shows in lists too",
        ],
    },
    SeedNote {
        title: "Two registers, one surface",
        tags: &[],
        body: &[
            "Everything at rest speaks analog; one electric blue is reserved",
            "exclusively for live machinery — presence, hint chips, the focused",
            "edge, the active mode segment. **If nothing is running, zero blue.**",
            "",
            "This is enforceable in code review, not a mood board. The rule",
            "gives the trust gradient a color: paper things are calm, machine",
            "things announce themselves, and nothing pretends to be the other.",
            "",
            "In-universe: Claude is the Ita — inside the walls, indispensable,",
            "under its own discipline.",
        ],
    },
    SeedNote {
        title: "Pane systems in note apps",
        tags: &[],
        body: &[
            "Matuschak-style stacked panes solve the juggling problem: following",
            "a link opens context *to the right* instead of destroying where you",
            "came from. The stack is the working memory, made visible.",
            "",
            "A pane is a note **or a query**. The inbox, the drafts queue, and",
            "search results are all just query panes — the quickfix list, for",
            "notes. Queries are pinnable.",
            "",
            "Instead of horizontal scroll: a bounded accordion. The reading set",
            "keeps full measure; history decays geometrically into a gutter, so",
            "50 open panes and 100 occupy the same footprint. See",
            "[[Vim grammar for stacks]] for how `h`/`l` walks the lens.",
            "",
            "- Open questions",
            "  - spine legibility below 24px",
            "    - rotated title vs bare edge",
            "  - should closing a pane restore focus left or right?",
            "  - what does following a link from a mid-stack pane do?",
        ],
    },
    SeedNote {
        title: "Vim grammar for stacks",
        tags: &[],
        body: &[
            "Two layers: **stack mode** (the desktop is the buffer) and **edit",
            "mode** (CodeMirror owns the keyboard wholesale). `Esc` unwinds:",
            "insert → normal → stack.",
            "",
            "The reveal is modal, not positional: normal mode renders the",
            "markdown; insert shows the raw source. Obsidian, plus vim — the",
            "mode boundary does what cursor-line heuristics do elsewhere.",
            "",
            "- Stack-mode keys",
            "  - `h` / `l` move the focus cursor along the panes",
            "  - `j` / `k` walk the block cursor, or a query list",
            "  - `f` hint mode, homerow labels on every link",
            "  - `Tab` folds at the block cursor",
            "",
            "Open: do we need marks (`m`, backtick) for pane positions, or is",
            "the [[Pane systems in note apps]] gutter itself the mark ring?",
        ],
    },
    SeedNote {
        title: "Traveller rules interactions",
        tags: &["botc"],
        body: &[
            "Travellers are balanced by the group, not the script — the ST is",
            "the only real safety valve. Keep a running list of interactions",
            "that have actually bitten us at the table.",
            "",
            "- Interactions to check",
            "  - Beggar + Scapegoat",
            "    - dead vote donation timing is ST discretion",
            "  - Bureaucrat night order vs poisoned nominations",
            "    - resolved: night order sheet wins, always",
            "  - Thief on the final night",
            "    - swap *after* the vote is tallied, not during",
            "",
            "Related: [[Sess 14 — Trouble Brewing]] had the Beggar case live.",
        ],
    },
    SeedNote {
        title: "Capture friction",
        tags: &[],
        body: &[
            "Zero decisions at capture: no title, no tags, no destination. Send",
            "clears optimistically; offline is a wording change, never an error",
            "state.",
            "",
            "Every decision demanded at capture time is paid at the worst",
            "possible moment — when the thought is still volatile. Defer all",
            "of it to triage, where [[Evergreen notes]] thinking applies.",
        ],
    },
    SeedNote {
        title: "Sess 14 — Trouble Brewing",
        tags: &["botc"],
        body: &[
            "beggar asked scapegoat for the dead vote mid-nomination — ruled it",
            "legal but awkward, check the almanac wording. also: undertaker",
            "info on the drunk ravenkeeper was chef’s kiss.",
        ],
    },
    SeedNote {
        title: "Plex vs Söhne",
        tags: &[],
        body: &[
            "IBM Plex for UI and body — Sans for chrome, Serif for the notes",
            "themselves, Mono as the machine voice: IDs, timestamps, query",
            "strings, the mode line.",
            "",
            "Söhne is the optional upgrade tier — but the grammar has to work",
            "in the free font first. If the design only reads with Söhne, the",
            "design is wrong. See [[Two registers, one surface]].",
        ],
    },
    SeedNote {
        title: "The Ita",
        tags: &[],
        body: &[
            "Inside the walls, indispensable, under its own discipline. The",
            "agent is a resident, not a guest and not an owner: full access to",
            "the tool layer, zero access to [[Purge semantics]], every action",
            "in the audit log.",
        ],
    },
    SeedNote {
        title: "smart blocks tab folding",
        tags: &[],
        body: &[
            "nested lists should fold by default — tab toggles at the cursor.",
            "almost pure prose otherwise, no handles, no drag chrome. the",
            "outline is an emergent property of indentation, not a data model.",
        ],
    },
];

#[cfg(test)]
mod tests {
    use super::unwrapped;

    #[test]
    fn a_paragraph_s_wrapped_lines_join_and_a_list_stays() {
        let body = [
            "One paragraph",
            "wrapped twice",
            "and again.",
            "",
            "- an item",
            "  - a child",
            "",
            "after the list",
            "and more",
        ];
        assert_eq!(
            unwrapped(&body),
            "One paragraph wrapped twice and again.\n\n- an item\n  - a child\n\n\
             after the list and more"
        );
    }

    #[test]
    fn every_seeded_paragraph_is_one_line() {
        for note in super::SEED_NOTES {
            let body = unwrapped(note.body);
            assert!(
                body.split("\n\n")
                    .all(|block| block.starts_with("- ") || !block.contains('\n')),
                "{}: {body:?}",
                note.title
            );
        }
    }
}
