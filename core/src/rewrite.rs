//! Where a note has a shape that md.ts (`web/src/lib/notes/md.ts`) and CommonMark read differently,
//! and that a rewrite could remove without changing what the writer meant:
//!
//! - `Heading`: a line of text above a line of `-` or `=`, which CommonMark reads as a heading;
//! - `Shallow`: an item nested under another by less than its content column, as 2 spaces under
//!   `1.`, which stops nesting;
//! - `EmptyItem`: an empty item directly under a line of text, which joins that line, or one that
//!   leaves the item md.ts nested it under.
//!
//! The CommonMark tree doesn't contain what md.ts parsed, so [`MdRead`] reads the lines as md.ts's
//! `parseBlocksRaw` does. `web/src/lib/notes/markdown-diff.ts` finds the same instances with md.ts
//! itself, and both pass `tests/data/rewrite-causes.json`.

use std::collections::{BTreeMap, HashSet};

use markdown::{Kind, NIL, NodeId, Options, Tree};

use crate::db::Db;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Cause {
    Heading = 1,
    Shallow = 2,
    EmptyItem = 10,
}

impl Cause {
    pub const ALL: [Cause; 3] = [Cause::Heading, Cause::Shallow, Cause::EmptyItem];
}

/// `line` counts from 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Instance {
    pub line: usize,
    pub cause: Cause,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Count {
    pub notes: u64,
    pub owners: u64,
    pub instances: u64,
}

/// Counts alone, so a run over every owner's notes doesn't show a body or title.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DryRun {
    pub scanned: u64,
    /// Every cause, including those with no instances.
    pub causes: BTreeMap<Cause, Count>,
}

pub async fn dry_run(db: &Db) -> sqlx::Result<DryRun> {
    // Ids first and bodies one at a time, so the pass never has every body in memory.
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM notes WHERE encrypted = 0")
        .fetch_all(&db.readers)
        .await?;
    let mut run = DryRun {
        scanned: 0,
        causes: Cause::ALL.iter().map(|&c| (c, Count::default())).collect(),
    };
    let mut owners: BTreeMap<Cause, HashSet<String>> = BTreeMap::new();
    for id in ids {
        let row: Option<(String, String)> =
            sqlx::query_as("SELECT owner, body FROM notes WHERE id = ?1")
                .bind(&id)
                .fetch_optional(&db.readers)
                .await?;
        // A note deleted since the id scan.
        let Some((owner, body)) = row else {
            continue;
        };
        run.scanned += 1;
        let found = instances(&body);
        let mut touched: Vec<Cause> = found.iter().map(|i| i.cause).collect();
        touched.sort();
        touched.dedup();
        for i in &found {
            run.causes.entry(i.cause).or_default().instances += 1;
        }
        for cause in touched {
            let count = run.causes.entry(cause).or_default();
            count.notes += 1;
            if owners.entry(cause).or_default().insert(owner.clone()) {
                count.owners += 1;
            }
        }
    }
    Ok(run)
}

#[must_use]
pub fn instances(body: &str) -> Vec<Instance> {
    let tree = markdown::parse(body, &Options::NOTES);
    let lines: Vec<&str> = body.split('\n').collect();
    let md = MdRead::of(&lines);
    let starts: Vec<usize> = std::iter::once(0)
        .chain(body.match_indices('\n').map(|(i, _)| i + 1))
        .collect();
    let line_of = |offset: usize| starts.partition_point(|&s| s <= offset) - 1;
    let empty = |line: usize| md.items.get(&line).is_some_and(|item| item.empty);
    let mut out = Vec::new();
    let mut items = Vec::new();
    for id in tree.descendants(0) {
        let node = tree.node(id);
        match node.kind {
            Kind::Item(_) => items.push(id),
            Kind::Heading { setext: true, .. } => {
                let from = line_of(node.start);
                let line = line_of(node.end.saturating_sub(1));
                if md.text.get(from).copied().unwrap_or(false) {
                    let cause = if empty(line) {
                        Cause::EmptyItem
                    } else {
                        Cause::Heading
                    };
                    out.push(Instance { line, cause });
                }
            }
            Kind::Paragraph => {
                for l in tree.lines(id).iter().skip(1) {
                    let line = line_of(l.start);
                    if empty(line) {
                        out.push(Instance {
                            line,
                            cause: Cause::EmptyItem,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    for &item in &items {
        let line = line_of(tree.node(item).start);
        let Some(MdItem {
            parent: Some(parent),
            empty,
        }) = md.items.get(&line).copied()
        else {
            continue;
        };
        let owner = items
            .iter()
            .rev()
            .find(|&&p| line_of(tree.node(p).start) == parent);
        if owner.is_some_and(|&p| !descends(&tree, item, p)) {
            // A rewrite would delete an empty item's line instead of moving it, so an empty item
            // that leaves its parent is `EmptyItem`.
            let cause = if empty {
                Cause::EmptyItem
            } else {
                Cause::Shallow
            };
            out.push(Instance { line, cause });
        }
    }
    out.sort();
    out
}

fn descends(tree: &Tree<'_>, id: NodeId, ancestor: NodeId) -> bool {
    let mut p = tree.node(id).parent;
    while p != NIL {
        if p == ancestor {
            return true;
        }
        p = tree.node(p).parent;
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MdItem {
    parent: Option<usize>,
    empty: bool,
}

/// What `parseBlocksRaw` in md.ts made of each line, limited to what [`instances`] reads.
struct MdRead {
    text: Vec<bool>,
    items: std::collections::HashMap<usize, MdItem>,
}

impl MdRead {
    /// The same blocks, checked in the same order, as `parseBlocksRaw`.
    fn of(lines: &[&str]) -> MdRead {
        let mut read = MdRead {
            text: vec![false; lines.len()],
            items: std::collections::HashMap::new(),
        };
        let at = |i: usize| lines.get(i).copied();
        let mut i = 0;
        while let Some(line) = at(i) {
            if is_blank(line) {
                i += 1;
            } else if let Some(open) = fence_open(line) {
                i += 1;
                while at(i).is_some_and(|l| fence_close(l).is_none_or(|close| close < open)) {
                    i += 1;
                }
                i += 1;
            } else if is_fndef(line) {
                read.mark(i);
                i += 1;
            } else if crate::blobs::is_image_line(line) || is_hr(line) || is_heading(line) {
                i += 1;
            } else if is_quote(line) {
                while at(i).is_some_and(is_quote) {
                    i += 1;
                }
            } else if list_line(line).is_some() {
                let mut stack: Vec<Option<usize>> = vec![None];
                while let Some(item) = at(i).and_then(list_line) {
                    let depth = item.indent / 2;
                    stack.truncate(depth + 1);
                    while stack.len() < depth + 1 {
                        stack.push(stack.last().copied().flatten());
                    }
                    let parent = stack.last().copied().flatten();
                    read.items.insert(
                        i,
                        MdItem {
                            parent,
                            empty: item.empty,
                        },
                    );
                    read.mark(i);
                    stack.push(Some(i));
                    i += 1;
                }
            } else if table_cols(line, at(i + 1)).is_some() {
                i += 2;
                while at(i).is_some_and(|row| {
                    !is_blank(row) && row.contains('|') && !starts_block(row, at(i + 1))
                }) {
                    i += 1;
                }
            } else {
                // Every line that starts a block matches a branch above, so the first line is text.
                read.mark(i);
                i += 1;
                while at(i).is_some_and(|l| !is_blank(l) && !starts_block(l, at(i + 1))) {
                    read.mark(i);
                    i += 1;
                }
            }
        }
        read
    }

    fn mark(&mut self, line: usize) {
        if let Some(t) = self.text.get_mut(line) {
            *t = true;
        }
    }
}

/// JavaScript's `\s`, which is also what its `trim` removes.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn is_blank(text: &str) -> bool {
    text.chars().all(js_space)
}

/// JavaScript's `.` matches none of these characters, so a pattern ending in `(.*)$` doesn't match
/// a line that contains one.
fn has_terminator(text: &str) -> bool {
    text.contains(['\r', '\u{2028}', '\u{2029}'])
}

/// md.ts's `FENCE_RE`, which doesn't match "``` js", so that line is text.
fn fence_open(line: &str) -> Option<usize> {
    let rest = line.trim_start_matches('`');
    let ticks = line.len() - rest.len();
    let info = rest
        .find(|c: char| c == '`' || js_space(c))
        .unwrap_or(rest.len());
    (ticks >= 3 && rest.get(info..).is_some_and(is_blank)).then_some(ticks)
}

/// md.ts's `FENCE_CLOSE_RE`.
fn fence_close(line: &str) -> Option<usize> {
    let rest = line.trim_start_matches('`');
    let ticks = line.len() - rest.len();
    (ticks >= 3 && is_blank(rest)).then_some(ticks)
}

/// md.ts's `HEADING_RE`.
fn is_heading(line: &str) -> bool {
    let rest = line.trim_start_matches('#');
    let hashes = line.len() - rest.len();
    (1..=6).contains(&hashes) && rest.starts_with(' ') && !has_terminator(rest)
}

/// md.ts's `HR_RE`.
fn is_hr(line: &str) -> bool {
    let rest = line.trim_start_matches(' ');
    let Some(marker) = rest.chars().next() else {
        return false;
    };
    let tail = rest.trim_start_matches(marker);
    line.len() - rest.len() <= 3
        && matches!(marker, '-' | '*' | '_')
        && rest.len() - tail.len() >= 3
        && is_blank(tail)
}

/// md.ts's `QUOTE_RE`.
fn is_quote(line: &str) -> bool {
    let rest = line.trim_start_matches(' ');
    line.len() - rest.len() <= 3
        && rest
            .strip_prefix('>')
            .is_some_and(|body| !has_terminator(body))
}

/// md.ts's `FNDEF_RE`.
fn is_fndef(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("[^") else {
        return false;
    };
    let label = rest
        .find(|c: char| c == ']' || js_space(c))
        .unwrap_or(rest.len());
    label > 0
        && rest
            .get(label..)
            .and_then(|r| r.strip_prefix("]:"))
            .is_some_and(|body| !has_terminator(body))
}

struct ListLine<'a> {
    /// In UTF-16 units, which is what md.ts counts.
    indent: usize,
    number: Option<&'a str>,
    empty: bool,
}

/// md.ts's `LIST_RE`.
fn list_line(line: &str) -> Option<ListLine<'_>> {
    let body = line.trim_start_matches(js_space);
    let indent = line.chars().take_while(|&c| js_space(c)).count();
    let (number, after) = if let Some(after) = body.strip_prefix(['-', '*', '+']) {
        (None, after)
    } else {
        let after = body.trim_start_matches(|c: char| c.is_ascii_digit());
        let digits = body
            .get(..body.len() - after.len())
            .filter(|d| !d.is_empty())?;
        (Some(digits), after.strip_prefix(['.', ')'])?)
    };
    let rest = after.strip_prefix(' ')?;
    if has_terminator(rest) {
        return None;
    }
    let task = TASK
        .iter()
        .any(|t| rest == *t || rest.starts_with(&format!("{t} ")));
    Some(ListLine {
        indent,
        number,
        empty: !task && is_blank(rest),
    })
}

const TASK: [&str; 3] = ["[ ]", "[x]", "[X]"];

fn table_cols(line: &str, next: Option<&str>) -> Option<usize> {
    let next = next?;
    if !line.contains('|') || !next.contains('-') {
        return None;
    }
    let delim = cells(next);
    (delim.len() == cells(line).len() && delim.iter().all(|c| is_delim_cell(c)))
        .then_some(delim.len())
}

fn cells(row: &str) -> Vec<&str> {
    let body = row.trim_matches(js_space);
    let body = body.strip_prefix('|').unwrap_or(body);
    let body = body.strip_suffix('|').unwrap_or(body);
    body.split('|').map(|c| c.trim_matches(js_space)).collect()
}

fn is_delim_cell(cell: &str) -> bool {
    let dashes = cell.strip_prefix(':').unwrap_or(cell);
    let dashes = dashes.strip_suffix(':').unwrap_or(dashes);
    !dashes.is_empty() && dashes.bytes().all(|b| b == b'-')
}

/// Whether this line starts a block and so ends a paragraph above it, as in md.ts's `startsBlock`.
/// Of the ordered markers, only `1.` or `1)` may interrupt one, so "1984. " stays text.
fn starts_block(line: &str, next: Option<&str>) -> bool {
    let gate = line
        .chars()
        .next()
        .is_some_and(|c| js_space(c) || "-*+0123456789`#>[_!|".contains(c));
    if !gate {
        return false;
    }
    if table_cols(line, next).is_some() {
        return true;
    }
    if let Some(item) = list_line(line) {
        return item.number.is_none_or(|digits| digits == "1");
    }
    fence_open(line).is_some()
        || is_heading(line)
        || is_hr(line)
        || is_quote(line)
        || is_fndef(line)
        || crate::blobs::is_image_line(line)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;
    use crate::db;
    use crate::docs::Docs;
    use crate::notes::NewNote;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        body: String,
        instances: Vec<Expected>,
    }

    #[derive(Deserialize, Debug, PartialEq)]
    struct Expected {
        cause: u8,
        line: usize,
    }

    #[test]
    fn the_shared_cases() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../tests/data/rewrite-causes.json")).unwrap();
        for case in cases {
            let found: Vec<Expected> = instances(&case.body)
                .into_iter()
                .map(|i| Expected {
                    cause: i.cause as u8,
                    line: i.line,
                })
                .collect();
            assert_eq!(found, case.instances, "{}", case.name);
        }
    }

    #[tokio::test]
    async fn the_dry_run_counts_notes_owners_and_instances_and_writes_nothing() {
        let (db, _guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let docs = Docs::new(db.clone());
        for (owner, title, body) in [
            ("ada", "One", "Title\n---\n\n1. a\n  - b\n  - c\n"),
            ("ada", "Two", "x\n===\n"),
            ("bob", "Three", "- a\n  - \n\nz\n---\n"),
            ("bob", "Four", "plain\n"),
        ] {
            docs.create_note(NewNote {
                owner: owner.into(),
                title: title.into(),
                body: body.into(),
                tags: Vec::new(),
            })
            .await
            .unwrap();
        }
        let snapshot = || async {
            let notes: Vec<(String, String, String)> =
                sqlx::query_as("SELECT id, body, updated_at FROM notes ORDER BY id")
                    .fetch_all(&db.readers)
                    .await
                    .unwrap();
            let updates: i64 = sqlx::query_scalar("SELECT count(*) FROM updates")
                .fetch_one(&db.readers)
                .await
                .unwrap();
            (notes, updates)
        };
        let before = snapshot().await;
        let run = dry_run(&db).await.unwrap();
        let count = |notes, owners, instances| Count {
            notes,
            owners,
            instances,
        };
        assert_eq!(run.scanned, 4);
        assert_eq!(
            run.causes.into_iter().collect::<Vec<_>>(),
            [
                (Cause::Heading, count(3, 2, 3)),
                (Cause::Shallow, count(1, 1, 2)),
                (Cause::EmptyItem, count(1, 1, 1)),
            ]
        );
        assert_eq!(snapshot().await, before);
    }

    #[tokio::test]
    async fn an_empty_corpus_still_names_every_cause() {
        let (db, _guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let run = dry_run(&db).await.unwrap();
        assert_eq!(run.scanned, 0);
        assert_eq!(run.causes.keys().copied().collect::<Vec<_>>(), Cause::ALL);
    }

    #[test]
    fn a_list_line_reads_as_md_ts_reads_it() {
        let read = |l| list_line(l).map(|m| (m.indent, m.number, m.empty));
        assert_eq!(read("  - a"), Some((2, None, false)));
        assert_eq!(read("10) b"), Some((0, Some("10"), false)));
        assert_eq!(read("- "), Some((0, None, true)));
        assert_eq!(read("- [ ]"), Some((0, None, false)));
        assert!(read("-a").is_none());
        assert!(read("- a\r").is_none());
        assert_eq!(read("\u{3000}- ").map(|m| m.0), Some(1));
    }

    #[test]
    fn md_ts_reads_a_number_under_text_as_text() {
        let read = MdRead::of(&["a", "2. b", "3. ", "- c"]);
        assert_eq!(read.text, [true, true, true, true]);
        assert_eq!(read.items.keys().copied().collect::<Vec<_>>(), [3]);
    }
}
