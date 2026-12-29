//! Unlike production, the keystroke benches turn off the snapshot cadence
//! (`doc_open` measures replay instead), and the corpora are written through
//! `notes::create`, which skips the doc engine.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::indexing_slicing,
    reason = "offsets and row counts bounded by the fixture corpus"
)]
#![allow(
    clippy::too_many_lines,
    reason = "one criterion group per function, setup included"
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use criterion::{BenchmarkId, Criterion, criterion_group, criterion_main};
use tokio::runtime::Runtime;

use ashtwin_core::access::{self, Rights, Role, Via};
use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{self, CONTENT, Docs, META};
use ashtwin_core::encrypted::{self, Entry, Push};
use ashtwin_core::keys::{self, Keys};
use ashtwin_core::notes::{self, NewNote, UpdateNote};
use ashtwin_core::renames;
use ashtwin_core::seq::{MirrorSeq, UpdateSeq};
use yrs::updates::decoder::Decode;
use yrs::{GetString, Map, ReadTxn, Text, Transact};

/// splitmix64, so the corpus is the same on every run and platform.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

const WORDS: &[&str] = &[
    "garden", "ledger", "harbor", "sketch", "lantern", "timber", "meadow", "cipher", "anchor",
    "violet", "summit", "hollow", "ribbon", "quarry", "drift", "ember", "canvas", "orchard",
    "signal", "marble", "thicket", "vessel", "parlor", "cobble", "juniper", "saddle", "wander",
    "gravel", "plume", "tundra", "basalt", "clover",
];

const OWNER: &str = "owner";

fn finder() -> Rights {
    Rights {
        user: "finder".to_owned(),
        role: Role::Finder,
    }
}

/// The needle every body contains (worst-case FTS hit count).
const COMMON_WORD: &str = "evergreen";
/// The needle planted in ~1% of bodies (typical narrow query).
const RARE_WORD: &str = "xanthic";
/// The first keystroke in a search field: the widest prefix scan there is.
const FIRST_KEYSTROKE: &str = "s";

const CORPUS_SEED: u64 = 0x5eed_ab1e;
const LINKS_PER_NOTE: usize = 3;
const WORDS_PER_NOTE: usize = 120;

fn note_title(i: usize) -> String {
    format!("Bench Note {i:05}")
}

async fn id_of(db: &Db, title: &str) -> String {
    sqlx::query_scalar("SELECT id FROM notes WHERE title = ?1")
        .bind(title)
        .fetch_one(&db.readers)
        .await
        .expect("the corpus has this title")
}

fn note_body(rng: &mut Rng, i: usize, corpus: usize) -> String {
    let mut body = format!("# {}\n\n", note_title(i));
    for w in 0..WORDS_PER_NOTE {
        if w > 0 {
            body.push(if w % 14 == 0 { '\n' } else { ' ' });
        }
        body.push_str(WORDS[rng.below(WORDS.len())]);
    }
    for _ in 0..LINKS_PER_NOTE {
        body.push_str("\nsee [[");
        body.push_str(&note_title(rng.below(corpus)));
        body.push_str("]]");
    }
    body.push(' ');
    body.push_str(COMMON_WORD);
    if i.is_multiple_of(100) {
        body.push(' ');
        body.push_str(RARE_WORD);
    }
    body
}

fn new_note(rng: &mut Rng, i: usize, corpus: usize) -> NewNote {
    NewNote {
        owner: OWNER.to_owned(),
        title: note_title(i),
        body: note_body(rng, i, corpus),
        tags: match i % 3 {
            0 => vec![],
            1 => vec!["inbox".into()],
            _ => vec!["botc".into(), "ref".into()],
        },
    }
}

async fn corpus_db(n: usize) -> (Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.expect("migrations apply");
    let mut rng = Rng(CORPUS_SEED);
    for i in 0..n {
        notes::create(&db, new_note(&mut rng, i, n))
            .await
            .expect("seeding corpus");
    }
    docs::backfill_links(&db).await.expect("links backfill");
    (db, guard)
}

const FRIENDS: [&str; 2] = ["friend-a", "friend-b"];

async fn shared_corpus_db(n: usize) -> (Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.expect("migrations apply");
    let mut rng = Rng(CORPUS_SEED);
    let mut found = Vec::new();
    for i in 0..n {
        let mut note = new_note(&mut rng, i, n);
        if let Some(friend) = (i % 3).checked_sub(1) {
            FRIENDS[friend].clone_into(&mut note.owner);
        }
        let id = notes::create(&db, note).await.expect("seeding corpus").id;
        if i % 3 != 0 && rng.below(10) == 0 {
            found.push(id);
        }
    }
    docs::backfill_links(&db).await.expect("links backfill");
    let mut txn = db.writer.begin().await.expect("begin");
    for id in &found {
        access::grant(&mut txn, id, OWNER, Via::Follow, None)
            .await
            .expect("grant");
    }
    txn.commit().await.expect("commit");
    (db, guard)
}

async fn owned_corpus_db(n: usize) -> (Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.expect("migrations apply");
    let mut rng = Rng(CORPUS_SEED);
    for i in 0..n {
        let mut note = new_note(&mut rng, i, n);
        if i % 200 == 50 {
            FRIENDS[i / 200 % 2].clone_into(&mut note.owner);
        }
        notes::create(&db, note).await.expect("seeding corpus");
    }
    docs::backfill_links(&db).await.expect("links backfill");
    (db, guard)
}

/// The whole doc state, as a client that minted the id sends it in its first
/// update with content.
fn draft(title: &str, body: &str) -> Vec<u8> {
    let doc = yrs::Doc::new();
    let text = doc.get_or_insert_text(CONTENT);
    let meta = doc.get_or_insert_map(docs::META);
    {
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 0, body);
        meta.insert(&mut txn, "title", yrs::Any::from(title));
    }
    doc.transact()
        .encode_state_as_update_v1(&yrs::StateVector::default())
}

fn capture(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let (db, _guard) = rt.block_on(corpus_db(1_000));
    let docs = Arc::new(Docs::new(db.clone()));

    let mut g = c.benchmark_group("capture");
    g.sample_size(20).measurement_time(Duration::from_secs(4));
    // Shared by all batches, because the server doesn't create a deleted id again.
    let minted = AtomicU64::new(0);
    g.bench_function("minted/corpus_1000", |b| {
        b.to_async(&rt).iter_custom(|iters| {
            let db = db.clone();
            let docs = docs.clone();
            let first = minted.fetch_add(iters, Ordering::Relaxed);
            async move {
                let mut rng = Rng(0xcaf0);
                let mut elapsed = Duration::ZERO;
                for n in first..first + iters {
                    let i = 1_000_000 + rng.below(1_000_000);
                    let update = draft(&note_title(i), &note_body(&mut rng, i, 1_000));
                    let id = format!("01k{n:023}");
                    let start = Instant::now();
                    let doc = docs.open_creatable(&id, OWNER).await.expect("open");
                    docs.apply_update(&doc, &update, &Rights::owner(OWNER))
                        .await
                        .expect("materialize");
                    elapsed += start.elapsed();
                    // Without this, the registry keeps every doc the run opened.
                    drop(doc);
                    notes::delete(&db, OWNER, &id).await.expect("cleanup");
                    docs.evict_idle(Duration::ZERO).await;
                }
                elapsed
            }
        });
    });
    g.bench_function("create_note/corpus_1000", |b| {
        b.to_async(&rt).iter_custom(|iters| {
            let db = db.clone();
            let docs = docs.clone();
            async move {
                let mut rng = Rng(0xcaf0);
                let mut elapsed = Duration::ZERO;
                for _ in 0..iters {
                    // Above the corpus's titles.
                    let i = 1_000_000 + rng.below(1_000_000);
                    let note = new_note(&mut rng, i, 1_000);
                    let start = Instant::now();
                    let created = docs.create_note(note).await.expect("create");
                    elapsed += start.elapsed();
                    notes::delete(&db, OWNER, &created.id)
                        .await
                        .expect("cleanup");
                }
                elapsed
            }
        });
    });
    g.finish();
}

/// The cold-start page size the web client hydrates with.
const PAGE: u32 = 500;

fn corpus_scale(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("corpus_scale");
    g.sample_size(20).measurement_time(Duration::from_secs(3));

    for &n in &[100usize, 1_000, 10_000] {
        let (db, _guard) = rt.block_on(corpus_db(n));

        g.bench_with_input(BenchmarkId::new("fts_search_common", n), &n, |b, _| {
            b.to_async(&rt).iter(|| async {
                notes::search(&db, OWNER, COMMON_WORD)
                    .await
                    .expect("search")
            });
        });
        g.bench_with_input(BenchmarkId::new("fts_search_rare", n), &n, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::search(&db, OWNER, RARE_WORD).await.expect("search") });
        });
        g.bench_with_input(BenchmarkId::new("fts_search_prefix", n), &n, |b, _| {
            b.to_async(&rt).iter(|| async {
                notes::search(&db, OWNER, FIRST_KEYSTROKE)
                    .await
                    .expect("search")
            });
        });
        g.bench_with_input(BenchmarkId::new("list_all", n), &n, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::list(&db, OWNER, None).await.expect("list") });
        });
        // What GET /api/notes runs.
        g.bench_with_input(BenchmarkId::new("listing_all", n), &n, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::listing(&db, OWNER, None).await.expect("listing") });
        });
        // The corpus count behind `total` is O(N), so this isn't flat. Over
        // 1 ms at 10k means something besides the count scales.
        g.bench_with_input(BenchmarkId::new("delta_empty", n), &n, |b, _| {
            let head = rt
                .block_on(notes::listing(&db, OWNER, Some(1)))
                .expect("listing")
                .cursor;
            b.to_async(&rt)
                .iter(|| async { notes::delta(&db, OWNER, head).await.expect("delta") });
        });
        // A corpus generated by `create` alone stamps seq i on row i.
        g.bench_with_input(BenchmarkId::new("delta_churn", n), &n, |b, _| {
            let since = MirrorSeq((n - n / 10) as i64);
            b.to_async(&rt)
                .iter(|| async { notes::delta(&db, OWNER, since).await.expect("delta") });
        });
        if n > PAGE as usize {
            g.bench_with_input(BenchmarkId::new("page_deep", n), &n, |b, _| {
                let (updated_at, id): (String, String) = rt
                    .block_on(
                        sqlx::query_as(
                            "SELECT updated_at, id FROM notes \
                             ORDER BY updated_at DESC, id DESC LIMIT 1 OFFSET ?1",
                        )
                        .bind((n - PAGE as usize - 1) as i64)
                        .fetch_one(&db.readers),
                    )
                    .expect("page boundary");
                b.to_async(&rt).iter(|| async {
                    notes::page(&db, OWNER, PAGE, (&updated_at, &id))
                        .await
                        .expect("page")
                });
            });
        }
        g.bench_with_input(BenchmarkId::new("backlinks", n), &n, |b, _| {
            let id = rt.block_on(id_of(&db, &note_title(n / 2)));
            b.to_async(&rt)
                .iter(|| async { notes::backlinks(&db, OWNER, &id).await.expect("backlinks") });
        });

        let (shared, _shared_guard) = rt.block_on(shared_corpus_db(n));
        g.bench_with_input(BenchmarkId::new("listing_shared", n), &n, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::listing(&shared, OWNER, None).await.expect("listing") });
        });
        g.bench_with_input(
            BenchmarkId::new("fts_search_common_shared", n),
            &n,
            |b, _| {
                b.to_async(&rt).iter(|| async {
                    notes::search(&shared, OWNER, COMMON_WORD)
                        .await
                        .expect("search")
                });
            },
        );
        g.bench_with_input(BenchmarkId::new("delta_empty_shared", n), &n, |b, _| {
            let head = rt
                .block_on(notes::listing(&shared, OWNER, Some(1)))
                .expect("listing")
                .cursor;
            b.to_async(&rt)
                .iter(|| async { notes::delta(&shared, OWNER, head).await.expect("delta") });
        });
        let visible = rt
            .block_on(notes::list(&shared, OWNER, None))
            .expect("list");
        if visible.len() > PAGE as usize {
            g.bench_with_input(BenchmarkId::new("page_deep_shared", n), &n, |b, _| {
                let boundary = &visible[visible.len() - PAGE as usize - 1];
                let after = (boundary.updated_at.as_str(), boundary.id.as_str());
                b.to_async(&rt).iter(|| async {
                    notes::page(&shared, OWNER, PAGE, after)
                        .await
                        .expect("page")
                });
            });
        }
        g.bench_with_input(BenchmarkId::new("backlinks_shared", n), &n, |b, _| {
            let id = rt.block_on(id_of(&shared, &note_title(n / 2)));
            b.to_async(&rt).iter(|| async {
                notes::backlinks(&shared, OWNER, &id)
                    .await
                    .expect("backlinks")
            });
        });
    }
    g.finish();
}

/// The snapshot cadence (`SNAPSHOT_EVERY`) bounds the tail, so `tail/200` is
/// the worst case in production.
fn doc_open(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("doc_open");
    g.sample_size(20).measurement_time(Duration::from_secs(3));

    for &tail in &[0usize, 50, 200] {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let note_id = rt.block_on(async {
            let snapshotting = Docs::with_snapshot_every(db.clone(), 1);
            let mut rng = Rng(CORPUS_SEED);
            let note = snapshotting
                .create_note(new_note(&mut rng, 0, 1))
                .await
                .expect("create");
            let mut body = note.body.clone();
            body.push_str("\nsnapshot anchor");
            let anchored = UpdateNote {
                body: Some(body.clone()),
                ..Default::default()
            };
            snapshotting
                .update_note(&note.id, OWNER, &anchored)
                .await
                .expect("snapshot edit");

            let appending = Docs::with_snapshot_every(db.clone(), u32::MAX);
            for i in 0..tail {
                body.push_str("\nanother line of typing between saves, iteration ");
                body.push_str(&i.to_string());
                let grown = UpdateNote {
                    body: Some(body.clone()),
                    ..Default::default()
                };
                appending
                    .update_note(&note.id, OWNER, &grown)
                    .await
                    .expect("tail edit");
            }

            let (snap_seq,): (i64,) =
                sqlx::query_as("SELECT last_seq FROM snapshots WHERE note_id = ?1")
                    .bind(&note.id)
                    .fetch_one(&db.readers)
                    .await
                    .expect("snapshot exists");
            let (tail_len,): (i64,) =
                sqlx::query_as("SELECT count(*) FROM updates WHERE note_id = ?1 AND seq > ?2")
                    .bind(&note.id)
                    .bind(snap_seq)
                    .fetch_one(&db.readers)
                    .await
                    .expect("tail count");
            assert_eq!(tail_len as usize, tail, "setup produced the wrong tail");
            note.id
        });

        g.bench_with_input(BenchmarkId::new("cold/tail", tail), &tail, |b, _| {
            // A fresh Docs has an empty registry, so every open is cold.
            b.to_async(&rt).iter_batched(
                || Docs::with_snapshot_every(db.clone(), u32::MAX),
                |docs| {
                    let note_id = note_id.clone();
                    async move { docs.open(&note_id).await.expect("cold open") }
                },
                criterion::BatchSize::SmallInput,
            );
        });
    }
    // Each client id is 5 bytes in a frame, as a browser's is.
    for &guests in &[0usize, 1_000] {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let note_id = rt.block_on(async {
            let docs = Docs::new(db.clone());
            let mut rng = Rng(CORPUS_SEED);
            let note = docs
                .create_note(new_note(&mut rng, 0, 1))
                .await
                .expect("create");
            let hand = if guests == 0 { OWNER } else { "finder" };
            sqlx::query(&format!(
                "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) \
                 INSERT INTO note_clients (note_id, client_id, user_id, at) \
                 SELECT ?1, 4294967295 - i, ?2, {} FROM n",
                notes::TIMESTAMP_NOW
            ))
            .bind(&note.id)
            .bind(hand)
            .execute(&db.writer)
            .await
            .expect("hands");
            note.id
        });
        g.bench_with_input(BenchmarkId::new("guests", guests), &guests, |b, _| {
            b.to_async(&rt).iter_batched(
                || Docs::with_snapshot_every(db.clone(), u32::MAX),
                |docs| {
                    let note_id = note_id.clone();
                    async move {
                        let doc = docs.open(&note_id).await.expect("cold open");
                        doc.start_frames().await.expect("opening frames")
                    }
                },
                criterion::BatchSize::SmallInput,
            );
        });
    }
    g.finish();
}

/// Benches the REST whole-body PUT (`update_note`, which diffs against the current body) and the
/// WS client update (`apply_update`).
fn keystroke(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("keystroke");
    g.sample_size(20).measurement_time(Duration::from_secs(4));

    for &kb in &[1usize, 64] {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let docs = Arc::new(Docs::with_snapshot_every(db.clone(), u32::MAX));
        let (base, id) = rt.block_on(async {
            let mut body = word_lines(kb);
            // Wikilinks like the corpus's, so each keystroke parses the
            // anchors as in production.
            for i in 0..LINKS_PER_NOTE {
                body.push_str("\nsee [[");
                body.push_str(&note_title(i));
                body.push_str("]]");
            }
            let note = docs
                .create_note(NewNote {
                    owner: OWNER.to_owned(),
                    title: format!("Keystroke {kb}kb"),
                    body,
                    tags: vec![],
                })
                .await
                .expect("create");
            let mut txn = db.writer.begin().await.expect("begin");
            access::grant(&mut txn, &note.id, &finder().user, Via::Follow, None)
                .await
                .expect("grant");
            txn.commit().await.expect("commit");
            (note.body, note.id)
        });

        let grown = format!("{base}x");
        let bodies = [base, grown];
        // Outside the loop because both benches write one doc; the second must start with the
        // value the first left.
        let mut send_grown = true;
        for (name, user) in [
            ("update_note/body_kb", OWNER.to_owned()),
            ("update_note/body_kb_finder", finder().user),
        ] {
            g.bench_with_input(BenchmarkId::new(name, kb), &kb, |b, _| {
                alternate_puts(b, &rt, &docs, &id, &user, &bodies, &mut send_grown);
            });
        }
    }

    // The encoded update goes through the full ingest (decode, apply,
    // log, mirror).
    {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let docs = Arc::new(Docs::with_snapshot_every(db.clone(), u32::MAX));
        let doc = rt.block_on(async {
            let note = docs
                .create_note(NewNote {
                    owner: OWNER.to_owned(),
                    title: "Keystroke ws".into(),
                    body: String::new(),
                    tags: vec![],
                })
                .await
                .expect("create");
            docs.open(&note.id).await.expect("open")
        });
        let client = yrs::Doc::new();
        let text = client.get_or_insert_text(CONTENT);
        rt.block_on(async {
            let blob = {
                let mut txn = client.transact_mut();
                let mut seed_body = "the quick brown fox jumps over the lazy dog\n".repeat(93);
                for i in 0..LINKS_PER_NOTE {
                    seed_body.push_str("see [[");
                    seed_body.push_str(&note_title(i));
                    seed_body.push_str("]]\n");
                }
                text.insert(&mut txn, 0, &seed_body);
                txn.commit();
                txn.encode_update_v1()
            };
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .expect("seed body");
        });

        let finders = yrs::Doc::new();
        let state = client
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        finders
            .transact_mut()
            .apply_update(yrs::Update::decode_v1(&state).expect("decode"))
            .expect("apply");
        for (name, rights, client) in [
            ("apply_update/ws_keystroke", Rights::owner(OWNER), &client),
            ("apply_update/ws_keystroke_finder", finder(), &finders),
        ] {
            let text = client.get_or_insert_text(CONTENT);
            g.bench_function(name, |b| {
                // `grow` keeps its value across iter_custom batches so the
                // body stays at its seeded size.
                let mut grow = true;
                b.to_async(&rt).iter_custom(|iters| {
                    let docs = docs.clone();
                    let doc = doc.clone();
                    let client = client.clone();
                    let text = text.clone();
                    let rights = rights.clone();
                    let batch_grow = grow;
                    if iters % 2 == 1 {
                        grow = !grow;
                    }
                    async move {
                        let mut grow = batch_grow;
                        let mut elapsed = Duration::ZERO;
                        for _ in 0..iters {
                            let blob = {
                                let mut txn = client.transact_mut();
                                let end = text.get_string(&txn).len() as u32;
                                if grow {
                                    text.insert(&mut txn, end, "x");
                                } else {
                                    text.remove_range(&mut txn, end - 1, 1);
                                }
                                grow = !grow;
                                txn.commit();
                                txn.encode_update_v1()
                            };
                            let start = Instant::now();
                            docs.apply_update(&doc, &blob, &rights)
                                .await
                                .expect("apply");
                            elapsed += start.elapsed();
                        }
                        elapsed
                    }
                });
            });
        }

        // A title keystroke writes `meta.typing`, an `Any`, so the server measures the body twice.
        let meta = client.get_or_insert_map(META);
        g.bench_function("apply_update/ws_typing", |b| {
            b.to_async(&rt).iter_custom(|iters| {
                let docs = docs.clone();
                let doc = doc.clone();
                let client = client.clone();
                let meta = meta.clone();
                async move {
                    let mut elapsed = Duration::ZERO;
                    for i in 0..iters {
                        let blob = {
                            let mut txn = client.transact_mut();
                            meta.insert(&mut txn, "typing", if i % 2 == 0 { "a" } else { "b" });
                            txn.commit();
                            txn.encode_update_v1()
                        };
                        let start = Instant::now();
                        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                            .await
                            .expect("apply");
                        elapsed += start.elapsed();
                    }
                    elapsed
                }
            });
        });
    }

    // Whole-body PUTs whose changes are far apart, so the diff aligns lines before characters.
    // `scattered` is the worst case for the diff's `BUDGET`.
    {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let docs = Arc::new(Docs::with_snapshot_every(db.clone(), u32::MAX));
        for (name, knob, bodies) in [
            ("update_note/far_edits", 64, far_edits()),
            ("update_note/scattered", 100, scattered()),
        ] {
            let note = rt.block_on(docs.create_note(NewNote {
                owner: OWNER.to_owned(),
                title: format!("Bench {name}"),
                body: bodies[0].clone(),
                tags: vec![],
            }));
            let id = note.expect("create").id;
            let mut send_second = true;
            g.bench_with_input(BenchmarkId::new(name, knob), &knob, |b, _| {
                alternate_puts(b, &rt, &docs, &id, OWNER, &bodies, &mut send_second);
            });
        }
    }
    g.finish();
}

/// `second` must keep its value across iter_custom batches; a batch-local `i % 2` would resend
/// the doc's current body after an odd-length batch, a no-op that skips the commit.
fn alternate_puts(
    b: &mut criterion::Bencher<'_>,
    rt: &Runtime,
    docs: &Arc<Docs>,
    id: &str,
    user: &str,
    bodies: &[String; 2],
    second: &mut bool,
) {
    b.to_async(rt).iter_custom(|iters| {
        let (docs, id, user) = (docs.clone(), id.to_owned(), user.to_owned());
        let bodies = bodies.clone();
        let mut next = *second;
        if iters % 2 == 1 {
            *second = !*second;
        }
        async move {
            let mut elapsed = Duration::ZERO;
            for _ in 0..iters {
                let changes = UpdateNote {
                    body: Some(bodies[usize::from(next)].clone()),
                    ..Default::default()
                };
                next = !next;
                let start = Instant::now();
                docs.update_note(&id, &user, &changes)
                    .await
                    .expect("update");
                elapsed += start.elapsed();
            }
            elapsed
        }
    });
}

fn word_lines(kb: usize) -> String {
    let mut rng = Rng(CORPUS_SEED);
    let mut body = String::new();
    while body.len() < kb * 1024 {
        body.push_str(WORDS[rng.below(WORDS.len())]);
        body.push(if body.len() % 60 < 8 { '\n' } else { ' ' });
    }
    body
}

fn far_edits() -> [String; 2] {
    let body = word_lines(64);
    let edited: String = (body.split_inclusive('\n').enumerate())
        .map(|(i, line)| match i {
            1 | 899 => format!("edited {line}"),
            _ => line.to_owned(),
        })
        .collect();
    [body, edited]
}

fn scattered() -> [String; 2] {
    let filler: String = "lorem ipsum dolor sit ".chars().cycle().take(998).collect();
    let body = |lead, end| format!("{lead}{filler}{end}\n--\n").repeat(100);
    [body('a', 'b'), body('A', 'B')]
}

/// In `rebuilt`, each note was found through a grant made after its snapshot, so each requires a
/// rebuild.
fn states(c: &mut Criterion) {
    // Past 200 rows after a client's seq, `states` starts from the snapshot.
    const ROWS: usize = 220;
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("states");
    g.sample_size(20).measurement_time(Duration::from_secs(4));
    let (db, _guard) = rt.block_on(async {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.expect("migrations apply");
        (db, guard)
    });
    let docs = Arc::new(Docs::new(db.clone()));
    let typed = |title: String| {
        let docs = docs.clone();
        async move {
            let mut body = "the quick brown fox jumps over the lazy dog\n".repeat(20);
            let note = docs
                .create_note(NewNote {
                    owner: OWNER.to_owned(),
                    title,
                    body: body.clone(),
                    tags: vec![],
                })
                .await
                .expect("create");
            for _ in 0..ROWS {
                body.push('x');
                let changes = UpdateNote {
                    body: Some(body.clone()),
                    ..Default::default()
                };
                docs.update_note(&note.id, OWNER, &changes)
                    .await
                    .expect("update");
            }
            (note.id, body)
        }
    };
    let (owned, found) = rt.block_on(async {
        let mut owned = Vec::new();
        for i in 0..64 {
            owned.push((typed(format!("Owned {i}")).await.0, UpdateSeq::NONE));
        }
        let mut found = Vec::new();
        for i in 0..16 {
            found.push(typed(format!("Found {i}")).await);
        }
        let mut txn = db.writer.begin().await.expect("begin");
        for (id, _) in &found {
            access::grant(&mut txn, id, &finder().user, Via::Follow, None)
                .await
                .expect("grant");
        }
        txn.commit().await.expect("commit");
        let mut asked = Vec::new();
        for (id, mut body) in found {
            body.push('y');
            let changes = UpdateNote {
                body: Some(body),
                ..Default::default()
            };
            docs.update_note(&id, OWNER, &changes)
                .await
                .expect("update");
            asked.push((id, UpdateSeq::NONE));
        }
        (owned, asked)
    });
    for (name, viewer, notes) in [
        ("owned", OWNER.to_owned(), owned),
        ("rebuilt", finder().user, found),
    ] {
        g.bench_with_input(BenchmarkId::new(name, notes.len()), &notes, |b, notes| {
            b.to_async(&rt)
                .iter(|| async { docs.states(&viewer, notes, 2 << 20).await.expect("states") });
        });
    }
    g.finish();
}

fn rename(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("rename");
    // Flat, because the untimed setup of each iteration takes longer than the drain.
    g.sample_size(20)
        .measurement_time(Duration::from_secs(4))
        .sampling_mode(criterion::SamplingMode::Flat);

    for (name, by_finder) in [("drain/referrers", false), ("drain/referrers_finder", true)] {
        for &referrers in &[10usize, 100] {
            g.bench_with_input(BenchmarkId::new(name, referrers), &referrers, |b, _| {
                b.to_async(&rt).iter_custom(|iters| async move {
                    let mut elapsed = Duration::ZERO;
                    for _ in 0..iters {
                        let (db, _guard) = Db::connect_temp().await;
                        db::migrate(&db.writer).await.expect("migrations apply");
                        let docs = Arc::new(Docs::new(db.clone()));
                        let mut rng = Rng(CORPUS_SEED);
                        let hub = docs
                            .create_note(NewNote {
                                owner: OWNER.to_owned(),
                                title: "Hub".into(),
                                body: "the hub".into(),
                                tags: vec![],
                            })
                            .await
                            .expect("create hub");
                        let mut first = None;
                        for i in 0..referrers {
                            let mut note = new_note(&mut rng, i, referrers);
                            let link = "\nsee [[Hub]]";
                            if !by_finder {
                                note.body.push_str(link);
                            }
                            let body = format!("{}{link}", note.body);
                            let id = docs.create_note(note).await.expect("create referrer").id;
                            if by_finder {
                                let mut txn = db.writer.begin().await.expect("begin");
                                access::grant(&mut txn, &id, &finder().user, Via::Follow, None)
                                    .await
                                    .expect("grant");
                                txn.commit().await.expect("commit");
                                let changes = UpdateNote {
                                    body: Some(body),
                                    ..Default::default()
                                };
                                docs.update_note(&id, &finder().user, &changes)
                                    .await
                                    .expect("finder links");
                            }
                            first.get_or_insert(id);
                        }
                        // The worker loads each referrer cold.
                        docs.evict_idle(Duration::ZERO).await;
                        let changes = UpdateNote {
                            title: Some("Hub B".into()),
                            ..Default::default()
                        };
                        docs.update_note(&hub.id, OWNER, &changes)
                            .await
                            .expect("retitle");

                        let start = Instant::now();
                        let errored = renames::drain(&docs).await;
                        elapsed += start.elapsed();

                        assert!(!errored, "drain errored");
                        let first = first.as_deref().expect("a referrer");
                        let body = notes::get(&db, OWNER, first)
                            .await
                            .expect("get")
                            .expect("exists")
                            .body;
                        assert!(body.contains("[[Hub B]]"), "drain rewrote nothing: {body}");
                        // The pools must close before the temp dir goes, or the run leaks a
                        // descriptor per connection.
                        db.writer.close().await;
                        db.readers.close().await;
                    }
                    elapsed
                });
            });
        }
    }
    g.finish();
}

fn discovery(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("corpus_scale");
    g.sample_size(20).measurement_time(Duration::from_secs(3));

    for &n in &[100usize, 1_000, 10_000] {
        {
            let (owned, _guard) = rt.block_on(owned_corpus_db(n));
            g.bench_with_input(BenchmarkId::new("neighbors_owned", n), &n, |b, _| {
                b.to_async(&rt)
                    .iter(|| async { notes::neighbors(&owned, OWNER).await.expect("neighbors") });
            });
            rt.block_on(async {
                owned.writer.close().await;
                owned.readers.close().await;
            });
        }
        // Over half the corpus is stubs, so this is a stress case, not the budget.
        let (shared, _guard) = rt.block_on(shared_corpus_db(n));
        g.bench_with_input(BenchmarkId::new("neighbors", n), &n, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::neighbors(&shared, OWNER).await.expect("neighbors") });
        });
        let titles: Vec<String> = (0..50).map(|i| note_title(i * n / 50)).collect();
        g.bench_with_input(BenchmarkId::new("titles", n), &n, |b, _| {
            b.to_async(&rt).iter(|| async {
                notes::titles(&shared, OWNER, &titles)
                    .await
                    .expect("titles")
            });
        });
    }
    g.finish();
}

/// A keystroke outside the first line of a note that others link to. The commit must not walk
/// the backlinks.
fn keystroke_hub(c: &mut Criterion) {
    const BACKLINKS: usize = 1_000;
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("keystroke");
    g.sample_size(20).measurement_time(Duration::from_secs(4));
    let (db, _guard) = rt.block_on(async {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.expect("migrations apply");
        (db, guard)
    });
    let docs = Arc::new(Docs::with_snapshot_every(db.clone(), u32::MAX));
    let client = yrs::Doc::new();
    let text = client.get_or_insert_text(CONTENT);
    let doc = rt.block_on(async {
        let note = docs
            .create_note(NewNote {
                owner: OWNER.to_owned(),
                title: "Hub".into(),
                body: String::new(),
                tags: vec![],
            })
            .await
            .expect("create hub");
        let mut rng = Rng(CORPUS_SEED);
        for i in 0..BACKLINKS {
            let mut referrer = new_note(&mut rng, i, BACKLINKS);
            referrer.body.push_str("\nsee [[Hub]]");
            notes::create(&db, referrer).await.expect("create referrer");
        }
        docs::backfill_links(&db).await.expect("links backfill");
        let doc = docs.open(&note.id).await.expect("open");
        let blob = {
            let mut txn = client.transact_mut();
            let mut seed_body = "the quick brown fox jumps over the lazy dog\n".repeat(93);
            for i in 0..LINKS_PER_NOTE {
                seed_body.push_str("see [[");
                seed_body.push_str(&note_title(i));
                seed_body.push_str("]]\n");
            }
            text.insert(&mut txn, 0, &seed_body);
            txn.commit();
            txn.encode_update_v1()
        };
        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
            .await
            .expect("seed body");
        doc
    });

    g.bench_function("apply_update/ws_keystroke_hub", |b| {
        let mut grow = true;
        b.to_async(&rt).iter_custom(|iters| {
            let docs = docs.clone();
            let doc = doc.clone();
            let client = client.clone();
            let text = text.clone();
            let batch_grow = grow;
            if iters % 2 == 1 {
                grow = !grow;
            }
            async move {
                let mut grow = batch_grow;
                let mut elapsed = Duration::ZERO;
                for _ in 0..iters {
                    let blob = {
                        let mut txn = client.transact_mut();
                        let end = text.get_string(&txn).len() as u32;
                        if grow {
                            text.insert(&mut txn, end, "x");
                        } else {
                            text.remove_range(&mut txn, end - 1, 1);
                        }
                        grow = !grow;
                        txn.commit();
                        txn.encode_update_v1()
                    };
                    let start = Instant::now();
                    docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                        .await
                        .expect("apply");
                    elapsed += start.elapsed();
                }
                elapsed
            }
        });
    });
    g.finish();
}

fn meta(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("meta");
    g.sample_size(20).measurement_time(Duration::from_secs(3));

    for &people in &[1usize, 10, 100] {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let id = rt.block_on(async {
            let mut rng = Rng(CORPUS_SEED);
            let id = notes::create(&db, new_note(&mut rng, 0, 1))
                .await
                .expect("create")
                .id;
            sqlx::query(
                "WITH RECURSIVE s (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < ?2) \
                 INSERT INTO edit_sessions (note_id, user_id, sessions, last_at) \
                 SELECT ?1, 'user' || n, 3, '2026-01-01T00:00:00.000Z' FROM s",
            )
            .bind(&id)
            .bind(people as i64)
            .execute(&db.writer)
            .await
            .expect("session rows");
            id
        });
        g.bench_with_input(BenchmarkId::new("edits", people), &people, |b, _| {
            b.to_async(&rt)
                .iter(|| async { notes::meta(&db, OWNER, &id).await.expect("meta") });
        });
    }
    g.finish();
}

fn history(c: &mut Criterion) {
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("history");
    g.sample_size(20).measurement_time(Duration::from_secs(4));

    for &(name, rows, sitting, first) in &[
        ("rows", 1_000usize, 100usize, UpdateSeq::NONE),
        ("rows", 50_000, 100, UpdateSeq::NONE),
        ("sitting", 50_000, usize::MAX, UpdateSeq::NONE),
        ("finder", 50_000, 100, UpdateSeq(49_899)),
    ] {
        let (db, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            (db, guard)
        });
        let id = rt.block_on(async {
            let mut rng = Rng(CORPUS_SEED);
            let id = notes::create(&db, new_note(&mut rng, 0, 1))
                .await
                .expect("create")
                .id;
            let typist = yrs::Doc::new();
            let text = typist.get_or_insert_text(CONTENT);
            let mut txn = db.writer.begin().await.expect("begin");
            for i in 0..rows {
                let before = typist.transact().state_vector();
                text.insert(&mut typist.transact_mut(), i as u32, "x");
                let blob = typist.transact().encode_state_as_update_v1(&before);
                let at = 1_767_225_600 + i + i / sitting * 31 * 60;
                sqlx::query(
                    "INSERT INTO updates (note_id, seq, update_blob, ts) \
                     VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ', ?4, 'unixepoch'))",
                )
                .bind(&id)
                .bind(i as i64)
                .bind(blob)
                .bind(at as i64)
                .execute(&mut *txn)
                .await
                .expect("log row");
            }
            txn.commit().await.expect("commit");
            id
        });
        let docs = Docs::new(db.clone());
        let tail = rows - (first.0 + 1) as usize;
        let sittings = rt.block_on(docs.history(&id, first)).expect("history");
        assert_eq!(
            sittings.len(),
            tail.div_ceil(sitting),
            "setup made the wrong sittings"
        );
        g.bench_with_input(BenchmarkId::new(name, rows), &rows, |b, _| {
            b.to_async(&rt).iter(|| async {
                let base = if first == UpdateSeq::NONE {
                    Vec::new()
                } else {
                    docs.state_at(&id, first).await.expect("base")
                };
                let sittings = docs.history(&id, first).await.expect("history");
                docs::encode_history(&base, &sittings)
            });
        });
    }
    g.finish();
}

struct NoAccounts;

impl keys::Account for NoAccounts {
    fn passkeys<'a>(
        &'a self,
        _: &'a str,
    ) -> keys::BoxFuture<'a, Result<Option<Vec<keys::encode::Passkey>>, keys::AccountError>> {
        Box::pin(async { Ok(None) })
    }

    fn sessions<'a>(
        &'a self,
        _: &'a str,
    ) -> keys::BoxFuture<'a, Result<Vec<String>, keys::AccountError>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn end_session<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> keys::BoxFuture<'a, Result<(), keys::AccountError>> {
        Box::pin(async { Ok(()) })
    }

    fn delete_passkey<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: Option<&'a str>,
    ) -> keys::BoxFuture<'a, Result<(), keys::AccountError>> {
        Box::pin(async { Ok(()) })
    }
}

fn keys_layer(c: &mut Criterion) {
    const NOW: i64 = 1_800_000_000;
    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("keys");
    g.sample_size(20).measurement_time(Duration::from_secs(2));

    for &sessions in &[1usize, 10_000] {
        let (store, _guard) = rt.block_on(async {
            let (db, guard) = Db::connect_temp().await;
            db::migrate(&db.writer).await.expect("migrations apply");
            for insert in [
                "INSERT INTO key_sessions (user_id, session, recipient) \
                 SELECT 'user' || n, 'session' || n, 'device' FROM s",
                "INSERT INTO key_devices (user_id, recipient, since, seen) \
                 SELECT 'user' || n, 'device', ?2, ?2 FROM s",
            ] {
                let rows = "WITH RECURSIVE s (n) AS \
                            (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < ?1) ";
                sqlx::query(&format!("{rows}{insert}"))
                    .bind(sessions as i64)
                    .bind(NOW)
                    .execute(&db.writer)
                    .await
                    .expect("bound sessions");
            }
            let site = keys::Site {
                origins: vec!["https://ashtwin.test".to_owned()],
                rp_id: "ashtwin.test".to_owned(),
            };
            let objects = Arc::new(object_store::memory::InMemory::new());
            let secret = "a nonce secret of the bench, 32 characters";
            let mut store = Keys::open(db, objects, secret, site, Arc::new(NoAccounts))
                .await
                .expect("the key store opens");
            store.clock = Arc::new(|| NOW);
            store.start().await.expect("the store lists its logs");
            (store, guard)
        });
        for (name, session) in [("admit_bound", "session0"), ("admit_unbound", "another")] {
            g.bench_with_input(BenchmarkId::new(name, sessions), &sessions, |b, _| {
                b.to_async(&rt).iter(|| async {
                    let admit = store.admit("user0", session).await;
                    assert_eq!(admit, Ok(keys::Admit::Pass));
                });
            });
        }
    }
    g.finish();
}

/// The log's `POST` for an encrypted note whose head is 64 KB. Every push writes the note's row,
/// and the head is in it.
fn encrypted_log(c: &mut Criterion) {
    const NOTE: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
    const KEY_ID: [u8; 8] = [0x11; 8];
    const HEAD: usize = 64 << 10;

    fn value(len: usize) -> Vec<u8> {
        let mut value = vec![0x01];
        value.extend(KEY_ID);
        value.resize(len, 0x5a);
        value
    }
    fn snapshot(through: UpdateSeq, create: bool) -> Push {
        let entry = Entry::Snapshot {
            through,
            head: value(HEAD),
            blob: value(HEAD),
        };
        Push { entry, create }
    }
    async fn note_db(update: &Push) -> (Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.expect("migrations apply");
        sqlx::query("INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
            .bind(OWNER)
            .bind(keys::encode::hex(&KEY_ID))
            .execute(&db.writer)
            .await
            .expect("a newest user key");
        let first = snapshot(UpdateSeq::NONE, true);
        encrypted::push(&db, OWNER, NOTE, &first)
            .await
            .expect("create");
        for _ in 0..99 {
            encrypted::push(&db, OWNER, NOTE, update)
                .await
                .expect("update");
        }
        (db, guard)
    }

    let rt = Runtime::new().expect("tokio runtime");
    let mut g = c.benchmark_group("encrypted");
    g.sample_size(20).measurement_time(Duration::from_secs(4));
    let update = Push {
        entry: Entry::Update {
            blob: value(96),
            edit: true,
        },
        create: false,
    };

    let (db, _guard) = rt.block_on(note_db(&update));
    g.bench_function("push", |b| {
        b.to_async(&rt).iter(|| async {
            encrypted::push(&db, OWNER, NOTE, &update)
                .await
                .expect("push")
        });
    });

    // Flat, because the untimed updates of each iteration take longer than its snapshot.
    g.sampling_mode(criterion::SamplingMode::Flat);
    let (db, _guard) = rt.block_on(note_db(&update));
    g.bench_function("snapshot", |b| {
        b.to_async(&rt).iter_custom(|iters| {
            let (db, update) = (db.clone(), update.clone());
            async move {
                let mut elapsed = Duration::ZERO;
                for _ in 0..iters {
                    let last = encrypted::last_seq(&db.readers, NOTE)
                        .await
                        .expect("last seq");
                    let entry = snapshot(last, false);
                    let start = Instant::now();
                    encrypted::push(&db, OWNER, NOTE, &entry)
                        .await
                        .expect("snapshot");
                    elapsed += start.elapsed();
                    for _ in 0..99 {
                        encrypted::push(&db, OWNER, NOTE, &update)
                            .await
                            .expect("update");
                    }
                }
                elapsed
            }
        });
    });
    g.finish();
}

criterion_group!(
    benches,
    capture,
    encrypted_log,
    keys_layer,
    corpus_scale,
    discovery,
    meta,
    doc_open,
    keystroke,
    rename,
    states,
    keystroke_hub,
    history
);
criterion_main!(benches);
