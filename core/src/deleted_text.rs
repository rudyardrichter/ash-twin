//! SQLite writes nothing over the pages that a delete frees, and the search index keeps a deleted
//! note's words until it merges its segments. So the database file can have text that no query
//! finds.

use std::time::{Duration, Instant};

use sqlx::{ConnectOptions, Connection, SqliteConnection};

use crate::db::Db;
use crate::notes::TIMESTAMP_NOW;

/// Call it in each transaction that deletes a note's rows, or that replaces them with a copy the
/// server can't read. Each removal must change `deleted_text`; a step only clears the mark if it
/// has the value the step found. `deleted_text_since` is the oldest removal that no step has
/// cleared.
pub(crate) async fn mark(conn: &mut SqliteConnection) -> sqlx::Result<()> {
    sqlx::query(&format!(
        "INSERT INTO index_state (key, value) \
         VALUES ('deleted_text', {TIMESTAMP_NOW}), ('deleted_text_since', {TIMESTAMP_NOW}) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value \
         WHERE index_state.key = 'deleted_text'"
    ))
    .execute(conn)
    .await?;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum Swept {
    /// No mark is set.
    Clean,
    /// `late` is true when the mark's oldest removal is 7 days old or more.
    Waiting {
        late: bool,
    },
    Cleared(Step),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    pub took: Duration,
    /// In bytes, as is `after`. The database file has each size once a checkpoint has run.
    pub before: i64,
    pub after: i64,
    /// False when a lock of another connection stopped the checkpoint, as the read transaction
    /// that litestream keeps open does. Deleted text then stays in the database file until a later
    /// checkpoint, and in the WAL file until later writes replace its frames.
    pub wal_emptied: bool,
    /// False when a removal committed while the step ran.
    pub mark_cleared: bool,
}

/// The step has the pool's one writer connection from its start to its end. Writes of this process
/// wait for it in the pool, up to the pool's acquire timeout, not SQLite's busy timeout.
pub async fn sweep(db: &Db, idle: bool) -> sqlx::Result<Swept> {
    let waiting: Option<(bool, bool)> = sqlx::query_as(
        "SELECT coalesce(julianday('now') - julianday(since.value) >= 7, 0), \
                coalesce(abs(julianday('now') - julianday(step.value)) >= 1, 1) \
         FROM index_state mark \
         LEFT JOIN index_state since ON since.key = 'deleted_text_since' \
         LEFT JOIN index_state step ON step.key = 'deleted_text_step' \
         WHERE mark.key = 'deleted_text'",
    )
    .fetch_optional(&db.readers)
    .await?;
    let Some((late, due)) = waiting else {
        return Ok(Swept::Clean);
    };
    if !(idle && due) {
        return Ok(Swept::Waiting { late });
    }
    let mut conn = db.writer.acquire().await?;
    let marked: Option<String> =
        sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'deleted_text'")
            .fetch_optional(&mut *conn)
            .await?;
    let Some(marked) = marked else {
        return Ok(Swept::Clean);
    };
    let started = Instant::now();
    let before = file_bytes(&mut conn).await?;
    let wal_emptied = rewrite(db, &mut conn).await;
    let after = file_bytes(&mut conn).await;
    // A step that failed keeps its mark but records its end, so the next try is a day later. A
    // checkpoint that a reader stopped isn't a failure, or litestream's reader would cause a step
    // each day.
    let cleared = wal_emptied.is_ok().then_some(marked.as_str());
    let mark_cleared = settle(&mut conn, cleared).await?;
    Ok(Swept::Cleared(Step {
        took: started.elapsed(),
        before,
        after: after?,
        wal_emptied: wal_emptied?,
        mark_cleared,
    }))
}

async fn file_bytes(conn: &mut SqliteConnection) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()")
        .fetch_one(conn)
        .await
}

/// `optimize` writes the index as one segment, without the words of deleted rows. `VACUUM` leaves
/// the free pages out, but the database file only has its result after the checkpoint. Returns
/// whether the checkpoint truncated the WAL file.
async fn rewrite(db: &Db, conn: &mut SqliteConnection) -> sqlx::Result<bool> {
    sqlx::query("INSERT INTO notes_fts (notes_fts) VALUES ('optimize')")
        .execute(&mut *conn)
        .await?;
    sqlx::query("VACUUM").execute(conn).await?;
    // A checkpoint that waits for a reader keeps SQLite's write lock for the whole busy timeout, so
    // a write of another process can fail, and litestream's reader doesn't end. The timeout of 0 is
    // on a connection of its own, so a sweep that stops here can't leave it in the pool.
    let mut unwaiting = db.writer.connect_options().connect().await?;
    sqlx::query("PRAGMA busy_timeout = 0")
        .execute(&mut unwaiting)
        .await?;
    let (busy, _, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
        .fetch_one(&mut unwaiting)
        .await?;
    unwaiting.close().await?;
    Ok(busy == 0)
}

async fn settle(conn: &mut SqliteConnection, marked: Option<&str>) -> sqlx::Result<bool> {
    let mut txn = conn.begin().await?;
    sqlx::query(&format!(
        "INSERT INTO index_state (key, value) VALUES ('deleted_text_step', {TIMESTAMP_NOW}) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value"
    ))
    .execute(&mut *txn)
    .await?;
    let mut cleared = false;
    if let Some(marked) = marked {
        let mark = "DELETE FROM index_state WHERE key = 'deleted_text' AND value = ?1";
        let mark = sqlx::query(mark).bind(marked).execute(&mut *txn).await?;
        cleared = mark.rows_affected() == 1;
    }
    if cleared {
        sqlx::query("DELETE FROM index_state WHERE key = 'deleted_text_since'")
            .execute(&mut *txn)
            .await?;
    }
    txn.commit().await?;
    Ok(cleared)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use super::*;
    use crate::db::{self, BUSY_TIMEOUT};
    use crate::docs::{Docs, DocsError};
    use crate::notes::{self, NewNote};

    const ADA: &str = "ada";
    const MINTED: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
    /// Long enough for a write to reach the pool, where the step has the writer connection.
    const CUT_OFF: Duration = Duration::from_millis(200);

    async fn engine() -> (Arc<Docs>, Db, tempfile::TempDir) {
        let (db, dir) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        (Arc::new(Docs::new(db.clone())), db, dir)
    }

    fn new(title: &str, body: &str) -> NewNote {
        NewNote {
            owner: ADA.to_owned(),
            title: title.to_owned(),
            body: body.to_owned(),
            tags: Vec::new(),
        }
    }

    async fn page(docs: &Docs, title: &str, body: &str) -> String {
        docs.create_note(new(title, body)).await.unwrap().id
    }

    async fn delete(db: &Db, id: &str) {
        assert!(notes::delete(db, ADA, id).await.unwrap());
    }

    /// How often `text` is in the database file and in the WAL file.
    fn found(dir: &Path, text: &str) -> (usize, usize) {
        let count = |file: &str| {
            let bytes = std::fs::read(dir.join(file)).unwrap_or_default();
            let windows = bytes.windows(text.len());
            windows.filter(|window| *window == text.as_bytes()).count()
        };
        (count("test.db"), count("test.db-wal"))
    }

    async fn state(db: &Db, key: &str) -> Option<String> {
        sqlx::query_scalar("SELECT value FROM index_state WHERE key = ?1")
            .bind(key)
            .fetch_optional(&db.readers)
            .await
            .unwrap()
    }

    async fn backdate(db: &Db, key: &str, age: &str) {
        let moved = sqlx::query(
            "UPDATE index_state SET value = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?2) \
             WHERE key = ?1",
        )
        .bind(key)
        .bind(age)
        .execute(&db.writer)
        .await
        .unwrap();
        assert_eq!(moved.rows_affected(), 1);
    }

    async fn cleared(db: &Db) -> Step {
        match sweep(db, true).await.unwrap() {
            Swept::Cleared(step) => step,
            other => panic!("{other:?}"),
        }
    }

    /// `stored` is the form of `written` to look for in the files.
    async fn assert_cleared(written: &str, stored: &str) {
        let (docs, db, dir) = engine().await;
        page(&docs, "Kept", "the heron stays").await;
        let gone = page(&docs, "Gone", &format!("the {written} drifts")).await;
        delete(&db, &gone).await;
        let (file, wal) = found(dir.path(), stored);
        assert!(file + wal > 0, "the delete alone left nothing to clear");

        let step = cleared(&db).await;
        assert!(step.wal_emptied && step.mark_cleared, "{step:?}");
        assert_eq!(found(dir.path(), stored), (0, 0));
        assert_eq!(sweep(&db, true).await.unwrap(), Swept::Clean);
        assert_eq!(state(&db, "deleted_text_since").await, None);
    }

    #[tokio::test]
    async fn the_step_leaves_no_deleted_text_in_the_file_or_the_wal() {
        assert_cleared("KELPMARKER7Q", "KELPMARKER7Q").await;
    }

    /// The index folds case, so only the index has the word in lower case.
    #[tokio::test]
    async fn the_step_leaves_no_word_of_a_deleted_note_in_the_search_index() {
        assert_cleared("ZQXJVKWORD", "zqxjvkword").await;
    }

    #[tokio::test]
    async fn the_search_index_finds_each_note_after_the_step() {
        let (docs, db, _dir) = engine().await;
        let heron = page(&docs, "First", "a heron").await;
        let gone = page(&docs, "Second", "some kelp").await;
        let tern = page(&docs, "Third", "a tern").await;
        delete(&db, &gone).await;
        cleared(&db).await;

        for (word, id) in [("heron", Some(heron)), ("kelp", None), ("tern", Some(tern))] {
            let hits = notes::search(&db, ADA, word).await.unwrap();
            let ids: Vec<String> = hits.into_iter().map(|hit| hit.id).collect();
            assert_eq!(ids, Vec::from_iter(id), "{word}");
        }
    }

    type Stepping = tokio::task::JoinHandle<sqlx::Result<Swept>>;

    async fn writer_idle(db: &Db, idle: bool) {
        let reached = async {
            while (db.writer.num_idle() > 0) != idle {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), reached)
            .await
            .expect("the writer connection was taken or given back");
    }

    /// Returns once the step has the writer connection. The other connection has SQLite's write
    /// lock, as a second server process can have. The step waits for it at its first write, and
    /// the caller must end that transaction within the busy timeout.
    async fn stepping(db: &Db) -> (SqliteConnection, Stepping) {
        // An earlier call's connection can be out of the pool and end the wait below too early.
        writer_idle(db, true).await;
        let mut other = db.writer.connect_options().connect().await.unwrap();
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&mut other)
            .await
            .unwrap();
        let step = tokio::spawn({
            let db = db.clone();
            async move { sweep(&db, true).await }
        });
        writer_idle(db, false).await;
        (other, step)
    }

    #[tokio::test]
    async fn a_create_that_arrives_during_the_step_waits_and_succeeds() {
        let (docs, db, _dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "some kelp").await).await;

        let (mut other, step) = stepping(&db).await;
        let mut create = tokio::spawn({
            let docs = docs.clone();
            async move { docs.create_note(new("Late", "a tern")).await }
        });
        let waited = tokio::time::timeout(CUT_OFF, &mut create).await;
        assert!(waited.is_err(), "the create did not wait for the step");
        sqlx::query("ROLLBACK").execute(&mut other).await.unwrap();

        assert!(matches!(step.await.unwrap(), Ok(Swept::Cleared(step)) if step.wal_emptied));
        let late = create.await.unwrap().unwrap();
        assert_eq!(notes::search(&db, ADA, "tern").await.unwrap().len(), 1);
        assert_eq!(late.title, "Late");
    }

    /// Only another process can commit while the step runs; this one's writes wait in the pool.
    #[tokio::test]
    async fn a_delete_during_the_step_keeps_the_mark() {
        let (docs, db, _dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "some kelp").await).await;
        let next = page(&docs, "Next", "a tern").await;

        let (mut other, step) = stepping(&db).await;
        // The mark is a time in milliseconds, so a removal in the same millisecond leaves it as is.
        tokio::time::sleep(Duration::from_millis(2)).await;
        sqlx::query("DELETE FROM notes WHERE id = ?1")
            .bind(&next)
            .execute(&mut other)
            .await
            .unwrap();
        mark(&mut other).await.unwrap();
        sqlx::query("COMMIT").execute(&mut other).await.unwrap();

        let step = match step.await.unwrap().unwrap() {
            Swept::Cleared(step) => step,
            other => panic!("{other:?}"),
        };
        assert!(!step.mark_cleared, "{step:?}");
        assert!(state(&db, "deleted_text").await.is_some());
        assert!(state(&db, "deleted_text_since").await.is_some());
        let waiting = Swept::Waiting { late: false };
        assert_eq!(sweep(&db, true).await.unwrap(), waiting);
    }

    #[tokio::test]
    async fn with_no_mark_the_sweep_runs_no_step() {
        let (docs, db, _dir) = engine().await;
        page(&docs, "Kept", "the heron stays").await;
        // A draft that never had a title, a tag or text has no row, so its delete removes nothing.
        docs.open_creatable(MINTED, ADA).await.unwrap();
        let none = docs.delete_if_empty(MINTED, ADA).await;
        assert!(matches!(none, Err(DocsError::NoSuchDoc { .. })), "{none:?}");

        assert_eq!(sweep(&db, true).await.unwrap(), Swept::Clean);
        assert_eq!(state(&db, "deleted_text_step").await, None);
    }

    #[tokio::test]
    async fn a_second_mark_inside_a_day_waits() {
        let (docs, db, _dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "some kelp").await).await;
        cleared(&db).await;
        delete(&db, &page(&docs, "Next", "a tern").await).await;

        let waiting = Swept::Waiting { late: false };
        assert_eq!(sweep(&db, true).await.unwrap(), waiting);
        assert!(state(&db, "deleted_text").await.is_some());
        backdate(&db, "deleted_text_step", "-23 hours").await;
        assert_eq!(sweep(&db, true).await.unwrap(), waiting);
        backdate(&db, "deleted_text_step", "-25 hours").await;
        assert!(cleared(&db).await.mark_cleared);

        // A clock that was ahead at the last step must not stop the next one.
        delete(&db, &page(&docs, "Last", "a plover").await).await;
        backdate(&db, "deleted_text_step", "+25 hours").await;
        assert!(cleared(&db).await.mark_cleared);
    }

    #[tokio::test]
    async fn a_mark_waits_for_an_idle_server_and_is_late_after_7_days() {
        let (docs, db, _dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "some kelp").await).await;

        let waiting = Swept::Waiting { late: false };
        assert_eq!(sweep(&db, false).await.unwrap(), waiting);
        backdate(&db, "deleted_text_since", "-167 hours").await;
        assert_eq!(sweep(&db, false).await.unwrap(), waiting);
        backdate(&db, "deleted_text_since", "-169 hours").await;
        let late = Swept::Waiting { late: true };
        assert_eq!(sweep(&db, false).await.unwrap(), late);
        // A later removal must not make the first one look new.
        delete(&db, &page(&docs, "Next", "a tern").await).await;
        assert_eq!(sweep(&db, false).await.unwrap(), late);
        assert_eq!(state(&db, "deleted_text_step").await, None);
    }

    #[tokio::test]
    async fn a_step_that_fails_keeps_the_mark_and_waits_a_day() {
        let (docs, db, _dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "some kelp").await).await;
        sqlx::query("DROP TABLE notes_fts")
            .execute(&db.writer)
            .await
            .unwrap();

        assert!(sweep(&db, true).await.is_err());
        assert!(state(&db, "deleted_text").await.is_some());
        let waiting = Swept::Waiting { late: false };
        assert_eq!(sweep(&db, true).await.unwrap(), waiting);
    }

    #[tokio::test]
    async fn a_checkpoint_that_a_reader_stops_still_clears_the_mark() {
        let (docs, db, dir) = engine().await;
        delete(&db, &page(&docs, "Gone", "the KELPMARKER7Q drifts").await).await;
        let mut reader = db.readers.begin().await.unwrap();
        let _: i64 = sqlx::query_scalar("SELECT count(*) FROM notes")
            .fetch_one(&mut *reader)
            .await
            .unwrap();

        let step = cleared(&db).await;
        assert!(!step.wal_emptied && step.mark_cleared, "{step:?}");
        assert!(
            step.took < BUSY_TIMEOUT,
            "the checkpoint waited for the reader"
        );
        assert_eq!(sweep(&db, true).await.unwrap(), Swept::Clean);

        reader.commit().await.unwrap();
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(found(dir.path(), "KELPMARKER7Q"), (0, 0));
    }
}
