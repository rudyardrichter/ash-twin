# Microbenchmarks

This harness measures the main user-facing workflows at several
synthetic scales, records every run, and renders the history as a local
HTML report, so a slowdown shows up as a bent line.

```sh
scripts/bench/run.sh                # full run (~3 min), record, regenerate the report
scripts/bench/run.sh --quick        # sanity pass; not recorded (quick numbers aren't
                                    # comparable to full-run numbers)
scripts/bench/run.sh --rust-only    # or --web-only
scripts/bench/run.sh --report-only  # render the report again from the history
```

The report path is printed at the end; open it in a browser. History
accrues in `~/.local/state/ashtwin/bench/history.jsonl` (`ASHTWIN_BENCH_DIR`
overrides the directory). It's outside the repo, so runs from temporary
worktrees share one history. Delete a line from the JSONL to drop a bad
run, such as one recorded while the machine was busy.

## What is measured

**Core engine** (`core/benches/engine.rs`, criterion):

| group | workflow | knob |
|---|---|---|
| `capture` | both create seams: `open_creatable` + first content update (mobile capture) and `Docs::create_note` (POST /api/notes) | fixed 1k corpus |
| `corpus_scale` | FTS search (NV bar), `notes::list` and `notes::listing` (GET /api/notes), `[[Title]]` resolution, `notes::backlinks`, the delta feed (`delta_empty`, `delta_churn`, `page_deep`); `*_shared` twins of `listing`, `page_deep`, `delta_empty`, `fts_search_common` and `backlinks` for a viewer who owns a third of a three-owner corpus and found a tenth of the rest | corpus 100 / 1k / 10k |
| `doc_open` | cold doc load: snapshot + log-tail replay (editor open); `guests` loads a note with 1,000 `note_clients` rows and builds its opening frames, which list every guest row | tail 0 / 50 / 200; guests 0 / 1,000 of the 1,000 rows |
| `keystroke` | `update_note` (REST PUT), `apply_update` (WS client update); `update_note/far_edits` (a PUT that changes two lines 900 apart) and `update_note/scattered` (a PUT that changes 100 long lines at both ends, the diff budget's worst case) | body 1KB / 64KB; far_edits 64KB; scattered 100 lines |
| `rename` | the rename worker's drain of one hub rename: cold load, splice, commit and evict per referrer | referrers 10 / 100 |
| `states` | `Docs::states` (POST /api/states): `owned` answers 64 owned notes from each snapshot and the rows after it, and `rebuilt` replays 16 notes found through a grant made after their snapshot | notes 64 / 16 |
| `keys` | `Keys::admit`, which the layer of a bound session calls for every request of a signed-in browser: `admit_bound` for a session whose device the server recorded in the last ten minutes, and `admit_unbound` for a session that isn't bound. Neither reads a row. Budget: under 1 µs | bound sessions 1 / 10,000 |
| `history` | the edits view's answer (GET /api/notes/{id}/history) over a log of one-character rows: `rows` is the owner's, with a pause over 30 minutes every 100 rows; `sitting` is the owner's with no pause; `finder` is a finder let in 100 rows before the end, whose base replays the log. Budget: under 150 ms at 50k | rows 1k / 50k; sitting 50k; finder 50k |
| `encrypted` | `encrypted::push` (POST /api/notes/{id}/encrypted) for a note whose head is 64 KB: `push` appends an update of 96 bytes to a log that starts with 100 entries and grows, and `snapshot` replaces a log of 100 entries with a state of 64 KB. Each writes the note's row, with its head | head 64 KB |

**Web client** (`web/src/lib/**/*.bench.ts`, vitest bench, in Node with
no browser):

| group | workflow | knob |
|---|---|---|
| `md` | `parseBlocks`/`parseInline` (render path), memo hit, fold lines | body 1 / 10 / 100 KB |
| `store` | `match()` (query panes per keystroke), with `match/text_common` and `match/text_rare` for free text through the word index, and `count/text_common` for a pin's count; `byId`/`byTitle`/`backlinksOf`, which are index lookups; `index/cold`, `index/edit`, `index/refresh`, the corpus walk and the body reads behind them | corpus 100 / 1k / 10k |
| `author` | `withOwners`, which the query pane and the phone's list run on every store flush to find the rows that show their owner: `no_twins` on a corpus where no two notes have one title, `twins` where one note in a hundred has the title of another. A third of the notes are someone else's | corpus 100 / 1k / 10k |
| `words` | the word index for free text, every query through `search` with the title scan: on the bench corpus `build` (the base a worker builds), `query_common`, `query_prefix`, `query_phrase`, `refresh` (`replaced` with new objects of the same text, then one `count`) and `edit` (a 2,000-word note changes, then one query applies it); on a corpus with a Zipf vocabulary of 20,000 words, `natural/query_common`, `natural/query_letter` (a one-letter typed word), `natural/query_phrase`, `natural/query_title_inside` (two letters inside many title words) and `natural/count_common`. Budget at 10k: a query under 5 ms and `edit` under 2 ms. The two phrase cases take words that are in almost every note, which is the worst case, and their budget is 15 ms | corpus 1k / 10k; natural 10k |
| `snippets` | `snippetFor`, which a query pane and the phone's list run for every hit when the query changes: `common` builds the snippet of each hit of the corpus's common word, which is at the end of every body. Budget: under 10 ms. `preview` builds the line that a list with no query shows for each note, once per note at a load. `previewLine` builds the one line that the phone's list shows. Every body of the corpus starts with a heading, so each one pays for the reader's parse of its first lines | corpus 10k |
| `kp-layout` | `layoutParagraph` (per rendered paragraph) | 40 / 400 words |
| `follow` | `followDoc` (`web/src/lib/app/state.svelte.ts`), which runs at every flush of the doc to the store while a block is open: `own` is a flush of the user's typing, which ends after two string comparisons, and `peer` is a peer's line above the open block, with the store's patch, the new picture and its parse. Budget for `own` at 100 KB: under 0.02 ms | body 1 / 100 KB |
| `selection` | one key over a selection of rendered text (`web/src/lib/notes/remove.bench.ts`), on a body of one-line paragraphs with a bold run and a link: `remove` is `removeRange` from the middle of one paragraph to the middle of the next, `type` is the same cut with one typed character, `mark` is `markRange` for bold over that range, and `map` is the source offset of one drawn offset, with `lineSpan` and `segments` for one block. Budget at 100 KB: under 1 ms for `remove`, `type` and `mark`, and under 0.1 ms for `map` | body 1 / 100 KB |
| `grammar` | `Grammar.feed` (`web/src/lib/app/grammar.svelte.ts`), which takes every reader key with Vim keys on: `feed/motion` is one `j`, `feed/counted_operate` is `2d3w`, and `feed/abort` is `d` then a key that cancels it | fixed |
| `keys` | the reader's key path with Vim keys on, from `handleKeydown` to the store write (`web/src/lib/app/state.bench.ts`): `walk` is `j` `j` `k` `k`, `dd_undo` is `dd` then `u`, and `paste_undo` is `yy` `p` then `u`. Each edits one note of the corpus | corpus 100 / 1k / 10k |
| `block-keys` | `kindAt`, `tableKey` and `codeKey` (`web/src/lib/notes/block-keys.ts`), which the block editor calls on Tab and on Enter with the text of the open block, and `pairTyped` (`web/src/lib/notes/link-pair.ts`), which it calls on a typed bracket with the caret's line | table rows 20 / 200; code lines 200 |
| `heads` | `take` (`web/src/lib/api/rows.ts`), which decrypts the head of each encrypted row of a listing before the store has it: `decrypt` takes 1,000 rows whose notes have 2 KB of text. One HKDF derivation for the user key, and then one AES-GCM call and one `JSON.parse` for each row | rows 1,000 |
| `listing` | `list` of `createApiSource` (`web/src/lib/api/client.ts`), which the open of the app waits for: `plain` reads the body of `GET /api/notes` from a `Response`, with rows of notes that have 2 KB of text, and checks each row with `parseRow` (`web/src/lib/api/parse.ts`) | rows 10,000 |

## Hermeticity

- Every DB bench runs on a fresh temp-file SQLite via `Db::connect_temp`
  (production connect options: WAL, NORMAL, split pools). No network, no
  shared state across groups.
- Corpora are generated from fixed-seed RNGs (`core/benches/engine.rs`,
  `web/src/lib/bench/corpus.ts`), so the input is identical on every run
  and every machine. The two generators mirror each other's shape (word pool,
  `[[links]]`, tag mix) so the suites stress comparable data.
- The keystroke benches disable the snapshot cadence so a
  cadence-triggered snapshot can't run in one arbitrary iteration;
  `doc_open` measures replay cost explicitly instead.
- The harness doesn't control the machine. Run on AC power, ideally
  idle. Each record includes the host and CPU, and the report warns when
  history mixes machines. Treat cross-machine deltas as noise.

## Reading the report

- **Flags:** pick any two commits from the dropdowns ("5 commits ago"
  vs "this commit" is two clicks); default is the previous commit vs the
  newest, and the from-side also offers the median of the ≤5 commits
  before the to-side. Repeat runs at a commit fold to their median
  first. ≥10% slower is flagged, ≥25% loudly. Dirty-tree runs count as
  their own "commit" (marked *), so they never pollute a clean rev's
  fold.
- **Scaling:** time vs the size knob from the latest run, with the
  observed growth exponent. `notes::list` and the client substring and
  backlink scans should be linear; superlinear growth anywhere is a bug.
  Every delta-feed read counts the corpus to compute `total`, so
  `delta_empty`, `delta_churn`, `page_deep` and `listing_all` all include
  that term and none of them reads flat. Judge `delta_empty` and
  `delta_empty_shared` against an absolute ceiling (under 1 ms at 10k)
  rather than their slope.
  `page_deep` starts at the 1k corpus. A smaller corpus has fewer rows
  than one 500-row page, and timing a short page would bend the curve.
- **Trends:** each benchmark indexed to its first recording (=100).
  Flat is stable; a step up that stays up is a slowdown from that commit.

## Pane scrolling in the browser

`scripts/bench/run.sh` doesn't drive the app. For pane scrolling, run the app
locally, set `ASHTWIN_WEB` to its URL, and run
`node scripts/bench/scroll-perf.mjs --corpus large`, which adds twelve long
notes to the dev db and opens them. It sends trackpad swipes and h/l key steps
through Chromium's input path and prints the main thread's time per frame,
long tasks, style and layout work, and the time from a key to its frame.
`--jitless` runs V8 with no JIT and no WebAssembly, as some browser security
settings do. Nothing records the numbers; compare two builds on the same
machine, one right after the other.

## The main thread for a typed character and an open

`scripts/bench/run.sh` doesn't run this one either. Under `web/`, run

```sh
VITE_MEASURE=1 npx vitest run --project client src/lib/notes/main-thread.svelte.spec.ts
```

This takes about a minute. With the bench corpus of 10,000 notes in the
store, it opens notes of 2 KB and types into them, an encrypted note
beside a note that isn't encrypted, against a server in the page. It
prints the medians of Chromium's `TaskDuration`, which counts every task
of the page's main thread: for a typed character, its own task and all
the tasks that follow it, and for an open, the first one, which waits
for the server, and a later one, which IndexedDB makes ready. Without
`VITE_MEASURE` the spec is skipped. Nothing records the numbers; compare
two builds on the same machine, one right after the other, and take the
median of three runs.

## The main thread for a typed character in an editor

`scripts/bench/run.sh` doesn't run this one either. Under `web/`, run

```sh
VITE_MEASURE=1 npx vitest run --project client src/lib/app/main-thread.svelte.spec.ts
```

This takes about half a minute. The benchmark mounts the vim editor, the block editor
and the phone editor in turn on a note of about 60 KB that has a heading
every dozen lines, and types into a paragraph in the middle of it. For
each editor it prints two medians. `dispatch` is the time of the
editor's input handlers and the transaction alone. `all tasks` is
Chromium's `TaskDuration` for a typed character, which also counts the
frame after it. Without `VITE_MEASURE`
the spec is skipped. Nothing records the numbers. One run differs from
the next by up to 0.2 ms, so run each build three times in turn and
compare the medians.

## The main thread and an image

`scripts/bench/run.sh` doesn't run this one either. Under `web/`, run

```sh
VITE_MEASURE=1 npx vitest run --project client src/lib/blobs/main-thread.svelte.spec.ts
```

This takes about two minutes. With the same corpus in the store and the
server in the page, it prints three tables. The first has the longest
task of the main thread during a paste of an image of 10 MiB, into a
plain note and into an encrypted note, until the line is in the editor
and until the outbox is empty. A task of a message channel runs between
each two other tasks and records the time, so the longest gap between two
of them is the longest task. The second has a typed character in an
encrypted note while such an image is encrypted and uploaded, beside one
with an empty outbox. Its column `workers` is a control: the write of a
paste, two workers that only compute, and no pass. On a machine with two
cores the page's thread waits for a core while other threads work, and a
character after a paste can pay for the collection of what the paste
allocated. The control has both, and no work of the outbox. The third
has the open of a note with ten images until its text is ready, plain and
encrypted, beside the same note with no image. The test's fake image
routes accept the upload of the large image without reading its body,
because a browser sends a blob off the main thread.

## A note write beside an upload

```sh
cargo test --release -p ashtwin-server --test blob_wait -- --ignored --nocapture
```

`server/tests/blob_wait.rs` prints the time of `PUT /api/notes/{id}`
with no upload, during the upload of a plain image of 10 MiB, and during
the upload of an encrypted image of that size, on a runtime with two
worker threads. Each write starts 1 ms after its upload, while the
server hashes the image. Without `--ignored` the test doesn't run.

## Adding a benchmark

Rust: add to `core/benches/engine.rs` (keep setup deterministic and
per-group). Web: a `*.bench.ts` next to the module, using
`$lib/bench/corpus` for data; vitest picks it up automatically. Names are
`group/name/<numeric knob>`; the report uses the trailing numeric segment
to draw scaling curves.
