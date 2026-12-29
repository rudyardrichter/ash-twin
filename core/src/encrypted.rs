//! A snapshot's `through` must be the note's last `seq`, and the snapshot deletes every entry
//! before it. So a log is one snapshot and the updates after it.

use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqliteExecutor};

use crate::db::Db;
use crate::ids::NoteId;
use crate::keys;
use crate::notes::{self, TIMESTAMP_NOW};
use crate::seq::UpdateSeq;

pub const BLOB_MAX: usize = 8 << 20;
pub const HEAD_MAX: usize = 4 << 20;

const FORMAT_VERSION: u8 = 0x01;
const KEY_ID: std::ops::Range<usize> = 1..9;
/// The version byte, the key id, the nonce and the tag of AES-256-GCM.
const VALUE_MIN: usize = 1 + 8 + 12 + 16;

#[derive(Debug, Clone, PartialEq, Eq, sqlx::Type)]
#[sqlx(transparent)]
pub struct Base64(pub Vec<u8>);

impl Serialize for Base64 {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&BASE64_STANDARD.encode(&self.0))
    }
}

impl<'de> Deserialize<'de> for Base64 {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Text;
        impl serde::de::Visitor<'_> for Text {
            type Value = Base64;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("standard base64 with padding")
            }

            fn visit_str<E: serde::de::Error>(self, text: &str) -> Result<Base64, E> {
                BASE64_STANDARD.decode(text).map(Base64).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(Text)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// `edit` is true when the push includes the person's typing.
    Update { blob: Vec<u8>, edit: bool },
    /// `through` is the `seq` of the last entry that the state includes, and [`UpdateSeq::NONE`]
    /// for the first snapshot of a new note.
    Snapshot {
        through: UpdateSeq,
        head: Vec<u8>,
        blob: Vec<u8>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "PushBody")]
pub struct Push {
    pub entry: Entry,
    /// With no note at the id, a first snapshot makes the note.
    pub create: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PushBody {
    blob: Base64,
    edit: Option<bool>,
    through: Option<i64>,
    head: Option<Base64>,
    #[serde(default)]
    create: bool,
}

impl TryFrom<PushBody> for Push {
    type Error = &'static str;

    fn try_from(body: PushBody) -> Result<Self, Self::Error> {
        let blob = body.blob.0;
        let entry = match (body.edit, body.through, body.head) {
            (Some(edit), None, None) => Entry::Update { blob, edit },
            (None, Some(through), Some(head)) => Entry::Snapshot {
                through: UpdateSeq(through),
                head: head.0,
                blob,
            },
            _ => return Err("an update is {blob, edit} and a snapshot is {through, head, blob}"),
        };
        Ok(Self {
            entry,
            create: body.create,
        })
    }
}

/// Where a device's copy of the log ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum After {
    Start,
    /// The entry that the device applied last, with the tag it had then.
    Entry {
        seq: UpdateSeq,
        tag: [u8; 8],
    },
}

impl After {
    #[must_use]
    pub fn parse(after: Option<&str>, tag: Option<&str>) -> Option<Self> {
        let seq: i64 = after?.parse().ok()?;
        match (seq, tag) {
            (-1, None) => Some(Self::Start),
            (0.., Some(tag)) => Some(Self::Entry {
                seq: UpdateSeq(seq),
                tag: BASE64_STANDARD.decode(tag).ok()?.try_into().ok()?,
            }),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow)]
pub struct LogEntry {
    pub seq: UpdateSeq,
    pub tag: Base64,
    /// None for an update.
    pub through: Option<UpdateSeq>,
    pub blob: Base64,
}

/// The note's last `seq`, and the entries after the cursor in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Tail {
    pub seq: UpdateSeq,
    pub entries: Vec<LogEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pulled {
    /// The log isn't the one that the device applied; the server lost commits, as after a restore.
    Reset,
    Tail(Tail),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Stored {
    pub seq: UpdateSeq,
    pub tag: Base64,
}

/// Each means that nothing was written.
#[derive(Debug, thiserror::Error)]
pub enum LogError {
    /// No note has the id, or the caller doesn't own it.
    #[error("not found")]
    NoSuchNote,
    /// `create` for an id that a tombstone has.
    #[error("a note with this id was deleted")]
    Deleted,
    #[error("the note is not encrypted")]
    NotEncrypted,
    #[error("a blob is at most 8 MiB and a head at most 4 MiB")]
    TooLarge,
    #[error("an encrypted value starts with the byte 0x01 and has at least 37 bytes")]
    NotAValue,
    /// The id of the caller's newest user key, and None for a person with no key list.
    #[error("the value is not under your newest user key")]
    Key(Option<String>),
    /// The note's last `seq`.
    #[error("the snapshot does not include the whole log")]
    Seq(UpdateSeq),
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

const LAST_SEQ: &str = "SELECT max(coalesce((SELECT MAX(seq) FROM updates WHERE note_id = ?1), -1), \
                    coalesce((SELECT MAX(seq) FROM encrypted_log WHERE note_id = ?1), -1))";

/// Every check of a `seq` against an encrypted note's log reads the last `seq` from here.
pub async fn last_seq(conn: impl SqliteExecutor<'_>, note_id: &str) -> sqlx::Result<UpdateSeq> {
    sqlx::query_scalar(LAST_SEQ)
        .bind(note_id)
        .fetch_one(conn)
        .await
}

/// A write that stores a value runs this in its own write transaction, so no value under an
/// older key commits after the record of a newer one. Call [`keys::Keys::catch_up`] before that
/// transaction.
pub async fn check_key(
    conn: &mut SqliteConnection,
    user: &str,
    values: &[&[u8]],
) -> Result<(), LogError> {
    let ids: Option<Vec<String>> = values.iter().map(|value| key_id(value)).collect();
    let ids = ids.ok_or(LogError::NotAValue)?;
    let newest = keys::newest_key_id(conn, user).await?;
    if ids.iter().all(|id| Some(id) == newest.as_ref()) {
        Ok(())
    } else {
        Err(LogError::Key(newest))
    }
}

fn key_id(value: &[u8]) -> Option<String> {
    let formed = value.len() >= VALUE_MIN && value.first() == Some(&FORMAT_VERSION);
    value.get(KEY_ID).filter(|_| formed).map(keys::encode::hex)
}

/// Whether the note is encrypted, and None when no note has the id. Another person's note is
/// [`LogError::NoSuchNote`].
async fn is_encrypted(
    conn: &mut SqliteConnection,
    owner: &str,
    note_id: &str,
) -> Result<Option<bool>, LogError> {
    let row: Option<(String, bool)> =
        sqlx::query_as("SELECT owner, encrypted FROM notes WHERE id = ?1")
            .bind(note_id)
            .fetch_optional(conn)
            .await?;
    match row {
        Some((other, _)) if other != owner => Err(LogError::NoSuchNote),
        Some((_, encrypted)) => Ok(Some(encrypted)),
        None => Ok(None),
    }
}

/// When a snapshot deleted the entry at the cursor, the tail starts at that snapshot.
pub async fn pull(db: &Db, owner: &str, note_id: &str, after: After) -> Result<Pulled, LogError> {
    let mut txn = db.readers.begin().await?;
    match is_encrypted(&mut txn, owner, note_id).await? {
        None => return Err(LogError::NoSuchNote),
        Some(false) => return Err(LogError::NotEncrypted),
        Some(true) => {}
    }
    let last = last_seq(&mut *txn, note_id).await?;
    let from = match after {
        After::Start => UpdateSeq::NONE,
        After::Entry { seq, tag } => {
            let now: Option<Vec<u8>> =
                sqlx::query_scalar("SELECT tag FROM encrypted_log WHERE note_id = ?1 AND seq = ?2")
                    .bind(note_id)
                    .bind(seq)
                    .fetch_optional(&mut *txn)
                    .await?;
            if seq > last || now.is_some_and(|now| now != tag) {
                return Ok(Pulled::Reset);
            }
            seq
        }
    };
    let entries = sqlx::query_as(
        "SELECT seq, tag, through, blob FROM encrypted_log \
         WHERE note_id = ?1 AND seq > ?2 ORDER BY seq",
    )
    .bind(note_id)
    .bind(from)
    .fetch_all(&mut *txn)
    .await?;
    txn.commit().await?;
    Ok(Pulled::Tail(Tail { seq: last, entries }))
}

/// Whether the note exists. Only false for a snapshot with `create`, and the caller then
/// inserts the row.
async fn admit(
    conn: &mut SqliteConnection,
    owner: &str,
    note_id: &str,
    push: &Push,
) -> Result<bool, LogError> {
    match is_encrypted(&mut *conn, owner, note_id).await? {
        Some(true) => return Ok(true),
        Some(false) => return Err(LogError::NotEncrypted),
        None => {}
    }
    if !push.create || NoteId::parse(note_id).is_none() {
        return Err(LogError::NoSuchNote);
    }
    let tombstoned: Option<i64> = sqlx::query_scalar("SELECT 1 FROM tombstones WHERE id = ?1")
        .bind(note_id)
        .fetch_optional(conn)
        .await?;
    if tombstoned.is_some() {
        return Err(LogError::Deleted);
    }
    match push.entry {
        Entry::Snapshot { .. } => Ok(false),
        Entry::Update { .. } => Err(LogError::NoSuchNote),
    }
}

pub async fn push(db: &Db, owner: &str, note_id: &str, push: &Push) -> Result<Stored, LogError> {
    let mut txn = db.writer.begin().await?;
    let exists = admit(&mut txn, owner, note_id, push).await?;
    let (blob, snapshot, edit) = match &push.entry {
        Entry::Update { blob, edit } => (blob, None, *edit),
        Entry::Snapshot {
            through,
            head,
            blob,
        } => (blob, Some((*through, head)), false),
    };
    let head = snapshot.map(|(_, head)| head);
    if blob.len() > BLOB_MAX || head.is_some_and(|head| head.len() > HEAD_MAX) {
        return Err(LogError::TooLarge);
    }
    let values: Vec<&[u8]> = (std::iter::once(blob).chain(head))
        .map(Vec::as_slice)
        .collect();
    check_key(&mut txn, owner, &values).await?;
    let last = last_seq(&mut *txn, note_id).await?;
    if let Some((through, _)) = snapshot
        && through != last
    {
        return Err(LogError::Seq(last));
    }

    let seq = UpdateSeq(last.0 + 1);
    let mirror_seq = notes::next_seq(&mut txn).await?;
    let row = if exists {
        format!(
            "UPDATE notes SET indexed_seq = ?3, mirror_seq = ?4, \
                 head = coalesce(?5, head), \
                 head_seq = CASE WHEN ?5 IS NULL THEN head_seq ELSE ?3 END, \
                 updated_at = CASE WHEN ?6 THEN {TIMESTAMP_NOW} ELSE updated_at END, \
                 updated_by = CASE WHEN ?6 THEN ?2 ELSE updated_by END \
             WHERE id = ?1"
        )
    } else {
        format!(
            "INSERT INTO notes (id, owner, title, body, tags, titled, private, encrypted, \
                                indexed_seq, mirror_seq, head, head_seq, \
                                created_at, updated_at, updated_by) \
             VALUES (?1, ?2, '', '', '[]', 0, 1, 1, ?3, ?4, ?5, ?3, \
                     {TIMESTAMP_NOW}, {TIMESTAMP_NOW}, ?2)"
        )
    };
    sqlx::query(&row)
        .bind(note_id)
        .bind(owner)
        .bind(seq)
        .bind(mirror_seq)
        .bind(head)
        .bind(edit)
        .execute(&mut *txn)
        .await?;
    let tag: Vec<u8> = sqlx::query_scalar(&format!(
        "INSERT INTO encrypted_log (note_id, seq, through, tag, blob, ts) \
         VALUES (?1, ?2, ?3, randomblob(8), ?4, {TIMESTAMP_NOW}) RETURNING tag"
    ))
    .bind(note_id)
    .bind(seq)
    .bind(snapshot.map(|(through, _)| through))
    .bind(blob)
    .fetch_one(&mut *txn)
    .await?;
    if snapshot.is_some() {
        sqlx::query("DELETE FROM encrypted_log WHERE note_id = ?1 AND seq < ?2")
            .bind(note_id)
            .bind(seq)
            .execute(&mut *txn)
            .await?;
    }
    if edit {
        notes::count_session(&mut txn, note_id, owner).await;
    }
    txn.commit().await?;
    db.moved();
    Ok(Stored {
        seq,
        tag: Base64(tag),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::notes::NewNote;
    use crate::seq::MirrorSeq;

    const ADA: &str = "ada";
    const BOB: &str = "bob";
    const KEY: &str = "0011223344556677";
    const OTHER_KEY: &str = "8899aabbccddeeff";
    const NOTE: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
    const BOBS: &str = "01k0bbbbbbbbbbbbbbbbbbbbbb";

    async fn log_db() -> (Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        newest_key(&db, ADA, KEY).await;
        (db, guard)
    }

    /// Writes the row that [`keys::newest_key_id`] reads.
    async fn newest_key(db: &Db, user: &str, key_id: &str) {
        sqlx::query(
            "INSERT INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2) \
             ON CONFLICT (user_id) DO UPDATE SET key_id = excluded.key_id",
        )
        .bind(user)
        .bind(key_id)
        .execute(&db.writer)
        .await
        .unwrap();
    }

    fn value(key_id: &str, fill: u8, len: usize) -> Vec<u8> {
        let mut value = vec![FORMAT_VERSION];
        value.extend(keys::encode::unhex(key_id).unwrap());
        value.resize(len, fill);
        value
    }

    fn update(fill: u8, edit: bool) -> Push {
        Push {
            entry: Entry::Update {
                blob: value(KEY, fill, 40),
                edit,
            },
            create: false,
        }
    }

    fn snapshot_of(through: i64, head: Vec<u8>, blob: Vec<u8>) -> Push {
        Push {
            entry: Entry::Snapshot {
                through: UpdateSeq(through),
                head,
                blob,
            },
            create: false,
        }
    }

    fn snapshot(through: i64, fill: u8) -> Push {
        snapshot_of(through, value(KEY, fill, 48), value(KEY, fill, 64))
    }

    fn creating(push: Push) -> Push {
        Push {
            create: true,
            ..push
        }
    }

    async fn created(db: &Db) -> Stored {
        push(db, ADA, NOTE, &creating(snapshot(-1, 1)))
            .await
            .unwrap()
    }

    async fn tail(db: &Db, after: After) -> Tail {
        match pull(db, ADA, NOTE, after).await.unwrap() {
            Pulled::Tail(tail) => tail,
            Pulled::Reset => panic!("the pull answered a reset"),
        }
    }

    fn seqs(tail: &Tail) -> Vec<(i64, Option<i64>)> {
        let entry = |e: &LogEntry| (e.seq.0, e.through.map(|through| through.0));
        tail.entries.iter().map(entry).collect()
    }

    fn at(stored: &Stored) -> After {
        After::Entry {
            seq: stored.seq,
            tag: stored.tag.0.clone().try_into().unwrap(),
        }
    }

    async fn count(db: &Db, table: &str) -> i64 {
        sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn head(db: &Db) -> (Option<Vec<u8>>, Option<i64>, Option<i64>) {
        sqlx::query_as("SELECT head, head_seq, indexed_seq FROM notes WHERE id = ?1")
            .bind(NOTE)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_first_snapshot_with_create_makes_a_private_encrypted_note() {
        let (db, _guard) = log_db().await;
        let stored = created(&db).await;
        assert_eq!(stored.seq, UpdateSeq(0));
        assert_eq!(stored.tag.0.len(), 8);

        let row: (String, bool, bool, String, String, String, bool) = sqlx::query_as(
            "SELECT owner, private, encrypted, title, body, tags, titled FROM notes WHERE id = ?1",
        )
        .bind(NOTE)
        .fetch_one(&db.readers)
        .await
        .unwrap();
        let (owner, tags) = (ADA.to_owned(), "[]".to_owned());
        let expected = (owner, true, true, String::new(), String::new(), tags, false);
        assert_eq!(row, expected);
        assert_eq!(head(&db).await, (Some(value(KEY, 1, 48)), Some(0), Some(0)));
        assert_eq!(last_seq(&db.readers, NOTE).await.unwrap(), UpdateSeq(0));

        // The note exists, so `create` changes nothing.
        let again = push(&db, ADA, NOTE, &creating(snapshot(-1, 2))).await;
        assert!(
            matches!(again, Err(LogError::Seq(UpdateSeq(0)))),
            "{again:?}"
        );
        let next = push(&db, ADA, NOTE, &creating(snapshot(0, 2))).await;
        assert_eq!(next.unwrap().seq, UpdateSeq(1));
        assert_eq!(count(&db, "notes").await, 1);
    }

    #[tokio::test]
    async fn create_makes_a_note_only_from_a_first_snapshot_at_an_id_never_deleted() {
        let (db, _guard) = log_db().await;

        let err = push(&db, ADA, NOTE, &creating(update(1, true))).await;
        assert!(matches!(err, Err(LogError::NoSuchNote)), "{err:?}");
        let err = push(&db, ADA, NOTE, &creating(snapshot(3, 1))).await;
        assert!(
            matches!(err, Err(LogError::Seq(UpdateSeq::NONE))),
            "{err:?}"
        );
        let err = push(&db, ADA, NOTE, &snapshot(-1, 1)).await;
        assert!(matches!(err, Err(LogError::NoSuchNote)), "{err:?}");
        let uppercase = NOTE.to_ascii_uppercase();
        let err = push(&db, ADA, &uppercase, &creating(snapshot(-1, 1))).await;
        assert!(matches!(err, Err(LogError::NoSuchNote)), "{err:?}");
        assert_eq!(count(&db, "notes").await, 0);

        created(&db).await;
        assert!(notes::delete(&db, ADA, NOTE).await.unwrap());
        sqlx::query("INSERT INTO tombstones (id, owner, seq) VALUES (?1, ?2, 99)")
            .bind(BOBS)
            .bind(BOB)
            .execute(&db.writer)
            .await
            .unwrap();
        for id in [NOTE, BOBS] {
            for entry in [creating(snapshot(-1, 1)), creating(update(1, true))] {
                let err = push(&db, ADA, id, &entry).await;
                assert!(matches!(err, Err(LogError::Deleted)), "{id}: {err:?}");
            }
            let err = push(&db, ADA, id, &update(1, true)).await;
            assert!(matches!(err, Err(LogError::NoSuchNote)), "{id}: {err:?}");
            let pulled = pull(&db, ADA, id, After::Start).await;
            assert!(matches!(pulled, Err(LogError::NoSuchNote)), "{id}");
        }
        assert_eq!(count(&db, "notes").await, 0);
        assert_eq!(count(&db, "encrypted_log").await, 0);
        assert_eq!(count(&db, "tombstones").await, 2);
    }

    #[tokio::test]
    async fn a_snapshot_at_the_last_seq_deletes_every_earlier_entry() {
        let (db, _guard) = log_db().await;
        created(&db).await;
        for fill in 2..=4 {
            push(&db, ADA, NOTE, &update(fill, true)).await.unwrap();
        }
        let before = (tail(&db, After::Start).await, head(&db).await);
        assert_eq!(before.0.seq, UpdateSeq(3));
        assert_eq!(
            seqs(&before.0),
            [(0, Some(-1)), (1, None), (2, None), (3, None)]
        );

        let older = push(&db, ADA, NOTE, &snapshot(2, 9)).await;
        assert!(
            matches!(older, Err(LogError::Seq(UpdateSeq(3)))),
            "{older:?}"
        );
        assert_eq!((tail(&db, After::Start).await, head(&db).await), before);

        let stored = push(&db, ADA, NOTE, &snapshot(3, 9)).await.unwrap();
        assert_eq!(stored.seq, UpdateSeq(4));
        let after = tail(&db, After::Start).await;
        assert_eq!(seqs(&after), [(4, Some(3))]);
        assert_eq!(after.entries[0].blob.0, value(KEY, 9, 64));
        assert_eq!(after.entries[0].tag, stored.tag);
        assert_eq!(head(&db).await, (Some(value(KEY, 9, 48)), Some(4), Some(4)));
    }

    #[tokio::test]
    async fn a_pull_answers_the_last_seq_and_the_entries_after_its_cursor() {
        let (db, _guard) = log_db().await;
        let first = created(&db).await;
        let second = push(&db, ADA, NOTE, &update(2, true)).await.unwrap();
        let third = push(&db, ADA, NOTE, &update(3, true)).await.unwrap();
        assert_eq!((second.seq, third.seq), (UpdateSeq(1), UpdateSeq(2)));

        let rest = tail(&db, at(&first)).await;
        assert_eq!(rest.seq, UpdateSeq(2));
        assert_eq!(seqs(&rest), [(1, None), (2, None)]);
        assert_eq!(rest.entries[0].blob.0, value(KEY, 2, 40));
        assert_eq!(rest.entries[1].tag, third.tag);
        let none = tail(&db, at(&third)).await;
        assert_eq!((none.seq, none.entries.len()), (UpdateSeq(2), 0));

        let other_tag = After::Entry {
            seq: UpdateSeq(1),
            tag: [7; 8],
        };
        let pulled = pull(&db, ADA, NOTE, other_tag).await.unwrap();
        assert_eq!(pulled, Pulled::Reset);
        let past = After::Entry {
            seq: UpdateSeq(3),
            tag: [7; 8],
        };
        assert_eq!(pull(&db, ADA, NOTE, past).await.unwrap(), Pulled::Reset);

        push(&db, ADA, NOTE, &snapshot(2, 4)).await.unwrap();
        push(&db, ADA, NOTE, &update(5, true)).await.unwrap();
        let from_snapshot = tail(&db, at(&second)).await;
        assert_eq!(from_snapshot.seq, UpdateSeq(4));
        assert_eq!(seqs(&from_snapshot), [(3, Some(2)), (4, None)]);
    }

    #[tokio::test]
    async fn a_value_is_stored_only_under_the_newest_user_key() {
        let (db, _guard) = log_db().await;
        created(&db).await;
        let good = || value(KEY, 1, 40);
        let other = || value(OTHER_KEY, 1, 40);
        let mut versioned = good();
        versioned[0] = 0x02;
        let short = value(KEY, 1, 36);

        // Another format comes before another key, and both before the check of `through`.
        for (blob, head) in [(versioned, other()), (other(), short)] {
            let err = push(&db, ADA, NOTE, &snapshot_of(7, head, blob)).await;
            assert!(matches!(err, Err(LogError::NotAValue)), "{err:?}");
        }
        for (blob, head) in [(other(), good()), (good(), other())] {
            let err = push(&db, ADA, NOTE, &snapshot_of(7, head, blob)).await;
            let err = err.unwrap_err();
            assert!(
                matches!(&err, LogError::Key(Some(key)) if key == KEY),
                "{err:?}"
            );
        }
        let err = push(&db, ADA, NOTE, &snapshot_of(7, good(), good())).await;
        assert!(matches!(err, Err(LogError::Seq(UpdateSeq(0)))), "{err:?}");

        newest_key(&db, ADA, OTHER_KEY).await;
        let err = push(&db, ADA, NOTE, &update(1, true)).await.unwrap_err();
        assert!(
            matches!(&err, LogError::Key(Some(key)) if key == OTHER_KEY),
            "{err:?}"
        );

        // Bob has no key list.
        let err = push(&db, BOB, BOBS, &creating(snapshot(-1, 1))).await;
        assert!(matches!(err, Err(LogError::Key(None))), "{err:?}");

        assert_eq!(count(&db, "encrypted_log").await, 1);
        assert_eq!(count(&db, "notes").await, 1);
    }

    #[tokio::test]
    async fn a_blob_over_8_mib_and_a_head_over_4_mib_are_too_large() {
        let (db, _guard) = log_db().await;
        created(&db).await;
        let large = Push {
            entry: Entry::Update {
                blob: value(KEY, 1, BLOB_MAX + 1),
                edit: true,
            },
            create: false,
        };
        let err = push(&db, ADA, NOTE, &large).await;
        assert!(matches!(err, Err(LogError::TooLarge)), "{err:?}");
        let large = snapshot_of(0, value(KEY, 1, HEAD_MAX + 1), value(KEY, 1, 40));
        let err = push(&db, ADA, NOTE, &large).await;
        assert!(matches!(err, Err(LogError::TooLarge)), "{err:?}");
        assert_eq!(count(&db, "encrypted_log").await, 1);

        let most = snapshot_of(0, value(KEY, 1, HEAD_MAX), value(KEY, 1, BLOB_MAX));
        let stored = push(&db, ADA, NOTE, &most).await.unwrap();
        assert_eq!(stored.seq, UpdateSeq(1));
    }

    #[tokio::test]
    async fn a_note_that_is_not_encrypted_has_no_log() {
        let (db, _guard) = log_db().await;
        let plain = notes::create(
            &db,
            NewNote {
                owner: ADA.to_owned(),
                title: "Plain".to_owned(),
                body: String::new(),
                tags: Vec::new(),
            },
        )
        .await
        .unwrap();
        for entry in [update(1, true), creating(snapshot(-1, 1))] {
            let err = push(&db, ADA, &plain.id, &entry).await;
            assert!(matches!(err, Err(LogError::NotEncrypted)), "{err:?}");
        }
        let pulled = pull(&db, ADA, &plain.id, After::Start).await;
        assert!(matches!(pulled, Err(LogError::NotEncrypted)), "{pulled:?}");
        assert_eq!(count(&db, "encrypted_log").await, 0);
    }

    #[tokio::test]
    async fn another_person_gets_what_an_id_with_no_note_gets() {
        let (db, _guard) = log_db().await;
        newest_key(&db, BOB, KEY).await;
        let first = created(&db).await;
        for entry in [update(1, true), snapshot(0, 1), creating(snapshot(-1, 1))] {
            let err = push(&db, BOB, NOTE, &entry).await;
            assert!(matches!(err, Err(LogError::NoSuchNote)), "{err:?}");
        }
        for after in [After::Start, at(&first)] {
            let pulled = pull(&db, BOB, NOTE, after).await;
            assert!(matches!(pulled, Err(LogError::NoSuchNote)), "{pulled:?}");
        }
        assert_eq!(seqs(&tail(&db, After::Start).await), [(0, Some(-1))]);
    }

    async fn stamps(db: &Db) -> (String, String, i64) {
        sqlx::query_as("SELECT updated_at, updated_by, mirror_seq FROM notes WHERE id = ?1")
            .bind(NOTE)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn delta(db: &Db, since: i64) -> Vec<Option<UpdateSeq>> {
        let (listing, _) = notes::delta(db, ADA, MirrorSeq(since)).await.unwrap();
        listing.notes.iter().map(|note| note.seq).collect()
    }

    #[tokio::test]
    async fn only_a_push_with_edit_moves_updated_at_and_counts_a_session() {
        let (db, _guard) = log_db().await;
        created(&db).await;
        let made = stamps(&db).await;
        std::thread::sleep(std::time::Duration::from_millis(10));

        push(&db, ADA, NOTE, &update(2, false)).await.unwrap();
        push(&db, ADA, NOTE, &snapshot(1, 3)).await.unwrap();
        let quiet = stamps(&db).await;
        assert_eq!((&quiet.0, &quiet.1), (&made.0, &made.1));
        assert_eq!(quiet.2, made.2 + 2);
        assert_eq!(count(&db, "edit_sessions").await, 0);
        assert_eq!(delta(&db, made.2).await, [Some(UpdateSeq(2))]);

        push(&db, ADA, NOTE, &update(4, true)).await.unwrap();
        let edited = stamps(&db).await;
        assert!(edited.0 > made.0, "{edited:?}");
        assert_eq!(edited.1, ADA);
        assert_eq!(edited.2, quiet.2 + 1);
        let sessions: i64 = sqlx::query_scalar(
            "SELECT sessions FROM edit_sessions WHERE note_id = ?1 AND user_id = ?2",
        )
        .bind(NOTE)
        .bind(ADA)
        .fetch_one(&db.readers)
        .await
        .unwrap();
        assert_eq!(sessions, 1);
        assert_eq!(delta(&db, quiet.2).await, [Some(UpdateSeq(3))]);
        assert_eq!(delta(&db, edited.2).await, []);
    }
}
