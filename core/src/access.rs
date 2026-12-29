//! A route or socket must call [`rights`] and then [`Rights::can`], never compare owners itself.
//! Reads that return rows must filter through [`visible`] or [`visible_rows`], the SQL form of
//! [`Action::Read`].

use crate::db::Db;
use crate::notes::{TIMESTAMP_NOW, next_seq};
use crate::seq::UpdateSeq;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    EditBody,
    EditTags,
    Retitle,
    Delete,
    SetReaders,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Owner,
    Finder,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rights {
    pub user: String,
    pub role: Role,
}

impl Rights {
    /// For a caller that has settled ownership another way.
    #[must_use]
    pub fn owner(user: &str) -> Self {
        Self {
            user: user.to_owned(),
            role: Role::Owner,
        }
    }

    #[must_use]
    pub fn can(&self, action: Action) -> bool {
        match self.role {
            Role::Owner => true,
            Role::Finder => matches!(action, Action::Read | Action::EditBody | Action::EditTags),
        }
    }
}

/// None when `user` may not read the note. The caller must return 404, so an id the user can't see
/// looks like one that doesn't exist.
pub async fn rights(db: &Db, user: &str, note_id: &str) -> Result<Option<Rights>, sqlx::Error> {
    let row: Option<(String, bool)> = sqlx::query_as(
        "SELECT n.owner, EXISTS (SELECT 1 FROM note_access a \
                                 WHERE a.note_id = n.id AND a.user_id = ?2) \
         FROM notes n WHERE n.id = ?1",
    )
    .bind(note_id)
    .bind(user)
    .fetch_optional(&db.readers)
    .await?;
    Ok(row.and_then(|(owner, finder)| {
        let role = if owner == user {
            Role::Owner
        } else if finder {
            Role::Finder
        } else {
            return None;
        };
        Some(Rights {
            user: user.to_owned(),
            role,
        })
    }))
}

const FIRST_SEQ: &str = "SELECT first_seq FROM note_access WHERE note_id = ?1 AND user_id = ?2";

/// The earliest log seq `user` may rebuild the note at. It's the note's highest log seq when their
/// access began, so a rebuild never shows them text deleted before they were let in. The
/// `note_access_first_seq` trigger sets it when the access row is inserted.
pub async fn first_seq(
    conn: impl sqlx::SqliteExecutor<'_>,
    user: &str,
    note_id: &str,
) -> Result<Option<UpdateSeq>, sqlx::Error> {
    sqlx::query_scalar(FIRST_SEQ)
        .bind(note_id)
        .bind(user)
        .fetch_optional(conn)
        .await
}

/// `Read` for one row, for point lookups and per-row filters only. In an ordered scan the `OR`
/// against `owner` keeps SQLite from range-scanning `notes_recency`; use [`visible_rows`] there.
#[must_use]
pub fn visible(alias: &str, viewer: u8) -> String {
    format!(
        "({alias}.owner = ?{viewer} OR EXISTS (SELECT 1 FROM note_access a \
                                               WHERE a.note_id = {alias}.id AND a.user_id = ?{viewer}))"
    )
}

#[must_use]
pub fn owner_only(alias: &str) -> String {
    format!(
        "({alias}.private = 1 AND NOT EXISTS (SELECT 1 FROM note_access a \
                                              WHERE a.note_id = {alias}.id))"
    )
}

#[must_use]
pub fn stub(alias: &str) -> String {
    format!("({alias}.titled = 1 AND {alias}.private = 0)")
}

#[must_use]
pub fn visible_public(alias: &str, viewer: u8) -> String {
    format!("({alias}.private = 0 AND {})", visible(alias, viewer))
}

/// `Read` for a recency-ordered read. `cols` must include `updated_at` and `id`, for the compound
/// `ORDER BY`, and must be unambiguous against `note_access a`. The arms never overlap because no
/// access row is for its note's owner.
#[must_use]
pub fn visible_rows(cols: &str, viewer: u8, keyset: Option<(u8, u8)>, limit: u8) -> String {
    rows(cols, viewer, "", keyset, limit)
}

#[must_use]
pub fn visible_public_rows(cols: &str, viewer: u8, keyset: (u8, u8), limit: u8) -> String {
    rows(cols, viewer, " AND n.private = 0", Some(keyset), limit)
}

fn rows(cols: &str, viewer: u8, and: &str, keyset: Option<(u8, u8)>, limit: u8) -> String {
    let after = keyset.map_or_else(String::new, |(updated_at, id)| {
        format!(" AND (n.updated_at, n.id) < (?{updated_at}, ?{id})")
    });
    format!(
        "SELECT {cols} FROM notes n WHERE n.owner = ?{viewer}{and}{after} \
         UNION ALL \
         SELECT {cols} FROM note_access a CROSS JOIN notes n ON n.id = a.note_id \
         WHERE a.user_id = ?{viewer}{and}{after} \
         ORDER BY updated_at DESC, id DESC LIMIT ?{limit}"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Link,
    Follow,
    Palette,
    Answer,
}

impl Via {
    fn as_str(self) -> &'static str {
        match self {
            Self::Link => "link",
            Self::Follow => "follow",
            Self::Palette => "palette",
            Self::Answer => "answer",
        }
    }
}

/// Runs inside the caller's transaction. The delta selects the note by the access row's `seq`.
pub async fn grant(
    conn: &mut sqlx::SqliteConnection,
    note: &str,
    user: &str,
    via: Via,
    from: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let refused: Option<bool> = sqlx::query_scalar(&format!(
        "SELECT {} OR n.private = 1 FROM notes n WHERE n.id = ?1",
        visible("n", 2)
    ))
    .bind(note)
    .bind(user)
    .fetch_optional(&mut *conn)
    .await?;
    if refused != Some(false) {
        return Ok(false);
    }
    let seq = next_seq(&mut *conn).await?;
    sqlx::query(&format!(
        "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq) \
         VALUES (?1, ?2, ?3, ?4, {TIMESTAMP_NOW}, ?5)"
    ))
    .bind(note)
    .bind(user)
    .bind(via.as_str())
    .bind(from)
    .bind(seq)
    .execute(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM revoked WHERE note_id = ?1 AND user_id = ?2")
        .bind(note)
        .bind(user)
        .execute(conn)
        .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::notes::{self, NewNote};
    use crate::seq::MirrorSeq;
    use sqlx::Row;

    const ADA: &str = "ada";
    const BOB: &str = "bob";
    const CARA: &str = "cara";

    async fn access_db() -> (Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        (db, guard)
    }

    async fn create(db: &Db, owner: &str, title: &str, body: &str) -> String {
        notes::create(
            db,
            NewNote {
                owner: owner.to_owned(),
                title: title.to_owned(),
                body: body.to_owned(),
                tags: Vec::new(),
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn give(db: &Db, note: &str, user: &str) -> bool {
        let mut txn = db.writer.begin().await.unwrap();
        let granted = grant(&mut txn, note, user, Via::Follow, None)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        granted
    }

    async fn log(db: &Db, note: &str, seqs: std::ops::RangeInclusive<i64>, ts: &str) {
        for seq in seqs {
            sqlx::query(
                "INSERT INTO updates (note_id, seq, update_blob, ts) VALUES (?1, ?2, x'00', ?3)",
            )
            .bind(note)
            .bind(seq)
            .bind(ts)
            .execute(&db.writer)
            .await
            .unwrap();
        }
    }

    async fn cursor(db: &Db) -> MirrorSeq {
        sqlx::query_scalar("SELECT seq FROM mirror_cursor WHERE id = 0")
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn rights_follow_ownership_and_access_rows() {
        let (db, _guard) = access_db().await;
        let plan = create(&db, ADA, "Plan", "").await;
        assert!(give(&db, &plan, BOB).await);

        let owner = rights(&db, ADA, &plan).await.unwrap().unwrap();
        assert_eq!(owner.role, Role::Owner);
        for action in [
            Action::Read,
            Action::EditBody,
            Action::EditTags,
            Action::Retitle,
            Action::Delete,
            Action::SetReaders,
        ] {
            assert!(owner.can(action), "{action:?}");
        }

        let finder = rights(&db, BOB, &plan).await.unwrap().unwrap();
        assert_eq!(finder.user, BOB);
        assert_eq!(finder.role, Role::Finder);
        assert!(finder.can(Action::Read));
        assert!(finder.can(Action::EditBody));
        assert!(finder.can(Action::EditTags));
        assert!(!finder.can(Action::Retitle));
        assert!(!finder.can(Action::Delete));
        assert!(!finder.can(Action::SetReaders));

        assert_eq!(rights(&db, CARA, &plan).await.unwrap(), None);
        assert_eq!(rights(&db, ADA, "no-such-id").await.unwrap(), None);
    }

    #[tokio::test]
    async fn grant_skips_the_owner_and_a_held_pair_without_a_seq() {
        let (db, _guard) = access_db().await;
        let plan = create(&db, ADA, "Plan", "").await;
        let before = cursor(&db).await;

        assert!(!give(&db, &plan, ADA).await);
        assert!(!give(&db, "no-such-id", BOB).await);
        assert_eq!(cursor(&db).await, before);

        assert!(give(&db, &plan, BOB).await);
        let granted = cursor(&db).await;
        assert_eq!(granted, MirrorSeq(before.0 + 1));
        assert!(!give(&db, &plan, BOB).await);
        assert_eq!(cursor(&db).await, granted);

        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM note_access")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(rows, 1);
    }

    #[tokio::test]
    async fn grant_refuses_a_private_note_without_a_seq() {
        let (db, _guard) = access_db().await;
        let plan = create(&db, ADA, "Plan", "").await;
        notes::set_readers(&db, ADA, &plan, notes::State::Private, None, None)
            .await
            .unwrap();
        let before = cursor(&db).await;
        assert!(!give(&db, &plan, BOB).await);
        assert_eq!(cursor(&db).await, before);
    }

    #[tokio::test]
    async fn a_delete_looks_up_found_from_rows_by_index() {
        let (db, _guard) = access_db().await;
        let root: i64 = sqlx::query_scalar(
            "SELECT rootpage FROM sqlite_master WHERE name = 'note_access_from'",
        )
        .fetch_one(&db.readers)
        .await
        .unwrap();
        let program = sqlx::query("EXPLAIN DELETE FROM notes WHERE id = ?1")
            .bind("x")
            .fetch_all(&db.writer)
            .await
            .unwrap();
        assert!(opened(&program).contains(&root));
    }

    fn opened(program: &[sqlx::sqlite::SqliteRow]) -> Vec<i64> {
        (program.iter())
            .filter(|op| op.get::<String, _>("opcode") == "OpenRead")
            .map(|op| op.get::<i64, _>("p2"))
            .collect()
    }

    #[tokio::test]
    async fn the_floor_is_where_the_log_stood_at_the_grant_whatever_the_clock_says() {
        let (db, _guard) = access_db().await;
        let plan = create(&db, ADA, "Plan", "").await;
        let other = create(&db, ADA, "Other", "").await;
        log(&db, &plan, 0..=1, "2999-01-01T00:00:00.000Z").await;
        log(&db, &other, 0..=5, "2999-01-01T00:00:00.000Z").await;
        assert!(give(&db, &plan, BOB).await);
        let floor = first_seq(&db.readers, BOB, &plan).await.unwrap();
        assert_eq!(floor, Some(UpdateSeq(1)));

        log(&db, &plan, 2..=2, "2000-01-01T00:00:00.000Z").await;
        let floor = first_seq(&db.readers, BOB, &plan).await.unwrap();
        assert_eq!(floor, Some(UpdateSeq(1)));
        assert_eq!(first_seq(&db.readers, CARA, &plan).await.unwrap(), None);
    }

    #[tokio::test]
    async fn the_floor_reads_no_log_rows() {
        let (db, _guard) = access_db().await;
        let roots: Vec<(String, i64)> = sqlx::query_as(
            "SELECT tbl_name, rootpage FROM sqlite_master \
             WHERE tbl_name IN ('updates', 'note_access') AND rootpage > 0",
        )
        .fetch_all(&db.readers)
        .await
        .unwrap();
        let program = sqlx::query(&format!("EXPLAIN {FIRST_SEQ}"))
            .bind("x")
            .bind("y")
            .fetch_all(&db.readers)
            .await
            .unwrap();
        let opened = opened(&program);
        let opens =
            |table: &str| (roots.iter()).any(|(name, root)| name == table && opened.contains(root));
        assert!(!opens("updates"), "{opened:?} {roots:?}");
        assert!(opens("note_access"), "{opened:?} {roots:?}");
    }

    #[tokio::test]
    async fn ordered_reads_never_or_against_owner() {
        for sql in [
            visible_rows("id, updated_at", 1, None, 2),
            visible_rows("id, updated_at", 1, Some((2, 3)), 4),
            notes::recent_sql(),
            notes::page_sql(),
            visible_public_rows("id, updated_at", 1, (2, 3), 4),
        ] {
            assert!(!sql.contains(" OR "), "{sql}");
        }
    }

    #[tokio::test]
    async fn a_finder_hears_of_a_grant_and_of_its_delete() {
        let (db, _guard) = access_db().await;
        let plan = create(&db, ADA, "Plan", "").await;
        let bobs = create(&db, BOB, "Bob's page", "").await;
        let start = notes::listing(&db, BOB, None).await.unwrap();
        assert_eq!(start.total, 1);

        assert!(give(&db, &plan, BOB).await);
        let (changed, _) = notes::delta(&db, BOB, MirrorSeq(0)).await.unwrap();
        let mut ids: Vec<&str> = changed.notes.iter().map(|n| n.id.as_str()).collect();
        ids.sort_unstable();
        let mut want = [plan.as_str(), bobs.as_str()];
        want.sort_unstable();
        assert_eq!(ids, want);
        assert_eq!(changed.total, 2);
        let listed = notes::listing(&db, BOB, None).await.unwrap();
        assert_eq!(listed.notes.len(), 2);
        assert_eq!(listed.total, 2);

        assert!(notes::delete(&db, ADA, &plan).await.unwrap());
        let (after, tombstones) = notes::delta(&db, BOB, changed.cursor).await.unwrap();
        assert!(after.notes.is_empty());
        assert_eq!(tombstones, std::slice::from_ref(&plan));
        assert_eq!(after.total, 1);
        let (_, adas) = notes::delta(&db, ADA, changed.cursor).await.unwrap();
        assert_eq!(adas, std::slice::from_ref(&plan));
        let (_, caras) = notes::delta(&db, CARA, MirrorSeq(0)).await.unwrap();
        assert!(caras.is_empty());
    }
}
