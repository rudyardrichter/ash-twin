//! The non-CRDT surface behind the REST API.
//!
//! Every statement that sets `notes.updated_at` must stamp a fresh `mirror_seq` ([`next_seq`]).
//! Every insert stamps one and leaves the id no `tombstones` row, so no delta carries the id as
//! both live and deleted. `encrypted::push` refuses a tombstoned id, and the other inserts delete
//! the tombstone. Every delete writes a tombstone with a fresh seq, inside the delete's
//! transaction. A write that skips its stamp is a change no delta carries, so the client keeps a
//! stale row forever. Call [`Db::moved`] after committing any transaction that stamped.
//!
//! Timestamps are minted by SQLite as RFC 3339 UTC with fixed millisecond precision
//! ([`TIMESTAMP_NOW`]), so `ORDER BY updated_at`, a string compare, is a correct time ordering.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use unicode_properties::{GeneralCategoryGroup, UnicodeGeneralCategory};

use crate::access::{self, Via};
use crate::db::Db;
use crate::docs::Claim;
use crate::encrypted::{self, Base64};
use crate::ids::NoteId;
use crate::seq::{MirrorSeq, UpdateSeq};

#[derive(Debug, thiserror::Error)]
pub enum NotesError {
    /// Typed titles are unique case-insensitively within a namespace (`notes_public_title`,
    /// `notes_private_title`).
    #[error("a note titled \"{title}\" already exists")]
    DuplicateTitle { title: String },
    /// A `tags` or `log` value failed to decode, which means the database has a value no code path
    /// writes.
    #[error("note {id}: malformed {column} column")]
    Corrupt { id: String, column: &'static str },
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "each is a field of the row that the API answers"
)]
pub struct Note {
    pub id: String,
    pub owner: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub updated_by: String,
    /// False for a draft: a note with no typed title, or whose typed title another note in its
    /// namespace has. Its `title` is a label that no link resolves to.
    pub titled: bool,
    /// The log seq `body` was mirrored from, so a client that edits this body offline can request
    /// the doc as of it ([`crate::docs::Docs::state_at`]). None before the note has a doc; the
    /// seed then makes this body the doc's seq 0.
    #[serde(default)]
    pub seq: Option<UpdateSeq>,
    /// Only the owner and the people the owner chose can read it, and its title is in the owner's
    /// namespace.
    #[serde(default)]
    pub private: bool,
    /// Private, and at least one person the owner chose can read it.
    #[serde(default)]
    pub shared: bool,
    /// The server stores the note as a log it can't read ([`crate::encrypted`]). Its `title`,
    /// `body` and `tags` are empty, and `seq` is the last `seq` of that log.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub encrypted: bool,
    /// The head of the newest snapshot and that snapshot's `seq`. Only an encrypted note has
    /// them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<Base64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_seq: Option<UpdateSeq>,
    /// Only the owner gets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended: Option<Ended>,
}

/// The proof that a device of the owner ended the note's encryption.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ended {
    pub through: UpdateSeq,
    pub nonce: String,
    pub proof: Base64,
}

#[derive(Debug, Clone)]
pub struct NewNote {
    pub owner: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
}

/// Applied as a doc transaction ([`crate::docs::Docs::update_note`]). `None` leaves the field
/// alone.
#[derive(Debug, Clone, Default)]
pub struct UpdateNote {
    pub title: Option<String>,
    pub body: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchHit {
    pub id: String,
    pub owner: String,
    pub title: String,
    pub tags: Vec<String>,
    pub updated_at: String,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteSummary {
    pub id: String,
    pub owner: String,
    pub title: String,
    pub tags: Vec<String>,
    pub updated_at: String,
    pub updated_by: String,
}

/// A note the viewer can't open. Don't add a field to it, and never order stubs by edit time;
/// either would reveal when the note changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stub {
    pub id: String,
    pub title: String,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Backlinks {
    pub backlinks: Vec<NoteSummary>,
    pub stubs: Vec<Stub>,
}

#[derive(sqlx::FromRow)]
struct NoteRow {
    id: String,
    owner: String,
    title: String,
    body: String,
    tags: String,
    created_at: String,
    updated_at: String,
    updated_by: String,
    titled: bool,
    indexed_seq: Option<UpdateSeq>,
    /// 0 for a public note, 1 for a private one, 2 for a private one that is shared.
    privacy: u8,
    log: Option<Vec<u8>>,
}

#[derive(Default)]
struct Log {
    encrypted: bool,
    head: Option<Base64>,
    head_seq: Option<UpdateSeq>,
    ended: Option<Ended>,
}

impl Log {
    /// None for bytes not in the form [`NOTE_COLUMNS`] packs.
    fn unpack(packed: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        struct Fields {
            encrypted: u8,
            head_seq: Option<UpdateSeq>,
            head: Option<usize>,
            through: Option<UpdateSeq>,
            nonce: Option<String>,
            proof: Option<usize>,
        }
        let mut objects = serde_json::Deserializer::from_slice(packed).into_iter::<Fields>();
        let fields = objects.next()?.ok()?;
        let bytes = packed.get(objects.byte_offset()..)?;
        let (head, proof) = bytes.split_at_checked(fields.head.unwrap_or(0))?;
        if proof.len() != fields.proof.unwrap_or(0) {
            return None;
        }
        let encrypted = fields.encrypted == 1;
        let ended = match (fields.through, fields.nonce, fields.proof) {
            (Some(through), Some(nonce), Some(_)) => Some(Ended {
                through,
                nonce,
                proof: Base64(proof.to_vec()),
            }),
            _ => None,
        };
        Some(Self {
            encrypted,
            head: (fields.head.filter(|_| encrypted)).map(|_| Base64(head.to_vec())),
            head_seq: fields.head_seq.filter(|_| encrypted),
            ended,
        })
    }
}

impl NoteRow {
    fn private(&self) -> bool {
        self.privacy != 0
    }

    /// The row as `viewer` gets it.
    fn into_note(self, viewer: &str) -> Result<Note, NotesError> {
        let tags = decode_tags(&self.id, &self.tags)?;
        let log = match self.log.as_deref().map(Log::unpack) {
            None => Log::default(),
            Some(Some(log)) => log,
            Some(None) => {
                return Err(NotesError::Corrupt {
                    id: self.id,
                    column: "log",
                });
            }
        };
        let ended = log.ended.filter(|_| self.owner == viewer);
        Ok(Note {
            id: self.id,
            owner: self.owner,
            title: self.title,
            body: self.body,
            tags,
            created_at: self.created_at,
            updated_at: self.updated_at,
            updated_by: self.updated_by,
            titled: self.titled,
            seq: self.indexed_seq,
            private: self.privacy != 0,
            shared: self.privacy == 2,
            encrypted: log.encrypted,
            head: log.head,
            head_seq: log.head_seq,
            ended,
        })
    }

    /// For a caller that acts as the note's owner.
    fn into_own_note(self) -> Result<Note, NotesError> {
        let owner = self.owner.clone();
        self.into_note(&owner)
    }
}

/// A public note has access rows from its finders and its people, so `privacy` must test
/// `private = 0` before the `EXISTS`. A private note's only access rows are the people it's shared
/// with, so the `EXISTS` doesn't test `via`.
///
/// Each column of the SELECT costs every listed row more than a microsecond, so `privacy` is
/// `private` and `shared` packed into one column, and `log` is the six columns that are empty
/// until a note is encrypted.
const NOTE_COLUMNS: &str = "id, owner, title, body, tags, created_at, updated_at, updated_by, \
                            titled, indexed_seq, \
                            CASE WHEN private = 0 THEN 0 \
                                WHEN EXISTS (SELECT 1 FROM note_access WHERE note_id = id) \
                                THEN 2 ELSE 1 END AS privacy, \
                            CASE WHEN encrypted = 0 AND ended IS NULL THEN NULL ELSE CAST( \
                                json_object('encrypted', encrypted, 'head_seq', head_seq, \
                                            'head', octet_length(head), \
                                            'through', ended_through, 'nonce', ended_nonce, \
                                            'proof', octet_length(ended)) \
                                || ifnull(head, x'') || ifnull(ended, x'') AS BLOB) END AS log";

/// The one expression any timestamp column may be minted from.
pub const TIMESTAMP_NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

pub const TIMESTAMP_LEN: usize = "2026-07-06T12:00:00.000Z".len();

/// Every row decoder must use this, so a bad value is always the same [`NotesError::Corrupt`].
fn decode_tags(id: &str, raw: &str) -> Result<Vec<String>, NotesError> {
    serde_json::from_str(raw).map_err(|_| NotesError::Corrupt {
        id: id.to_owned(),
        column: "tags",
    })
}

/// A `mirror_seq` or `id` unique violation must surface as a logged 500, not as a 409 telling the
/// user to rename a note.
fn map_title_conflict(err: sqlx::Error, title: &str) -> NotesError {
    match &err {
        sqlx::Error::Database(db_err)
            if db_err.is_unique_violation() && db_err.message().contains("notes.title") =>
        {
            NotesError::DuplicateTitle {
                title: title.to_owned(),
            }
        }
        _ => NotesError::Db(err),
    }
}

/// Call it in the transaction that writes the stamped row.
pub(crate) async fn next_seq(conn: &mut sqlx::SqliteConnection) -> sqlx::Result<MirrorSeq> {
    sqlx::query_scalar("UPDATE mirror_cursor SET seq = seq + 1 WHERE id = 0 RETURNING seq")
        .fetch_one(conn)
        .await
}

async fn clear_tombstone(conn: &mut sqlx::SqliteConnection, id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM tombstones WHERE id = ?1")
        .bind(id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// True when creating the id would clear a tombstone that devices still require.
pub(crate) async fn tombstone_refuses(db: &Db, id: &str, owner: &str) -> sqlx::Result<bool> {
    let hit: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM tombstones WHERE id = ?1 AND (owner <> ?2 OR empty = 0)")
            .bind(id)
            .bind(owner)
            .fetch_optional(&db.readers)
            .await?;
    Ok(hit.is_some())
}

pub async fn deleted_with_content(db: &Db, owner: &str, id: &str) -> sqlx::Result<bool> {
    let hit: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM tombstones WHERE id = ?1 AND owner = ?2 AND empty = 0")
            .bind(id)
            .bind(owner)
            .fetch_optional(&db.readers)
            .await?;
    Ok(hit.is_some())
}

/// For REST clients that don't have a doc.
pub async fn create(db: &Db, new: NewNote) -> Result<Note, NotesError> {
    create_as(db, new, false).await
}

/// [`create`], for a note that is private from its first commit. A note created public and then
/// made private would first resolve other users' waiting links.
pub async fn create_as(db: &Db, new: NewNote, private: bool) -> Result<Note, NotesError> {
    let id = NoteId::mint();
    let tags = serde_json::to_string(&new.tags).expect("Vec<String> serializes");
    let mut txn = db.writer.begin().await?;
    let seq = next_seq(&mut txn).await?;
    clear_tombstone(&mut txn, id.as_str()).await?;
    let row: NoteRow = sqlx::query_as(&format!(
        "INSERT INTO notes (id, owner, title, body, tags, mirror_seq, created_at, updated_at, updated_by, titled, private) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, {TIMESTAMP_NOW}, {TIMESTAMP_NOW}, ?2, 1, ?7) \
         RETURNING {NOTE_COLUMNS}"
    ))
    .bind(id.as_str())
    .bind(&new.owner)
    .bind(&new.title)
    .bind(&new.body)
    .bind(&tags)
    .bind(seq)
    .bind(private)
    .fetch_one(&mut *txn)
    .await
    .map_err(|err| map_title_conflict(err, &new.title))?;
    if private {
        crate::docs::claim_private(&mut txn, &row.id, &row.title, &row.owner).await?;
    } else {
        crate::docs::resolve_waiting(&mut txn, &row.id, &row.title).await?;
    }
    txn.commit().await?;
    db.moved();
    row.into_own_note()
}

/// The columns [`insert_minted`] takes from the doc, as arbitration left them.
pub(crate) struct Minted<'a> {
    /// The typed title, or for a draft its label.
    pub title: &'a str,
    pub typed: bool,
    pub body: &'a str,
    /// The column's JSON encoding.
    pub tags: &'a str,
    /// The note in the doc's `meta.taken`.
    pub taken_by: Option<&'a str>,
    pub private: bool,
}

/// The row and the seq-0 log entry it derives from must commit together, in the caller's
/// transaction.
///
/// The caller must pick a vacant title in this transaction, so a title violation here means a
/// broken database. An `id` violation means `encrypted::push` made the row after the caller's doc
/// opened.
pub(crate) async fn insert_minted(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    owner: &str,
    row: &Minted<'_>,
) -> sqlx::Result<()> {
    let seq = next_seq(&mut *conn).await?;
    clear_tombstone(&mut *conn, id).await?;
    sqlx::query(&format!(
        "INSERT INTO notes (id, owner, title, body, tags, indexed_seq, mirror_seq, created_at, updated_at, updated_by, titled, taken_by, private) \
         VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, {TIMESTAMP_NOW}, {TIMESTAMP_NOW}, ?2, ?7, ?8, ?9)"
    ))
    .bind(id)
    .bind(owner)
    .bind(row.title)
    .bind(row.body)
    .bind(row.tags)
    .bind(seq)
    .bind(row.typed)
    .bind(row.taken_by)
    .bind(row.private)
    .execute(&mut *conn)
    .await?;
    if row.typed && row.private {
        crate::docs::claim_private(conn, id, row.title, owner).await?;
    } else if row.typed {
        crate::docs::resolve_waiting(conn, id, row.title).await?;
    }
    Ok(())
}

/// `None` for a note `viewer` can't read, as for one that doesn't exist.
pub async fn get(db: &Db, viewer: &str, id: &str) -> Result<Option<Note>, NotesError> {
    let row: Option<NoteRow> = sqlx::query_as(&format!(
        "SELECT {NOTE_COLUMNS} FROM notes n WHERE n.id = ?1 AND {}",
        access::visible("n", 2)
    ))
    .bind(id)
    .bind(viewer)
    .fetch_optional(&db.readers)
    .await?;
    row.map(|row| row.into_note(viewer)).transpose()
}

/// [`get`] for the engine's bookkeeping. Never for a read a client requested.
pub(crate) async fn get_unscoped(db: &Db, id: &str) -> Result<Option<Note>, NotesError> {
    let row: Option<NoteRow> =
        sqlx::query_as(&format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = ?1"))
            .bind(id)
            .fetch_optional(&db.readers)
            .await?;
    row.map(NoteRow::into_own_note).transpose()
}

/// Every note `viewer` can read, most recently touched first, then by `id`. The pair is a total
/// order; clients must keep it and not re-sort by `updated_at` alone.
pub async fn list(db: &Db, viewer: &str, limit: Option<u32>) -> Result<Vec<Note>, NotesError> {
    recent_rows(&db.readers, viewer, limit).await
}

pub(crate) fn recent_sql() -> String {
    access::visible_rows(NOTE_COLUMNS, 1, None, 2)
}

/// A listing must read its rows in the same read transaction as its cursor, or the two describe
/// different snapshots.
async fn recent_rows<'e, E>(
    executor: E,
    viewer: &str,
    limit: Option<u32>,
) -> Result<Vec<Note>, NotesError>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let rows = sqlx::query_as(&recent_sql())
        .bind(viewer)
        // SQLite treats a negative LIMIT as unbounded.
        .bind(limit.map_or(-1, i64::from))
        .fetch_all(executor)
        .await?;
    decode(rows, viewer)
}

fn decode(rows: Vec<NoteRow>, viewer: &str) -> Result<Vec<Note>, NotesError> {
    rows.into_iter().map(|row| row.into_note(viewer)).collect()
}

/// `cursor` is the mirror seq the rows are complete as of, and counts every owner's writes; `total`
/// is how many notes the viewer could read at that instant. All three must come from one read
/// transaction, so the cursor covers the rows returned.
#[derive(Debug)]
pub struct Listing {
    pub notes: Vec<Note>,
    pub cursor: MirrorSeq,
    pub total: i64,
}

/// No access row is for its note's owner, so the two counts never overlap.
const TOTAL_SQL: &str = "SELECT (SELECT count(*) FROM notes WHERE owner = ?1) \
                              + (SELECT count(*) FROM note_access WHERE user_id = ?1)";

const CURSOR_SQL: &str = "SELECT seq FROM mirror_cursor WHERE id = 0";

pub async fn cursor(db: &Db) -> sqlx::Result<MirrorSeq> {
    sqlx::query_scalar(CURSOR_SQL).fetch_one(&db.readers).await
}

async fn cursor_and_total(
    conn: &mut sqlx::SqliteConnection,
    viewer: &str,
) -> Result<(MirrorSeq, i64), NotesError> {
    let cursor = sqlx::query_scalar(CURSOR_SQL).fetch_one(&mut *conn).await?;
    let total = sqlx::query_scalar(TOTAL_SQL)
        .bind(viewer)
        .fetch_one(conn)
        .await?;
    Ok((cursor, total))
}

pub async fn listing(db: &Db, viewer: &str, limit: Option<u32>) -> Result<Listing, NotesError> {
    let mut txn = db.readers.begin().await?;
    let (cursor, total) = cursor_and_total(&mut txn, viewer).await?;
    let notes = recent_rows(&mut *txn, viewer, limit).await?;
    txn.commit().await?;
    Ok(Listing {
        notes,
        cursor,
        total,
    })
}

pub(crate) fn page_sql() -> String {
    access::visible_rows(NOTE_COLUMNS, 1, Some((2, 3)), 4)
}

pub async fn page(
    db: &Db,
    viewer: &str,
    limit: u32,
    after: (&str, &str),
) -> Result<Listing, NotesError> {
    let mut txn = db.readers.begin().await?;
    let (cursor, total) = cursor_and_total(&mut txn, viewer).await?;
    let rows = sqlx::query_as(&page_sql())
        .bind(viewer)
        .bind(after.0)
        .bind(after.1)
        .bind(i64::from(limit))
        .fetch_all(&mut *txn)
        .await?;
    txn.commit().await?;
    Ok(Listing {
        notes: decode(rows, viewer)?,
        cursor,
        total,
    })
}

/// The second arm selects notes granted since the cursor, whatever their own seq.
fn delta_sql() -> String {
    format!(
        "SELECT {NOTE_COLUMNS} FROM notes n INDEXED BY notes_mirror_seq \
         WHERE n.mirror_seq > ?1 AND {} \
         UNION ALL \
         SELECT {NOTE_COLUMNS} FROM note_access a CROSS JOIN notes n ON n.id = a.note_id \
         WHERE a.user_id = ?2 AND a.seq > ?1",
        access::visible("n", 2)
    )
}

const TOMBSTONE_SQL: &str = "SELECT id FROM tombstones WHERE seq > ?1 AND owner = ?2 \
                             UNION ALL \
                             SELECT note_id FROM revoked WHERE user_id = ?2 AND seq > ?1";

/// Everything that changed after `since`: full rows, then the ids of notes deleted or made
/// unreadable. The order of the rows isn't part of the contract.
pub async fn delta(
    db: &Db,
    viewer: &str,
    since: MirrorSeq,
) -> Result<(Listing, Vec<String>), NotesError> {
    let mut txn = db.readers.begin().await?;
    let (cursor, total) = cursor_and_total(&mut txn, viewer).await?;
    let mut rows: Vec<NoteRow> = sqlx::query_as(&delta_sql())
        .bind(since)
        .bind(viewer)
        .fetch_all(&mut *txn)
        .await?;
    let tombstones = sqlx::query_scalar(TOMBSTONE_SQL)
        .bind(since)
        .bind(viewer)
        .fetch_all(&mut *txn)
        .await?;
    txn.commit().await?;
    // A note granted and also changed since the cursor comes from both arms.
    let mut seen = std::collections::HashSet::new();
    rows.retain(|row| seen.insert(row.id.clone()));
    Ok((
        Listing {
            notes: decode(rows, viewer)?,
            cursor,
            total,
        },
        tombstones,
    ))
}

/// The largest corpus the server is meant for. Clients show `hits.length` as the result count and
/// the response has no paging, so shrinking this requires a truncation signal in the response
/// first.
pub const SEARCH_LIMIT: u32 = 2000;

/// The search functions find nothing for such a query.
#[must_use]
pub fn has_unclosed_quote(query: &str) -> bool {
    fts_terms(query).is_none()
}

/// The query's terms, each flagged when it was a quoted phrase. `None` for an unclosed quote; that
/// query has no hits, not an error.
fn fts_terms(query: &str) -> Option<Vec<(String, bool)>> {
    // U+00A0 and U+2028 don't separate terms, so not `is_whitespace`.
    fn ws(c: char) -> bool {
        matches!(c, '\t' | '\n' | '\r' | ' ')
    }

    let mut terms: Vec<(String, bool)> = Vec::new();
    // A NUL truncates the expression inside FTS5's parser.
    let mut chars = query.chars().filter(|c| *c != '\0').peekable();
    loop {
        while chars.next_if(|c| ws(*c)).is_some() {}
        match chars.peek() {
            None => break,
            Some('"') => {
                chars.next();
                let mut phrase = String::new();
                loop {
                    match chars.next() {
                        None => return None,
                        Some('"') => break,
                        Some(c) => phrase.push(c),
                    }
                }
                terms.push((phrase, true));
            }
            Some(_) => {
                let mut word = String::new();
                while let Some(c) = chars.next_if(|c| !ws(*c)) {
                    word.push(c);
                }
                terms.push((word, false));
            }
        }
    }
    Some(terms)
}

/// Characters unicode61 always keeps in a token. The tokenizer's Unicode table is older than
/// `unicode-properties`', so general categories would disagree with it.
const INDEXED: &[std::ops::RangeInclusive<char>] = &[
    '0'..='9',
    'A'..='Z',
    'a'..='z',
    '\u{00C0}'..='\u{00D6}',
    '\u{00D8}'..='\u{00F6}',
    '\u{00F8}'..='\u{024F}',
    '\u{0391}'..='\u{03C9}',
    '\u{0400}'..='\u{0481}',
    '\u{048A}'..='\u{052F}',
    '\u{05D0}'..='\u{05EA}',
    '\u{0620}'..='\u{064A}',
    '\u{0904}'..='\u{0939}',
    '\u{3041}'..='\u{3096}',
    '\u{30A1}'..='\u{30FA}',
    '\u{4E00}'..='\u{9FFF}',
    '\u{AC00}'..='\u{D7A3}',
];

/// Whether unicode61 keeps any of `term`, or `None` when the answer requires the tokenizer.
fn indexable(term: &str) -> Option<bool> {
    if term.chars().any(|c| INDEXED.iter().any(|r| r.contains(&c))) {
        Some(true)
    } else if term.is_ascii() {
        Some(false)
    } else {
        None
    }
}

/// If unicode61 doesn't keep any token of an AND term, the whole query matches nothing. The
/// rollback leaves the `fts_probe` scratch table empty for the next search.
async fn retain_indexable(db: &Db, terms: &mut Vec<(String, bool)>) -> Result<(), sqlx::Error> {
    let mut kept: Vec<Option<bool>> = terms.iter().map(|(text, _)| indexable(text)).collect();
    if kept.contains(&None) {
        let mut conn = db.readers.acquire().await?;
        // The tokenizer must match `notes_fts`, which takes the default.
        sqlx::query("CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_probe USING fts5(t)")
            .execute(&mut *conn)
            .await?;
        let mut txn = sqlx::Connection::begin(&mut *conn).await?;
        let mut asked = std::collections::BTreeMap::<&str, bool>::new();
        for (rowid, ((text, _), kept)) in (1_i64..).zip(terms.iter().zip(&mut kept)) {
            if kept.is_some() {
                continue;
            }
            if let Some(&answer) = asked.get(text.as_str()) {
                *kept = Some(answer);
                continue;
            }
            sqlx::query("INSERT INTO temp.fts_probe (rowid, t) VALUES (?1, ?2)")
                .bind(rowid)
                .bind(text)
                .execute(&mut *txn)
                .await?;
            let answer = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM temp.fts_probe \
                 WHERE fts_probe MATCH ?1 AND rowid = ?2)",
            )
            .bind(quoted(text))
            .bind(rowid)
            .fetch_one(&mut *txn)
            .await?;
            asked.insert(text, answer);
            *kept = Some(answer);
        }
        txn.rollback().await?;
    }
    let mut kept = kept.into_iter();
    terms.retain(|_| kept.next() == Some(Some(true)));
    Ok(())
}

fn quoted(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}

/// The expression to match, and the last word of the last bare term, lowercased. That term
/// prefix-matches a title and whole-matches either column, so a body only matches on the whole
/// term. Every term is quoted, so `AND`, `NEAR` and `title:` are ordinary words.
fn fts_expr(terms: &[(String, bool)]) -> Option<(String, Option<String>)> {
    let typing = terms.iter().rposition(|(_, phrase)| !phrase);
    if terms.is_empty() {
        return None;
    }
    let expr = terms
        .iter()
        .enumerate()
        .map(|(i, (text, _))| {
            let quoted = quoted(text);
            if Some(i) == typing {
                format!("({quoted} OR {{title}} : {quoted}*)")
            } else {
                quoted
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    // The star applies to the term's last token, so that's the prefix a title must have.
    let prefix = typing
        .and_then(|i| terms.get(i))
        .and_then(|(text, _)| words(text).next_back().map(str::to_lowercase));
    Some((expr, prefix))
}

/// The words unicode61 takes from `s`, near enough to rank by, since its Unicode table and
/// `unicode-properties`' disagree on a few codepoints. Not `is_alphanumeric`, which counts a lone
/// Devanagari vowel sign as a word.
fn words(s: &str) -> impl DoubleEndedIterator<Item = &str> {
    s.split(|c: char| {
        !matches!(
            c.general_category_group(),
            GeneralCategoryGroup::Letter | GeneralCategoryGroup::Number
        )
    })
    .filter(|word| !word.is_empty())
}

#[derive(sqlx::FromRow)]
pub(crate) struct HitRow {
    id: String,
    owner: String,
    title: String,
    tags: String,
    updated_at: String,
    snippet: String,
}

impl TryFrom<HitRow> for SearchHit {
    type Error = NotesError;

    fn try_from(row: HitRow) -> Result<Self, NotesError> {
        Ok(Self {
            tags: decode_tags(&row.id, &row.tags)?,
            id: row.id,
            owner: row.owner,
            title: row.title,
            updated_at: row.updated_at,
            snippet: row.snippet,
        })
    }
}

/// Titles with the typed word's prefix lead, then best match first. [`fts_expr`] builds the
/// expression, so a database error here is a fault, not half-typed input.
///
/// The weights must go in the `rank` column, and nothing else may join the ORDER BY, or FTS5 sorts
/// every match instead of only keeping the best rows.
pub async fn search(db: &Db, viewer: &str, query: &str) -> Result<Vec<SearchHit>, NotesError> {
    search_in(db, access::visible, viewer, query).await
}

pub(crate) async fn search_in(
    db: &Db,
    readable: fn(&str, u8) -> String,
    viewer: &str,
    query: &str,
) -> Result<Vec<SearchHit>, NotesError> {
    let Some(mut terms) = fts_terms(query) else {
        return Ok(Vec::new());
    };
    retain_indexable(db, &mut terms).await?;
    let Some((expr, prefix)) = fts_expr(&terms) else {
        return Ok(Vec::new());
    };

    let readable = readable("n", 2);
    let rows: Vec<HitRow> = sqlx::query_as(&format!(
        "SELECT n.id, n.owner, n.title, n.tags, n.updated_at, \
                snippet(notes_fts, 1, '', '', '…', 12) AS snippet \
         FROM notes_fts \
         JOIN notes n ON n.rowid = notes_fts.rowid \
         WHERE notes_fts MATCH ?1 AND rank MATCH 'bm25(4.0, 1.0)' AND {readable} \
         ORDER BY rank \
         LIMIT {SEARCH_LIMIT}"
    ))
    .bind(expr)
    .bind(viewer)
    .fetch_all(&db.readers)
    .await?;
    let mut hits: Vec<SearchHit> = rows
        .into_iter()
        .map(SearchHit::try_from)
        .collect::<Result<_, _>>()?;
    // bm25 scores the typed word's two arms separately, so a rare body hit outranks a prefix many
    // titles share. Stable, so rank orders each group.
    if let Some(prefix) = prefix {
        hits.sort_by_cached_key(|hit| {
            !words(&hit.title).any(|w| w.to_lowercase().starts_with(&prefix))
        });
    }
    Ok(hits)
}

/// The `OR` in `access::visible` costs `notes` its indexes, so `CROSS JOIN` makes the hash's
/// doclist the outer loop.
fn shows_blob_sql() -> String {
    format!(
        "SELECT EXISTS (SELECT 1 FROM notes_fts CROSS JOIN notes n ON n.rowid = notes_fts.rowid \
                        WHERE notes_fts MATCH ?1 AND {})",
        access::visible("n", 2)
    )
}

/// unicode61 keeps a blob name's hash as one token, since `-` ends it.
pub async fn shows_blob(db: &Db, viewer: &str, hash: &str) -> Result<bool, NotesError> {
    Ok(sqlx::query_scalar(&shows_blob_sql())
        .bind(format!("{{body}} : {}", quoted(hash)))
        .bind(viewer)
        .fetch_one(&db.readers)
        .await?)
}

/// False when `owner` doesn't own a note with the id.
pub async fn delete(db: &Db, owner: &str, id: &str) -> Result<bool, NotesError> {
    Ok(delete_as(db, owner, id, None, false).await? == Deleted::Done)
}

/// [`delete`], for a note that the caller found empty. A socket of `owner` can create the id again.
pub async fn delete_empty(db: &Db, owner: &str, id: &str) -> Result<bool, NotesError> {
    Ok(delete_as(db, owner, id, None, true).await? == Deleted::Done)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deleted {
    Done,
    NoSuchNote,
    /// The note's last `seq` is this one and not the one requested. None for a note that isn't
    /// encrypted.
    NotAt(Option<UpdateSeq>),
}

/// Hard delete; the FTS mirror follows via the `notes_fts_delete` trigger. With `at`, it only
/// deletes an encrypted note whose last `seq` is `at`.
pub async fn delete_at(
    db: &Db,
    owner: &str,
    id: &str,
    at: Option<UpdateSeq>,
) -> Result<Deleted, NotesError> {
    delete_as(db, owner, id, at, false).await
}

async fn delete_as(
    db: &Db,
    owner: &str,
    id: &str,
    at: Option<UpdateSeq>,
    empty: bool,
) -> Result<Deleted, NotesError> {
    let mut txn = db.writer.begin().await?;
    let row: Option<(String, bool, bool, bool)> = sqlx::query_as(
        "SELECT title, titled, private, encrypted FROM notes WHERE id = ?1 AND owner = ?2",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(&mut *txn)
    .await?;
    let Some((title, titled, private, encrypted)) = row else {
        return Ok(Deleted::NoSuchNote);
    };
    if let Some(at) = at {
        let last = if encrypted {
            Some(encrypted::last_seq(&mut *txn, id).await?)
        } else {
            None
        };
        if last != Some(at) {
            return Ok(Deleted::NotAt(last));
        }
    }
    let seq = next_seq(&mut txn).await?;
    revoke(&mut txn, id, seq, None).await?;
    let was = titled.then_some(Claim {
        title: &title,
        private,
    });
    // Release the links that reach the note before the `DELETE`, because the foreign key's
    // `SET NULL` clears their `dst_id` but not their `dst_owner`.
    crate::docs::resolve_inbound(&mut txn, id, owner, was, None).await?;
    sqlx::query("DELETE FROM notes WHERE id = ?1")
        .bind(id)
        .execute(&mut *txn)
        .await?;
    crate::deleted_text::mark(&mut txn).await?;
    sqlx::query(
        "INSERT OR REPLACE INTO tombstones (id, owner, seq, empty) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(id)
    .bind(owner)
    .bind(seq)
    .bind(empty)
    .execute(&mut *txn)
    .await?;
    txn.commit().await?;
    db.moved();
    Ok(Deleted::Done)
}

/// Call it before the access rows are deleted.
async fn revoke(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    seq: MirrorSeq,
    users: Option<&[&str]>,
) -> sqlx::Result<()> {
    let users = users.map(|users| serde_json::to_string(users).expect("strings serialize"));
    sqlx::query(
        "INSERT OR REPLACE INTO revoked (note_id, user_id, seq) \
         SELECT note_id, user_id, ?2 FROM note_access \
         WHERE note_id = ?1 AND (?3 IS NULL OR user_id IN (SELECT value FROM json_each(?3)))",
    )
    .bind(note_id)
    .bind(seq)
    .bind(users)
    .execute(conn)
    .await?;
    Ok(())
}

/// Who can read a note. Its people are the users the owner chose; its finders are the users who
/// found it while it was public.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// Its owner, its finders and its people.
    Public,
    Private,
    /// Its owner and its people.
    Shared,
}

impl State {
    fn of(private: bool, active: bool) -> Self {
        match (private, active) {
            (false, _) => Self::Public,
            (true, true) => Self::Shared,
            (true, false) => Self::Private,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Readers {
    pub note: Note,
    pub state: State,
    pub was: State,
    /// The people the owner chose, active or paused, by user id.
    pub people: Vec<String>,
    pub revoked: bool,
}

#[derive(sqlx::FromRow)]
struct Access {
    user_id: String,
    via: String,
    shared: bool,
    paused: bool,
}

async fn access_rows(conn: &mut sqlx::SqliteConnection, id: &str) -> sqlx::Result<Vec<Access>> {
    sqlx::query_as(
        "SELECT user_id, via, shared, 0 AS paused FROM note_access WHERE note_id = ?1 \
         UNION ALL \
         SELECT user_id, via, shared, 1 FROM paused_access WHERE note_id = ?1",
    )
    .bind(id)
    .fetch_all(conn)
    .await
}

/// The note's state and its people, active or paused, by user id.
pub async fn readers(
    db: &Db,
    owner: &str,
    id: &str,
) -> Result<Option<(State, Vec<String>)>, NotesError> {
    let mut txn = db.readers.begin().await?;
    let private: Option<bool> =
        sqlx::query_scalar("SELECT private FROM notes WHERE id = ?1 AND owner = ?2")
            .bind(id)
            .bind(owner)
            .fetch_optional(&mut *txn)
            .await?;
    let Some(private) = private else {
        return Ok(None);
    };
    let rows = access_rows(&mut txn, id).await?;
    txn.commit().await?;
    let state = State::of(private, rows.iter().any(|access| !access.paused));
    let mut people: Vec<String> = (rows.into_iter())
        .filter(|access| access.shared)
        .map(|access| access.user_id)
        .collect();
    people.sort_unstable();
    Ok(Some((state, people)))
}

/// `people` is the whole list of the people the owner chooses, by user id, or None to keep the
/// list. `given` is the title in the note's doc, which the row may not have.
///
/// [`NotesError::DuplicateTitle`] when another note has the note's title in the namespace it moves
/// to, or when the state changes while `given` is the title of another of the owner's private
/// notes.
///
/// Every error must mean that nothing was written, because [`crate::docs::Docs::set_readers`]
/// treats one as nobody having lost access.
pub async fn set_readers(
    db: &Db,
    owner: &str,
    id: &str,
    state: State,
    people: Option<Vec<String>>,
    given: Option<&str>,
) -> Result<Option<Readers>, NotesError> {
    let mut txn = db.writer.begin().await?;
    let row: Option<NoteRow> = sqlx::query_as(&format!(
        "SELECT {NOTE_COLUMNS} FROM notes WHERE id = ?1 AND owner = ?2"
    ))
    .bind(id)
    .bind(owner)
    .fetch_optional(&mut *txn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let rows = access_rows(&mut txn, id).await?;
    let before = State::of(row.private(), rows.iter().any(|access| !access.paused));
    let was: BTreeSet<&str> = (rows.iter())
        .filter(|access| access.shared)
        .map(|access| access.user_id.as_str())
        .collect();
    // No access row is for its note's owner.
    let chosen: BTreeSet<&str> = match &people {
        Some(people) => (people.iter().map(String::as_str))
            .filter(|person| *person != owner)
            .collect(),
        None => was.clone(),
    };
    let state = if state == State::Shared && chosen.is_empty() {
        State::Private
    } else {
        state
    };
    let private = state != State::Public;
    if row.titled
        && holder(&mut *txn, &row.title, private.then_some(owner), Some(id))
            .await?
            .is_some()
    {
        return Err(NotesError::DuplicateTitle { title: row.title });
    }
    // If the note becomes shared or public, the doc's marker, or a title the row couldn't take,
    // would name the other note to readers. If it becomes private, the change back would be
    // refused.
    if let Some(given) = given.filter(|_| state != before)
        && holder(&mut *txn, given, Some(owner), Some(id))
            .await?
            .is_some()
    {
        return Err(NotesError::DuplicateTitle {
            title: given.to_owned(),
        });
    }
    let people: Vec<String> = chosen.iter().map(|person| (*person).to_owned()).collect();
    if state == before && chosen == was {
        return Ok(Some(Readers {
            note: row.into_note(owner)?,
            state,
            was: before,
            people,
            revoked: false,
        }));
    }
    let seq = next_seq(&mut txn).await?;
    let revoked = move_access(&mut txn, id, seq, state, &rows, &chosen).await?;
    // Who can read a note isn't an edit, so `updated_at` and `updated_by` stay.
    let note: NoteRow = sqlx::query_as(&format!(
        "UPDATE notes SET private = ?2, mirror_seq = ?3 WHERE id = ?1 RETURNING {NOTE_COLUMNS}"
    ))
    .bind(id)
    .bind(private)
    .bind(seq)
    .fetch_one(&mut *txn)
    .await?;
    // Convert before the commit, so an error means that nothing was written.
    let note = note.into_note(owner)?;
    if row.titled && row.private() != private {
        let claim = |private| {
            Some(Claim {
                title: &row.title,
                private,
            })
        };
        crate::docs::resolve_inbound(&mut txn, id, owner, claim(row.private()), claim(private))
            .await?;
    }
    resolve_outbound(&mut txn, id).await?;
    if private && !row.private() {
        last_public_title(&mut txn, id, &row.title).await?;
    }
    txn.commit().await?;
    db.moved();
    Ok(Some(Readers {
        note,
        state,
        was: before,
        people,
        revoked,
    }))
}

/// Call it when the note goes private. A rename journaled while it was public then rewrites public
/// text toward `title`, its last public title, and never toward one chosen while it's private.
async fn last_public_title(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    title: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE renames SET new_title = ?2 \
         WHERE note_id = ?1 AND private = 0 AND done_ts IS NULL",
    )
    .bind(id)
    .bind(title)
    .execute(conn)
    .await?;
    Ok(())
}

async fn resolve_outbound(conn: &mut sqlx::SqliteConnection, id: &str) -> sqlx::Result<()> {
    sqlx::query(&format!(
        "UPDATE links SET (dst_id, dst_owner) = \
             (SELECT d.id, d.owner FROM notes s CROSS JOIN notes d \
              WHERE s.id = links.src_id AND d.id = {}) \
         WHERE src_id = ?1",
        names("links.anchor", &namespace("s"))
    ))
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

#[derive(Default)]
struct Moves<'a> {
    leaving: Vec<&'a str>,
    pause: Vec<&'a str>,
    resume: Vec<&'a str>,
    /// Users whose `share` row is deleted, because they aren't chosen.
    dropped: Vec<&'a str>,
    new: Vec<&'a str>,
}

impl<'a> Moves<'a> {
    fn of(state: State, rows: &'a [Access], chosen: &BTreeSet<&'a str>) -> Self {
        let mut moves = Self::default();
        for access in rows {
            let user = access.user_id.as_str();
            let picked = chosen.contains(user);
            let active = state == State::Public || (state == State::Shared && picked);
            // A finder keeps what they found.
            let kept = picked || access.via != "share";
            let stays = kept && active;
            if !access.paused && !stays {
                moves.leaving.push(user);
            }
            if !kept {
                moves.dropped.push(user);
            } else if access.paused && active {
                moves.resume.push(user);
            } else if !access.paused && !active {
                moves.pause.push(user);
            }
        }
        moves.new = (chosen.iter().copied())
            .filter(|user| !rows.iter().any(|access| access.user_id == *user))
            .collect();
        moves
    }
}

/// Moves the note's access rows so that `note_access` contains the readers `state` allows, with
/// `chosen` as its people, and `paused_access` the other rows it keeps. A `share` row whose person
/// isn't chosen is deleted. A row that leaves `note_access` gets a `revoked` row, and one that
/// enters it takes `seq`.
async fn move_access(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    seq: MirrorSeq,
    state: State,
    rows: &[Access],
    chosen: &BTreeSet<&str>,
) -> sqlx::Result<bool> {
    const USERS: &str = "user_id IN (SELECT value FROM json_each(?2))";
    let moves = Moves::of(state, rows, chosen);
    let head: i64 =
        sqlx::query_scalar("SELECT coalesce(MAX(seq), 0) FROM updates WHERE note_id = ?1")
            .bind(id)
            .fetch_one(&mut *conn)
            .await?;
    revoke(&mut *conn, id, seq, Some(&moves.leaving)).await?;
    let chosen: Vec<&str> = chosen.iter().copied().collect();
    let gone: Vec<&str> = moves.dropped.iter().chain(&moves.pause).copied().collect();
    let back: Vec<&str> = moves.dropped.iter().chain(&moves.resume).copied().collect();
    let steps: [(String, &[&str]); 9] = [
        (
            format!("UPDATE note_access SET shared = {USERS} WHERE note_id = ?1"),
            &chosen,
        ),
        (
            format!("UPDATE paused_access SET shared = {USERS} WHERE note_id = ?1"),
            &chosen,
        ),
        (
            format!(
                "INSERT INTO paused_access \
                     (note_id, user_id, via, from_note_id, at, first_seq, shared, head) \
                 SELECT note_id, user_id, via, from_note_id, at, first_seq, shared, ?4 \
                 FROM note_access WHERE note_id = ?1 AND {USERS}"
            ),
            &moves.pause,
        ),
        (
            format!(
                "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq, shared) \
                 SELECT note_id, user_id, via, from_note_id, at, ?3, shared FROM paused_access \
                 WHERE note_id = ?1 AND {USERS}"
            ),
            &moves.resume,
        ),
        // The trigger sets the floor at the log's head. Where nothing was logged since the row
        // paused, this restores the paused row's floor.
        (
            format!(
                "UPDATE note_access SET first_seq = p.first_seq FROM paused_access p \
                 WHERE note_access.note_id = ?1 AND p.note_id = ?1 \
                 AND p.user_id = note_access.user_id AND p.head = ?4 AND p.{USERS}"
            ),
            &moves.resume,
        ),
        (
            format!("DELETE FROM note_access WHERE note_id = ?1 AND {USERS}"),
            &gone,
        ),
        (
            format!("DELETE FROM paused_access WHERE note_id = ?1 AND {USERS}"),
            &back,
        ),
        (share_rows_sql(state == State::Private), &moves.new),
        (
            "DELETE FROM revoked WHERE note_id = ?1 AND user_id IN \
             (SELECT user_id FROM note_access WHERE note_id = ?1 AND seq = ?3)"
                .to_owned(),
            &[],
        ),
    ];
    for (sql, users) in steps {
        sqlx::query(&sql)
            .bind(id)
            .bind(serde_json::to_string(users).expect("strings serialize"))
            .bind(seq)
            .bind(head)
            .execute(&mut *conn)
            .await?;
    }
    Ok(!moves.leaving.is_empty())
}

/// Every person in `?2` must be chosen and have no access row, active or paused.
fn share_rows_sql(paused: bool) -> String {
    if paused {
        format!(
            "INSERT INTO paused_access \
                 (note_id, user_id, via, from_note_id, at, first_seq, shared, head) \
             SELECT ?1, value, 'share', NULL, {TIMESTAMP_NOW}, ?4, 1, ?4 FROM json_each(?2)"
        )
    } else {
        format!(
            "INSERT INTO note_access (note_id, user_id, via, from_note_id, at, seq, shared) \
             SELECT ?1, value, 'share', NULL, {TIMESTAMP_NOW}, ?3, 1 FROM json_each(?2)"
        )
    }
}

/// `CROSS JOIN` fixes `links` as the outer loop.
fn backlinks_sql() -> String {
    format!(
        "SELECT n.id, n.owner, n.title, n.tags, n.updated_at, n.updated_by, {} AS stub, \
                {} AS visible \
         FROM links l \
         CROSS JOIN notes n ON n.id = l.src_id \
         WHERE l.dst_id = ?1 AND l.src_id <> ?1 \
         ORDER BY n.updated_at DESC, n.id DESC \
         LIMIT {SEARCH_LIMIT}",
        access::stub("n"),
        access::visible("n", 2)
    )
}

/// Notes whose bodies link to `id` via a resolved `[[Title]]` span. Those `viewer` can read come
/// most recently touched first (the same total order as [`list`]); the rest come as [`Stub`]s,
/// drafts and private notes left out.
pub async fn backlinks(db: &Db, viewer: &str, id: &str) -> Result<Backlinks, NotesError> {
    #[derive(sqlx::FromRow)]
    struct SummaryRow {
        id: String,
        owner: String,
        title: String,
        tags: String,
        updated_at: String,
        updated_by: String,
        stub: bool,
        visible: bool,
    }

    let rows: Vec<SummaryRow> = sqlx::query_as(&backlinks_sql())
        .bind(id)
        .bind(viewer)
        .fetch_all(&db.readers)
        .await?;
    let mut backlinks = Vec::new();
    let mut stubs = Vec::new();
    for row in rows {
        if row.visible {
            backlinks.push(NoteSummary {
                tags: decode_tags(&row.id, &row.tags)?,
                id: row.id,
                owner: row.owner,
                title: row.title,
                updated_at: row.updated_at,
                updated_by: row.updated_by,
            });
        } else if row.stub {
            stubs.push(Stub {
                id: row.id,
                title: row.title,
                owner: row.owner,
            });
        }
    }
    stubs.sort_unstable_by(|a, b| (&a.title, &a.id).cmp(&(&b.title, &b.id)));
    Ok(Backlinks { backlinks, stubs })
}

pub async fn exists(db: &Db, viewer: &str, id: &str) -> Result<bool, NotesError> {
    let hit: Option<i64> = sqlx::query_scalar(&format!(
        "SELECT 1 FROM notes n WHERE n.id = ?1 AND {}",
        access::visible("n", 2)
    ))
    .bind(id)
    .bind(viewer)
    .fetch_optional(&db.readers)
    .await?;
    Ok(hit.is_some())
}

/// The id `[[title]]` reaches for `owner`, as one SQL expression. With a NULL `owner`, it only
/// reaches the public note of that title. Both arguments are SQL expressions.
pub(crate) fn names(title: &str, owner: &str) -> String {
    format!(
        "coalesce((SELECT id FROM notes WHERE owner = {owner} AND title = {title} COLLATE NOCASE \
                                        AND titled = 1 AND private = 1), \
                  (SELECT id FROM notes WHERE title = {title} COLLATE NOCASE \
                                        AND titled = 1 AND private = 0))"
    )
}

/// The namespace the links of note `alias` resolve in, as the `owner` argument of [`names`].
pub(crate) fn namespace(alias: &str) -> String {
    format!(
        "CASE WHEN {} THEN {alias}.owner END",
        access::owner_only(alias)
    )
}

// Two statements, because a partial index only serves a query whose WHERE contains its condition
// literally.
const PUBLIC_HOLDER: &str = "SELECT id, owner FROM notes \
     WHERE title = ?1 COLLATE NOCASE AND titled = 1 AND private = 0 AND id IS NOT ?2";
const PRIVATE_HOLDER: &str = "SELECT id, owner FROM notes \
     WHERE owner = ?3 AND title = ?1 COLLATE NOCASE AND titled = 1 AND private = 1 \
     AND id IS NOT ?2";

/// The id and owner of the titled note other than `except` that has `title` in one namespace: the
/// public one for None, `owner`'s private one for Some.
pub(crate) async fn holder(
    conn: impl sqlx::SqliteExecutor<'_>,
    title: &str,
    owner: Option<&str>,
    except: Option<&str>,
) -> sqlx::Result<Option<(String, String)>> {
    let query = match owner {
        Some(owner) => sqlx::query_as(PRIVATE_HOLDER)
            .bind(title)
            .bind(except)
            .bind(owner),
        None => sqlx::query_as(PUBLIC_HOLDER).bind(title).bind(except),
    };
    query.fetch_optional(conn).await
}

/// A [`Stub`] that a resolved link joins to a note the viewer can read. `to` lists the readable
/// notes it links to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Neighbor {
    pub id: String,
    pub title: String,
    pub owner: String,
    pub to: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Neighbors {
    pub stubs: Vec<Neighbor>,
    /// The viewer, and the owner of every note they can read and of every stub.
    pub owners: BTreeSet<String>,
}

/// One JSON array, because a dense neighborhood has thousands of stubs and sqlx spends
/// microseconds on each row. `CROSS JOIN` keeps the viewer's notes the outer loop, so the cost
/// scales with their links and not the corpus.
fn neighbors_sql() -> String {
    format!(
        "WITH vis (id) AS (SELECT id FROM notes WHERE owner = ?1 \
                           UNION ALL SELECT note_id FROM note_access WHERE user_id = ?1), \
              edges (far, near) AS ( \
                  SELECT l.dst_id, NULL FROM vis CROSS JOIN links l ON l.src_id = vis.id \
                  WHERE l.dst_id IS NOT NULL \
                  UNION ALL \
                  SELECT l.src_id, l.dst_id FROM vis CROSS JOIN links l ON l.dst_id = vis.id), \
              ends (id, near) AS ( \
                  SELECT far, json_group_array(near) FILTER (WHERE near IS NOT NULL) \
                  FROM edges GROUP BY far) \
         SELECT json_group_array(json_object( \
                    'id', s.id, 'title', s.title, 'owner', s.owner, 'to', json(e.near))) \
         FROM ends e CROSS JOIN notes s ON s.id = e.id \
         WHERE {} AND NOT {}",
        access::stub("s"),
        access::visible("s", 1)
    )
}

const FOUND_OWNERS_SQL: &str = "SELECT DISTINCT n.owner FROM note_access a \
                                CROSS JOIN notes n ON n.id = a.note_id WHERE a.user_id = ?1";

pub async fn neighbors(db: &Db, viewer: &str) -> Result<Neighbors, NotesError> {
    let mut txn = db.readers.begin().await?;
    let stubs: String = sqlx::query_scalar(&neighbors_sql())
        .bind(viewer)
        .fetch_one(&mut *txn)
        .await?;
    let found: Vec<String> = sqlx::query_scalar(FOUND_OWNERS_SQL)
        .bind(viewer)
        .fetch_all(&mut *txn)
        .await?;
    txn.commit().await?;
    let mut stubs: Vec<Neighbor> =
        serde_json::from_str(&stubs).expect("json_group_array builds the array Neighbor reads");
    let mut owners: BTreeSet<String> = found.into_iter().collect();
    owners.insert(viewer.to_owned());
    for neighbor in &mut stubs {
        neighbor.to.sort_unstable();
        owners.insert(neighbor.owner.clone());
    }
    stubs.sort_unstable_by(|a, b| (&a.title, &a.id).cmp(&(&b.title, &b.id)));
    Ok(Neighbors { stubs, owners })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, sqlx::FromRow)]
pub struct TitleMatch {
    pub id: String,
    pub title: String,
    pub owner: String,
    pub visible: bool,
}

/// A title only matches as the anchor of a link in a note the viewer can read, so a probe can't
/// enumerate other people's titles.
fn titles_sql() -> String {
    format!(
        "SELECT DISTINCT n.id, n.title, n.owner, {} AS visible \
         FROM json_each(?1) t \
         CROSS JOIN notes n ON n.id = {} \
         WHERE EXISTS (SELECT 1 FROM links l CROSS JOIN notes s ON s.id = l.src_id \
                       WHERE l.anchor = n.title AND {}) \
         ORDER BY n.title, n.id",
        access::visible("n", 2),
        names("t.value", "?2"),
        access::visible("s", 2)
    )
}

pub async fn titles(
    db: &Db,
    viewer: &str,
    titles: &[String],
) -> Result<Vec<TitleMatch>, NotesError> {
    let titles = serde_json::to_string(titles).expect("Vec<String> serializes");
    Ok(sqlx::query_as(&titles_sql())
        .bind(titles)
        .bind(viewer)
        .fetch_all(&db.readers)
        .await?)
}

/// [`titles`] for notes the caller knows the viewer can read, by id.
pub async fn titles_by_id(db: &Db, ids: &[String]) -> Result<Vec<TitleMatch>, NotesError> {
    let ids = serde_json::to_string(ids).expect("Vec<String> serializes");
    Ok(sqlx::query_as(
        "SELECT n.id, n.title, n.owner, 1 AS visible \
         FROM json_each(?1) j CROSS JOIN notes n ON n.id = j.value \
         WHERE n.titled = 1 ORDER BY n.title, n.id",
    )
    .bind(ids)
    .fetch_all(&db.readers)
    .await?)
}

pub async fn discover_title(
    db: &Db,
    viewer: &str,
    title: &str,
    private: bool,
) -> Result<Option<Note>, NotesError> {
    let mut txn = db.writer.begin().await?;
    let space = private.then_some(viewer);
    let Some((id, _)) = holder(&mut *txn, title, space, None).await? else {
        return Ok(None);
    };
    let row: NoteRow = sqlx::query_as(&format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = ?1"))
        .bind(&id)
        .fetch_one(&mut *txn)
        .await?;
    access::grant(&mut txn, &row.id, viewer, Via::Palette, None).await?;
    txn.commit().await?;
    db.moved();
    row.into_note(viewer).map(Some)
}

fn discover_sql() -> String {
    format!(
        "SELECT {NOTE_COLUMNS}, {seen} AS readable FROM notes n \
         WHERE n.id = ?1 AND ({seen} OR {stub} AND EXISTS ( \
             SELECT 1 FROM notes f WHERE f.id = ?3 AND {from_seen} \
             AND (EXISTS (SELECT 1 FROM links WHERE src_id = ?3 AND dst_id = ?1) \
                  OR EXISTS (SELECT 1 FROM links WHERE src_id = ?1 AND dst_id = ?3))))",
        seen = access::visible("n", 2),
        stub = access::stub("n"),
        from_seen = access::visible("f", 2),
    )
}

/// `None` for a note `viewer` can neither read nor find from `from`, as for one that doesn't exist.
pub async fn discover(
    db: &Db,
    viewer: &str,
    id: &str,
    from: &str,
) -> Result<Option<Note>, NotesError> {
    #[derive(sqlx::FromRow)]
    struct Row {
        #[sqlx(flatten)]
        note: NoteRow,
        readable: bool,
    }

    let mut txn = db.writer.begin().await?;
    let row: Option<Row> = sqlx::query_as(&discover_sql())
        .bind(id)
        .bind(viewer)
        .bind(from)
        .fetch_optional(&mut *txn)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    if !row.readable {
        access::grant(&mut txn, id, viewer, Via::Follow, Some(from)).await?;
    }
    txn.commit().await?;
    db.moved();
    row.note.into_note(viewer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Meta {
    /// Edit sessions, summed over the people who edited.
    pub edits: i64,
    /// The viewer's access row; `None` for the owner.
    pub found: Option<Found>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Found {
    pub at: String,
    pub via: String,
    /// `None` when the grant doesn't name a note or the viewer can't read it.
    pub from: Option<FoundFrom>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FoundFrom {
    pub id: String,
    pub title: String,
}

const EDITS_SQL: &str = "SELECT coalesce(sum(sessions), 0) FROM edit_sessions WHERE note_id = ?1";

pub(crate) const SESSION_GAP_MS: i64 = 30 * 60 * 1000;

/// A count must not fail the edit it counts.
pub(crate) async fn count_session(conn: &mut sqlx::SqliteConnection, note_id: &str, user: &str) {
    // Whole milliseconds, since julianday's float puts an exact 30:00 just past the gap.
    let counted = sqlx::query(&format!(
        "INSERT INTO edit_sessions (note_id, user_id, sessions, last_at) \
         VALUES (?1, ?2, 1, {TIMESTAMP_NOW}) \
         ON CONFLICT (note_id, user_id) DO UPDATE SET \
             sessions = sessions + (round((julianday(excluded.last_at) - julianday(last_at)) \
                                          * 86400000) > {SESSION_GAP_MS}), \
             last_at = excluded.last_at"
    ))
    .bind(note_id)
    .bind(user)
    .execute(&mut *conn)
    .await;
    if let Err(error) = counted {
        tracing::error!(%note_id, %error, "edit session count failed");
    }
}

fn found_sql() -> String {
    format!(
        "SELECT g.at, g.via, f.id, f.title FROM note_access g \
         LEFT JOIN notes f ON f.id = g.from_note_id AND {} \
         WHERE g.note_id = ?1 AND g.user_id = ?2",
        access::visible("f", 2)
    )
}

/// The caller must check that `viewer` can read `id`.
pub async fn meta(db: &Db, viewer: &str, id: &str) -> Result<Meta, NotesError> {
    let mut txn = db.readers.begin().await?;
    let edits = sqlx::query_scalar(EDITS_SQL)
        .bind(id)
        .fetch_one(&mut *txn)
        .await?;
    let found: Option<(String, String, Option<String>, Option<String>)> =
        sqlx::query_as(&found_sql())
            .bind(id)
            .bind(viewer)
            .fetch_optional(&mut *txn)
            .await?;
    txn.commit().await?;
    Ok(Meta {
        edits,
        found: found.map(|(at, via, from, title)| Found {
            at,
            via,
            from: from.zip(title).map(|(id, title)| FoundFrom { id, title }),
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "owner";
    use crate::db;

    async fn notes_db() -> (Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        (db, guard)
    }

    fn new_note(title: &str, body: &str) -> NewNote {
        NewNote {
            owner: OWNER.to_owned(),
            title: title.to_owned(),
            body: body.to_owned(),
            tags: Vec::new(),
        }
    }

    fn beat_timestamp_resolution() {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    /// A mirror write, as `docs::write_mirror` makes it.
    async fn touch(db: &Db, id: &str) {
        let mut txn = db.writer.begin().await.unwrap();
        let seq = next_seq(&mut txn).await.unwrap();
        sqlx::query(&format!(
            "UPDATE notes SET updated_at = {TIMESTAMP_NOW}, mirror_seq = ?2 WHERE id = ?1"
        ))
        .bind(id)
        .bind(seq)
        .execute(&mut *txn)
        .await
        .unwrap();
        txn.commit().await.unwrap();
    }

    async fn cursor(db: &Db) -> MirrorSeq {
        sqlx::query_scalar("SELECT seq FROM mirror_cursor WHERE id = 0")
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn tombstone_count(db: &Db) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM tombstones")
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    fn ids(notes: &[Note]) -> Vec<&str> {
        notes.iter().map(|n| n.id.as_str()).collect()
    }

    #[tokio::test]
    async fn create_then_get_roundtrips() {
        let (db, _guard) = notes_db().await;
        let created = create(
            &db,
            NewNote {
                owner: OWNER.to_owned(),
                title: "Evergreen notes".into(),
                body: "The garden metaphor over the archive metaphor.".into(),
                tags: vec!["method".into()],
            },
        )
        .await
        .unwrap();

        assert_eq!(created.id.len(), 26);
        assert_eq!(created.id, created.id.to_ascii_lowercase());
        assert_eq!(created.tags, vec!["method"]);
        assert_eq!(created.created_at, created.updated_at);
        assert_eq!(created.created_at.len(), TIMESTAMP_LEN);
        assert!(created.created_at.ends_with('Z'));

        let fetched = get(&db, OWNER, &created.id).await.unwrap().unwrap();
        assert_eq!(fetched, created);
    }

    #[tokio::test]
    async fn get_missing_is_none() {
        let (db, _guard) = notes_db().await;
        assert_eq!(get(&db, OWNER, "no-such-id").await.unwrap(), None);
    }

    #[tokio::test]
    async fn duplicate_title_is_rejected_case_insensitively() {
        let (db, _guard) = notes_db().await;
        create(&db, new_note("Capture friction", "")).await.unwrap();
        let err = create(&db, new_note("CAPTURE FRICTION", ""))
            .await
            .unwrap_err();
        assert!(matches!(err, NotesError::DuplicateTitle { title } if title == "CAPTURE FRICTION"));
    }

    #[tokio::test]
    async fn list_orders_by_updated_at_desc() {
        let (db, _guard) = notes_db().await;
        let first = create(&db, new_note("First", "")).await.unwrap();
        beat_timestamp_resolution();
        let second = create(&db, new_note("Second", "")).await.unwrap();

        let titles: Vec<String> = list(&db, OWNER, None)
            .await
            .unwrap()
            .into_iter()
            .map(|n| n.title)
            .collect();
        assert_eq!(titles, ["Second", "First"]);

        // Touching the older note moves it to the front.
        beat_timestamp_resolution();
        touch(&db, &first.id).await;
        let ids: Vec<String> = list(&db, OWNER, None)
            .await
            .unwrap()
            .into_iter()
            .map(|n| n.id)
            .collect();
        assert_eq!(ids, [first.id, second.id]);
    }

    #[tokio::test]
    async fn list_honors_limit() {
        let (db, _guard) = notes_db().await;
        create(&db, new_note("Oldest", "")).await.unwrap();
        beat_timestamp_resolution();
        create(&db, new_note("Middle", "")).await.unwrap();
        beat_timestamp_resolution();
        create(&db, new_note("Newest", "")).await.unwrap();

        let titles: Vec<String> = list(&db, OWNER, Some(2))
            .await
            .unwrap()
            .into_iter()
            .map(|n| n.title)
            .collect();
        assert_eq!(titles, ["Newest", "Middle"]);
        assert_eq!(list(&db, OWNER, Some(0)).await.unwrap().len(), 0);
    }

    #[tokio::test]
    async fn search_results_are_bounded() {
        let (db, _guard) = notes_db().await;
        for i in 0..(SEARCH_LIMIT + 5) {
            create(&db, new_note(&format!("Note {i}"), "ubiquitous term"))
                .await
                .unwrap();
        }
        let hits = search(&db, OWNER, "ubiquitous").await.unwrap();
        assert_eq!(hits.len(), SEARCH_LIMIT as usize);
    }

    #[tokio::test]
    async fn search_matches_body_and_snippets_with_ellipsis() {
        let (db, _guard) = notes_db().await;
        let body = format!(
            "{} the failure mode of every notes app is the write-only append log {}",
            "padding words before the match ".repeat(5),
            "and padding words after the match too".repeat(5),
        );
        let created = create(&db, new_note("Evergreen notes", &body))
            .await
            .unwrap();
        create(&db, new_note("Unrelated", "nothing to see"))
            .await
            .unwrap();

        let hits = search(&db, OWNER, "append").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, created.id);
        assert_eq!(hits[0].title, "Evergreen notes");
        assert!(hits[0].snippet.contains("append log"));
        assert!(hits[0].snippet.contains('…'));
        assert!(hits[0].snippet.len() < body.len());
    }

    #[tokio::test]
    async fn search_matches_title() {
        let (db, _guard) = notes_db().await;
        let created = create(&db, new_note("Vim grammar for stacks", ""))
            .await
            .unwrap();
        let hits = search(&db, OWNER, "grammar").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, created.id);
    }

    #[tokio::test]
    async fn search_matches_a_title_prefix() {
        let (db, _guard) = notes_db().await;
        let shadow = create(&db, new_note("Shadow of the wind", ""))
            .await
            .unwrap();
        let shade = create(&db, new_note("Shade tree mechanics", ""))
            .await
            .unwrap();
        create(&db, new_note("Unrelated", "a shadowing concern"))
            .await
            .unwrap();

        let ids: Vec<String> = search(&db, OWNER, "shad")
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&shadow.id));
        assert!(ids.contains(&shade.id));
        assert_eq!(search(&db, OWNER, "adow").await.unwrap(), Vec::new());
    }

    #[tokio::test]
    async fn a_title_prefix_leads_a_body_word() {
        let (db, _guard) = notes_db().await;
        let shadow = create(&db, new_note("Shadow of the wind", ""))
            .await
            .unwrap();
        // The body has the typed word whole, and rarely, so bm25 scores it above a prefix the
        // titles share.
        let body = create(&db, new_note("Unrelated", "the word shad appears"))
            .await
            .unwrap();
        let shade = create(&db, new_note("Shade tree mechanics", ""))
            .await
            .unwrap();

        let ids: Vec<String> = search(&db, OWNER, "shad")
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(ids.len(), 3);
        assert_eq!(ids[2], body.id);
        assert!(ids[..2].contains(&shadow.id));
        assert!(ids[..2].contains(&shade.id));
    }

    #[tokio::test]
    async fn a_nul_is_not_a_database_error() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Notes", "hello world")).await.unwrap();

        let hits = search(&db, OWNER, "hello\u{0}").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
        assert_eq!(search(&db, OWNER, "\u{0}").await.unwrap(), Vec::new());
    }

    #[tokio::test]
    async fn only_the_last_word_matches_as_a_prefix() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Appendix", "logbook entries"))
            .await
            .unwrap();

        assert_eq!(search(&db, OWNER, "app logbook").await.unwrap(), Vec::new());
        let hits = search(&db, OWNER, "logbook app").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
    }

    #[tokio::test]
    async fn quoted_phrase_matches_in_order_only() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Registers", "the electric register"))
            .await
            .unwrap();

        let hits = search(&db, OWNER, "\"electric register\"").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
        assert_eq!(
            search(&db, OWNER, "\"register electric\"").await.unwrap(),
            Vec::new()
        );
    }

    #[tokio::test]
    async fn a_title_hit_outranks_a_body_hit() {
        let (db, _guard) = notes_db().await;
        let titled = create(&db, new_note("Piranesi", "a house of statues"))
            .await
            .unwrap();
        beat_timestamp_resolution();
        // Newer, so recency alone would put it first.
        let mentioned = create(&db, new_note("Reading list", "piranesi, then the rest"))
            .await
            .unwrap();

        let ids: Vec<String> = search(&db, OWNER, "piranesi")
            .await
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        assert_eq!(ids, vec![titled.id, mentioned.id]);
    }

    #[tokio::test]
    async fn fts5_operators_are_ordinary_words() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Cats and dogs", "near the door"))
            .await
            .unwrap();

        create(&db, new_note("Dogs", "at the door")).await.unwrap();

        let hits = search(&db, OWNER, "cats AND").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
        let hits = search(&db, OWNER, "NEAR door").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
    }

    #[tokio::test]
    async fn the_final_bare_word_is_the_prefix() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Piranesi", "on the reading list"))
            .await
            .unwrap();

        let hits = search(&db, OWNER, "piran \"reading list\"").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, note.id);
    }

    #[tokio::test]
    async fn a_term_the_tokenizer_drops_does_not_empty_the_query() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Notes", "hello world")).await.unwrap();

        for q in [
            "hello \u{093E}",
            "hello .",
            "hello \u{064E}",
            "hello \u{2014} \u{2014}",
        ] {
            let hits = search(&db, OWNER, q).await.unwrap();
            assert_eq!(hits.len(), 1, "{q:?}");
            assert_eq!(hits[0].id, note.id, "{q:?}");
        }
        // Letters to `unicode-properties`, separators to SQLite 3.46's table.
        let disputed =
            ('\u{19b0}'..='\u{19c0}').chain(['\u{19c8}', '\u{19c9}', '\u{1cf2}', '\u{1cf3}']);
        for c in disputed {
            let q = format!("hello {c}");
            let hits = search(&db, OWNER, &q).await.unwrap();
            assert_eq!(hits.len(), 1, "{q:?}");
            assert_eq!(hits[0].id, note.id, "{q:?}");
        }
    }

    #[tokio::test]
    async fn a_term_only_the_tokenizer_calls_a_word_still_narrows() {
        let (db, _guard) = notes_db().await;
        create(&db, new_note("Notes", "hello world")).await.unwrap();
        let marked = create(&db, new_note("Marked", "hello \u{E000}"))
            .await
            .unwrap();

        // Private use isn't a letter to `unicode-properties`, but unicode61 indexes it.
        let hits = search(&db, OWNER, "hello \u{E000}").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, marked.id);
    }

    /// [`indexable`] returns `Some(true)` for these and `Some(false)` for other ASCII, so each one
    /// alone must make a token, and no other ASCII character may.
    #[tokio::test]
    async fn indexed_ranges_are_indexed() {
        let (db, _guard) = notes_db().await;
        let mut conn = db.readers.acquire().await.unwrap();
        sqlx::query("CREATE VIRTUAL TABLE temp.one USING fts5(t)")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query("CREATE VIRTUAL TABLE temp.one_v USING fts5vocab(temp, one, instance)")
            .execute(&mut *conn)
            .await
            .unwrap();
        let insert = "INSERT INTO temp.one (rowid, t) \
                      WITH RECURSIVE c(n) AS (SELECT ?1 UNION ALL SELECT n + 1 FROM c WHERE n < ?2) \
                      SELECT n, char(n) FROM c";
        for range in INDEXED {
            sqlx::query(insert)
                .bind(u32::from(*range.start()))
                .bind(u32::from(*range.end()))
                .execute(&mut *conn)
                .await
                .unwrap();
        }
        for b in (1..=0x7F_u8).filter(|b| !b.is_ascii_alphanumeric()) {
            sqlx::query("INSERT INTO temp.one (rowid, t) VALUES (?1, char(?1))")
                .bind(b)
                .execute(&mut *conn)
                .await
                .unwrap();
        }
        let kept: BTreeSet<char> =
            sqlx::query_scalar::<_, u32>("SELECT DISTINCT doc FROM temp.one_v")
                .fetch_all(&mut *conn)
                .await
                .unwrap()
                .into_iter()
                .map(|n| char::from_u32(n).unwrap())
                .collect();
        let want: BTreeSet<char> = INDEXED.iter().cloned().flatten().collect();
        let dropped: Vec<_> = want.difference(&kept).take(20).collect();
        let stray: Vec<_> = kept.difference(&want).take(20).collect();
        assert!(
            dropped.is_empty() && stray.is_empty(),
            "dropped {dropped:?}, stray {stray:?}"
        );
    }

    #[tokio::test]
    async fn unindexable_input_returns_empty_not_error() {
        let (db, _guard) = notes_db().await;
        create(&db, new_note("Some note", "some body"))
            .await
            .unwrap();
        assert_eq!(search(&db, OWNER, "\"unclosed").await.unwrap(), Vec::new());
        assert_eq!(search(&db, OWNER, "!!!").await.unwrap(), Vec::new());
        assert_eq!(search(&db, OWNER, "\u{093E}").await.unwrap(), Vec::new());
    }

    #[tokio::test]
    async fn a_blob_shows_to_the_readers_of_a_body_that_contains_its_hash() {
        const HASH: &str = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
        let (db, _guard) = notes_db().await;
        let shown = create(
            &db,
            new_note("Pond", &format!("before\n![a pond]({HASH}-640x480.png)\n")),
        )
        .await
        .unwrap();
        create(&db, new_note(HASH, "the title is not the body"))
            .await
            .unwrap();
        let other = "f".repeat(32);
        create(
            &db,
            new_note("Elsewhere", &format!("[a link](/x/{other}-1x1.gif)")),
        )
        .await
        .unwrap();

        assert!(shows_blob(&db, OWNER, HASH).await.unwrap());
        assert!(shows_blob(&db, OWNER, &other).await.unwrap());
        assert!(!shows_blob(&db, "bob", HASH).await.unwrap());
        assert!(
            !shows_blob(&db, OWNER, HASH.get(..31).unwrap())
                .await
                .unwrap()
        );

        let mut txn = db.writer.begin().await.unwrap();
        access::grant(&mut txn, &shown.id, "bob", access::Via::Follow, None)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        assert!(shows_blob(&db, "bob", HASH).await.unwrap());

        delete(&db, OWNER, &shown.id).await.unwrap();
        assert!(!shows_blob(&db, OWNER, HASH).await.unwrap());
    }

    async fn plan(db: &Db, sql: &str) -> String {
        let rows: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {sql}"))
                .fetch_all(&db.readers)
                .await
                .unwrap();
        rows.into_iter()
            .map(|(_, _, _, detail)| detail)
            .collect::<Vec<_>>()
            .join("; ")
    }

    #[tokio::test]
    async fn the_blob_lookup_reads_the_hash_doclist() {
        let (db, _guard) = notes_db().await;
        let shown = plan(&db, &shows_blob_sql()).await;
        assert!(
            shown.matches("SCAN").count() == 2
                && shown.contains("SCAN CONSTANT ROW")
                && shown.contains("SCAN notes_fts VIRTUAL TABLE INDEX ")
                && shown.contains("SEARCH n USING INTEGER PRIMARY KEY (rowid=?)"),
            "{shown}"
        );
    }

    #[tokio::test]
    async fn delete_removes_note_and_search_entry() {
        let (db, _guard) = notes_db().await;
        let created = create(&db, new_note("Ephemeral", "delete me please"))
            .await
            .unwrap();
        let kept = create(&db, new_note("Keeper", "delete nothing here"))
            .await
            .unwrap();

        assert!(delete(&db, OWNER, &created.id).await.unwrap());
        assert_eq!(get(&db, OWNER, &created.id).await.unwrap(), None);
        let hits = search(&db, OWNER, "delete").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, kept.id);
        // The freed title is reusable.
        create(&db, new_note("Ephemeral", "")).await.unwrap();
    }

    #[tokio::test]
    async fn delete_missing_is_false() {
        let (db, _guard) = notes_db().await;
        assert!(!delete(&db, OWNER, "no-such-id").await.unwrap());
    }

    #[tokio::test]
    async fn a_holder_is_case_insensitive_exact() {
        let (db, _guard) = notes_db().await;
        let created = create(&db, new_note("Two registers, one surface", ""))
            .await
            .unwrap();

        let hit = holder(&db.readers, "two registers, one surface", None, None)
            .await
            .unwrap();
        assert_eq!(hit, Some((created.id.clone(), OWNER.to_owned())));
        let prefix = holder(&db.readers, "Two registers", None, None).await;
        assert_eq!(prefix.unwrap(), None);
        let itself = holder(
            &db.readers,
            "Two registers, one surface",
            None,
            Some(&created.id),
        );
        assert_eq!(itself.await.unwrap(), None);
    }

    #[tokio::test]
    async fn every_note_write_advances_the_cursor() {
        let (db, _guard) = notes_db().await;
        assert_eq!(cursor(&db).await, MirrorSeq(0));

        let note = create(&db, new_note("Stamped", "")).await.unwrap();
        assert_eq!(cursor(&db).await, MirrorSeq(1));
        touch(&db, &note.id).await;
        assert_eq!(cursor(&db).await, MirrorSeq(2));
        assert!(delete(&db, OWNER, &note.id).await.unwrap());
        assert_eq!(cursor(&db).await, MirrorSeq(3));
        assert_eq!(tombstone_count(&db).await, 1);

        assert!(!delete(&db, OWNER, "no-such-id").await.unwrap());
        assert_eq!(tombstone_count(&db).await, 1);
        assert_eq!(cursor(&db).await, MirrorSeq(3));
    }

    #[tokio::test]
    async fn recreating_an_id_clears_its_tombstone() {
        let (db, _guard) = notes_db().await;
        let note = create(&db, new_note("Twice lived", "")).await.unwrap();
        assert!(delete(&db, OWNER, &note.id).await.unwrap());
        assert_eq!(tombstone_count(&db).await, 1);

        let mut txn = db.writer.begin().await.unwrap();
        let row = Minted {
            title: "Twice lived",
            typed: true,
            body: "",
            tags: "[]",
            taken_by: None,
            private: false,
        };
        insert_minted(&mut txn, &note.id, OWNER, &row)
            .await
            .unwrap();
        txn.commit().await.unwrap();

        assert_eq!(tombstone_count(&db).await, 0);
        let (changed, tombstones) = delta(&db, OWNER, MirrorSeq(0)).await.unwrap();
        assert_eq!(ids(&changed.notes), [note.id.as_str()]);
        assert!(tombstones.is_empty());
    }

    #[tokio::test]
    async fn delta_carries_only_what_changed_since_the_cursor() {
        let (db, _guard) = notes_db().await;
        let a = create(&db, new_note("A", "")).await.unwrap();
        let b = create(&db, new_note("B", "")).await.unwrap();
        let c = create(&db, new_note("C", "")).await.unwrap();

        let start = listing(&db, OWNER, None).await.unwrap();
        assert_eq!(start.total, 3);
        assert_eq!(ids(&start.notes).len(), 3);

        beat_timestamp_resolution();
        touch(&db, &b.id).await;
        assert!(delete(&db, OWNER, &c.id).await.unwrap());

        let (changed, tombstones) = delta(&db, OWNER, start.cursor).await.unwrap();
        assert_eq!(ids(&changed.notes), [b.id.as_str()]);
        assert_eq!(tombstones, [c.id.as_str()]);
        assert_eq!(changed.total, 2);
        assert!(changed.cursor > start.cursor);

        let (settled, none) = delta(&db, OWNER, changed.cursor).await.unwrap();
        assert!(settled.notes.is_empty());
        assert!(none.is_empty());
        assert_eq!(settled.total, 2);

        let (all, dead) = delta(&db, OWNER, MirrorSeq(0)).await.unwrap();
        let mut got = ids(&all.notes);
        got.sort_unstable();
        let mut want = [a.id.as_str(), b.id.as_str()];
        want.sort_unstable();
        assert_eq!(got, want);
        assert_eq!(dead, [c.id]);

        let (ahead, _) = delta(&db, OWNER, MirrorSeq(settled.cursor.0 + 100))
            .await
            .unwrap();
        assert!(ahead.notes.is_empty());
        assert_eq!(ahead.cursor, settled.cursor);
    }

    #[tokio::test]
    async fn pages_partition_the_corpus_under_one_snapshot() {
        let (db, _guard) = notes_db().await;
        let mut expected = Vec::new();
        for i in 0..7 {
            expected.push(
                create(&db, new_note(&format!("Note {i}"), ""))
                    .await
                    .unwrap(),
            );
            beat_timestamp_resolution();
        }
        expected.reverse();

        // WAL lets a listing keep its read transaction open across the row fetch without blocking
        // the writer.
        let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(journal, "wal");

        let mut seen: Vec<String> = Vec::new();
        let mut after: Option<(String, String)> = None;
        loop {
            let listing = match &after {
                None => listing(&db, OWNER, Some(3)).await.unwrap(),
                Some((updated_at, id)) => page(&db, OWNER, 3, (updated_at, id)).await.unwrap(),
            };
            assert_eq!(listing.total, 7);
            if listing.notes.len() < 3 {
                seen.extend(listing.notes.into_iter().map(|n| n.id));
                break;
            }
            let last = listing.notes.last().unwrap();
            after = Some((last.updated_at.clone(), last.id.clone()));
            seen.extend(listing.notes.into_iter().map(|n| n.id));
        }
        assert_eq!(
            seen,
            expected.iter().map(|n| n.id.clone()).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn the_paging_queries_use_their_indexes() {
        // A full scan lists its index too, so the assertion is about SEARCH; a temp b-tree means
        // the index didn't serve the ordering.
        fn ranges(plan: &str, index: &str) -> bool {
            plan.contains(&format!("SEARCH {index}"))
                && !plan.contains("SCAN")
                && !plan.contains("TEMP B-TREE")
        }

        let (db, _guard) = notes_db().await;
        for i in 0..3 {
            create(&db, new_note(&format!("Note {i}"), ""))
                .await
                .unwrap();
        }

        // The access arm may sort; it only has as many rows as the viewer has found.
        for sql in [recent_sql(), page_sql()] {
            let recency = plan(&db, &sql).await;
            let (own, found) = recency.split_once("RIGHT").expect("two merged arms");
            assert!(ranges(own, "n USING INDEX notes_recency"), "{recency}");
            assert!(
                found.contains("SEARCH a USING COVERING INDEX note_access_user (user_id=?)")
                    && !found.contains("SCAN"),
                "{recency}"
            );
        }
        let feed = plan(&db, &delta_sql()).await;
        assert!(
            ranges(&feed, "n USING INDEX notes_mirror_seq")
                && feed.contains("note_access_user (user_id=? AND seq>?)"),
            "{feed}"
        );
        // These tables grow with every delete and revoke, so a scan here would cost every delta
        // poll more every month.
        let dead = plan(&db, TOMBSTONE_SQL).await;
        assert!(
            ranges(&dead, "tombstones USING INDEX tombstones_seq")
                && dead.contains("revoked_user (user_id=? AND seq>?)"),
            "{dead}"
        );
        let total = plan(&db, TOTAL_SQL).await;
        assert!(
            total.contains("notes_recency (owner=?)")
                && total.contains("note_access_user (user_id=?)")
                && !total.contains("SCAN note"),
            "{total}"
        );
        // Sorting a note's backlinks is fine; walking every note to find them isn't.
        let inbound = plan(&db, &backlinks_sql()).await;
        assert!(
            inbound.starts_with("SEARCH l USING COVERING INDEX links_dst")
                && !inbound.contains("SCAN"),
            "{inbound}"
        );
    }

    #[tokio::test]
    async fn the_discovery_queries_use_their_indexes() {
        let (db, _guard) = notes_db().await;
        // The co-routines only have the links of notes the viewer can read, so scanning them is
        // fine.
        let around = plan(&db, &neighbors_sql()).await;
        assert!(
            around.matches("SCAN").count() == 2
                && around.contains("SCAN edges;")
                && around.contains("SCAN e;")
                && around.contains("notes_recency (owner=?)")
                && around.contains("note_access_user (user_id=?)")
                && around.contains("SEARCH l USING PRIMARY KEY (src_id=?)")
                && around.contains("SEARCH l USING COVERING INDEX links_dst (dst_id=?)"),
            "{around}"
        );
        let asked = plan(&db, &titles_sql()).await;
        assert!(
            asked.matches("SCAN").count() == 1
                && asked.contains("SCAN t VIRTUAL TABLE")
                && asked.contains("USING INDEX notes_public_title (title=?)")
                && asked.contains("USING INDEX notes_private_title (owner=? AND title=?)")
                && asked.contains("links_anchor (anchor=?)"),
            "{asked}"
        );
        for (sql, index) in [
            (PUBLIC_HOLDER, "notes_public_title (title=?)"),
            (PRIVATE_HOLDER, "notes_private_title (owner=? AND title=?)"),
        ] {
            let held = plan(&db, sql).await;
            assert_eq!(held, format!("SEARCH notes USING INDEX {index}"));
        }
        let followed = plan(&db, &discover_sql()).await;
        assert!(
            !followed.contains("SCAN") && followed.contains("links_dst (dst_id=? AND src_id=?)"),
            "{followed}"
        );
        for sql in [
            FOUND_OWNERS_SQL.to_owned(),
            found_sql(),
            EDITS_SQL.to_owned(),
        ] {
            let read = plan(&db, &sql).await;
            assert!(!read.contains("SCAN"), "{read}");
        }
    }

    const ADA: &str = "ada";
    const BOB: &str = "bob";
    const CARA: &str = "cara";

    async fn note_of(db: &Db, owner: &str, title: &str) -> String {
        let new = NewNote {
            owner: owner.to_owned(),
            ..new_note(title, "")
        };
        create(db, new).await.unwrap().id
    }

    async fn set(db: &Db, id: &str, state: State, people: Option<&[&str]>) -> Readers {
        let people = people.map(|people| people.iter().map(|&p| p.to_owned()).collect());
        set_readers(db, ADA, id, state, people, None)
            .await
            .unwrap()
            .unwrap()
    }

    async fn log(db: &Db, id: &str, seqs: std::ops::RangeInclusive<i64>) {
        for seq in seqs {
            sqlx::query(&format!(
                "INSERT INTO updates (note_id, seq, update_blob, ts) \
                 VALUES (?1, ?2, x'00', {TIMESTAMP_NOW})"
            ))
            .bind(id)
            .bind(seq)
            .execute(&db.writer)
            .await
            .unwrap();
        }
    }

    async fn give(db: &Db, id: &str, user: &str, from: Option<&str>) {
        let mut txn = db.writer.begin().await.unwrap();
        assert!(
            access::grant(&mut txn, id, user, Via::Follow, from)
                .await
                .unwrap()
        );
        txn.commit().await.unwrap();
    }

    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    struct Held {
        via: String,
        from_note_id: Option<String>,
        at: String,
        first_seq: i64,
        shared: bool,
        paused: bool,
    }

    async fn held(db: &Db, id: &str, user: &str) -> Option<Held> {
        sqlx::query_as(
            "SELECT via, from_note_id, at, first_seq, shared, 0 AS paused FROM note_access \
             WHERE note_id = ?1 AND user_id = ?2 \
             UNION ALL \
             SELECT via, from_note_id, at, first_seq, shared, 1 FROM paused_access \
             WHERE note_id = ?1 AND user_id = ?2",
        )
        .bind(id)
        .bind(user)
        .fetch_optional(&db.readers)
        .await
        .unwrap()
    }

    async fn stamps(db: &Db, id: &str, user: &str) -> (Option<MirrorSeq>, Option<MirrorSeq>) {
        let seq = |sql: &'static str| {
            sqlx::query_scalar(sql)
                .bind(id)
                .bind(user)
                .fetch_optional(&db.readers)
        };
        (
            seq("SELECT seq FROM note_access WHERE note_id = ?1 AND user_id = ?2")
                .await
                .unwrap(),
            seq("SELECT seq FROM revoked WHERE note_id = ?1 AND user_id = ?2")
                .await
                .unwrap(),
        )
    }

    async fn mirror_seq(db: &Db, id: &str) -> MirrorSeq {
        sqlx::query_scalar("SELECT mirror_seq FROM notes WHERE id = ?1")
            .bind(id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_swap_back_gives_each_finder_back_what_they_had() {
        let (db, _guard) = notes_db().await;
        let pools = note_of(&db, ADA, "Tidepools").await;
        let walks = note_of(&db, BOB, "Walks").await;
        log(&db, &pools, 0..=1).await;
        give(&db, &pools, BOB, Some(&walks)).await;
        // Logged after Bob's grant, so Bob's floor stays below the head.
        log(&db, &pools, 2..=2).await;
        let found = held(&db, &pools, BOB).await.unwrap();
        assert_eq!(found.first_seq, 1);
        let start = cursor(&db).await;

        let gone = set(&db, &pools, State::Private, None).await;
        assert!(gone.revoked);
        assert_eq!(gone.state, State::Private);
        let swap = mirror_seq(&db, &pools).await;
        assert_eq!(stamps(&db, &pools, BOB).await, (None, Some(swap)));
        let paused = Held {
            paused: true,
            ..found.clone()
        };
        assert_eq!(held(&db, &pools, BOB).await.as_ref(), Some(&paused));

        let back = set(&db, &pools, State::Public, None).await;
        assert!(!back.revoked && !back.note.private);
        assert_eq!(held(&db, &pools, BOB).await.as_ref(), Some(&found));
        let paused: i64 = sqlx::query_scalar("SELECT count(*) FROM paused_access")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(paused, 0);
        let swap = mirror_seq(&db, &pools).await;
        assert_eq!(stamps(&db, &pools, BOB).await, (Some(swap), None));
        let (changed, gone) = delta(&db, BOB, start).await.unwrap();
        assert!(ids(&changed.notes).contains(&pools.as_str()) && gone.is_empty());

        set(&db, &pools, State::Private, None).await;
        log(&db, &pools, 3..=4).await;
        set(&db, &pools, State::Public, None).await;
        assert_eq!(held(&db, &pools, BOB).await.unwrap().first_seq, 4);
    }

    #[tokio::test]
    async fn sharing_keeps_the_people_chosen_in_every_state() {
        let (db, _guard) = notes_db().await;
        let journal = note_of(&db, ADA, "Journal").await;
        log(&db, &journal, 0..=1).await;
        give(&db, &journal, CARA, None).await;
        set(&db, &journal, State::Private, None).await;

        let start = cursor(&db).await;
        let shared = set(&db, &journal, State::Shared, Some(&[BOB])).await;
        assert_eq!(
            (shared.state, shared.people.as_slice()),
            (State::Shared, &[BOB.to_owned()][..])
        );
        assert_eq!(shared.was, State::Private);
        assert!(shared.note.shared);
        let chosen = |state| Some((state, vec![BOB.to_owned()]));
        let read = readers(&db, ADA, &journal).await.unwrap();
        assert_eq!(read, chosen(State::Shared));
        assert_eq!(readers(&db, BOB, &journal).await.unwrap(), None);
        let bobs = held(&db, &journal, BOB).await.unwrap();
        assert_eq!(
            (bobs.via.as_str(), bobs.shared, bobs.paused),
            ("share", true, false)
        );
        let change = mirror_seq(&db, &journal).await;
        assert_eq!(stamps(&db, &journal, BOB).await, (Some(change), None));
        let (changed, _) = delta(&db, BOB, start).await.unwrap();
        assert_eq!(ids(&changed.notes), [journal.as_str()]);
        assert!(held(&db, &journal, CARA).await.unwrap().paused);

        let private = set(&db, &journal, State::Private, None).await;
        assert!(private.note.private && !private.note.shared);
        assert!(held(&db, &journal, BOB).await.unwrap().paused);
        let read = readers(&db, ADA, &journal).await.unwrap();
        assert_eq!(read, chosen(State::Private));
        set(&db, &journal, State::Shared, None).await;
        assert_eq!(held(&db, &journal, BOB).await.as_ref(), Some(&bobs));

        let public = set(&db, &journal, State::Public, None).await;
        assert_eq!(public.people, [BOB]);
        assert!(!public.note.shared);
        let read = readers(&db, ADA, &journal).await.unwrap();
        assert_eq!(read, chosen(State::Public));
        assert!(!held(&db, &journal, BOB).await.unwrap().paused);
        assert!(!held(&db, &journal, CARA).await.unwrap().paused);
        set(&db, &journal, State::Shared, None).await;
        assert!(!held(&db, &journal, BOB).await.unwrap().paused);
        assert!(held(&db, &journal, CARA).await.unwrap().paused);

        let taken = set(&db, &journal, State::Shared, Some(&[])).await;
        assert_eq!((taken.state, taken.revoked), (State::Private, true));
        assert_eq!(held(&db, &journal, BOB).await, None);
        let change = mirror_seq(&db, &journal).await;
        assert_eq!(stamps(&db, &journal, BOB).await, (None, Some(change)));
    }

    #[tokio::test]
    async fn a_finder_chosen_and_let_go_keeps_what_they_found() {
        let (db, _guard) = notes_db().await;
        let journal = note_of(&db, ADA, "Journal").await;
        let plans = note_of(&db, CARA, "Plans").await;
        give(&db, &journal, CARA, Some(&plans)).await;
        let found = held(&db, &journal, CARA).await.unwrap();
        set(&db, &journal, State::Private, None).await;

        set(&db, &journal, State::Shared, Some(&[CARA])).await;
        let chosen = held(&db, &journal, CARA).await.unwrap();
        assert_eq!(
            (chosen.via.as_str(), chosen.shared, chosen.paused),
            ("follow", true, false)
        );
        set(&db, &journal, State::Shared, Some(&[BOB, CARA])).await;
        set(&db, &journal, State::Shared, Some(&[CARA])).await;
        assert_eq!(held(&db, &journal, BOB).await, None);
        assert!(!held(&db, &journal, CARA).await.unwrap().paused);

        set(&db, &journal, State::Shared, Some(&[BOB])).await;
        let left = held(&db, &journal, CARA).await.unwrap();
        assert_eq!((left.shared, left.paused), (false, true));
        set(&db, &journal, State::Public, None).await;
        assert_eq!(held(&db, &journal, CARA).await.as_ref(), Some(&found));
    }

    #[tokio::test]
    async fn a_doc_asking_for_another_private_title_changes_no_readers() {
        let (db, _guard) = notes_db().await;
        let journal = note_of(&db, ADA, "Journal").await;
        set(&db, &journal, State::Private, None).await;
        let pools = note_of(&db, ADA, "Tidepools").await;
        set(&db, &pools, State::Private, None).await;
        let before = cursor(&db).await;
        for (state, people) in [
            (State::Public, None),
            (State::Shared, Some(vec![BOB.to_owned()])),
        ] {
            let refused = set_readers(&db, ADA, &pools, state, people, Some("journal")).await;
            assert!(
                matches!(refused, Err(NotesError::DuplicateTitle { .. })),
                "{state:?}"
            );
        }
        let same = set(&db, &pools, State::Private, None).await;
        assert!(!same.revoked && same.note.private);
        assert_eq!(cursor(&db).await, before);
        assert_eq!(
            set_readers(&db, BOB, &pools, State::Public, None, None)
                .await
                .unwrap(),
            None
        );
        let freed = set_readers(&db, ADA, &pools, State::Public, None, Some("Tidepools")).await;
        assert!(!freed.unwrap().unwrap().note.private);
    }

    const KEY_ID: [u8; 8] = [0x11; 8];

    fn value(fill: u8) -> Vec<u8> {
        let mut value = vec![0x01];
        value.extend(KEY_ID);
        value.resize(48, fill);
        value
    }

    async fn logged(db: &Db, id: &str, fill: u8) {
        use crate::encrypted::{Entry, Push, push};
        sqlx::query("INSERT OR IGNORE INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
            .bind(ADA)
            .bind(crate::keys::encode::hex(&KEY_ID))
            .execute(&db.writer)
            .await
            .unwrap();
        let first = Push {
            entry: Entry::Snapshot {
                through: UpdateSeq::NONE,
                head: value(fill),
                blob: value(fill),
            },
            create: true,
        };
        push(db, ADA, id, &first).await.unwrap();
    }

    #[tokio::test]
    async fn an_encrypted_row_has_its_head_and_no_other_row_has_one() {
        use base64::Engine as _;
        const ID: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
        let (db, _guard) = notes_db().await;
        let plain = note_of(&db, ADA, "Plain").await;
        logged(&db, ID, 7).await;

        let rows = [
            listing(&db, ADA, None).await.unwrap().notes,
            page(&db, ADA, 10, ("2999-01-01T00:00:00.000Z", ID))
                .await
                .unwrap()
                .notes,
            delta(&db, ADA, MirrorSeq(0)).await.unwrap().0.notes,
            vec![get(&db, ADA, ID).await.unwrap().unwrap()],
        ];
        let head = base64::prelude::BASE64_STANDARD.encode(value(7));
        for rows in rows {
            let row = rows.iter().find(|note| note.id == ID).unwrap();
            let json = serde_json::to_value(row).unwrap();
            assert_eq!(json["encrypted"], true);
            assert_eq!(json["head"], head.as_str());
            assert_eq!(json["head_seq"], 0);
            assert_eq!(json["seq"], 0);
            assert_eq!(json["private"], true);
            assert_eq!(json["title"], "");
            assert_eq!(json["body"], "");
            assert_eq!(json["tags"], serde_json::json!([]));
            assert!(json.get("ended").is_none(), "{json}");
        }
        let json = serde_json::to_value(get(&db, ADA, &plain).await.unwrap().unwrap()).unwrap();
        for field in ["encrypted", "head", "head_seq", "ended"] {
            assert!(json.get(field).is_none(), "{field}: {json}");
        }
    }

    #[tokio::test]
    async fn only_the_owner_gets_the_proof_that_ended_a_notes_encryption() {
        let (db, _guard) = notes_db().await;
        let id = note_of(&db, ADA, "Shared again").await;
        give(&db, &id, BOB, None).await;
        sqlx::query(
            "UPDATE notes SET ended = x'0a0b0c', ended_nonce = 'a nonce', ended_through = 4, \
                 head = x'00', head_seq = 4 \
             WHERE id = ?1",
        )
        .bind(&id)
        .execute(&db.writer)
        .await
        .unwrap();

        let ended = serde_json::json!({ "through": 4, "nonce": "a nonce", "proof": "CgsM" });
        for (viewer, expected) in [(ADA, Some(&ended)), (BOB, None)] {
            let rows = [
                listing(&db, viewer, None).await.unwrap().notes,
                delta(&db, viewer, MirrorSeq(0)).await.unwrap().0.notes,
                vec![get(&db, viewer, &id).await.unwrap().unwrap()],
            ];
            for rows in rows {
                let json = serde_json::to_value(&rows[0]).unwrap();
                assert_eq!(json.get("ended"), expected, "{viewer}: {json}");
                // The note isn't encrypted.
                assert!(json.get("head").is_none() && json.get("head_seq").is_none());
            }
        }

        sqlx::query("UPDATE notes SET encrypted = 1 WHERE id = ?1")
            .bind(&id)
            .execute(&db.writer)
            .await
            .unwrap();
        let both = serde_json::to_value(get(&db, ADA, &id).await.unwrap().unwrap()).unwrap();
        assert_eq!(both["ended"], ended);
        assert_eq!(both["head"], "AA==");
        assert_eq!(both["head_seq"], 4);
    }

    #[test]
    fn a_log_column_is_refused_unless_its_bytes_have_the_lengths_it_names() {
        let unpacked = |proof: &str, bytes: &str| {
            let fields = format!(
                r#"{{"encrypted":1,"head_seq":0,"head":2,"through":4,"nonce":"n","proof":{proof}}}"#
            );
            let log = Log::unpack(format!("{fields}{bytes}").as_bytes())?;
            Some((log.head, log.ended.map(|ended| ended.proof)))
        };
        let part = |bytes: &str| Some(Base64(bytes.as_bytes().to_vec()));

        assert_eq!(unpacked("null", "ab"), Some((part("ab"), None)));
        assert_eq!(unpacked("2", "abxy"), Some((part("ab"), part("xy"))));
        for (proof, bytes) in [("null", "a"), ("null", "abc"), ("2", "abx"), ("2", "abxyz")] {
            assert_eq!(unpacked(proof, bytes), None, "{proof} {bytes}");
        }
        assert!(Log::unpack(b"ab").is_none());
    }

    #[tokio::test]
    async fn a_delete_at_a_seq_takes_only_an_encrypted_note_at_its_last_seq() {
        const ID: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
        let (db, _guard) = notes_db().await;
        let plain = note_of(&db, ADA, "Plain").await;
        logged(&db, ID, 7).await;
        let at = |seq| Some(UpdateSeq(seq));

        let refused = delete_at(&db, ADA, &plain, at(0)).await.unwrap();
        assert_eq!(refused, Deleted::NotAt(None));
        for seq in [-1, 1] {
            let refused = delete_at(&db, ADA, ID, at(seq)).await.unwrap();
            assert_eq!(refused, Deleted::NotAt(at(0)), "{seq}");
        }
        let stranger = delete_at(&db, BOB, ID, at(0)).await.unwrap();
        assert_eq!(stranger, Deleted::NoSuchNote);
        assert_eq!(tombstone_count(&db).await, 0);

        assert_eq!(delete_at(&db, ADA, ID, at(0)).await.unwrap(), Deleted::Done);
        assert!(get(&db, ADA, ID).await.unwrap().is_none());
        let entries: i64 = sqlx::query_scalar("SELECT count(*) FROM encrypted_log")
            .fetch_one(&db.readers)
            .await
            .unwrap();
        assert_eq!(entries, 0);
        assert_eq!(tombstone_count(&db).await, 1);
        assert!(get(&db, ADA, &plain).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_listing_reads_each_head_from_its_row() {
        let (db, _guard) = notes_db().await;
        for i in 0..1000 {
            logged(&db, &format!("01k0{i:022}"), 7).await;
        }
        let listed = listing(&db, ADA, None).await.unwrap().notes;
        assert_eq!(listed.len(), 1000);
        assert!(listed.iter().all(|note| note.head.is_some()));
        for sql in [recent_sql(), page_sql(), delta_sql()] {
            let steps = plan(&db, &sql).await;
            assert!(!steps.contains("encrypted_log"), "{steps}");
        }
    }
}
