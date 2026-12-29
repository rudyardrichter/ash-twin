//! The rename worker is the asynchronous half of renaming a note.
//!
//! Retitling a note that something links to journals a `renames` row inside the transaction that
//! changes the title. This drains those rows, rewriting each referrer's `[[Old Title]]` through the
//! ordinary commit path, so a rewrite that arrives while someone types in that paragraph merges
//! instead of clobbering.
//!
//! Rewrite toward the note's current title, not the row's `new_title`, so chained renames compose.
//! The one exception is a row journaled while the note was public whose note is private at the
//! drain; it rewrites toward its own `new_title`, which `notes::set_readers` sets to the note's
//! title when it goes private, so a title chosen while private never appears in public text.
//!
//! The title commits before the rewrite. In the reverse order, a crash between them would leave the
//! referrers linking to a title that doesn't exist yet, and a re-run couldn't find them.

use std::sync::Arc;
use std::time::Duration;

use crate::access;
use crate::db::Db;
use crate::docs::{Docs, DocsError};
use crate::links;
use crate::notes::{self, TIMESTAMP_NOW};

#[derive(sqlx::FromRow)]
struct Rename {
    id: i64,
    note_id: String,
    old_title: String,
    new_title: String,
    /// The note's flag at the rename.
    private: bool,
}

#[derive(sqlx::FromRow)]
struct Renamed {
    title: String,
    titled: bool,
    private: bool,
    owner: String,
}

const RETRY_FLOOR: Duration = Duration::from_secs(60);
const RETRY_CEILING: Duration = Duration::from_secs(10 * 60);

/// Only start it after `docs::backfill_links`. Against an incomplete `links` table, a drain misses
/// referrers and still stamps the row done.
pub async fn run(docs: &Arc<Docs>) {
    let mut retry = RETRY_FLOOR;
    while !docs.shutting_down() {
        if drain(docs).await {
            tokio::select! {
                () = docs.renamed.notified() => {}
                () = tokio::time::sleep(retry) => {}
            }
            retry = (retry * 2).min(RETRY_CEILING);
        } else {
            retry = RETRY_FLOOR;
            docs.renamed.notified().await;
        }
    }
}

/// Returns whether anything errored.
pub async fn drain(docs: &Arc<Docs>) -> bool {
    let pending: Vec<Rename> = match sqlx::query_as(
        "SELECT id, note_id, old_title, new_title, private FROM renames \
         WHERE done_ts IS NULL ORDER BY id",
    )
    .fetch_all(&docs.db.readers)
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::error!(%error, "reading the rename journal failed");
            return true;
        }
    };
    let mut errored = false;
    for row in pending {
        if docs.shutting_down() {
            break;
        }
        match rewrite(docs, &row).await {
            Ok(true) => {}
            Ok(false) => errored = true,
            Err(error) => {
                errored = true;
                let (id, note_id) = (row.id, &row.note_id);
                tracing::error!(rename = id, %note_id, %error, "rename rewrite failed");
            }
        }
    }
    errored
}

/// A rewritten link must reach the renamed note, or nothing while the note is private.
fn reaches_the_note() -> String {
    format!(
        "coalesce({}, ?2) = ?2",
        notes::names("?3", &notes::namespace("s"))
    )
}

/// Skips a source with paused access rows, because those people read it again once their access
/// resumes.
fn private_referrers_sql() -> String {
    format!(
        "SELECT l.src_id, l.writer FROM links l CROSS JOIN notes s ON s.id = l.src_id \
         WHERE l.anchor = ?1 AND l.src_owner = ?4 AND {} \
         AND NOT EXISTS (SELECT 1 FROM paused_access p WHERE p.note_id = l.src_id) AND {}",
        access::owner_only("s"),
        reaches_the_note()
    )
}

/// A link on the old anchor that reaches some owner's private note of that title was never a
/// referrer.
fn public_referrers_sql() -> String {
    format!(
        "SELECT l.src_id, l.writer FROM links l CROSS JOIN notes s ON s.id = l.src_id \
         WHERE l.anchor = ?1 AND (+l.dst_id IS NULL OR l.dst_id = ?2) AND {}",
        reaches_the_note()
    )
}

/// `Ok(false)` when a referrer's rewrite failed.
async fn rewrite(docs: &Arc<Docs>, row: &Rename) -> Result<bool, DocsError> {
    let (id, note_id, old_title) = (row.id, row.note_id.as_str(), row.old_title.as_str());
    // The cascade deleted this row with the note.
    let Some(note) = title_of(docs, note_id).await? else {
        return Ok(true);
    };
    // A draft's label isn't a link target.
    if !note.titled {
        forget(docs, id).await?;
        return Ok(true);
    }
    let space = row.private.then_some(note.owner.as_str());
    if reclaimed(docs, note_id, old_title, space).await? {
        stamp(docs, id).await?;
        return Ok(true);
    }
    let target = if note.private && !row.private {
        &row.new_title
    } else {
        &note.title
    };
    if target == old_title {
        forget(docs, id).await?;
        return Ok(true);
    }
    if links::unlinkable(target) {
        // Left pending, so /healthz alarms until someone fixes the title.
        tracing::warn!(%note_id, title = %target, "rename parked: nothing can link to this title");
        return Ok(true);
    }
    // Self-links included, though the backlinks endpoint leaves them out.
    let referrers = if row.private {
        private_referrers_sql()
    } else {
        public_referrers_sql()
    };
    let referrers: Vec<(String, String)> = sqlx::query_as(&referrers)
        .bind(old_title)
        .bind(note_id)
        .bind(target)
        .bind(&note.owner)
        .fetch_all(&docs.db.readers)
        .await?;
    let mut complete = true;
    for (src, writer) in referrers {
        // Read before each referrer, not only between rows, because a rewrite stopped at its commit
        // await would leave the doc with a mutation the log never received.
        if docs.shutting_down() {
            return Ok(true);
        }
        // Its own task, so a panic in one referrer's rewrite doesn't stop the worker.
        let rewrite = tokio::spawn(referrer(
            docs.clone(),
            src.clone(),
            old_title.to_owned(),
            target.clone(),
            writer,
        ));
        let failure = match rewrite.await {
            Ok(Ok(())) => continue,
            Ok(Err(error)) => error.to_string(),
            Err(panicked) => panicked.to_string(),
        };
        complete = false;
        tracing::error!(
            rename = id,
            %note_id,
            referrer = %src,
            error = %failure,
            "rewriting a referrer failed"
        );
    }
    if complete {
        stamp(docs, id).await?;
    }
    Ok(complete)
}

/// Don't check the reclaim guard again here, because stamping partway through a note's referrers
/// would split its links across two notes with no alarm.
async fn referrer(
    docs: Arc<Docs>,
    src: String,
    old_title: String,
    current: String,
    writer: String,
) -> Result<(), DocsError> {
    let resident = docs.is_open(&src).await;
    let doc = match docs.open_seeded(&src).await {
        Ok(doc) => doc,
        Err(DocsError::NoSuchDoc { .. } | DocsError::Encrypted { .. }) => return Ok(()),
        Err(error) => return Err(error),
    };
    match docs
        .rewrite_referrer(&doc, &old_title, &current, &writer)
        .await
    {
        Ok(()) => {
            // Opened for this rewrite alone, so a rename with many referrers doesn't leave them all
            // resident until the idle sweep.
            if !resident {
                docs.evict(&doc).await;
            }
            Ok(())
        }
        // Deleted or encrypted between the open and the commit, which already discarded the doc.
        Err(DocsError::Rejected { .. } | DocsError::Encrypted { .. }) => Ok(()),
        Err(error) => Err(error),
    }
}

/// Whether another note has the old title in the row's namespace, so `[[Old Title]]` resolves
/// there and a rewrite would move its links to the renamed note. Excluding the renamed note keeps
/// a case-only rename working, since the lookup is NOCASE.
async fn reclaimed(
    docs: &Docs,
    note_id: &str,
    old_title: &str,
    owner: Option<&str>,
) -> Result<bool, DocsError> {
    Ok(
        notes::holder(&docs.db.readers, old_title, owner, Some(note_id))
            .await?
            .is_some(),
    )
}

async fn title_of(docs: &Docs, note_id: &str) -> Result<Option<Renamed>, DocsError> {
    Ok(
        sqlx::query_as("SELECT title, titled, private, owner FROM notes WHERE id = ?1")
            .bind(note_id)
            .fetch_optional(&docs.db.readers)
            .await?,
    )
}

async fn stamp(docs: &Docs, id: i64) -> Result<(), DocsError> {
    sqlx::query(&format!(
        "UPDATE renames SET done_ts = {TIMESTAMP_NOW} WHERE id = ?1"
    ))
    .bind(id)
    .execute(&docs.db.writer)
    .await?;
    Ok(())
}

async fn forget(docs: &Docs, id: i64) -> Result<(), DocsError> {
    sqlx::query("DELETE FROM renames WHERE id = ?1")
        .bind(id)
        .execute(&docs.db.writer)
        .await?;
    Ok(())
}

/// /healthz alarms when the count is non-zero.
pub async fn pending(db: &Db, older_than: Duration) -> sqlx::Result<i64> {
    sqlx::query_scalar(
        "SELECT count(*) FROM renames \
         WHERE done_ts IS NULL AND unixepoch(created_ts) <= unixepoch('now') - ?1",
    )
    .bind(i64::try_from(older_than.as_secs()).unwrap_or(i64::MAX))
    .fetch_one(&db.readers)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "owner";
    use crate::db::{self, Db};
    use crate::docs::{self, Docs};
    use crate::notes::{NewNote, State, UpdateNote};
    use yrs::sync::{Message, MessageReader};
    use yrs::updates::decoder::DecoderV1;

    async fn engine() -> (Arc<Docs>, Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        (Arc::new(Docs::new(db.clone())), db, guard)
    }

    async fn note(docs: &Docs, title: &str, body: &str) -> String {
        docs.create_note(NewNote {
            owner: OWNER.to_owned(),
            title: title.to_owned(),
            body: body.to_owned(),
            tags: Vec::new(),
        })
        .await
        .unwrap()
        .id
    }

    async fn retitle(docs: &Docs, id: &str, title: &str) {
        retitle_as(docs, OWNER, id, title).await;
    }

    async fn retitle_as(docs: &Docs, owner: &str, id: &str, title: &str) {
        let change = UpdateNote {
            title: Some(title.to_owned()),
            ..UpdateNote::default()
        };
        docs.update_note(id, owner, &change).await.unwrap();
    }

    async fn body_of(db: &Db, id: &str) -> String {
        sqlx::query_scalar("SELECT body FROM notes WHERE id = ?1")
            .bind(id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn rows(db: &Db) -> Vec<(String, String, Option<String>)> {
        sqlx::query_as("SELECT old_title, new_title, done_ts FROM renames ORDER BY id")
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }

    async fn done(db: &Db) -> Vec<bool> {
        rows(db)
            .await
            .into_iter()
            .map(|(_, _, done_ts)| done_ts.is_some())
            .collect()
    }

    #[tokio::test]
    async fn worker_rewrites_referrers_end_to_end() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old Title", "cites [[Old Title]] itself").await;
        let src = note(
            &docs,
            "Source",
            "[[Old Title]], [[old title]], [[Old Title|as it was]], [[Older Title]], `[[Old Title]]`",
        )
        .await;
        let bystander = note(&docs, "Bystander", "[[Older Title]] only").await;

        retitle(&docs, &target, "New Title").await;
        assert!(!drain(&docs).await);

        assert_eq!(
            body_of(&db, &src).await,
            "[[New Title]], [[New Title]], [[New Title|as it was]], [[Older Title]], `[[Old Title]]`"
        );
        assert_eq!(body_of(&db, &target).await, "cites [[New Title]] itself");
        assert_eq!(body_of(&db, &bystander).await, "[[Older Title]] only");
        assert_eq!(done(&db).await, [true]);
        // Only the renamed note, which the retitle opened, stays resident.
        assert_eq!(docs.open_count().await, 1);
    }

    #[tokio::test]
    async fn a_rewrite_names_the_new_title_to_its_referrer() {
        let (docs, _db, _guard) = engine().await;
        let target = note(&docs, "Old Title", "").await;
        let src = note(&docs, "Source", "see [[Old Title]]").await;
        let mut frames = docs.open_seeded(&src).await.unwrap().subscribe();

        retitle(&docs, &target, "New Title").await;
        drain(&docs).await;
        let mut answered = Vec::new();
        while let Ok(frame) = frames.try_recv() {
            let mut decoder = DecoderV1::from(frame.as_slice());
            for message in MessageReader::new(&mut decoder) {
                if let Message::Custom(docs::MSG_ANSWERED, title) = message.unwrap() {
                    answered.push(String::from_utf8(title).unwrap());
                }
            }
        }
        assert_eq!(answered, ["New Title"]);
    }

    #[tokio::test]
    async fn a_rename_whose_note_became_a_draft_rewrites_nothing() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old Title", "the body").await;
        let src = note(&docs, "Source", "see [[Old Title]]").await;
        retitle(&docs, &target, "New Title").await;
        let untitled = UpdateNote {
            title: Some(String::new()),
            ..UpdateNote::default()
        };
        docs.update_note(&target, OWNER, &untitled).await.unwrap();
        assert!(
            !notes::get(&db, OWNER, &target)
                .await
                .unwrap()
                .unwrap()
                .titled
        );

        assert!(!drain(&docs).await);
        assert_eq!(body_of(&db, &src).await, "see [[Old Title]]");
        assert!(rows(&db).await.is_empty());
    }

    #[tokio::test]
    async fn a_drain_that_fails_asks_for_the_retry_timer() {
        let (docs, db, _guard) = engine().await;
        db.readers.close().await;
        assert!(drain(&docs).await);
    }

    #[tokio::test]
    async fn a_failed_referrer_leaves_the_row_pending() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;
        retitle(&docs, &target, "New").await;
        db.writer.close().await;

        assert!(drain(&docs).await);
        assert_eq!(body_of(&db, &src).await, "[[Old]] stands");
        assert_eq!(pending(&db, Duration::ZERO).await.unwrap(), 1);
    }

    /// A device encrypts a referrer after the worker read the link rows: one before the worker
    /// opens its doc, and one while the server has the doc open.
    #[tokio::test]
    async fn the_worker_leaves_an_encrypted_referrer_and_goes_on() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let cold = note(&docs, "Cold", "[[Old]] stays").await;
        let open = note(&docs, "Open", "[[Old]] stays too").await;
        let plain = note(&docs, "Plain", "[[Old]] moves").await;
        let resident = docs.open(&open).await.unwrap();
        for id in [&cold, &open] {
            sqlx::query("UPDATE notes SET encrypted = 1 WHERE id = ?1")
                .bind(id)
                .execute(&db.writer)
                .await
                .unwrap();
        }
        retitle(&docs, &target, "New").await;

        assert!(!drain(&docs).await);
        assert_eq!(body_of(&db, &cold).await, "[[Old]] stays");
        assert_eq!(body_of(&db, &open).await, "[[Old]] stays too");
        assert_eq!(body_of(&db, &plain).await, "[[New]] moves");
        assert_eq!(done(&db).await, [true]);
        let logged: i64 =
            sqlx::query_scalar("SELECT count(*) FROM updates WHERE note_id IN (?1, ?2)")
                .bind(&cold)
                .bind(&open)
                .fetch_one(&db.readers)
                .await
                .unwrap();
        assert_eq!(logged, 2);
        assert_eq!(docs.quarantined_count().await.unwrap(), 0);
        drop(resident);
    }

    /// The worker stops at its shutdown flag and must never be killed; an abort at the commit await
    /// inside a rewrite would leave the doc with a mutation the log never received.
    #[tokio::test]
    async fn a_stopped_worker_returns() {
        let (docs, _db, _guard) = engine().await;
        docs.shut_down();
        tokio::time::timeout(Duration::from_secs(5), run(&docs))
            .await
            .expect("a stopped worker returns rather than waiting for the next rename");
    }

    /// Span matching only folds ASCII, because the `anchor = ?` selector is SQLite NOCASE and only
    /// folds ASCII.
    #[tokio::test]
    async fn case_folding_agrees_with_the_selector() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Straße", "").await;
        let src = note(&docs, "Source", "[[Straße]] and [[STRASSE]]").await;

        retitle(&docs, &target, "Street").await;
        drain(&docs).await;

        assert_eq!(body_of(&db, &src).await, "[[Street]] and [[STRASSE]]");
    }

    #[tokio::test]
    async fn case_only_rename_normalizes_referrers() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "A", "").await;
        let src = note(&docs, "Source", "[[A]] twice [[A]]").await;

        retitle(&docs, &target, "a").await;
        drain(&docs).await;

        assert_eq!(body_of(&db, &src).await, "[[a]] twice [[a]]");
        assert_eq!(done(&db).await, [true]);
    }

    #[tokio::test]
    async fn pending_rows_drain_at_startup_after_backfill() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;
        retitle(&docs, &target, "New").await;
        // The index a boot rebuilds: rows absent, bodies intact.
        sqlx::query("DELETE FROM links")
            .execute(&db.writer)
            .await
            .unwrap();

        let restarted = Arc::new(Docs::new(db.clone()));
        restarted.reconcile().await.unwrap();
        docs::backfill_links(&db).await.unwrap();
        drain(&restarted).await;

        assert_eq!(body_of(&db, &src).await, "[[New]] stands");
        assert_eq!(done(&db).await, [true]);
    }

    #[tokio::test]
    async fn chained_renames_compose_with_stalled_worker() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "A", "").await;
        let src = note(&docs, "Source", "[[A]] then [[B]]").await;

        retitle(&docs, &target, "B").await;
        retitle(&docs, &target, "C").await;
        assert_eq!(done(&db).await, [false, false]);
        drain(&docs).await;

        // Each row rewrites toward the current title.
        assert_eq!(body_of(&db, &src).await, "[[C]] then [[C]]");
        assert_eq!(done(&db).await, [true, true]);
    }

    #[tokio::test]
    async fn collision_limbo_row_deleted() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;

        for _ in 0..2 {
            sqlx::query(
                "INSERT INTO renames (note_id, old_title, new_title, created_ts) \
                 VALUES (?1, 'Old', 'Taken', '2026-01-01T00:00:00.000Z')",
            )
            .bind(&target)
            .execute(&db.writer)
            .await
            .unwrap();
            drain(&docs).await;
            assert!(rows(&db).await.is_empty());
        }
        assert_eq!(body_of(&db, &src).await, "[[Old]] stands");
    }

    #[tokio::test]
    async fn reclaimed_title_row_dropped() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;
        retitle(&docs, &target, "New").await;

        note(&docs, "Old", "the new owner").await;
        drain(&docs).await;

        assert_eq!(body_of(&db, &src).await, "[[Old]] stands");
        assert_eq!(done(&db).await, [true]);
    }

    #[tokio::test]
    async fn deleting_renamed_note_cascades_journal() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;
        retitle(&docs, &target, "New").await;

        assert!(notes::delete(&db, OWNER, &target).await.unwrap());
        assert!(rows(&db).await.is_empty());
        drain(&docs).await;

        assert_eq!(body_of(&db, &src).await, "[[Old]] stands");
        assert_eq!(pending(&db, Duration::ZERO).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn unlinkable_title_skips_rewrite() {
        let (docs, db, _guard) = engine().await;
        let parked = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] and [[Other]]").await;
        let other = note(&docs, "Other", "").await;
        // The mirror cleans a typed title, so only a direct write makes one like this.
        sqlx::query("UPDATE notes SET title = 'New ]title' WHERE id = ?1")
            .bind(&parked)
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query(&format!(
            "INSERT INTO renames (note_id, old_title, new_title, created_ts) \
             VALUES (?1, 'Old', 'New ]title', {TIMESTAMP_NOW})"
        ))
        .bind(&parked)
        .execute(&db.writer)
        .await
        .unwrap();

        retitle(&docs, &other, "Another").await;
        drain(&docs).await;

        // A parked row never blocks the rows behind it.
        assert_eq!(body_of(&db, &src).await, "[[Old]] and [[Another]]");
        assert_eq!(done(&db).await, [false, true]);
        assert_eq!(pending(&db, Duration::ZERO).await.unwrap(), 1);

        // The rewrite follows the note's current title.
        retitle(&docs, &parked, "Fixed").await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &src).await, "[[Fixed]] and [[Another]]");
        assert_eq!(pending(&db, Duration::ZERO).await.unwrap(), 0);
    }

    /// The server list and the client's panes sort by `updated_at`, so a rename must not move its
    /// referrers to the top.
    #[tokio::test]
    async fn rewrite_preserves_updated_at() {
        let (docs, db, _guard) = engine().await;
        let target = note(&docs, "Old", "").await;
        let src = note(&docs, "Source", "[[Old]] stands").await;
        let before = notes::get(&db, OWNER, &src).await.unwrap().unwrap();
        let target_before = notes::get(&db, OWNER, &target).await.unwrap().unwrap();
        let feed_before = mirror_seq(&db, &src).await;
        tokio::time::sleep(Duration::from_millis(10)).await;

        retitle(&docs, &target, "New").await;
        drain(&docs).await;

        let after = notes::get(&db, OWNER, &src).await.unwrap().unwrap();
        assert_eq!(after.body, "[[New]] stands");
        assert_eq!(after.updated_at, before.updated_at);
        // The delta feed still has to carry the rewritten body, or a client keeps the old text.
        assert!(mirror_seq(&db, &src).await > feed_before);
        // A person retitled the renamed note.
        let target_after = notes::get(&db, OWNER, &target).await.unwrap().unwrap();
        assert!(target_after.updated_at > target_before.updated_at);
    }

    async fn mirror_seq(db: &Db, id: &str) -> i64 {
        sqlx::query_scalar("SELECT mirror_seq FROM notes WHERE id = ?1")
            .bind(id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    const ADA: &str = "ada";
    const BOB: &str = "bob";

    async fn note_of(docs: &Docs, owner: &str, title: &str, body: &str) -> String {
        docs.create_note(NewNote {
            owner: owner.to_owned(),
            title: title.to_owned(),
            body: body.to_owned(),
            tags: Vec::new(),
        })
        .await
        .unwrap()
        .id
    }

    async fn set(db: &Db, owner: &str, id: &str, state: State, people: &[&str]) {
        let people = (!people.is_empty()).then(|| people.iter().map(|&p| p.to_owned()).collect());
        notes::set_readers(db, owner, id, state, people, None)
            .await
            .unwrap()
            .unwrap();
    }

    async fn flags(db: &Db) -> Vec<bool> {
        sqlx::query_scalar("SELECT private FROM renames ORDER BY id")
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }

    async fn dst(db: &Db, src: &str, anchor: &str) -> Option<String> {
        sqlx::query_scalar("SELECT dst_id FROM links WHERE src_id = ?1 AND anchor = ?2")
            .bind(src)
            .bind(anchor)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_private_rename_rewrites_only_its_owners_private_notes() {
        let (docs, db, _guard) = engine().await;
        let journal = note_of(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &journal, State::Private, &[]).await;
        let log = note_of(&docs, ADA, "Log", "[[Journal]]").await;
        set(&db, ADA, &log, State::Private, &[]).await;
        let index = note_of(&docs, ADA, "Index", "[[Journal]]").await;

        retitle_as(&docs, ADA, &journal, "Diary").await;
        assert_eq!(flags(&db).await, [true]);
        drain(&docs).await;
        assert_eq!(body_of(&db, &log).await, "[[Diary]]");
        assert_eq!(body_of(&db, &index).await, "[[Journal]]");
    }

    #[tokio::test]
    async fn a_public_rename_leaves_a_link_to_a_private_twin() {
        let (docs, db, _guard) = engine().await;
        let adas = note_of(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &adas, State::Private, &[]).await;
        let bobs = note_of(&docs, BOB, "Journal", "").await;
        let log = note_of(&docs, ADA, "Log", "[[Journal]]").await;
        set(&db, ADA, &log, State::Private, &[]).await;
        let walks = note_of(&docs, BOB, "Walks", "[[Journal]]").await;

        retitle_as(&docs, BOB, &bobs, "Almanac").await;
        assert_eq!(flags(&db).await, [false]);
        drain(&docs).await;
        assert_eq!(body_of(&db, &walks).await, "[[Almanac]]");
        assert_eq!(body_of(&db, &log).await, "[[Journal]]");
        assert_eq!(dst(&db, &log, "Journal").await, Some(adas));
    }

    #[tokio::test]
    async fn only_a_note_a_link_reaches_journals_its_rename() {
        let (docs, db, _guard) = engine().await;
        let adas = note_of(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &adas, State::Private, &[]).await;
        note_of(&docs, BOB, "Journal", "").await;
        note_of(&docs, BOB, "Walks", "[[Journal]]").await;

        retitle_as(&docs, ADA, &adas, "Diary").await;
        assert!(rows(&db).await.is_empty());
    }

    #[tokio::test]
    async fn the_drain_goes_by_the_flag_at_the_rename() {
        let (docs, db, _guard) = engine().await;
        let journal = note_of(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &journal, State::Private, &[]).await;
        let log = note_of(&docs, ADA, "Log", "[[Journal]]").await;
        set(&db, ADA, &log, State::Private, &[]).await;
        let walks = note_of(&docs, BOB, "Walks", "[[Journal]]").await;
        retitle_as(&docs, ADA, &journal, "Diary").await;
        set(&db, ADA, &journal, State::Public, &[]).await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &log).await, "[[Diary]]");
        assert_eq!(body_of(&db, &walks).await, "[[Journal]]");

        let pools = note_of(&docs, ADA, "Tidepools", "").await;
        let trip = note_of(&docs, BOB, "Trip", "[[Tidepools]]").await;
        retitle_as(&docs, ADA, &pools, "Rockpools").await;
        set(&db, ADA, &pools, State::Private, &[]).await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &trip).await, "[[Rockpools]]");
        assert_eq!(dst(&db, &trip, "Rockpools").await, None);
        set(&db, ADA, &pools, State::Public, &[]).await;
        assert_eq!(dst(&db, &trip, "Rockpools").await, Some(pools));
    }

    /// A title chosen while the note was private never enters public text.
    #[tokio::test]
    async fn a_public_rename_drained_after_a_private_one_keeps_its_own_new_title() {
        let (docs, db, _guard) = engine().await;
        let cove = note_of(&docs, ADA, "Cove", "").await;
        let trip = note_of(&docs, BOB, "Trip", "[[Cove]]").await;
        retitle_as(&docs, ADA, &cove, "Bay").await;
        set(&db, ADA, &cove, State::Private, &[]).await;
        retitle_as(&docs, ADA, &cove, "Inlet").await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &trip).await, "[[Bay]]");
    }

    #[tokio::test]
    async fn renames_made_while_public_compose_after_the_note_goes_private() {
        let (docs, db, _guard) = engine().await;
        let back = note_of(&docs, ADA, "Cove", "").await;
        let trip = note_of(&docs, BOB, "Trip", "[[Cove]]").await;
        let on = note_of(&docs, ADA, "Pier", "").await;
        let walk = note_of(&docs, BOB, "Walk", "[[Pier]]").await;
        retitle_as(&docs, ADA, &back, "Bay").await;
        retitle_as(&docs, ADA, &back, "Cove").await;
        retitle_as(&docs, ADA, &on, "Jetty").await;
        retitle_as(&docs, ADA, &on, "Quay").await;
        set(&db, ADA, &back, State::Private, &[]).await;
        set(&db, ADA, &on, State::Private, &[]).await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &trip).await, "[[Cove]]");
        assert_eq!(body_of(&db, &walk).await, "[[Quay]]");

        set(&db, ADA, &back, State::Public, &[]).await;
        set(&db, ADA, &on, State::Public, &[]).await;
        assert_eq!(dst(&db, &trip, "Cove").await, Some(back));
        assert_eq!(dst(&db, &walk, "Quay").await, Some(on));
    }

    #[tokio::test]
    async fn a_rewrite_never_moves_a_link_to_another_note() {
        let (docs, db, _guard) = engine().await;
        let diary = note_of(&docs, ADA, "Diary", "").await;
        set(&db, ADA, &diary, State::Private, &[]).await;
        let journal = note_of(&docs, BOB, "Journal", "").await;
        let reading = note_of(&docs, ADA, "Reading", "[[Journal]]").await;
        set(&db, ADA, &reading, State::Private, &[]).await;
        assert_eq!(dst(&db, &reading, "Journal").await.as_ref(), Some(&journal));
        let walks = note_of(&docs, BOB, "Walks", "[[Journal]]").await;

        retitle_as(&docs, BOB, &journal, "Diary").await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &walks).await, "[[Diary]]");
        assert_eq!(body_of(&db, &reading).await, "[[Journal]]");
        assert_eq!(dst(&db, &reading, "Journal").await, None);
    }

    #[tokio::test]
    async fn a_private_rename_leaves_shared_and_paused_pages_alone() {
        let (docs, db, _guard) = engine().await;
        let diary = note_of(&docs, ADA, "Diary", "").await;
        set(&db, ADA, &diary, State::Private, &[]).await;
        let mine = note_of(&docs, ADA, "Notes", "[[Diary]]").await;
        set(&db, ADA, &mine, State::Private, &[]).await;
        let shared = note_of(&docs, ADA, "Journal", "[[Diary]]").await;
        set(&db, ADA, &shared, State::Shared, &[BOB]).await;
        let paused = note_of(&docs, ADA, "Log", "[[Diary]]").await;
        set(&db, ADA, &paused, State::Shared, &[BOB]).await;
        set(&db, ADA, &paused, State::Private, &[]).await;
        assert_eq!(dst(&db, &paused, "Diary").await.as_ref(), Some(&diary));

        retitle_as(&docs, ADA, &diary, "Almanac").await;
        drain(&docs).await;
        assert_eq!(body_of(&db, &mine).await, "[[Almanac]]");
        assert_eq!(body_of(&db, &shared).await, "[[Diary]]");
        assert_eq!(body_of(&db, &paused).await, "[[Diary]]");
    }

    #[tokio::test]
    async fn the_referrer_queries_range_links_anchor() {
        let (_docs, db, _guard) = engine().await;
        for sql in [private_referrers_sql(), public_referrers_sql()] {
            let plan: Vec<(i64, i64, i64, String)> =
                sqlx::query_as(&format!("EXPLAIN QUERY PLAN {sql}"))
                    .fetch_all(&db.readers)
                    .await
                    .unwrap();
            let plan: Vec<String> = plan.into_iter().map(|row| row.3).collect();
            assert!(
                plan[0].contains("USING INDEX links_anchor (anchor=?)")
                    && !plan.iter().any(|step| step.contains("SCAN")),
                "{plan:?}"
            );
        }
    }
}
