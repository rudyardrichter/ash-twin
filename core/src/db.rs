//! Litestream rules:
//! - Never hold a sqlx `Transaction` or pooled connection across awaits on client I/O; it blocks
//!   checkpointing, and the WAL grows unbounded. Copy rows out, then respond.
//! - Don't issue `wal_checkpoint(TRUNCATE)` or tune `wal_autocheckpoint` once litestream owns the
//!   database file; it coordinates checkpointing itself. Only [`crate::deleted_text::sweep`]
//!   checkpoints, at most once a day and without waiting for a reader.
//! - Never add `rusqlite` alongside sqlx; both link `libsqlite3-sys` (`links = "sqlite3"`), and
//!   mismatched majors fail the build.
//!
//! Down-migrations are a smoke test, not a recovery path; recovery is a litestream restore.
//!
//! After a rollback, the previous server opens a database that has newer migrations. A migration
//! that it must not run on sets `oldest_migration` in `schema_meta` to its own number, and then no
//! server without that migration starts.

use std::borrow::Cow;
use std::path::Path;
use std::time::Duration;

use sqlx::migrate::{MigrateError, Migration, Migrator};
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use tokio::sync::watch;

pub static MIGRATOR: Migrator = sqlx::migrate!("../migrations");

/// Only applies to lock contention, not to deferred-transaction snapshot-upgrade conflicts.
pub(crate) const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

const READERS_MAX_CONNECTIONS: u32 = 4;

/// All mutations must go through `writer`, and so must a read that a write depends on, inside the
/// write's transaction. `writer` must stay at one connection, because a deferred read-then-write
/// transaction fails with `SQLITE_BUSY_SNAPSHOT` after another connection commits, and the
/// `updates` log's `MAX(seq)+1` is only race-free with one writer.
#[derive(Clone)]
pub struct Db {
    pub writer: SqlitePool,
    pub readers: SqlitePool,
    moved: watch::Sender<()>,
}

impl Db {
    /// Call after the commit of every transaction that stamps a mirror seq, never inside it; a
    /// subscriber that reads the cursor on waking must see the stamp.
    pub(crate) fn moved(&self) {
        self.moved.send_replace(());
    }

    #[must_use]
    pub fn mirror_moves(&self) -> watch::Receiver<()> {
        self.moved.subscribe()
    }

    /// Each open feed socket keeps one receiver of [`Db::mirror_moves`], and nothing else may keep
    /// one, or the server never counts as idle.
    #[must_use]
    pub fn followers(&self) -> usize {
        self.moved.receiver_count()
    }
}

fn connect_options(db_path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        // NORMAL can lose the last few commits on power loss, which clients also keep.
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(BUSY_TIMEOUT)
        .foreign_keys(true)
}

pub async fn connect(db_path: &Path) -> Result<Db, sqlx::Error> {
    if !db_path.exists() {
        // After first boot, a missing database means a wrong path.
        let abs = std::path::absolute(db_path).unwrap_or_else(|_| db_path.to_path_buf());
        tracing::warn!("creating new empty database at {}", abs.display());
    }
    let options = connect_options(db_path);
    let writer = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await?;
    let readers = SqlitePoolOptions::new()
        .max_connections(READERS_MAX_CONNECTIONS)
        .connect_with(options)
        .await?;
    Ok(Db {
        writer,
        readers,
        moved: watch::Sender::new(()),
    })
}

pub async fn migrate(pool: &SqlitePool) -> Result<(), MigrateError> {
    migrate_with(pool, Cow::Borrowed(&MIGRATOR.migrations)).await
}

async fn migrate_with(
    pool: &SqlitePool,
    migrations: Cow<'static, [Migration]>,
) -> Result<(), MigrateError> {
    let latest = migrations.iter().map(|m| m.version).max().unwrap_or(0);
    if let Some(oldest) = oldest_migration(pool)
        .await?
        .filter(|&oldest| oldest > latest)
    {
        return Err(MigrateError::VersionMissing(oldest));
    }
    let migrator = Migrator {
        migrations,
        ignore_missing: true,
        ..Migrator::DEFAULT
    };
    migrator.run(pool).await?;
    let found: i64 = sqlx::query_scalar("SELECT max(version) FROM _sqlx_migrations")
        .fetch_one(pool)
        .await?;
    if found > latest {
        tracing::warn!(
            found,
            latest,
            "the database has migrations newer than this build"
        );
    }
    Ok(())
}

async fn oldest_migration(pool: &SqlitePool) -> Result<Option<i64>, sqlx::Error> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta')",
    )
    .fetch_one(pool)
    .await?;
    if !exists {
        return Ok(None);
    }
    sqlx::query_scalar(
        "SELECT CAST(value AS INTEGER) FROM schema_meta WHERE key = 'oldest_migration'",
    )
    .fetch_optional(pool)
    .await
}

#[cfg(any(test, feature = "test-util"))]
impl Db {
    /// The returned guard must be kept alive for the life of the pools; dropping it deletes the
    /// database files.
    ///
    /// Don't use `:memory:` in tests; it can't run WAL, and each pool connection gets its own
    /// private database.
    pub async fn connect_temp() -> (Db, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("creating temp dir for test database");
        let db = connect(&dir.path().join("test.db"))
            .await
            .expect("opening temp test database");
        (db, dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrations_apply_and_revert() {
        let (db, _guard) = Db::connect_temp().await;

        migrate(&db.writer).await.unwrap();
        sqlx::query("INSERT INTO schema_meta (key, value) VALUES ('scaffold', 'ok')")
            .execute(&db.writer)
            .await
            .unwrap();

        MIGRATOR.undo(&db.writer, 0).await.unwrap();
        let table_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'",
        )
        .fetch_one(&db.readers)
        .await
        .unwrap();
        assert_eq!(table_count, 0);

        migrate(&db.writer).await.unwrap();
    }

    /// The migrations that the previous release was built with.
    fn previous_release() -> Cow<'static, [Migration]> {
        let mut migrations = MIGRATOR.migrations.to_vec();
        let latest = migrations.iter().map(|m| m.version).max().unwrap();
        migrations.retain(|m| m.version < latest);
        Cow::Owned(migrations)
    }

    #[tokio::test]
    async fn the_previous_release_opens_a_newer_database() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        // the latest migration may set it
        sqlx::query("DELETE FROM schema_meta WHERE key = 'oldest_migration'")
            .execute(&db.writer)
            .await
            .unwrap();

        migrate_with(&db.writer, previous_release()).await.unwrap();
        migrate(&db.writer).await.unwrap();
    }

    #[tokio::test]
    async fn a_server_older_than_oldest_migration_does_not_start() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        let latest = MIGRATOR.iter().map(|m| m.version).max().unwrap();
        sqlx::query("REPLACE INTO schema_meta (key, value) VALUES ('oldest_migration', ?)")
            .bind(latest.to_string())
            .execute(&db.writer)
            .await
            .unwrap();

        let refused = migrate_with(&db.writer, previous_release()).await;
        assert!(matches!(refused, Err(MigrateError::VersionMissing(v)) if v == latest));
        migrate(&db.writer).await.unwrap();
    }

    /// Two rows share a millisecond; only the `id` tiebreaker separates them.
    #[tokio::test]
    async fn delta_sync_backfills_distinct_seqs() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 9).await.unwrap();

        for (id, updated_at) in [
            ("a", "2026-01-01T00:00:00.000Z"),
            ("b", "2026-01-02T00:00:00.000Z"),
            ("c", "2026-01-02T00:00:00.000Z"),
        ] {
            sqlx::query(
                "INSERT INTO notes (id, owner, title, body, tags, created_at, updated_at) \
                 VALUES (?1, 'owner', ?1, '', '[]', ?2, ?2)",
            )
            .bind(id)
            .bind(updated_at)
            .execute(&db.writer)
            .await
            .unwrap();
        }

        migrate(&db.writer).await.unwrap();

        let (rows, distinct): (i64, i64) =
            sqlx::query_as("SELECT count(*), count(DISTINCT mirror_seq) FROM notes")
                .fetch_one(&db.readers)
                .await
                .unwrap();
        assert_eq!(rows, 3);
        assert_eq!(distinct, rows);

        let (cursor, highest): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT seq FROM mirror_cursor WHERE id = 0), MAX(mirror_seq) FROM notes",
        )
        .fetch_one(&db.readers)
        .await
        .unwrap();
        assert_eq!(cursor, highest);
    }

    #[tokio::test]
    async fn updated_by_backfills_from_the_owner() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 15).await.unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', ''), ('b', 'bob', 'B', '', '[]', 2, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();

        migrate(&db.writer).await.unwrap();

        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id, updated_by FROM notes ORDER BY id")
                .fetch_all(&db.readers)
                .await
                .unwrap();
        assert_eq!(
            rows,
            [
                ("a".to_owned(), "ada".to_owned()),
                ("b".to_owned(), "bob".to_owned())
            ]
        );
    }

    #[tokio::test]
    async fn indexer_links_revert_to_the_triggers_and_back() {
        async fn triggers(db: &Db) -> Vec<String> {
            sqlx::query_scalar(
                "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'links_%' \
                 ORDER BY name",
            )
            .fetch_all(&db.readers)
            .await
            .unwrap()
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        assert!(triggers(&db).await.is_empty());
        MIGRATOR.undo(&db.writer, 16).await.unwrap();
        assert_eq!(
            triggers(&db).await,
            ["links_resolve_on_create", "links_resolve_on_retitle"]
        );

        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '[[B]]', '[]', 1, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        sqlx::query("INSERT INTO links (src_id, anchor) VALUES ('a', 'B')")
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('b', 'bob', 'B', '', '[]', 2, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();

        migrate(&db.writer).await.unwrap();
        assert!(triggers(&db).await.is_empty());
        let row: (Option<String>, String) = sqlx::query_as("SELECT dst_id, writer FROM links")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(row, (Some("b".into()), "ada".into()));
        let watermark: Option<String> =
            sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'grants_watermark'")
                .fetch_optional(&db.readers)
                .await
                .unwrap();
        assert_eq!(watermark, None);
    }

    /// The last inserts fail unless two drafts can share a label.
    #[tokio::test]
    async fn titled_marks_every_row_and_frees_draft_labels() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 17).await.unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        sqlx::query("INSERT INTO index_state (key, value) VALUES ('title_rule', '1')")
            .execute(&db.writer)
            .await
            .unwrap();

        migrate(&db.writer).await.unwrap();
        let titled: bool = sqlx::query_scalar("SELECT titled FROM notes")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert!(titled);
        let stamp: Option<String> =
            sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'title_rule'")
                .fetch_optional(&db.readers)
                .await
                .unwrap();
        assert_eq!(stamp, None);
        for title in ["a", "a"] {
            sqlx::query(
                "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
                 VALUES (lower(hex(randomblob(8))), 'ada', ?1, '', '[]', \
                         (SELECT max(mirror_seq) + 1 FROM notes), '', '')",
            )
            .bind(title)
            .execute(&db.writer)
            .await
            .unwrap();
        }
    }

    async fn log(db: &Db, rows: &[(&str, i64, &str)]) {
        for (id, seq, ts) in rows {
            sqlx::query(
                "INSERT INTO updates (note_id, seq, update_blob, ts) VALUES (?1, ?2, x'00', ?3)",
            )
            .bind(id)
            .bind(seq)
            .bind(ts)
            .execute(&db.writer)
            .await
            .unwrap();
        }
    }

    /// A pause over 30 minutes starts a session; no trigger counts later rows.
    #[tokio::test]
    async fn edit_sessions_backfill_to_the_owner() {
        async fn sessions(db: &Db) -> Vec<(String, String, i64, String)> {
            sqlx::query_as(
                "SELECT note_id, user_id, sessions, last_at FROM edit_sessions ORDER BY note_id",
            )
            .fetch_all(&db.readers)
            .await
            .unwrap()
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 19).await.unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', ''), ('b', 'bob', 'B', '', '[]', 2, '', ''), \
                    ('c', 'ada', 'C', '', '[]', 3, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        log(
            &db,
            &[
                ("a", 0, "2026-10-14T10:00:00.000Z"),
                ("a", 1, "2026-10-14T10:10:00.000Z"),
                ("a", 2, "2026-10-14T10:45:00.000Z"),
                ("a", 3, "2026-10-14T11:15:00.000Z"),
                ("a", 4, "2026-10-14T11:45:00.001Z"),
                ("b", 0, "2026-10-14T10:00:00.000Z"),
            ],
        )
        .await;

        migrate(&db.writer).await.unwrap();
        let backfilled = vec![
            (
                "a".into(),
                "ada".into(),
                3,
                "2026-10-14T11:45:00.001Z".into(),
            ),
            (
                "b".into(),
                "bob".into(),
                1,
                "2026-10-14T10:00:00.000Z".into(),
            ),
        ];
        assert_eq!(sessions(&db).await, backfilled);

        log(&db, &[("c", 0, "2026-10-14T10:00:00.000Z")]).await;
        assert_eq!(sessions(&db).await, backfilled);
    }

    #[tokio::test]
    async fn note_clients_undo_and_redo() {
        async fn hands(db: &Db) -> sqlx::Result<Vec<(String, i64, String)>> {
            sqlx::query_as("SELECT note_id, client_id, user_id FROM note_clients")
                .fetch_all(&db.readers)
                .await
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        let top = (1_i64 << 53) - 1;
        sqlx::query("INSERT INTO note_clients VALUES ('a', ?1, 'bob', '')")
            .bind(top)
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(hands(&db).await.unwrap(), [("a".into(), top, "bob".into())]);

        MIGRATOR.undo(&db.writer, 21).await.unwrap();
        assert!(hands(&db).await.is_err());
        migrate(&db.writer).await.unwrap();
        assert_eq!(hands(&db).await.unwrap(), []);
        sqlx::query("INSERT INTO note_clients VALUES ('a', 1, 'ada', '')")
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query("DELETE FROM notes WHERE id = 'a'")
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(hands(&db).await.unwrap(), []);
    }

    /// The backfill reads the log as of each `at`; the trigger reads its head.
    #[tokio::test]
    async fn access_floors_backfill_from_the_log_and_the_trigger_fills_old_inserts() {
        async fn give(db: &Db, user: &str, at: &str) {
            sqlx::query(
                "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq) \
                 VALUES ('a', ?1, 'follow', NULL, ?2, (SELECT count(*) FROM note_access))",
            )
            .bind(user)
            .bind(at)
            .execute(&db.writer)
            .await
            .unwrap();
        }
        async fn floors(db: &Db) -> Vec<i64> {
            sqlx::query_scalar("SELECT first_seq FROM note_access ORDER BY user_id")
                .fetch_all(&db.readers)
                .await
                .unwrap()
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 22).await.unwrap();
        sqlx::query(
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', ''), ('b', 'ada', 'B', '', '[]', 2, '', '')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        log(
            &db,
            &[
                ("a", 0, "2026-01-01T00:00:00.000Z"),
                ("a", 1, "2026-01-01T00:00:01.000Z"),
                ("a", 2, "2026-01-01T00:00:02.000Z"),
            ],
        )
        .await;
        let b: Vec<_> = (0..=5)
            .map(|seq| ("b", seq, "2025-01-01T00:00:00.000Z"))
            .collect();
        log(&db, &b).await;
        give(&db, "u0", "2025-12-31T23:59:59.000Z").await;
        give(&db, "u1", "2026-01-01T00:00:01.000Z").await;
        give(&db, "u2", "2026-01-01T00:00:01.500Z").await;
        give(&db, "u3", "2026-01-01T00:00:03.000Z").await;

        migrate(&db.writer).await.unwrap();
        assert_eq!(floors(&db).await, [0, 1, 1, 2]);
        give(&db, "u4", "2026-01-01T00:00:00.500Z").await;
        assert_eq!(floors(&db).await, [0, 1, 1, 2, 2]);
    }

    #[tokio::test]
    async fn private_notes_fill_link_owners_and_keep_access_floors() {
        async fn owners(db: &Db) -> Vec<(String, String, Option<String>)> {
            sqlx::query_as("SELECT anchor, src_owner, dst_owner FROM links ORDER BY anchor")
                .fetch_all(&db.readers)
                .await
                .unwrap()
        }
        async fn floors(db: &Db) -> Vec<i64> {
            sqlx::query_scalar("SELECT first_seq FROM note_access ORDER BY user_id")
                .fetch_all(&db.readers)
                .await
                .unwrap()
        }
        async fn run(db: &Db, sql: &str) {
            sqlx::query(sql).execute(&db.writer).await.unwrap();
        }
        fn row(anchor: &str, src: &str, dst: Option<&str>) -> (String, String, Option<String>) {
            (anchor.to_owned(), src.to_owned(), dst.map(str::to_owned))
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        MIGRATOR.undo(&db.writer, 23).await.unwrap();
        run(
            &db,
            "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at, titled) \
             VALUES ('a', 'ada', 'A', '', '[]', 1, '', '', 1), ('b', 'bob', 'B', '', '[]', 2, '', '', 1)",
        )
        .await;
        let ts = "2026-01-01T00:00:00.000Z";
        log(&db, &[("a", 0, ts), ("a", 1, ts)]).await;
        run(
            &db,
            "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq) \
             VALUES ('a', 'bob', 'follow', 'b', '', 3)",
        )
        .await;
        run(
            &db,
            "INSERT INTO links (src_id, anchor, dst_id, writer) \
             VALUES ('a', 'B', 'b', 'ada'), ('a', 'Ghost', NULL, 'ada')",
        )
        .await;

        migrate(&db.writer).await.unwrap();
        let filled = [row("B", "ada", Some("bob")), row("Ghost", "ada", None)];
        assert_eq!(owners(&db).await, filled);
        assert_eq!(floors(&db).await, [1]);
        let schema: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE tbl_name = 'note_access' \
             AND type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .fetch_all(&db.readers)
        .await
        .unwrap();
        assert_eq!(
            schema,
            [
                "note_access_first_seq",
                "note_access_from",
                "note_access_user"
            ]
        );
        log(&db, &[("a", 2, ts)]).await;
        run(
            &db,
            "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq) \
             VALUES ('a', 'cara', 'link', NULL, '', 4)",
        )
        .await;
        assert_eq!(floors(&db).await, [1, 2]);

        MIGRATOR.undo(&db.writer, 23).await.unwrap();
        assert_eq!(floors(&db).await, [1, 2]);
        migrate(&db.writer).await.unwrap();
        assert_eq!(owners(&db).await, filled);

        // A release without this migration would resolve a link to a private note by its title.
        run(&db, "UPDATE notes SET private = 1 WHERE id = 'b'").await;
        assert!(MIGRATOR.undo(&db.writer, 23).await.is_err());
        run(&db, "UPDATE notes SET private = 0 WHERE id = 'b'").await;
        run(
            &db,
            "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq, shared) \
             VALUES ('b', 'ada', 'share', NULL, '', 5, 1)",
        )
        .await;
        assert!(MIGRATOR.undo(&db.writer, 23).await.is_err());

        run(
            &db,
            "UPDATE links SET src_owner = '', dst_owner = NULL WHERE anchor = 'B'",
        )
        .await;
        run(
            &db,
            "INSERT INTO links (src_id, anchor, dst_id, writer, src_owner, dst_owner) \
             VALUES ('b', 'A', 'a', 'bob', 'bob', 'zed')",
        )
        .await;
        let repaired = crate::docs::repair_link_owners(&db).await.unwrap();
        assert_eq!(repaired, 2);
        let mut fixed = vec![row("A", "bob", Some("ada"))];
        fixed.extend(filled);
        assert_eq!(owners(&db).await, fixed);
        assert_eq!(crate::docs::repair_link_owners(&db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn keys_revert_only_while_no_person_has_a_list() {
        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        sqlx::query("INSERT INTO key_people (user_id, log) VALUES ('ada', 1)")
            .execute(&db.writer)
            .await
            .unwrap();
        MIGRATOR.undo(&db.writer, 24).await.unwrap();
        migrate(&db.writer).await.unwrap();

        sqlx::query(
            "INSERT INTO key_versions (user_id, version, bytes, sha256, sig) \
             VALUES ('ada', 1, x'00', x'00', x'00')",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        assert!(MIGRATOR.undo(&db.writer, 24).await.is_err());
        let versions: i64 = sqlx::query_scalar("SELECT count(*) FROM key_versions")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(versions, 1);
    }

    #[tokio::test]
    async fn the_encrypted_log_reverts_only_while_no_note_is_encrypted() {
        async fn schema(db: &Db) -> (i64, i64) {
            sqlx::query_as(
                "SELECT (SELECT count(*) FROM pragma_table_info('notes') WHERE name IN \
                     ('encrypted', 'head', 'head_seq', 'ended', 'ended_nonce', 'ended_through')), \
                        (SELECT count(*) FROM sqlite_master WHERE name = 'encrypted_log')",
            )
            .fetch_one(&db.readers)
            .await
            .unwrap()
        }

        let (db, _guard) = Db::connect_temp().await;
        migrate(&db.writer).await.unwrap();
        let note = crate::notes::create(
            &db,
            crate::notes::NewNote {
                owner: "ada".into(),
                title: "A".into(),
                body: String::new(),
                tags: Vec::new(),
            },
        )
        .await
        .unwrap();
        assert_eq!(schema(&db).await, (6, 1));
        MIGRATOR.undo(&db.writer, 25).await.unwrap();
        assert_eq!(schema(&db).await, (0, 0));
        migrate(&db.writer).await.unwrap();

        sqlx::query("UPDATE notes SET encrypted = 1 WHERE id = ?1")
            .bind(&note.id)
            .execute(&db.writer)
            .await
            .unwrap();
        assert!(MIGRATOR.undo(&db.writer, 25).await.is_err());
        assert_eq!(schema(&db).await, (6, 1));
    }

    #[tokio::test]
    async fn fts5_is_available() {
        let (db, _guard) = Db::connect_temp().await;
        sqlx::query("CREATE VIRTUAL TABLE fts_smoke USING fts5(x)")
            .execute(&db.writer)
            .await
            .unwrap();
    }
}
