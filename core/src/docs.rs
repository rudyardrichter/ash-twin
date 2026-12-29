//! The append-only `updates` log is the only authority for note content. `notes.{title,body,tags}`
//! is a mirror derived from it and only written from this module.
//!
//! Every mutation of a doc-backed note goes through [`Docs::apply_update`] or a server-applied
//! transaction, and both append to the log before anything is broadcast.
//!
//! The log `seq` is assigned inside one INSERT (`MAX(seq)+1`), which is only race-free because the
//! pool has one connection ([`crate::db::Db`]).
//!
//! A note either has log rows and is fully on the doc, or has none and is fully on the placeholder
//! columns. [`Docs::open`] refuses to make a doc for a note without a log, and only [`Docs::seed`]
//! moves a note onto the doc.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use tokio::sync::{Mutex, MutexGuard, broadcast};
use yrs::sync::{Awareness, AwarenessUpdate, Message, SyncMessage};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Any, Assoc, ClientID, GetString, IndexedSequence, Map, MapRef, Out, ReadTxn, StateVector, Text,
    TextRef, Transact, TransactionMut, Update,
};

use crate::access::{self, Action, Rights, Via};
use crate::db::Db;
use crate::diff;
use crate::hands::{self, Hand};
use crate::ingress::{self, Inserts};
use crate::links;
use crate::notes::{self, NewNote, Note, NotesError, Readers, TIMESTAMP_NOW, UpdateNote};
use crate::seq::{MirrorSeq, UpdateSeq};
use crate::tags;

/// Regenerate a note's snapshot once this many updates have accumulated past it.
const SNAPSHOT_EVERY: u32 = 200;

/// A receiver that falls this far behind gets [`broadcast::error::RecvError::Lagged`] and must
/// resync from a fresh sync-step-1.
const BROADCAST_CAPACITY: usize = 256;

/// These names are wire protocol shared with the Yjs clients.
pub const CONTENT: &str = "content";
pub const META: &str = "meta";

/// Custom message types must stay below 128; yrs writes the type as one byte and lib0 reads it as a
/// varuint.
pub const MSG_FOUND: u8 = 64;
/// Only carries the title. Each client fetches the note itself, since what it may see depends on
/// its access.
pub const MSG_ANSWERED: u8 = 65;
/// The server echoes this to its sender after handling every earlier frame from that socket, so
/// each edit in them is in the log.
pub const MSG_STORED: u8 = 66;
/// Names the user of each client id it lists, before any update under a new one.
pub const MSG_HANDS: u8 = 67;

#[derive(Debug, thiserror::Error)]
pub enum DocsError {
    /// The note doesn't exist, was purged, is on the placeholder columns, is still provisional, or
    /// isn't visible to the caller.
    #[error("note {note_id} has no doc")]
    NoSuchDoc { note_id: String },
    /// The update failed to decode or apply, or arrived for a deleted note; a client's update is
    /// copied to `quarantined_updates`.
    #[error("update for note {note_id} rejected: {reason}")]
    Rejected { note_id: String, reason: String },
    #[error(transparent)]
    Notes(#[from] NotesError),
    /// The caller may read the note but not change a field the request changes. Nothing was
    /// applied.
    #[error("note {note_id}: not permitted")]
    Forbidden { note_id: String },
    /// The live doc has an edit its log lacks, so every read and write of it fails until an open
    /// loads it again. Nothing this call asked for was logged, and it can be retried.
    #[error("note {note_id}: server write failed: {reason}")]
    Diverged { note_id: String, reason: String },
    /// The note has no doc and doesn't take plaintext. Nothing was written.
    #[error("note {note_id} is encrypted")]
    Encrypted { note_id: String },
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

pub struct OpenDoc {
    note_id: String,
    state: Mutex<DocState>,
    /// Each value is sent as one binary WS frame. An empty value means the doc was discarded.
    frames: broadcast::Sender<Vec<u8>>,
    connections: AtomicUsize,
    last_used: std::sync::Mutex<Instant>,
    /// The client generated this id and no note row exists for it yet. [`Docs::open`] must refuse
    /// the doc to every caller but [`Docs::open_creatable`], or a mistyped note URL would open a
    /// doc.
    provisional: std::sync::atomic::AtomicBool,
    /// Whether [`Docs::materialize`] creates the note private. Nothing reads it once the note has
    /// a row.
    private: std::sync::atomic::AtomicBool,
    /// The note's owner, or for a provisional doc the user its note will belong to.
    owner: String,
}

struct DocState {
    awareness: Awareness,
    last_seq: UpdateSeq,
    since_snapshot: u32,
    /// Anchors of this doc's last successful links write. `None` (a fresh load, or a failed write)
    /// forces the next commit to write.
    links_written: Option<Vec<String>>,
    /// The client ids this load has seen recorded, and their users.
    hands: HashMap<ClientID, String>,
    /// The id each hand other than the owner writes under through [`DocState::write_as`].
    minted: HashMap<String, ClientID>,
    /// Each (client id, user) clash with a recorded hand that this load has logged.
    warned: HashSet<(ClientID, String)>,
    /// The rows that map one of this note's client ids to someone other than its owner. Every
    /// other id is the owner's.
    guests: HashMap<ClientID, Hand>,
    /// The rights that [`Docs::update_note`] has read under this doc's lock, by user. A change of
    /// readers that takes access must leave the doc refusing edits, or a later edit uses stale
    /// rights.
    rights: HashMap<String, Rights>,
    /// Set before each change to the doc and cleared once the log has it. If it's set when the
    /// lock is next taken, a commit failed, panicked or was dropped. A change of the note's
    /// readers sets it across its write, and leaves it set when someone lost access.
    dirty: bool,
    /// Makes [`DocState::write_as`] fail after it has changed the live doc.
    #[cfg(test)]
    fail_write_as: bool,
}

impl DocState {
    fn new(doc: yrs::Doc, last_seq: UpdateSeq, since_snapshot: u32) -> Self {
        Self {
            awareness: Awareness::new(doc),
            last_seq,
            since_snapshot,
            links_written: None,
            hands: HashMap::new(),
            minted: HashMap::new(),
            warned: HashSet::new(),
            guests: HashMap::new(),
            rights: HashMap::new(),
            dirty: false,
            #[cfg(test)]
            fail_write_as: false,
        }
    }

    /// Run `edit` as `hand` and apply it to the live doc. Returns the edit's update, the ids
    /// it inserted under, and whether it changed the live doc. The edit runs on a scratch copy of
    /// the doc, so it costs O(doc).
    fn write_as(
        &mut self,
        hand: &str,
        edit: impl FnOnce(&mut TransactionMut<'_>, &TextRef, &MapRef),
    ) -> Result<(Vec<u8>, Vec<ClientID>, bool), String> {
        let id = if let Some(id) = self.minted.get(hand) {
            *id
        } else {
            let live = self.awareness.doc();
            let (live_id, held) = (live.client_id(), live.transact().state_vector());
            let present: HashSet<ClientID> = self.awareness.iter().map(|(id, _)| id).collect();
            let id = hands::mint(ClientID::random, |id| {
                id == live_id
                    || held.get(&id) > 0
                    || present.contains(&id)
                    || self.minted.values().any(|minted| *minted == id)
            });
            self.minted.insert(hand.to_owned(), id);
            id
        };
        let scratch = yrs::Doc::with_client_id(id.get());
        let text = scratch.get_or_insert_text(CONTENT);
        let meta = scratch.get_or_insert_map(META);
        let live = self.awareness.doc();
        let full = live
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        apply_blob(&mut scratch.transact_mut(), &full)?;
        let (blob, clients) = {
            let mut txn = scratch.transact_mut();
            edit(&mut txn, &text, &meta);
            txn.commit();
            (txn.encode_update_v1(), hands::advanced(&txn))
        };
        let mut txn = live.transact_mut();
        apply_blob(&mut txn, &blob)?;
        txn.commit();
        #[cfg(test)]
        if self.fail_write_as {
            return Err("failed on purpose".to_owned());
        }
        let changed = update_changed_the_doc(&txn);
        Ok((blob, clients, changed))
    }

    /// Broadcast the returned `hands` frame before any update under the `recorded` ids.
    #[must_use]
    fn learn(
        &mut self,
        note_id: &str,
        owner: &str,
        recorded: Vec<(ClientID, Hand)>,
        rows: &[Row<'_>],
    ) -> Option<Vec<u8>> {
        let named =
            (!recorded.is_empty()).then(|| hands::frame(recorded.iter().map(|(c, h)| (c, h))));
        for (client, hand) in recorded {
            self.hands.insert(client, hand.user.clone());
            if hand.user != owner {
                self.guests.insert(client, hand);
            }
        }
        for row in rows {
            for client in &row.clients {
                let Some(user) = self.hands.get(client) else {
                    continue;
                };
                if user != row.hand && self.warned.insert((*client, row.hand.to_owned())) {
                    tracing::warn!(
                        %note_id,
                        client = client.get(),
                        recorded = %user,
                        writer = %row.hand,
                        "an update inserts under a client id mapped to another user"
                    );
                }
            }
        }
        named
    }
}

struct Mirror {
    title: String,
    given: Option<String>,
    body: String,
    /// JSON-encoded, matching the column format.
    tags: Option<String>,
    /// The note the doc's `meta.taken` names.
    taken: Option<String>,
}

impl Mirror {
    /// `docEmpty` (`web/src/lib/notes/docs.svelte.ts`) must agree.
    fn is_empty(&self) -> bool {
        let tagged = self.tags.as_deref().is_some_and(|tags| tags != "[]");
        self.given.is_none() && self.body.trim().is_empty() && !tagged
    }
}

fn parked<T: ReadTxn>(txn: &T) -> (Option<Vec<u8>>, Option<yrs::IdSet>) {
    let store = txn.store();
    (
        store
            .pending_update()
            .map(|pending| pending.update.encode_v1()),
        store.pending_ds().cloned(),
    )
}

fn meta_title<T: ReadTxn>(meta: &MapRef, txn: &T) -> Option<String> {
    meta_string(meta, txn, "title")
}

fn meta_string<T: ReadTxn>(meta: &MapRef, txn: &T, key: &str) -> Option<String> {
    match meta.get(txn, key) {
        Some(Out::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

fn meta_tags<T: ReadTxn>(meta: &MapRef, txn: &T) -> Option<Vec<String>> {
    match meta.get(txn, "tags") {
        Some(Out::Any(Any::Array(items))) => Some(
            items
                .iter()
                .filter_map(|item| match item {
                    Any::String(s) => Some(s.to_string()),
                    _ => None,
                })
                .collect(),
        ),
        _ => None,
    }
}

fn derive_mirror(state: &DocState) -> Mirror {
    let txn = state.awareness.doc().transact();
    let body = txn
        .get_text(CONTENT)
        .map(|text| text.get_string(&txn))
        .unwrap_or_default();
    let meta = txn.get_map(META);
    let given = meta
        .as_ref()
        .and_then(|meta| meta_title(meta, &txn))
        .filter(|title| !title.trim().is_empty());
    // The socket path doesn't validate titles.
    let cleaned = given
        .as_deref()
        .map(links::clean_title)
        .filter(|title| !title.trim().is_empty());
    let (title, given) = match cleaned {
        Some(clean) => (clean, given),
        None => (derived_title(&body), None),
    };
    let tags = meta.as_ref().and_then(|meta| meta_tags(meta, &txn));
    let taken = meta.as_ref().and_then(|meta| Taken::read(meta, &txn));
    Mirror {
        title,
        given,
        body,
        tags: tags.map(|tags| serde_json::to_string(&tags).expect("Vec<String> serializes")),
        taken: taken.map(|taken| taken.id),
    }
}

/// Arbitration can change the row's title even when the doc's title is pinned, as when a held
/// title is freed.
struct Pinned {
    mirror: Mirror,
    typing: Option<String>,
}

struct Restore {
    blob: Vec<u8>,
    clients: Vec<ClientID>,
    only_title: bool,
}

impl Pinned {
    fn read(state: &DocState, rights: &Rights) -> Option<Self> {
        (!rights.can(Action::Retitle)).then(|| Self::now(state))
    }

    fn now(state: &DocState) -> Self {
        let typing = {
            let txn = state.awareness.doc().transact();
            txn.get_map(META)
                .and_then(|meta| meta_string(&meta, &txn, "typing"))
        };
        Self {
            mirror: derive_mirror(state),
            typing,
        }
    }

    /// A draft's label is re-derived from the first line whoever edits it, and a title a finder
    /// gave a draft is removed.
    fn restore(self, state: &DocState) -> Option<Restore> {
        let after = Self::now(state);
        let title_moved = match self.mirror.given {
            None => after.mirror.given.is_some(),
            Some(_) => {
                after.mirror.title != self.mirror.title || after.mirror.given != self.mirror.given
            }
        };
        let typing_moved = after.typing != self.typing;
        if !title_moved && !typing_moved {
            return None;
        }
        let ydoc = state.awareness.doc();
        let meta = ydoc.get_or_insert_map(META);
        let mut txn = ydoc.transact_mut();
        if title_moved && self.mirror.given.is_some() {
            meta.insert(&mut txn, "title", Any::from(self.mirror.title.as_str()));
        } else if title_moved {
            meta.remove(&mut txn, "title");
        }
        if typing_moved {
            if let Some(typing) = &self.typing {
                meta.insert(&mut txn, "typing", Any::from(typing.as_str()));
            } else {
                meta.remove(&mut txn, "typing");
            }
        }
        txn.commit();
        Some(Restore {
            blob: txn.encode_update_v1(),
            clients: hands::advanced(&txn),
            only_title: after.mirror.body == self.mirror.body
                && after.mirror.tags == self.mirror.tags,
        })
    }
}

/// The note that has the typed title the doc asks for, as the doc's `meta.taken`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Taken {
    title: String,
    id: String,
    owner: String,
}

impl Taken {
    fn read<T: ReadTxn>(meta: &MapRef, txn: &T) -> Option<Self> {
        let Some(Out::Any(Any::Map(fields))) = meta.get(txn, "taken") else {
            return None;
        };
        let field = |key: &str| match fields.get(key) {
            Some(Any::String(s)) => Some(s.to_string()),
            _ => None,
        };
        Some(Self {
            title: field("title")?,
            id: field("id")?,
            owner: field("owner")?,
        })
    }

    fn to_any(&self) -> Any {
        Any::from(HashMap::from([
            ("title".to_owned(), Any::from(self.title.as_str())),
            ("id".to_owned(), Any::from(self.id.as_str())),
            ("owner".to_owned(), Any::from(self.owner.as_str())),
        ]))
    }
}

struct Arbitrated {
    title: String,
    titled: bool,
    taken: Option<Taken>,
}

#[derive(sqlx::FromRow)]
struct Old {
    title: String,
    titled: bool,
    owner: String,
    private: bool,
    /// Private, with an access row.
    shared: bool,
}

/// A draft's label need not be unique. For a row not yet inserted, pass its owner and privacy in
/// `old`, since None means a public row. Run inside the transaction that writes the row.
async fn arbitrate(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    mirror: &Mirror,
    old: Option<&Old>,
) -> sqlx::Result<Arbitrated> {
    let wanted = Arbitrated {
        title: mirror.title.clone(),
        titled: mirror.given.is_some(),
        taken: None,
    };
    // A titled row's title is unique in its namespace.
    let holds = old.is_some_and(|old| old.titled && old.title == mirror.title);
    if mirror.given.is_none() || holds {
        return Ok(wanted);
    }
    let space = old.filter(|old| old.private).map(|old| old.owner.as_str());
    let holder = notes::holder(&mut *conn, &mirror.title, space, Some(note_id)).await?;
    let Some((id, owner)) = holder else {
        return Ok(wanted);
    };
    // A marker in a shared note would name the owner's other private note to its readers.
    let taken = (!old.is_some_and(|old| old.shared)).then(|| Taken {
        title: mirror.title.clone(),
        id,
        owner,
    });
    Ok(match old {
        Some(old) if old.titled => Arbitrated {
            title: old.title.clone(),
            titled: true,
            taken,
        },
        _ => Arbitrated {
            title: held_label(&mirror.body, &mirror.title),
            titled: false,
            taken,
        },
    })
}

/// For a body with no words the derived label is `untitled`, so the label is the typed title
/// instead, even though a titled note has it. `heldLabel` (`web/src/lib/notes/title.ts`) must
/// agree.
fn held_label(body: &str, typed: &str) -> String {
    if title_line(body).is_none() {
        typed.to_owned()
    } else {
        derived_title(body)
    }
}

/// The typed title, without the characters no `[[…]]` span can target, and the marker, as a commit
/// writes them back into its doc. `given` is the `meta.title` both were derived from.
struct Writeback {
    given: Option<String>,
    title: Option<String>,
    taken: Option<Taken>,
}

impl Writeback {
    fn of(state: &DocState, mirror: &Mirror, taken: Option<Taken>) -> Option<Self> {
        let title = mirror
            .given
            .as_ref()
            .filter(|given| **given != mirror.title)
            .map(|_| mirror.title.clone());
        let held = {
            let txn = state.awareness.doc().transact();
            txn.get_map(META).and_then(|meta| Taken::read(&meta, &txn))
        };
        (title.is_some() || held != taken).then(|| Self {
            given: mirror.given.clone(),
            title,
            taken,
        })
    }

    /// One doc transaction on the live doc. Returns its update, the client ids it inserted under,
    /// and whether it changed the doc.
    fn write(&self, ydoc: &yrs::Doc) -> (Vec<u8>, Vec<ClientID>, bool) {
        let meta = ydoc.get_or_insert_map(META);
        let mut txn = ydoc.transact_mut();
        if let Some(title) = &self.title {
            meta.insert(&mut txn, "title", Any::from(title.as_str()));
        }
        if Taken::read(&meta, &txn) != self.taken {
            if let Some(taken) = &self.taken {
                meta.insert(&mut txn, "taken", taken.to_any());
            } else {
                meta.remove(&mut txn, "taken");
            }
        }
        txn.commit();
        let changed = update_changed_the_doc(&txn);
        (txn.encode_update_v1(), hands::advanced(&txn), changed)
    }
}

fn no_such_doc(note_id: &str) -> DocsError {
    DocsError::NoSuchDoc {
        note_id: note_id.to_owned(),
    }
}

fn encrypted(note_id: &str) -> DocsError {
    DocsError::Encrypted {
        note_id: note_id.to_owned(),
    }
}

const ENCRYPTED: &str = "SELECT 1 FROM notes WHERE id = ?1 AND encrypted = 1";

/// Every load of a doc refuses an encrypted note, and so does each writer of plaintext in its
/// own transaction: with this function, or with the same test in a statement that it runs
/// anyway.
async fn refuse_encrypted(
    conn: impl sqlx::SqliteExecutor<'_>,
    note_id: &str,
) -> Result<(), DocsError> {
    let found: Option<i64> = sqlx::query_scalar(ENCRYPTED)
        .bind(note_id)
        .fetch_optional(conn)
        .await?;
    found.map_or(Ok(()), |_| Err(encrypted(note_id)))
}

const DERIVED_TITLE_MAX: usize = 64;
const DERIVED_TITLE_BREAK: usize = 40;

/// Which title rule the corpus has been brought to ([`Docs::title_drafts`]). A migration that
/// changes the rule deletes the stamp.
const TITLE_RULE: &str = "2";

/// `ran` is false when the stamp already matched, and then nothing was read.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct TitlePass {
    /// Notes whose derived title became typed.
    pub titled: u64,
    /// Notes whose title was the `untitled` placeholder, now drafts.
    pub drafted: u64,
    /// Notes it couldn't load or write.
    pub skipped: u64,
    pub ran: bool,
}

fn title_line(body: &str) -> Option<&str> {
    body.lines().find(|line| {
        !line.trim_matches(links::js_space).is_empty() && !crate::blobs::is_image_line(line)
    })
}

/// `deriveTitle` (`web/src/lib/notes/title.ts`) must agree, or a captured note's title changes when
/// the note reaches the server.
#[allow(
    clippy::string_slice,
    reason = "rfind returns a char boundary in the string it searched"
)]
fn derived_title(body: &str) -> String {
    let line = title_line(body).unwrap_or("");
    let bulletless = match line.trim_start_matches(links::js_space).strip_prefix('-') {
        Some(rest) if rest.starts_with(links::js_space) => rest,
        _ => line,
    };
    let plain = bulletless
        .split(links::js_space)
        .map(|word| word.replace(['[', ']', '|', '*', '`', '#'], ""))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let base = match (plain.as_str(), line.trim_matches(links::js_space)) {
        ("", "") => return "untitled".to_owned(),
        ("", raw) => raw.to_owned(),
        _ => plain,
    };
    if base.chars().count() <= DERIVED_TITLE_MAX {
        return base;
    }
    let cut: String = base.chars().take(DERIVED_TITLE_MAX).collect();
    let head = match cut.rfind(' ') {
        Some(at) if cut[..at].chars().count() > DERIVED_TITLE_BREAK => &cut[..at],
        _ => cut.as_str(),
    };
    format!("{}…", head.trim_end_matches(links::js_space))
}

/// Only a person's edit names them in `updated_by` and makes `link` grants.
#[derive(Clone, Copy)]
enum Writer<'a> {
    User(&'a str),
    /// The link rows it adds name this writer, else the note's owner.
    Server(Option<&'a str>),
}

impl<'a> Writer<'a> {
    fn user(self) -> Option<&'a str> {
        match self {
            Self::User(user) => Some(user),
            Self::Server(_) => None,
        }
    }
}

#[derive(Debug)]
pub struct Applied {
    pub seq: UpdateSeq,
    /// The notes the edit's new links granted its writer `link` access to.
    pub granted: Vec<String>,
}

impl Applied {
    fn at(seq: UpdateSeq) -> Self {
        Self {
            seq,
            granted: Vec::new(),
        }
    }
}

struct Row<'a> {
    blob: &'a [u8],
    hand: &'a str,
    clients: Vec<ClientID>,
}

/// A kept anchor's row is left alone, `writer` included; [`resolve_inbound`] and the foreign key
/// keep its `dst_id` current. `INSERT OR IGNORE` because the `(src_id, anchor)` key is NOCASE.
///
/// Takes a connection, not an `Executor`, so every statement runs on the caller's connection. Run
/// it inside the transaction that writes the note.
async fn write_links(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    links: &[links::Span],
    writer: Writer<'_>,
) -> sqlx::Result<Vec<String>> {
    let anchors = serde_json::to_string(&links.iter().map(|span| &span.title).collect::<Vec<_>>())
        .expect("strings serialize");
    // `anchor`'s NOCASE collation governs the NOT IN.
    sqlx::query(
        "DELETE FROM links WHERE src_id = ?1 AND anchor NOT IN (SELECT value FROM json_each(?2))",
    )
    .bind(note_id)
    .bind(&anchors)
    .execute(&mut *conn)
    .await?;
    if links.is_empty() {
        return Ok(Vec::new());
    }
    let named = match writer {
        Writer::User(user) => Some(user),
        Writer::Server(named) => named,
    };
    // A kept anchor's row isn't returned, so it grants nothing.
    let reached: Vec<Option<String>> = sqlx::query_scalar(&insert_links_sql())
        .bind(note_id)
        .bind(&anchors)
        .bind(named)
        .fetch_all(&mut *conn)
        .await?;
    let mut granted = Vec::new();
    if let Some(user) = writer.user() {
        for dst in reached.into_iter().flatten() {
            if access::grant(&mut *conn, &dst, user, Via::Link, Some(note_id)).await? {
                granted.push(dst);
            }
        }
    }
    Ok(granted)
}

/// A link in a note anyone else reads never reaches a private note, so no reader of it learns
/// which titles the owner keeps private.
fn insert_links_sql() -> String {
    format!(
        "INSERT OR IGNORE INTO links (src_id, anchor, dst_id, writer, src_owner, dst_owner) \
         SELECT ?1, j.value, d.id, coalesce(?3, s.owner), s.owner, d.owner \
         FROM notes s CROSS JOIN json_each(?2) j \
         LEFT JOIN notes d ON d.id = {} \
         WHERE s.id = ?1 \
         RETURNING dst_id",
        notes::names("j.value", &notes::namespace("s"))
    )
}

/// Moves each row that reaches note `?1` to the fallback `?4`, owned by `?5`, unless the note's
/// claim keeps it. The claim is title `?2`, private when `?3`. A public claim keeps every row on
/// its title; a private one only keeps the rows from notes that only its owner `?6` reads.
fn release_sql() -> String {
    format!(
        "UPDATE links SET dst_id = ?4, dst_owner = ?5 \
         WHERE dst_id = ?1 AND NOT (?2 IS NOT NULL AND anchor = ?2 \
               AND (NOT ?3 OR (src_owner = ?6 AND EXISTS ( \
                   SELECT 1 FROM notes s WHERE s.id = links.src_id AND {}))))",
        access::owner_only("s")
    )
}

/// The unary `+` keeps `links_dst` out of the plan; on `IS NULL`, a search of that index would
/// visit every dangling link. Only a dangling row moves to a public title; any other row on that
/// anchor reaches a private note of its source's owner.
pub(crate) const RESOLVE_INBOUND: &str = "UPDATE links \
     SET dst_id = ?1, dst_owner = (SELECT owner FROM notes WHERE id = ?1) \
     WHERE anchor = ?2 AND +dst_id IS NULL RETURNING src_id, writer";

fn claim_private_sql() -> String {
    format!(
        "UPDATE links SET dst_id = ?1, dst_owner = ?3 \
         WHERE anchor = ?2 AND src_owner = ?3 AND dst_id IS NOT ?1 \
         AND EXISTS (SELECT 1 FROM notes s WHERE s.id = links.src_id AND {})",
        access::owner_only("s")
    )
}

#[derive(Clone, Copy)]
pub(crate) struct Claim<'a> {
    pub title: &'a str,
    pub private: bool,
}

/// Moves every row that reaches the note, or should. `was` and `now` are what it claimed before
/// and after; None for a draft or a delete. A released row moves to what its anchor names once
/// the note is gone from that title. Only a public claim grants.
///
/// Only call it when the row's title, `titled` or `private` changes, since it walks every backlink
/// of the note.
pub(crate) async fn resolve_inbound(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    owner: &str,
    was: Option<Claim<'_>>,
    now: Option<Claim<'_>>,
) -> sqlx::Result<()> {
    let fallback = match was {
        Some(was) if was.private => {
            notes::holder(&mut *conn, was.title, None, Some(note_id)).await?
        }
        _ => None,
    };
    let (fallback, fallback_owner) = fallback.unzip();
    sqlx::query(&release_sql())
        .bind(note_id)
        .bind(now.map(|now| now.title))
        .bind(now.is_some_and(|now| now.private))
        .bind(fallback)
        .bind(fallback_owner)
        .bind(owner)
        .execute(&mut *conn)
        .await?;
    match now {
        Some(now) if now.private => claim_private(conn, note_id, now.title, owner).await?,
        Some(now) => resolve_waiting(conn, note_id, now.title).await?,
        None => {}
    }
    Ok(())
}

/// Only call it for a titled private note.
pub(crate) async fn claim_private(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    title: &str,
    owner: &str,
) -> sqlx::Result<()> {
    sqlx::query(&claim_private_sql())
        .bind(note_id)
        .bind(title)
        .bind(owner)
        .execute(conn)
        .await?;
    Ok(())
}

/// Only call it for a titled public note.
pub(crate) async fn resolve_waiting(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    title: &str,
) -> sqlx::Result<()> {
    let resolved: Vec<(String, String)> = sqlx::query_as(RESOLVE_INBOUND)
        .bind(note_id)
        .bind(title)
        .fetch_all(&mut *conn)
        .await?;
    let mut answered = std::collections::HashSet::new();
    for (src, writer) in &resolved {
        if answered.insert(writer) {
            access::grant(&mut *conn, note_id, writer, Via::Answer, Some(src)).await?;
        }
    }
    Ok(())
}

/// [`write_links`] for the writes that a links failure must not fail. On an error it deletes the
/// note's rows, since the startup backfill fills a note with no rows but nothing rescans a partial
/// set.
async fn write_links_or_clear(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    links: &[links::Span],
    writer: Writer<'_>,
) -> Option<Vec<String>> {
    match write_links(conn, note_id, links, writer).await {
        Ok(granted) => Some(granted),
        Err(error) => {
            tracing::error!(%note_id, %error, "links index write failed");
            if let Err(error) = sqlx::query("DELETE FROM links WHERE src_id = ?1")
                .bind(note_id)
                .execute(&mut *conn)
                .await
            {
                tracing::error!(%note_id, %error, "links index clear failed; rows may be partial");
            }
            None
        }
    }
}

/// A returned row's user may not be the writer.
async fn append(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    rows: &[Row<'_>],
    mut seq: UpdateSeq,
    writer: Writer<'_>,
    known: &HashMap<ClientID, String>,
) -> Result<(UpdateSeq, Vec<(ClientID, Hand)>), DocsError> {
    let mut recorded = Vec::new();
    for row in rows {
        let stored: Option<UpdateSeq> = sqlx::query_scalar(&format!(
            "INSERT INTO updates (note_id, seq, update_blob, ts) \
             SELECT ?1, (SELECT coalesce(MAX(seq) + 1, 0) FROM updates WHERE note_id = ?1), \
                    ?2, {TIMESTAMP_NOW} \
             WHERE NOT EXISTS ({ENCRYPTED}) \
             RETURNING seq"
        ))
        .bind(note_id)
        .bind(row.blob)
        .fetch_optional(&mut *conn)
        .await?;
        seq = stored.ok_or_else(|| encrypted(note_id))?;
        let new: Vec<ClientID> = (row.clients.iter())
            .filter(|client| !known.contains_key(client))
            .copied()
            .collect();
        if !new.is_empty() {
            recorded.extend(hands::record(conn, note_id, &new, row.hand).await?);
        }
    }
    if let Some(user) = writer.user() {
        notes::count_session(conn, note_id, user).await;
    }
    Ok((seq, recorded))
}

/// What one startup links pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct LinksPass {
    pub scanned: u64,
    /// Notes whose anchors it wrote.
    pub filled: u64,
    /// Notes whose stale rows it deleted, leaving none.
    pub cleared: u64,
    /// Notes it couldn't write.
    pub skipped: u64,
    /// Whether the stamped grammar differed from the compiled-in one, so every note was rescanned
    /// rather than only those with no rows at all.
    pub rebuilt: bool,
}

/// When the stamped grammar isn't [`links::GRAMMAR`] it rescans every note, since no other path
/// revisits the rows an old grammar wrote.
///
/// It reads the mirror without loading docs, so run it after `reconcile()`. Don't call
/// `reconcile()` or `index()` from here; they bump `updated_at`, which reorders every list.
pub async fn backfill_links(db: &Db) -> sqlx::Result<LinksPass> {
    let stamped: Option<String> =
        sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'links_grammar'")
            .fetch_optional(&db.readers)
            .await?;
    let rebuilt = stamped.as_deref() != Some(links::GRAMMAR);
    // Bodies are loaded one at a time to bound startup memory.
    let ids: Vec<String> = if rebuilt {
        sqlx::query_scalar("SELECT id FROM notes WHERE encrypted = 0")
            .fetch_all(&db.readers)
            .await?
    } else {
        sqlx::query_scalar(
            "SELECT id FROM notes n \
             WHERE n.encrypted = 0 AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src_id = n.id)",
        )
        .fetch_all(&db.readers)
        .await?
    };
    let indexed: std::collections::HashSet<String> = if rebuilt {
        sqlx::query_scalar("SELECT DISTINCT src_id FROM links")
            .fetch_all(&db.readers)
            .await?
            .into_iter()
            .collect()
    } else {
        std::collections::HashSet::new()
    };
    let mut pass = LinksPass {
        rebuilt,
        ..LinksPass::default()
    };
    for id in ids {
        let written = backfill_note(db, &id, indexed.contains(&id)).await;
        pass.scanned += 1;
        match written {
            Ok(Some(true)) => pass.filled += 1,
            Ok(Some(false)) => pass.cleared += 1,
            Ok(None) | Err(DocsError::Encrypted { .. }) => {}
            Err(error) => {
                pass.skipped += 1;
                tracing::error!(note_id = %id, %error, "links backfill failed for note");
            }
        }
    }
    if rebuilt && pass.skipped == 0 {
        sqlx::query(
            "INSERT INTO index_state (key, value) VALUES ('links_grammar', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .bind(links::GRAMMAR)
        .execute(&db.writer)
        .await?;
    }
    Ok(pass)
}

/// The body is read before the write transaction, so the transaction checks `encrypted`.
async fn backfill_note(db: &Db, id: &str, indexed: bool) -> Result<Option<bool>, DocsError> {
    let body: Option<String> = sqlx::query_scalar("SELECT body FROM notes WHERE id = ?1")
        .bind(id)
        .fetch_optional(&db.readers)
        .await?;
    let found = body.map(|body| links::scan(&body)).unwrap_or_default();
    if found.is_empty() && !indexed {
        return Ok(None);
    }
    // A crash mid-pass must not leave a partial row set, which the NOT EXISTS predicate would then
    // exclude forever.
    let mut txn = db.writer.begin().await?;
    refuse_encrypted(&mut *txn, id).await?;
    write_links(&mut txn, id, &found, Writer::Server(None)).await?;
    txn.commit().await?;
    Ok(Some(!found.is_empty()))
}

/// A release older than `src_owner` and `dst_owner` writes link rows without them during a
/// blue/green deploy. Reads every link row.
pub async fn repair_link_owners(db: &Db) -> sqlx::Result<u64> {
    let repaired = sqlx::query(
        "UPDATE links SET src_owner = (SELECT owner FROM notes WHERE id = links.src_id), \
                          dst_owner = (SELECT owner FROM notes WHERE id = links.dst_id) \
         WHERE src_owner = '' \
            OR dst_owner IS NOT (SELECT owner FROM notes WHERE id = links.dst_id)",
    )
    .execute(&db.writer)
    .await?;
    Ok(repaired.rows_affected())
}

/// A marker that names a deleted note counts as not public, as one that names a private note does.
const MARKER_NOT_PUBLIC: &str = "SELECT EXISTS (SELECT 1 FROM notes n \
     WHERE n.id = ?1 AND n.taken_by IS NOT NULL AND NOT EXISTS ( \
         SELECT 1 FROM notes h WHERE h.id = n.taken_by AND h.private = 0))";

const MARKED_BY: &str = "SELECT id FROM notes WHERE taken_by = ?1";

/// The notes whose `meta.taken` names a private note to a reader who doesn't own that note. `CROSS
/// JOIN` and the `IS NOT NULL` make `notes_taken_by` the outer loop, so the query only reads the
/// notes that have a marker.
fn private_markers_sql() -> String {
    format!(
        "SELECT n.id FROM notes n CROSS JOIN notes h ON h.id = n.taken_by \
         WHERE n.taken_by IS NOT NULL AND h.private = 1 \
         AND (n.owner <> h.owner OR NOT {})",
        access::owner_only("n")
    )
}

/// Read it after `commit()`. The update blob isn't enough; a reconnect's sync-step-2 re-sends the
/// whole delete set, so a reopen that changes nothing has a non-empty blob.
fn update_changed_the_doc(txn: &yrs::TransactionMut) -> bool {
    txn.after_state() != txn.before_state() || !txn.delete_set().is_empty()
}

/// A rewrite is the rename worker changing a link in this note, or the title pass typing a title
/// into it. It must leave `updated_at` alone, since the server list and the client's panes sort by
/// it.
#[derive(Clone, Copy)]
enum Origin {
    Edit,
    Rewrite,
    /// A finder's edit that changed nothing but the title, which [`Pinned::restore`] put back.
    Restored,
    /// The server arbitrates the title of a note that nobody edited.
    Arbitrated,
}

fn journal_sql() -> String {
    format!(
        "INSERT INTO renames (note_id, old_title, new_title, private, created_ts) \
         SELECT ?1, ?2, ?3, ?4, {TIMESTAMP_NOW} \
         WHERE EXISTS (SELECT 1 FROM links WHERE dst_id = ?1)"
    )
}

/// Run it inside the transaction that writes the title, so the `renames` row commits with the
/// rename.
///
/// `new` is the title the row took, never the one the doc asked for.
///
/// A case-only rename is journaled too, so the referrers' text follows the new spelling. Only
/// call it when a titled note stays titled, and before the release, so the rows that reach the
/// note are its referrers.
async fn journal_rename(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    old: &str,
    new: &str,
    private: bool,
) -> sqlx::Result<bool> {
    let written = sqlx::query(&journal_sql())
        .bind(note_id)
        .bind(old)
        .bind(new)
        .bind(private)
        .execute(conn)
        .await?;
    Ok(written.rows_affected() > 0)
}

struct Written {
    journaled: bool,
    taken: Option<Taken>,
    /// The row took a public title.
    answers: bool,
}

/// `None` when the row write failed, which is logged, not raised; reconciliation retries the
/// mirror. A failure after the row write is raised, so a retitle never commits without its journal
/// row and its resolution.
///
/// [`DocsError::Encrypted`] is raised too, with nothing written, so the caller's transaction
/// fails and no link row or broadcast follows.
async fn write_mirror(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    mirror: &Mirror,
    seq: UpdateSeq,
    origin: Origin,
    writer: Writer<'_>,
) -> Result<Option<Written>, DocsError> {
    let row = write_row(&mut *conn, note_id, mirror, seq, origin, writer.user()).await;
    let (old, row) = match row {
        Ok(row) => row,
        Err(error @ DocsError::Encrypted { .. }) => return Err(error),
        Err(error) => {
            tracing::error!(%note_id, seq = seq.0, %error, "mirror index write failed");
            return Ok(None);
        }
    };
    let Arbitrated {
        title,
        titled,
        taken,
    } = row;
    let mut journaled = false;
    let mut answers = false;
    if let Some(old) = old
        && (old.titled || titled)
        && (old.title != title || old.titled != titled)
    {
        let private = old.private;
        if old.titled && titled && old.title != title {
            journaled = journal_rename(&mut *conn, note_id, &old.title, &title, private).await?;
        }
        let was = old.titled.then_some(Claim {
            title: &old.title,
            private,
        });
        let now = titled.then_some(Claim {
            title: &title,
            private,
        });
        resolve_inbound(&mut *conn, note_id, &old.owner, was, now).await?;
        answers = titled && !private;
    }
    Ok(Some(Written {
        journaled,
        taken,
        answers,
    }))
}

/// A typed title is arbitrated first, so the UPDATE doesn't fail on the title index; title and body
/// share one UPDATE, and a title conflict must never block the body write.
async fn write_row(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    mirror: &Mirror,
    seq: UpdateSeq,
    origin: Origin,
    by: Option<&str>,
) -> Result<(Option<Old>, Arbitrated), DocsError> {
    let old: Option<Old> = sqlx::query_as(
        "SELECT title, titled, owner, private, \
                private = 1 AND EXISTS (SELECT 1 FROM note_access WHERE note_id = ?1) AS shared \
         FROM notes WHERE id = ?1 AND encrypted = 0",
    )
    .bind(note_id)
    .fetch_optional(&mut *conn)
    .await?;
    if old.is_none() {
        refuse_encrypted(&mut *conn, note_id).await?;
    }
    let row = arbitrate(&mut *conn, note_id, mirror, old.as_ref()).await?;
    let (title, titled) = (&row.title, row.titled);
    if matches!(origin, Origin::Restored | Origin::Arbitrated) {
        let kept = sqlx::query(
            "UPDATE notes SET indexed_seq = ?2, taken_by = ?7 \
             WHERE id = ?1 AND title = ?3 AND body = ?4 AND tags = coalesce(?5, tags) \
             AND titled = ?6",
        )
        .bind(note_id)
        .bind(seq)
        .bind(title)
        .bind(&mirror.body)
        .bind(&mirror.tags)
        .bind(titled)
        .bind(&mirror.taken)
        .execute(&mut *conn)
        .await?;
        if kept.rows_affected() > 0 {
            return Ok((old, row));
        }
    }
    let mirror_seq: MirrorSeq = notes::next_seq(&mut *conn).await?;
    // `mirror_seq` bumps for a rewrite too, or a client that never sees the delta keeps the old
    // link text.
    let stamp = match origin {
        Origin::Edit => TIMESTAMP_NOW,
        Origin::Rewrite | Origin::Restored | Origin::Arbitrated => "updated_at",
    };
    sqlx::query(&format!(
        "UPDATE notes SET \
             title = ?2, \
             body = ?3, \
             tags = coalesce(?4, tags), \
             updated_at = {stamp}, \
             updated_by = coalesce(?7, updated_by), \
             indexed_seq = ?5, \
             mirror_seq = ?6, \
             titled = ?8, \
             taken_by = ?9 \
         WHERE id = ?1"
    ))
    .bind(note_id)
    .bind(title)
    .bind(&mirror.body)
    .bind(&mirror.tags)
    .bind(seq)
    .bind(mirror_seq)
    .bind(by)
    .bind(titled)
    .bind(&mirror.taken)
    .execute(conn)
    .await?;
    Ok((old, row))
}

pub struct ConnGuard {
    doc: Arc<OpenDoc>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.doc.connections.fetch_sub(1, Ordering::Relaxed);
        self.doc.touch();
    }
}

impl std::fmt::Debug for OpenDoc {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenDoc")
            .field("note_id", &self.note_id)
            .finish_non_exhaustive()
    }
}

impl OpenDoc {
    pub fn note_id(&self) -> &str {
        &self.note_id
    }

    /// No note row backs this doc yet. Cleared by [`Docs::materialize`], under the state lock that
    /// serializes every commit on the doc.
    fn is_provisional(&self) -> bool {
        self.provisional.load(Ordering::Relaxed)
    }

    /// Hold the guard for the connection's lifetime.
    pub fn attach(self: &Arc<Self>) -> ConnGuard {
        self.connections.fetch_add(1, Ordering::Relaxed);
        self.touch();
        ConnGuard { doc: self.clone() }
    }

    /// Subscribe before sending the sync-step-1 reply, so no update falls between the state the
    /// client syncs from and the stream it then follows.
    ///
    /// An empty frame means the doc was discarded. Drop the connection so the client reconnects to
    /// a fresh load.
    pub fn subscribe(&self) -> broadcast::Receiver<Vec<u8>> {
        self.frames.subscribe()
    }

    fn touch(&self) {
        *self.last_used.lock().expect("last_used lock poisoned") = Instant::now();
    }

    fn broadcast_all(&self, rows: &[Row<'_>]) {
        for row in rows {
            self.broadcast(Message::Sync(SyncMessage::Update(row.blob.to_vec())).encode_v1());
        }
    }

    fn broadcast(&self, frame: Vec<u8>) {
        let _ = self.frames.send(frame);
    }

    /// Use this, not `state.lock()`, to read the doc for a peer, a log row or the note row.
    async fn lock(&self) -> Result<MutexGuard<'_, DocState>, DocsError> {
        let state = self.state.lock().await;
        if state.dirty {
            return Err(DocsError::Diverged {
                note_id: self.note_id.clone(),
                reason: "the doc holds an edit its log lacks".to_owned(),
            });
        }
        Ok(state)
    }

    /// One message per frame, since y-websocket only reads a frame's first message.
    ///
    /// `hands` goes first because a client attributes to the owner each id the sync-step-1 lists
    /// that no row names.
    pub async fn start_frames(&self) -> Result<Vec<Vec<u8>>, DocsError> {
        let state = self.lock().await?;
        let sv = state.awareness.doc().transact().state_vector();
        let mut frames = Vec::new();
        if !state.guests.is_empty() {
            frames.push(hands::frame(&state.guests));
        }
        frames.push(Message::Sync(SyncMessage::SyncStep1(sv)).encode_v1());
        if let Ok(update) = state.awareness.update() {
            frames.push(Message::Awareness(update).encode_v1());
        }
        Ok(frames)
    }

    pub async fn sync_step2_for(&self, sv: &StateVector) -> Result<Vec<u8>, DocsError> {
        let state = self.lock().await?;
        let diff = state
            .awareness
            .doc()
            .transact()
            .encode_state_as_update_v1(sv);
        Ok(Message::Sync(SyncMessage::SyncStep2(diff)).encode_v1())
    }

    /// Full awareness state, for an explicit awareness query.
    pub async fn awareness_frame(&self) -> Option<Vec<u8>> {
        let state = self.lock().await.ok()?;
        let update = state.awareness.update().ok()?;
        Some(Message::Awareness(update).encode_v1())
    }

    pub async fn apply_awareness(&self, update: AwarenessUpdate) {
        let frame = Message::Awareness(update.clone()).encode_v1();
        {
            // A socket on a doc that refuses edits may have lost its access, so its presence isn't
            // relayed.
            let Ok(state) = self.lock().await else {
                return;
            };
            if let Err(error) = state.awareness.apply_update(update) {
                tracing::warn!(note_id = %self.note_id, %error, "awareness update rejected");
                return;
            }
        }
        self.broadcast(frame);
        self.touch();
    }

    /// For a connection that dropped without sending its own null states.
    pub async fn remove_awareness(&self, clients: &[yrs::block::ClientID]) {
        if clients.is_empty() {
            return;
        }
        let removal = {
            let state = self.state.lock().await;
            for &id in clients {
                state.awareness.remove_state(id);
            }
            // This update includes the removals.
            state.awareness.update_with_clients(clients.iter().copied())
        };
        match removal {
            Ok(update) => self.broadcast(Message::Awareness(update).encode_v1()),
            Err(error) => {
                tracing::warn!(note_id = %self.note_id, %error, "encoding awareness removal failed");
            }
        }
    }
}

fn answered_frame(title: &str) -> Vec<u8> {
    Message::Custom(MSG_ANSWERED, title.as_bytes().to_vec()).encode_v1()
}

fn register(
    open: &mut HashMap<String, Arc<OpenDoc>>,
    note_id: &str,
    owner: String,
    state: DocState,
    provisional: bool,
) -> Arc<OpenDoc> {
    let (frames, _) = broadcast::channel(BROADCAST_CAPACITY);
    let doc = Arc::new(OpenDoc {
        note_id: note_id.to_owned(),
        state: Mutex::new(state),
        frames,
        connections: AtomicUsize::new(0),
        last_used: std::sync::Mutex::new(Instant::now()),
        provisional: std::sync::atomic::AtomicBool::new(provisional),
        private: std::sync::atomic::AtomicBool::new(false),
        owner,
    });
    open.insert(note_id.to_owned(), doc.clone());
    doc
}

/// A locked doc counts as clean; a commit in flight holds the lock with the flag set.
fn resident(open: &mut HashMap<String, Arc<OpenDoc>>, note_id: &str) -> Option<Arc<OpenDoc>> {
    let doc = open.get(note_id)?;
    if !doc.state.try_lock().is_ok_and(|state| state.dirty) {
        return Some(doc.clone());
    }
    tracing::warn!(%note_id, "reloading a doc left ahead of its log");
    if let Some(doc) = open.remove(note_id) {
        doc.broadcast(Vec::new());
    }
    None
}

/// After [`resident`] evicts `doc`, its id may map to a fresh load; leave that one registered.
fn deregister(open: &mut HashMap<String, Arc<OpenDoc>>, doc: &Arc<OpenDoc>) {
    if open
        .get(&doc.note_id)
        .is_some_and(|held| Arc::ptr_eq(held, doc))
    {
        open.remove(&doc.note_id);
    }
}

/// One per process.
pub struct Docs {
    pub(crate) db: Db,
    open: Mutex<HashMap<String, Arc<OpenDoc>>>,
    snapshot_every: u32,
    /// Signalled after a commit that journaled a rename, to wake the worker ([`crate::renames`]).
    pub(crate) renamed: tokio::sync::Notify,
    shutdown: std::sync::atomic::AtomicBool,
}

/// The error is a `String`, not a yrs type, because `load` logs it and then awaits, and its future
/// must stay Send.
fn apply_blob(txn: &mut yrs::TransactionMut, blob: &[u8]) -> Result<(), String> {
    let update = Update::decode_v1(blob).map_err(|error| format!("decode: {error}"))?;
    txn.apply_update(update)
        .map_err(|error| format!("apply: {error}"))
}

/// The returned seq is the last row's even if some rows failed to apply. Stopping at a bad row
/// would make every future load replay it.
fn apply_rows(
    doc: &yrs::Doc,
    note_id: &str,
    rows: &[(UpdateSeq, Vec<u8>)],
    from: UpdateSeq,
) -> UpdateSeq {
    let mut txn = doc.transact_mut();
    for (seq, blob) in rows {
        if let Err(error) = apply_blob(&mut txn, blob) {
            tracing::error!(%note_id, seq = seq.0, %error, "logged update failed to apply; skipping");
        }
    }
    rows.last().map_or(from, |(seq, _)| *seq)
}

fn replay(
    doc: yrs::Doc,
    note_id: &str,
    rows: &[(UpdateSeq, Vec<u8>)],
    from: UpdateSeq,
) -> DocState {
    let seq = apply_rows(&doc, note_id, rows, from);
    DocState::new(doc, seq, u32::try_from(rows.len()).unwrap_or(u32::MAX))
}

/// Past this many rows after a client's seq, a snapshot or a rebuild is sent instead.
const STATES_ROWS: i64 = 200;
/// Rebuilds replay a doc, so one [`Docs::states`] call does at most this many.
pub const STATES_REBUILDS: usize = 16;

#[derive(Debug, Default)]
pub struct States {
    pub states: Vec<NoteState>,
    /// Ids the viewer can't see, or that don't exist.
    pub gone: Vec<String>,
    /// Ids not reached this time.
    pub rest: Vec<String>,
}

#[derive(Debug)]
pub struct NoteState {
    pub id: String,
    /// The last log seq `updates` include.
    pub seq: UpdateSeq,
    /// v1 updates.
    pub updates: Vec<Vec<u8>>,
}

enum Lacks {
    Gone,
    /// Also returned for a note with no doc yet.
    Nothing,
    Updates {
        seq: UpdateSeq,
        updates: Vec<Vec<u8>>,
    },
    /// Replay it after the transaction ends, so the replay holds no connection.
    Rebuild(Log),
}

/// Call inside one read transaction, so the visibility, the floor and the rows agree.
async fn lacks(
    conn: &mut sqlx::SqliteConnection,
    viewer: &str,
    id: &str,
    after: UpdateSeq,
) -> Result<Lacks, sqlx::Error> {
    let seen: Option<(String, bool)> = sqlx::query_as(&format!(
        "SELECT n.owner, {} FROM notes n WHERE n.id = ?1",
        access::visible("n", 2)
    ))
    .bind(id)
    .bind(viewer)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((owner, true)) = seen else {
        return Ok(Lacks::Gone);
    };
    let (count, snapshot): (i64, Option<UpdateSeq>) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM \
                     (SELECT 1 FROM updates WHERE note_id = ?1 AND seq > ?2 LIMIT ?3)), \
                (SELECT last_seq FROM snapshots WHERE note_id = ?1)",
    )
    .bind(id)
    .bind(after)
    .bind(STATES_ROWS + 1)
    .fetch_one(&mut *conn)
    .await?;
    if count == 0 {
        return Ok(Lacks::Nothing);
    }
    // Rows and snapshots from before the floor can contain text deleted before the viewer had
    // access.
    let floor = if owner == viewer {
        UpdateSeq::NONE
    } else {
        match access::first_seq(&mut *conn, viewer, id).await? {
            Some(floor) => floor,
            None => return Ok(Lacks::Gone),
        }
    };
    if after >= floor && count <= STATES_ROWS {
        return tail(conn, id, Vec::new(), after).await;
    }
    if let Some(last) = snapshot.filter(|last| *last >= floor) {
        let blob: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT state_blob FROM snapshots WHERE note_id = ?1")
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?;
        if let Some(blob) = blob.filter(|blob| Update::decode_v1(blob).is_ok()) {
            return tail(conn, id, vec![blob], last).await;
        }
    }
    Ok(Lacks::Rebuild(
        Log::read(conn, id, UpdateSeq(i64::MAX)).await?,
    ))
}

async fn tail(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    mut updates: Vec<Vec<u8>>,
    from: UpdateSeq,
) -> Result<Lacks, sqlx::Error> {
    let rows: Vec<(UpdateSeq, Vec<u8>)> = sqlx::query_as(
        "SELECT seq, update_blob FROM updates WHERE note_id = ?1 AND seq > ?2 ORDER BY seq",
    )
    .bind(id)
    .bind(from)
    .fetch_all(&mut *conn)
    .await?;
    let seq = rows.last().map_or(from, |(seq, _)| *seq);
    updates.extend(rows.into_iter().map(|(_, blob)| blob));
    Ok(Lacks::Updates { seq, updates })
}

struct Log {
    snapshot: Option<(Vec<u8>, UpdateSeq)>,
    rows: Vec<(UpdateSeq, Vec<u8>)>,
}

impl Log {
    async fn read(
        conn: &mut sqlx::SqliteConnection,
        note_id: &str,
        through: UpdateSeq,
    ) -> Result<Self, sqlx::Error> {
        let snapshot: Option<(Vec<u8>, UpdateSeq)> = sqlx::query_as(
            "SELECT state_blob, last_seq FROM snapshots WHERE note_id = ?1 AND last_seq <= ?2",
        )
        .bind(note_id)
        .bind(through)
        .fetch_optional(&mut *conn)
        .await?;
        let from = snapshot.as_ref().map_or(UpdateSeq::NONE, |(_, last)| *last);
        let rows = sqlx::query_as(
            "SELECT seq, update_blob FROM updates \
             WHERE note_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq",
        )
        .bind(note_id)
        .bind(from)
        .bind(through)
        .fetch_all(&mut *conn)
        .await?;
        Ok(Self { snapshot, rows })
    }

    /// If the snapshot fails to apply, this reads the rows before it from `db`. That read is
    /// consistent with `Log::read` because logged rows never change.
    async fn replay(
        self,
        db: &Db,
        note_id: &str,
    ) -> Result<Option<(Vec<u8>, UpdateSeq)>, sqlx::Error> {
        let Self { snapshot, mut rows } = self;
        let mut doc = yrs::Doc::new();
        let mut from = UpdateSeq::NONE;
        if let Some((blob, last)) = snapshot {
            let applied = apply_blob(&mut doc.transact_mut(), &blob);
            match applied {
                Ok(()) => from = last,
                Err(error) => {
                    tracing::error!(%note_id, %error, "snapshot failed to apply; replaying full log");
                    doc = yrs::Doc::new();
                    let mut older: Vec<(UpdateSeq, Vec<u8>)> = sqlx::query_as(
                        "SELECT seq, update_blob FROM updates \
                         WHERE note_id = ?1 AND seq <= ?2 ORDER BY seq",
                    )
                    .bind(note_id)
                    .bind(last)
                    .fetch_all(&db.readers)
                    .await?;
                    older.append(&mut rows);
                    rows = older;
                }
            }
        }
        if from == UpdateSeq::NONE && rows.is_empty() {
            return Ok(None);
        }
        let seq = apply_rows(&doc, note_id, &rows, from);
        let update = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        Ok(Some((update, seq)))
    }
}

/// A run of log rows with no pause over `notes::SESSION_GAP_MS` between neighbors, whoever wrote
/// them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sitting {
    /// Its first row's `ts`, in Unix seconds.
    pub at: u64,
    /// Its rows that decode, merged into one v1 update. It contains the text of every insert,
    /// deleted or not.
    pub update: Vec<u8>,
}

/// Round `ts` to whole milliseconds so rows exactly `notes::SESSION_GAP_MS` apart are in one
/// [`Sitting`], as in `notes::count_session`.
const HISTORY_ROWS: &str = "SELECT seq, update_blob, \
                                   CAST(round(unixepoch(ts, 'subsec') * 1000) AS INTEGER) \
                            FROM updates WHERE note_id = ?1 AND seq > ?2 ORDER BY seq";

/// One `Update::merge_updates` call over a long [`Sitting`] is quadratic in its rows.
fn merge(mut updates: Vec<Update>) -> Update {
    const GROUP: usize = 64;
    while updates.len() > GROUP {
        let mut rows = updates.into_iter();
        updates = std::iter::from_fn(|| {
            let group: Vec<Update> = rows.by_ref().take(GROUP).collect();
            (!group.is_empty()).then(|| Update::merge_updates(group))
        })
        .collect();
    }
    Update::merge_updates(updates)
}

/// `web/src/lib/notes/replay-answer.json` pins the bytes, and
/// `the_history_matches_the_shared_fixture` checks them.
#[must_use]
pub fn encode_history(base: &[u8], sittings: &[Sitting]) -> Vec<u8> {
    use yrs::encoding::write::Write;
    let mut out = Vec::new();
    out.write_buf(base);
    out.write_var(sittings.len());
    for sitting in sittings {
        out.write_var(sitting.at);
        out.write_buf(&sitting.update);
    }
    out
}

/// The client whose item contains the character at byte `at`. Not the clock, which under byte
/// offsets is wrong after multibyte text in the same item.
fn first_client<T: ReadTxn>(text: &TextRef, txn: &T, at: usize) -> Option<ClientID> {
    let at = u32::try_from(at).expect("note bodies fit in u32");
    let index = text.sticky_index(txn, at, Assoc::After)?;
    index.id().map(|id| id.client)
}

fn span_author<'a>(
    client: Option<ClientID>,
    known: &'a HashMap<ClientID, String>,
    minted: &'a HashMap<String, ClientID>,
    owner: &'a str,
) -> &'a str {
    let Some(client) = client else {
        return owner;
    };
    if let Some(user) = known.get(&client) {
        return user;
    }
    (minted.iter())
        .find(|(_, id)| **id == client)
        .map_or(owner, |(hand, _)| hand.as_str())
}

fn splice_spans(
    txn: &mut TransactionMut<'_>,
    text: &TextRef,
    old: &str,
    new: &str,
    theirs: impl Fn(Option<ClientID>) -> bool,
) {
    let body = text.get_string(txn);
    let spans: Vec<_> = (links::scan(&body).iter())
        .filter(|span| {
            span.title.eq_ignore_ascii_case(old)
                && theirs(first_client(text, &*txn, span.range.start))
        })
        .map(|span| diff::Splice {
            at: u32::try_from(span.range.start).expect("note bodies fit in u32"),
            del: u32::try_from(span.range.len()).expect("note bodies fit in u32"),
            insert: new,
        })
        .collect();
    write_splices(txn, text, &spans);
}

fn write_changes(
    txn: &mut TransactionMut<'_>,
    text: &TextRef,
    meta: &MapRef,
    note_id: &str,
    body: Option<&str>,
    title: Option<&String>,
    tags: Option<&[String]>,
) {
    if let Some(body) = body {
        let current = text.get_string(txn);
        write_splices(txn, text, &diff::edits(&current, body));
        if let Some(rest) = diff::diff_splice(&text.get_string(txn), body) {
            tracing::error!(%note_id, "body splices missed the body; writing the rest in one");
            write_splices(txn, text, &[rest]);
        }
    }
    if let Some(title) = title
        && meta_title(meta, txn).as_ref() != Some(title)
    {
        meta.insert(txn, "title", Any::from(title.as_str()));
    }
    if let Some(tags) = tags
        && meta_tags(meta, txn).as_deref() != Some(tags)
    {
        let tags: Vec<Any> = tags.iter().map(|tag| Any::from(tag.as_str())).collect();
        meta.insert(txn, "tags", Any::from(tags));
    }
}

/// `splices` must be in order of `at`, with offsets into the text before any splice.
fn write_splices(txn: &mut TransactionMut<'_>, text: &TextRef, splices: &[diff::Splice<'_>]) {
    for s in splices.iter().rev() {
        if s.del > 0 {
            text.remove_range(txn, s.at, s.del);
        }
        if !s.insert.is_empty() {
            text.insert(txn, s.at, s.insert);
        }
    }
}

type LoadRow = (String, bool, Option<Vec<u8>>, Option<UpdateSeq>, bool);

/// yrs fixes the client id when it builds the doc, so a state that already has the drawn id is
/// rebuilt under another.
fn live_doc<E>(
    mut draw: impl FnMut() -> ClientID,
    build: impl Fn(yrs::Doc) -> Result<DocState, E>,
) -> Result<DocState, E> {
    let state = build(yrs::Doc::with_client_id(draw().get()))?;
    let held = state.awareness.doc().transact().state_vector();
    if held.get(&state.awareness.doc().client_id()) == 0 {
        return Ok(state);
    }
    let id = hands::mint(draw, |id| held.get(&id) > 0);
    build(yrs::Doc::with_client_id(id.get()))
}

impl Docs {
    #[must_use]
    pub fn new(db: Db) -> Self {
        Self::with_snapshot_every(db, SNAPSHOT_EVERY)
    }

    #[must_use]
    pub fn with_snapshot_every(db: Db, snapshot_every: u32) -> Self {
        Self {
            db,
            open: Mutex::new(HashMap::new()),
            snapshot_every: snapshot_every.max(1),
            renamed: tokio::sync::Notify::new(),
            shutdown: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Ask the rename worker to stop before its next referrer.
    pub fn shut_down(&self) {
        self.shutdown.store(true, Ordering::Relaxed);
        self.renamed.notify_one();
    }

    pub(crate) fn shutting_down(&self) -> bool {
        self.shutdown.load(Ordering::Relaxed)
    }

    /// Takes the registry lock when a doc links the note, so the caller must not hold a doc's state
    /// lock.
    async fn tell_linkers(&self, note_id: &str) {
        // A private title never goes to a linker, even when a readers change commits between a
        // commit and this push.
        let linkers: Vec<(String, String)> = match sqlx::query_as(
            "SELECT l.src_id, n.title FROM links l JOIN notes n ON n.id = l.dst_id \
             WHERE l.dst_id = ?1 AND n.private = 0",
        )
        .bind(note_id)
        .fetch_all(&self.db.readers)
        .await
        {
            Ok(linkers) => linkers,
            Err(error) => {
                tracing::warn!(%note_id, %error, "reading a titled note's linkers failed");
                return;
            }
        };
        let Some((_, title)) = linkers.first() else {
            return;
        };
        let frame = answered_frame(title);
        let open = self.open.lock().await;
        for (src, _) in &linkers {
            if let Some(doc) = open.get(src) {
                doc.broadcast(frame.clone());
            }
        }
    }

    pub(crate) async fn is_open(&self, note_id: &str) -> bool {
        self.open.lock().await.contains_key(note_id)
    }

    /// [`DocsError::NoSuchDoc`] when the note has no log or its doc is provisional.
    pub async fn open(&self, note_id: &str) -> Result<Arc<OpenDoc>, DocsError> {
        let mut open = self.open.lock().await;
        if let Some(doc) = resident(&mut open, note_id) {
            if doc.is_provisional() {
                return Err(no_such_doc(note_id));
            }
            doc.touch();
            return Ok(doc);
        }
        let (owner, state) = self.load(note_id).await?;
        Ok(register(&mut open, note_id, owner, state, false))
    }

    /// For an id no note row exists for. Only call it through [`Docs::open_creatable`].
    async fn open_provisional(
        &self,
        note_id: &str,
        owner: &str,
    ) -> Result<Arc<OpenDoc>, DocsError> {
        if notes::tombstone_refuses(&self.db, note_id, owner).await? {
            return Err(no_such_doc(note_id));
        }
        let mut open = self.open.lock().await;
        if let Some(doc) = resident(&mut open, note_id) {
            doc.touch();
            return Ok(doc);
        }
        let state = DocState::new(yrs::Doc::new(), UpdateSeq::NONE, 0);
        Ok(register(&mut open, note_id, owner.to_owned(), state, true))
    }

    /// The one place a live doc is loaded, so it must refuse an encrypted note.
    async fn load(&self, note_id: &str) -> Result<(String, DocState), DocsError> {
        let row: Option<LoadRow> = sqlx::query_as(
            "SELECT n.owner, n.encrypted, s.state_blob, s.last_seq, \
                    EXISTS (SELECT 1 FROM note_clients c \
                            WHERE c.note_id = n.id AND c.user_id <> n.owner) \
             FROM notes n LEFT JOIN snapshots s ON s.note_id = n.id WHERE n.id = ?1",
        )
        .bind(note_id)
        .fetch_optional(&self.db.readers)
        .await?;
        let Some((owner, is_encrypted, blob, seq, any_guests)) = row else {
            return Err(no_such_doc(note_id));
        };
        if is_encrypted {
            return Err(encrypted(note_id));
        }
        let snapshot = blob.zip(seq);
        let snapshot_seq = snapshot.as_ref().map_or(UpdateSeq::NONE, |(_, seq)| *seq);
        let tail: Vec<(UpdateSeq, Vec<u8>)> = sqlx::query_as(
            "SELECT seq, update_blob FROM updates \
             WHERE note_id = ?1 AND seq > ?2 ORDER BY seq",
        )
        .bind(note_id)
        .bind(snapshot_seq)
        .fetch_all(&self.db.readers)
        .await?;
        if snapshot.is_none() && tail.is_empty() {
            return Err(no_such_doc(note_id));
        }
        let guests = if any_guests {
            hands::guests(&self.db, note_id, &owner).await?
        } else {
            HashMap::new()
        };
        let built: Result<DocState, String> = live_doc(ClientID::random, |doc| {
            if let Some((blob, _)) = &snapshot {
                apply_blob(&mut doc.transact_mut(), blob)?;
            }
            Ok(replay(doc, note_id, &tail, snapshot_seq))
        });
        let mut state = match built {
            Ok(state) => state,
            Err(error) => {
                tracing::error!(%note_id, %error, "snapshot failed to apply; replaying full log");
                self.load_full_log(note_id).await?
            }
        };
        state.guests = guests;
        Ok((owner, state))
    }

    /// The doc as of log seq `seq`, as one v1 update. This relies on the log never being truncated.
    pub async fn state_at(&self, note_id: &str, seq: UpdateSeq) -> Result<Vec<u8>, DocsError> {
        let log = Log::read(&mut *self.db.readers.acquire().await?, note_id, seq).await?;
        log.replay(&self.db, note_id)
            .await?
            .map(|(update, _)| update)
            .ok_or_else(|| no_such_doc(note_id))
    }

    pub async fn history(
        &self,
        note_id: &str,
        after: UpdateSeq,
    ) -> Result<Vec<Sitting>, DocsError> {
        let rows: Vec<(UpdateSeq, Vec<u8>, i64)> = sqlx::query_as(HISTORY_ROWS)
            .bind(note_id)
            .bind(after)
            .fetch_all(&self.db.readers)
            .await?;
        let sittings = rows.chunk_by(|(_, _, a), (_, _, b)| b - a <= notes::SESSION_GAP_MS);
        Ok(sittings
            .filter_map(|rows| {
                let updates: Vec<Update> = (rows.iter())
                    .filter_map(|(seq, blob, _)| {
                        Update::decode_v1(blob)
                            .inspect_err(|error| {
                                tracing::error!(%note_id, seq = seq.0, %error,
                                    "logged update failed to decode; leaving it out of the history");
                            })
                            .ok()
                    })
                    .collect();
                let (_, _, first) = rows.first()?;
                (!updates.is_empty()).then(|| Sitting {
                    at: u64::try_from(first.div_euclid(1000)).unwrap_or_default(),
                    update: merge(updates).encode_v1(),
                })
            })
            .collect())
    }

    /// What a client's stored copy of each of `notes` lacks after the log seq it has
    /// (`UpdateSeq::NONE` for none).
    pub async fn states(
        &self,
        viewer: &str,
        notes: &[(String, UpdateSeq)],
        budget: usize,
    ) -> Result<States, DocsError> {
        let mut out = States::default();
        let (mut bytes, mut rebuilds) = (0, 0);
        for (id, after) in notes {
            if !out.states.is_empty() && (bytes >= budget || rebuilds >= STATES_REBUILDS) {
                out.rest.push(id.clone());
                continue;
            }
            let mut txn = self.db.readers.begin().await?;
            let lacks = lacks(&mut txn, viewer, id, *after).await?;
            txn.commit().await?;
            let (seq, updates) = match lacks {
                Lacks::Gone => {
                    out.gone.push(id.clone());
                    continue;
                }
                Lacks::Nothing => continue,
                Lacks::Updates { seq, updates } => (seq, updates),
                Lacks::Rebuild(log) => {
                    rebuilds += 1;
                    match log.replay(&self.db, id).await? {
                        Some((update, seq)) => (seq, vec![update]),
                        None => continue,
                    }
                }
            };
            bytes += updates.iter().map(Vec::len).sum::<usize>();
            out.states.push(NoteState {
                id: id.clone(),
                seq,
                updates,
            });
        }
        Ok(out)
    }

    async fn load_full_log(&self, note_id: &str) -> Result<DocState, DocsError> {
        let rows: Vec<(UpdateSeq, Vec<u8>)> =
            sqlx::query_as("SELECT seq, update_blob FROM updates WHERE note_id = ?1 ORDER BY seq")
                .bind(note_id)
                .fetch_all(&self.db.readers)
                .await?;
        if rows.is_empty() {
            return Err(no_such_doc(note_id));
        }
        let Ok(state) = live_doc(ClientID::random, |doc| {
            Ok::<_, std::convert::Infallible>(replay(doc, note_id, &rows, UpdateSeq::NONE))
        });
        Ok(state)
    }

    /// On [`DocsError::Rejected`] the caller should drop the connection. The client keeps the edit
    /// and sends it again on reconnect.
    ///
    /// A title change from someone who may not retitle isn't rejected; a second row puts the title
    /// back ([`Pinned`]).
    pub async fn apply_update(
        &self,
        doc: &Arc<OpenDoc>,
        blob: &[u8],
        rights: &Rights,
    ) -> Result<UpdateSeq, DocsError> {
        self.apply_edit(doc, blob, rights)
            .await
            .map(|applied| applied.seq)
    }

    /// [`Docs::apply_update`], also naming the notes the edit granted its writer.
    pub async fn apply_edit(
        &self,
        doc: &Arc<OpenDoc>,
        blob: &[u8],
        rights: &Rights,
    ) -> Result<Applied, DocsError> {
        let mut state = doc.lock().await?;
        let decoded = ingress::screen(blob).and_then(|inserts| {
            let update = Update::decode_v1(blob).map_err(|error| error.to_string())?;
            Ok((update, inserts))
        });
        let (update, inserts) = match decoded {
            Ok(decoded) => decoded,
            Err(reason) => {
                drop(state);
                return self
                    .quarantine(&doc.note_id, blob, &reason)
                    .await
                    .map(Applied::at);
            }
        };
        let pinned = Pinned::read(&state, rights);
        state.dirty = true;
        let (changed, clients) = {
            let mut txn = state.awareness.doc().transact_mut();
            let clients = hands::inserted(&update, txn.before_state());
            let parked_before = parked(&txn);
            // A parked `Any` integrates during the update that supplies what it waits on. Only a
            // change counts, so a doc that already has such an item still takes edits.
            let measure = inserts == Inserts::Any || parked_before.0.is_some();
            let gap_before = measure.then(|| ingress::gap(&txn));
            let applied = txn.apply_update(update).map_err(|error| error.to_string());
            // Log an update that only parked, or the later commit that supplies what it waits on
            // integrates text no row has. A finder's update must not fail on state another writer
            // left parked.
            let parks = parked(&txn) != parked_before;
            let applied = applied.and_then(|()| {
                if pinned.is_some() && parks {
                    Err("a finder's update waits on state the server lacks".to_owned())
                } else if gap_before.is_some_and(|before| ingress::gap(&txn) > before) {
                    Err("the update puts an item in the text that the body lacks".to_owned())
                } else {
                    Ok(())
                }
            });
            if let Err(reason) = applied {
                // The rejected update may be in the doc, whole or in part.
                drop(txn);
                drop(state);
                self.discard(doc).await;
                return self
                    .quarantine(&doc.note_id, blob, &reason)
                    .await
                    .map(Applied::at);
            }
            txn.commit();
            (update_changed_the_doc(&txn) || parks, clients)
        };
        let restore = pinned.and_then(|pinned| pinned.restore(&state));
        let edit = Row {
            blob,
            hand: &rights.user,
            clients,
        };
        self.commit_edit(doc, state, edit, changed, rights, restore)
            .await
    }

    async fn commit_edit(
        &self,
        doc: &Arc<OpenDoc>,
        state: MutexGuard<'_, DocState>,
        edit: Row<'_>,
        changed: bool,
        rights: &Rights,
        restore: Option<Restore>,
    ) -> Result<Applied, DocsError> {
        let user = Writer::User(&rights.user);
        let Some(restore) = restore else {
            return self
                .commit(doc, state, &[edit], changed, Origin::Edit, user)
                .await;
        };
        let (origin, writer) = if restore.only_title {
            (Origin::Restored, Writer::Server(None))
        } else {
            (Origin::Edit, user)
        };
        let restore = Row {
            blob: &restore.blob,
            hand: &doc.owner,
            clients: restore.clients,
        };
        self.commit(doc, state, &[edit, restore], true, origin, writer)
            .await
    }

    /// This is the only path that makes updates already applied to the live doc durable, for client
    /// and server updates alike. The client learns that a title is only taken from the `meta.taken`
    /// marker.
    async fn commit(
        &self,
        doc: &Arc<OpenDoc>,
        state: MutexGuard<'_, DocState>,
        rows: &[Row<'_>],
        changed: bool,
        origin: Origin,
        writer: Writer<'_>,
    ) -> Result<Applied, DocsError> {
        let (applied, mut writeback) = self
            .commit_once(doc, state, rows, changed, origin, writer)
            .await?;
        // Another writeback is only needed if another writer took or freed the title in between.
        // After two rounds, the doc's next commit retries the writeback.
        for _ in 0..2 {
            let Some(wb) = writeback.take() else {
                break;
            };
            let Ok(mut state) = doc.lock().await else {
                break;
            };
            let ydoc = state.awareness.doc();
            // A peer retitled the note in between. Its title is newer, and the peer's commit wrote
            // back its own marker.
            let given = meta_title(&ydoc.get_or_insert_map(META), &ydoc.transact())
                .filter(|title| !title.trim().is_empty());
            if given != wb.given {
                break;
            }
            state.dirty = true;
            let (blob, clients, changed) = wb.write(state.awareness.doc());
            let row = Row {
                blob: &blob,
                hand: &doc.owner,
                clients,
            };
            (_, writeback) = self
                .commit_once(doc, state, &[row], changed, origin, Writer::Server(None))
                .await?;
        }
        if writeback.is_some() {
            tracing::error!(note_id = %doc.note_id, "doc and row disagree on the title");
        }
        Ok(applied)
    }

    /// Only the first row can have come from a client; the rest are the server's.
    async fn commit_once(
        &self,
        doc: &Arc<OpenDoc>,
        mut state: MutexGuard<'_, DocState>,
        rows: &[Row<'_>],
        changed: bool,
        origin: Origin,
        writer: Writer<'_>,
    ) -> Result<(Applied, Option<Writeback>), DocsError> {
        if !changed {
            state.dirty = false;
            return Ok((Applied::at(state.last_seq), None));
        }
        if doc.is_provisional() {
            let minted = self.materialize(doc, &mut state).await;
            // A provisional doc has no log to be ahead of; `materialize` logs its whole state.
            state.dirty = minted.is_err();
            drop(state);
            match minted {
                // The whole doc state became seq 0, so `rows` don't require an append of their own.
                Ok(Some(applied)) => {
                    doc.broadcast_all(rows);
                    doc.touch();
                    self.tell_linkers(&doc.note_id).await;
                    return Ok((applied, None));
                }
                // Not logged, so not broadcast; peers must not see what the log lacks.
                Ok(None) => return Ok((Applied::at(UpdateSeq::NONE), None)),
                Err(err) => {
                    // The title writeback may be in the live doc with no log row. The client sends
                    // its state again on reconnect.
                    self.discard(doc).await;
                    return Err(err);
                }
            }
        }
        let mirror = derive_mirror(&state);
        let anchors = links::scan(&mirror.body);
        let links_unchanged = state
            .links_written
            .as_ref()
            .is_some_and(|prev| prev.iter().eq(anchors.iter().map(|span| &span.title)));
        let mut links_written = links_unchanged;
        let mut granted = Vec::new();

        // Append and mirror in one write transaction, or a note delete between the two statements
        // cascades away the appended row and the edit is broadcast as if it were logged.
        let mut written = None;
        let mut recorded = Vec::new();
        let appended: Result<UpdateSeq, DocsError> = async {
            let mut txn = self.db.writer.begin().await?;
            let known = &state.hands;
            let (seq, mapped) =
                append(&mut txn, &doc.note_id, rows, state.last_seq, writer, known).await?;
            recorded = mapped;
            // A failed row write must not roll back the append; a constraint failure only aborts
            // its own statement, so the commit succeeds.
            written = write_mirror(&mut txn, &doc.note_id, &mirror, seq, origin, writer).await?;
            if !links_unchanged {
                let written = write_links_or_clear(&mut txn, &doc.note_id, &anchors, writer).await;
                links_written = written.is_some();
                granted = written.unwrap_or_default();
            }
            txn.commit().await?;
            self.db.moved();
            Ok(seq)
        }
        .await;
        let seq = match appended {
            Err(DocsError::Db(sqlx::Error::Database(err))) if err.is_foreign_key_violation() => {
                // The note was deleted. The live doc has an update the log never will.
                drop(state);
                self.discard(doc).await;
                // A server write to a deleted note isn't quarantined; the blob is the server's.
                if matches!(origin, Origin::Rewrite | Origin::Arbitrated) {
                    return Err(DocsError::Rejected {
                        note_id: doc.note_id.clone(),
                        reason: "note no longer exists".to_owned(),
                    });
                }
                let blob = rows.first().map(|row| row.blob).unwrap_or_default();
                return self
                    .quarantine(&doc.note_id, blob, "note no longer exists")
                    .await
                    .map(|seq| (Applied::at(seq), None));
            }
            Err(err) => {
                drop(state);
                self.discard(doc).await;
                return Err(err);
            }
            Ok(seq) => seq,
        };
        state.dirty = false;
        if written.as_ref().is_some_and(|written| written.journaled) {
            self.renamed.notify_one();
        }
        let answers = written.as_ref().is_some_and(|written| written.answers);
        let named = state.learn(&doc.note_id, &doc.owner, recorded, rows);
        if !links_unchanged {
            state.links_written =
                links_written.then(|| anchors.into_iter().map(|span| span.title).collect());
        }
        state.last_seq = seq;
        state.since_snapshot += u32::try_from(rows.len()).unwrap_or(u32::MAX);
        // Broadcast before the snapshot's await, so a request dropped there doesn't leave peers
        // without a row the log has.
        if let Some(frame) = named {
            doc.broadcast(frame);
        }
        doc.broadcast_all(rows);
        if state.since_snapshot >= self.snapshot_every {
            self.write_snapshot(&doc.note_id, &mut state).await;
        }
        let writeback = written.and_then(|written| Writeback::of(&state, &mirror, written.taken));
        drop(state);
        doc.touch();
        if answers {
            self.tell_linkers(&doc.note_id).await;
        }
        Ok((Applied { seq, granted }, writeback))
    }

    /// Nothing is written for an empty doc, so an empty transaction on `/sync/{id}?create=1`
    /// doesn't create a note.
    ///
    /// The cleaned title and the marker go into the doc before the seed is taken, so seq 0
    /// contains them.
    async fn materialize(
        &self,
        doc: &Arc<OpenDoc>,
        state: &mut DocState,
    ) -> Result<Option<Applied>, DocsError> {
        let mirror = derive_mirror(state);
        if mirror.is_empty() {
            return Ok(None);
        }

        // The holder probe and the insert share one transaction on the single writer connection,
        // so no create can take the title between them.
        let mut txn = self.db.writer.begin().await?;
        let private = doc.private.load(Ordering::Relaxed);
        let unborn = Old {
            title: String::new(),
            titled: false,
            owner: doc.owner.clone(),
            private,
            shared: false,
        };
        let row = arbitrate(&mut txn, &doc.note_id, &mirror, Some(&unborn)).await?;
        let taken_by = row.taken.as_ref().map(|taken| taken.id.clone());
        let writeback =
            Writeback::of(state, &mirror, row.taken).map(|wb| wb.write(state.awareness.doc()).0);
        let seed = state
            .awareness
            .doc()
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let minted = notes::Minted {
            title: &row.title,
            typed: row.titled,
            body: &mirror.body,
            tags: mirror.tags.as_deref().unwrap_or("[]"),
            taken_by: taken_by.as_deref(),
            private,
        };
        if let Err(error) = notes::insert_minted(&mut txn, &doc.note_id, &doc.owner, &minted).await
        {
            // `crate::encrypted::push` made the row since this doc opened.
            refuse_encrypted(&mut *txn, &doc.note_id).await?;
            return Err(error.into());
        }
        sqlx::query(&format!(
            "INSERT INTO updates (note_id, seq, update_blob, ts) \
             VALUES (?1, 0, ?2, {TIMESTAMP_NOW})"
        ))
        .bind(&doc.note_id)
        .bind(&seed)
        .execute(&mut *txn)
        .await?;
        // Only the owner can open a provisional doc. The seed contains parked structs too.
        let clients = Update::decode_v1(&seed)
            .map(|seed| hands::inserted(&seed, &StateVector::default()))
            .map_err(|error| DocsError::Diverged {
                note_id: doc.note_id.clone(),
                reason: error.to_string(),
            })?;
        let recorded = hands::record(&mut txn, &doc.note_id, &clients, &doc.owner).await?;
        notes::count_session(&mut txn, &doc.note_id, &doc.owner).await;
        let anchors = links::scan(&mirror.body);
        let granted =
            write_links_or_clear(&mut txn, &doc.note_id, &anchors, Writer::User(&doc.owner)).await;
        txn.commit().await?;
        self.db.moved();

        doc.provisional.store(false, Ordering::Relaxed);
        let named = state.learn(&doc.note_id, &doc.owner, recorded, &[]);
        state.last_seq = UpdateSeq(0);
        state.since_snapshot = 1;
        if let Some(frame) = named {
            doc.broadcast(frame);
        }
        if let Some(update) = writeback {
            doc.broadcast(Message::Sync(SyncMessage::Update(update)).encode_v1());
        }
        Ok(Some(Applied {
            seq: UpdateSeq(0),
            granted: granted.unwrap_or_default(),
        }))
    }

    async fn held_elsewhere(&self, doc: &OpenDoc, title: &str) -> sqlx::Result<bool> {
        let private: Option<bool> = sqlx::query_scalar("SELECT private FROM notes WHERE id = ?1")
            .bind(&doc.note_id)
            .fetch_optional(&self.db.readers)
            .await?;
        let space = private.unwrap_or(false).then_some(doc.owner.as_str());
        let holder = notes::holder(&self.db.readers, title, space, Some(&doc.note_id)).await?;
        Ok(holder.is_some())
    }

    /// Values equal to the doc's are skipped, so a retried or no-op call appends nothing. A field
    /// that `user` may not change, sent with a value that differs from the doc's, is
    /// [`DocsError::Forbidden`] before anything is applied.
    ///
    /// The duplicate-title check isn't atomic with the commit; a rename that races past it is in
    /// the doc while the row keeps the old title.
    ///
    /// `user`'s rights are read under the doc's lock, where a change of readers commits. The caller
    /// should check [`access::rights`] first, so that a stranger's request doesn't load a doc.
    pub async fn update_note(
        &self,
        note_id: &str,
        user: &str,
        changes: &UpdateNote,
    ) -> Result<UpdateSeq, DocsError> {
        loop {
            let doc = self.open_seeded(note_id).await?;
            // This call has written nothing, so it starts again on a fresh load. Deregister the old
            // doc first, or a waiter on its lock makes the next open return it again.
            let Ok(mut state) = doc.lock().await else {
                self.discard(&doc).await;
                continue;
            };
            let rights = if let Some(rights) = state.rights.get(user) {
                rights.clone()
            } else {
                let read = access::rights(&self.db, user, note_id).await?;
                let read = read.ok_or_else(|| no_such_doc(note_id))?;
                state.rights.insert(user.to_owned(), read.clone());
                read
            };
            return self.update_note_locked(&doc, state, changes, &rights).await;
        }
    }

    async fn update_note_locked(
        &self,
        doc: &Arc<OpenDoc>,
        mut state: MutexGuard<'_, DocState>,
        changes: &UpdateNote,
        rights: &Rights,
    ) -> Result<UpdateSeq, DocsError> {
        let ydoc = state.awareness.doc();
        let text = ydoc.get_or_insert_text(CONTENT);
        let meta = ydoc.get_or_insert_map(META);
        // Without `Retitle`, a carried title is dropped, since writing it would make a derived
        // title typed.
        let mut title = changes.title.as_ref();
        if let Some(carried) = title.filter(|_| !rights.can(Action::Retitle)) {
            let held = {
                let txn = ydoc.transact();
                meta_title(&meta, &txn).as_ref() == Some(carried)
            } || derive_mirror(&state).title == *carried
                || sqlx::query_scalar::<_, String>("SELECT title FROM notes WHERE id = ?1")
                    .bind(&doc.note_id)
                    .fetch_optional(&self.db.readers)
                    .await?
                    .as_ref()
                    == Some(carried);
            if !held {
                return Err(DocsError::Forbidden {
                    note_id: doc.note_id.clone(),
                });
            }
            title = None;
        }
        let tags = changes.tags.as_ref().map(|tags| {
            let held = meta_tags(&meta, &ydoc.transact()).unwrap_or_default();
            tags::admit(&held, tags)
        });
        let denied = {
            let txn = ydoc.transact();
            let body = changes
                .body
                .as_ref()
                .filter(|_| !rights.can(Action::EditBody))
                .is_some_and(|body| text.get_string(&txn) != *body);
            let retagged = tags
                .as_ref()
                .filter(|_| !rights.can(Action::EditTags))
                .is_some_and(|tags| meta_tags(&meta, &txn).as_ref() != Some(tags));
            body || retagged
        };
        if denied {
            return Err(DocsError::Forbidden {
                note_id: doc.note_id.clone(),
            });
        }
        if let Some(title) = title
            && self.held_elsewhere(doc, title).await?
        {
            return Err(NotesError::DuplicateTitle {
                title: title.clone(),
            }
            .into());
        }
        let pinned = Pinned::read(&state, rights);
        let splice = |txn: &mut TransactionMut<'_>, text: &TextRef, meta: &MapRef| {
            write_changes(
                txn,
                text,
                meta,
                &doc.note_id,
                changes.body.as_deref(),
                title,
                tags.as_deref(),
            );
        };
        state.dirty = true;
        let (blob, clients, changed) = if rights.user == doc.owner {
            let mut txn = state.awareness.doc().transact_mut();
            splice(&mut txn, &text, &meta);
            txn.commit();
            let changed = update_changed_the_doc(&txn);
            (txn.encode_update_v1(), hands::advanced(&txn), changed)
        } else {
            match state.write_as(&rights.user, splice) {
                Ok(written) => written,
                Err(reason) => {
                    drop(state);
                    self.discard(doc).await;
                    return Err(DocsError::Diverged {
                        note_id: doc.note_id.clone(),
                        reason,
                    });
                }
            }
        };
        let restore = pinned.and_then(|pinned| pinned.restore(&state));
        let edit = Row {
            blob: &blob,
            hand: &rights.user,
            clients,
        };
        self.commit_edit(doc, state, edit, changed, rights, restore)
            .await
            .map(|applied| applied.seq)
    }

    /// The spans are scanned from the live body, not read from `links`, whose rows have no offsets
    /// and may lag. Matching only folds ASCII case, and must agree with the NOCASE collation the
    /// rename worker ([`crate::renames`]) chose the referrer by.
    ///
    /// `writer` is the writer of the link row being replaced, and the new row keeps it.
    pub(crate) async fn rewrite_referrer(
        &self,
        doc: &Arc<OpenDoc>,
        old_title: &str,
        new_title: &str,
        writer: &str,
    ) -> Result<(), DocsError> {
        let mut state = doc.lock().await?;
        let text = state.awareness.doc().get_or_insert_text(CONTENT);
        let starts = if state.guests.is_empty() {
            vec![None]
        } else {
            let txn = state.awareness.doc().transact();
            let body = text.get_string(&txn);
            (links::scan(&body).iter())
                .filter(|span| span.title.eq_ignore_ascii_case(old_title))
                .map(|span| first_client(&text, &txn, span.range.start))
                .collect::<Vec<_>>()
        };
        let known: HashMap<ClientID, String> = (starts.iter().flatten())
            .filter_map(|client| Some((*client, state.guests.get(client)?.user.clone())))
            .collect();
        let owner = doc.owner.as_str();
        let mut order: Vec<String> = Vec::new();
        for &start in &starts {
            let hand = span_author(start, &known, &state.minted, owner);
            if !order.iter().any(|seen| seen == hand) {
                order.push(hand.to_owned());
            }
        }
        order.sort_by_key(|hand| hand != owner);
        state.dirty = true;
        let mut written = Vec::new();
        for hand in &order {
            let hand = hand.as_str();
            let minted = state.minted.clone();
            let splice = |txn: &mut TransactionMut<'_>, text: &TextRef, _: &MapRef| {
                let theirs = |client| span_author(client, &known, &minted, owner) == hand;
                splice_spans(txn, text, old_title, new_title, theirs);
            };
            let (blob, clients, changed) = if hand == owner {
                let ydoc = state.awareness.doc();
                let meta = ydoc.get_or_insert_map(META);
                let mut txn = ydoc.transact_mut();
                splice(&mut txn, &text, &meta);
                txn.commit();
                let changed = update_changed_the_doc(&txn);
                (txn.encode_update_v1(), hands::advanced(&txn), changed)
            } else {
                match state.write_as(hand, splice) {
                    Ok(done) => done,
                    // Not `Rejected`, which the worker reads as a deleted referrer.
                    Err(reason) => {
                        drop(state);
                        self.discard(doc).await;
                        return Err(DocsError::Diverged {
                            note_id: doc.note_id.clone(),
                            reason,
                        });
                    }
                }
            };
            if changed {
                written.push((blob, hand, clients));
            }
        }
        let changed = !written.is_empty();
        let rows: Vec<Row<'_>> = (written.iter())
            .map(|(blob, hand, clients)| Row {
                blob,
                hand,
                clients: clients.clone(),
            })
            .collect();
        // With no matching span the commit appends nothing, so re-running a rewrite after a crash
        // is a no-op.
        self.commit(
            doc,
            state,
            &rows,
            changed,
            Origin::Rewrite,
            Writer::Server(Some(writer)),
        )
        .await?;
        if changed {
            doc.broadcast(answered_frame(new_title));
        }
        Ok(())
    }

    /// Sends the empty frame, on which every attached connection closes.
    async fn discard(&self, doc: &Arc<OpenDoc>) {
        deregister(&mut *self.open.lock().await, doc);
        doc.broadcast(Vec::new());
    }

    async fn quarantine(
        &self,
        note_id: &str,
        blob: &[u8],
        reason: &str,
    ) -> Result<UpdateSeq, DocsError> {
        tracing::error!(%note_id, %reason, "quarantining rejected update");
        let kept = sqlx::query(&format!(
            "INSERT INTO quarantined_updates (note_id, update_blob, error, ts) \
             SELECT ?1, ?2, ?3, {TIMESTAMP_NOW} WHERE NOT EXISTS ({ENCRYPTED})"
        ))
        .bind(note_id)
        .bind(blob)
        .bind(reason)
        .execute(&self.db.writer)
        .await?;
        if kept.rows_affected() == 0 {
            return Err(encrypted(note_id));
        }
        Err(DocsError::Rejected {
            note_id: note_id.to_owned(),
            reason: reason.to_owned(),
        })
    }

    /// The check and the delete share the doc's lock, so no update is applied between them. The
    /// caller must check that `owner` may delete the note.
    pub async fn delete_if_empty(&self, note_id: &str, owner: &str) -> Result<bool, DocsError> {
        let doc = self.open_seeded(note_id).await?;
        let state = doc.lock().await?;
        // A provisional doc has no row yet, and its creator may still be typing.
        if doc.is_provisional() {
            return Err(no_such_doc(note_id));
        }
        if !derive_mirror(&state).is_empty() {
            return Ok(false);
        }
        if !notes::delete_empty(&self.db, owner, note_id).await? {
            return Err(no_such_doc(note_id));
        }
        drop(state);
        self.discard(&doc).await;
        Ok(true)
    }

    /// [`notes::set_readers`] under the doc's lock, so no commit comes between a revoke and the
    /// sockets closing. The caller must check that `owner` may change the note's readers.
    pub async fn set_readers(
        &self,
        note_id: &str,
        owner: &str,
        state: notes::State,
        people: Option<Vec<String>>,
    ) -> Result<Option<Readers>, DocsError> {
        let people = people.as_deref();
        let first = self.change_readers(note_id, owner, state, people).await;
        // The doc this call waited on was discarded. This call hasn't changed the readers, and the
        // next open loads the doc again.
        if matches!(first, Err(DocsError::Diverged { .. })) {
            return self.change_readers(note_id, owner, state, people).await;
        }
        first
    }

    async fn change_readers(
        &self,
        note_id: &str,
        owner: &str,
        state: notes::State,
        people: Option<&[String]>,
    ) -> Result<Option<Readers>, DocsError> {
        // The log row that removes a stale marker must come before anyone's access begins.
        let marked: bool = sqlx::query_scalar(MARKER_NOT_PUBLIC)
            .bind(note_id)
            .fetch_one(&self.db.readers)
            .await?;
        if marked {
            self.rearbitrate(note_id).await?;
        }
        let doc = self.open_seeded(note_id).await?;
        let mut live = doc.lock().await?;
        let mirror = derive_mirror(&live);
        let given = mirror.given.as_ref().map(|_| mirror.title.as_str());
        // Set before the write, so a request dropped after its commit leaves the doc refusing
        // every edit.
        live.dirty = true;
        let people = people.map(<[String]>::to_vec);
        let changed = notes::set_readers(&self.db, owner, note_id, state, people, given).await;
        let revoked = matches!(&changed, Ok(Some(readers)) if readers.revoked);
        if revoked {
            // Sent under the lock, so every socket reads it before any later frame. The flag stays
            // and fails each caller that waits on the lock.
            doc.broadcast(Vec::new());
        } else {
            live.dirty = false;
        }
        drop(live);
        if revoked {
            self.discard(&doc).await;
        }
        let Some(readers) = changed? else {
            return Ok(None);
        };
        let public = notes::State::Public;
        if readers.was == public && readers.state != public {
            let marked = sqlx::query_scalar(MARKED_BY)
                .bind(note_id)
                .fetch_all(&self.db.readers);
            match marked.await {
                Ok(marked) => self.rearbitrate_each(&marked).await,
                Err(error) => tracing::error!(%note_id, %error, "reading the markers failed"),
            }
        }
        if readers.was != public && readers.state == public && readers.note.titled {
            self.tell_linkers(note_id).await;
        }
        Ok(Some(readers))
    }

    /// Re-derives the row's title and the doc's `meta.taken` from the note's namespace, as the
    /// note's next edit would.
    async fn rearbitrate(&self, note_id: &str) -> Result<(), DocsError> {
        let resident = self.is_open(note_id).await;
        let doc = self.open_seeded(note_id).await?;
        let mut state = doc.lock().await?;
        // A commit that fails discards the doc, and a discarded doc must refuse edits.
        state.dirty = true;
        let done = self
            .commit(
                &doc,
                state,
                &[],
                true,
                Origin::Arbitrated,
                Writer::Server(None),
            )
            .await;
        if !resident {
            self.evict(&doc).await;
        }
        done.map(|_| ())
    }

    /// The next sweep retries any note that fails here.
    async fn rearbitrate_each(&self, notes: &[String]) {
        for note_id in notes {
            if let Err(error) = self.rearbitrate(note_id).await {
                tracing::error!(%note_id, %error, "re-arbitrating a note failed");
            }
        }
    }

    /// Re-arbitrates each note whose `meta.taken` names a private note to a reader who doesn't own
    /// that note. A failure or a crash between a readers change and its re-arbitration leaves such
    /// a marker.
    pub async fn sweep_markers(&self) -> Result<usize, sqlx::Error> {
        let marked: Vec<String> = sqlx::query_scalar(&private_markers_sql())
            .fetch_all(&self.db.readers)
            .await?;
        self.rearbitrate_each(&marked).await;
        Ok(marked.len())
    }

    pub async fn quarantined_count(&self) -> Result<i64, sqlx::Error> {
        sqlx::query_scalar("SELECT count(*) FROM quarantined_updates")
            .fetch_one(&self.db.readers)
            .await
    }

    /// Only returns false when its transaction fails; a failed row write is logged and returns
    /// true. Either way `indexed_seq` stays behind, so the next reconcile retries it.
    async fn index(&self, note_id: &str, state: &DocState, origin: Origin) -> bool {
        let seq = state.last_seq;
        let mirror = derive_mirror(state);
        let mut journaled = false;
        let written: Result<(), DocsError> = async {
            let mut txn = self.db.writer.begin().await?;
            let server = Writer::Server(None);
            // Reconciliation doesn't write a marker; the note's next edit does.
            let written = write_mirror(&mut txn, note_id, &mirror, seq, origin, server).await?;
            journaled = written.is_some_and(|written| written.journaled);
            write_links_or_clear(&mut txn, note_id, &links::scan(&mirror.body), server).await;
            txn.commit().await?;
            self.db.moved();
            Ok(())
        }
        .await;
        if journaled && written.is_ok() {
            self.renamed.notify_one();
        }
        if let Err(error) = written {
            tracing::error!(%note_id, seq = seq.0, %error, "mirror refresh transaction failed");
            return false;
        }
        true
    }

    async fn write_snapshot(&self, note_id: &str, state: &mut DocState) {
        // A snapshot must never contain what the log lacks.
        if state.dirty {
            return;
        }
        let blob = state
            .awareness
            .doc()
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let written = sqlx::query(&format!(
            "INSERT INTO snapshots (note_id, state_blob, last_seq, ts) \
             SELECT ?1, ?2, ?3, {TIMESTAMP_NOW} WHERE NOT EXISTS ({ENCRYPTED}) \
             ON CONFLICT (note_id) DO UPDATE SET \
                 state_blob = excluded.state_blob, \
                 last_seq = excluded.last_seq, \
                 ts = excluded.ts"
        ))
        .bind(note_id)
        .bind(&blob)
        .bind(state.last_seq)
        .execute(&self.db.writer)
        .await;
        match written {
            Ok(_) => state.since_snapshot = 0,
            // A failed snapshot write costs a longer replay, not data.
            Err(error) => tracing::warn!(%note_id, %error, "snapshot write failed"),
        }
    }

    /// Idempotent; once the log has a row, a retried or racing seed changes nothing.
    ///
    /// The arguments must be the note row's current values. The mirror is stamped as current, not
    /// derived again, so different content would leave the mirror wrong until the note's next edit.
    pub async fn seed(
        &self,
        note_id: &str,
        title: &str,
        body: &str,
        tags: &[String],
    ) -> Result<(), DocsError> {
        self.seed_as(note_id, title, body, tags, Writer::Server(None))
            .await
    }

    async fn seed_as(
        &self,
        note_id: &str,
        title: &str,
        body: &str,
        tags: &[String],
        writer: Writer<'_>,
    ) -> Result<(), DocsError> {
        let doc = yrs::Doc::new();
        let text = doc.get_or_insert_text(CONTENT);
        let meta = doc.get_or_insert_map(META);
        {
            let mut txn = doc.transact_mut();
            text.insert(&mut txn, 0, body);
            meta.insert(&mut txn, "title", Any::from(title));
            let tags: Vec<Any> = tags.iter().map(|tag| Any::from(tag.as_str())).collect();
            meta.insert(&mut txn, "tags", Any::from(tags));
        }
        let blob = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());

        // One transaction, so a note delete takes both the log row and the stamp, or neither.
        let mut txn = self.db.writer.begin().await?;
        let result = sqlx::query(&format!(
            "INSERT INTO updates (note_id, seq, update_blob, ts) \
             SELECT ?1, 0, ?2, {TIMESTAMP_NOW} \
             WHERE NOT EXISTS (SELECT 1 FROM updates WHERE note_id = ?1) \
             AND NOT EXISTS ({ENCRYPTED})"
        ))
        .bind(note_id)
        .bind(&blob)
        .execute(&mut *txn)
        .await;
        let result = match result {
            Err(sqlx::Error::Database(db_err)) if db_err.is_foreign_key_violation() => {
                return Err(no_such_doc(note_id));
            }
            other => other?,
        };
        if result.rows_affected() == 0 {
            return refuse_encrypted(&mut *txn, note_id).await;
        }
        sqlx::query("UPDATE notes SET indexed_seq = 0 WHERE id = ?1")
            .bind(note_id)
            .execute(&mut *txn)
            .await?;
        // A seed is the owner's hand, whoever asked for it.
        sqlx::query(&format!(
            "INSERT INTO note_clients (note_id, client_id, user_id, at) \
             SELECT id, ?2, owner, {TIMESTAMP_NOW} FROM notes WHERE id = ?1"
        ))
        .bind(note_id)
        .bind(hands::sql_id(doc.client_id()))
        .execute(&mut *txn)
        .await?;
        if let Some(user) = writer.user() {
            notes::count_session(&mut txn, note_id, user).await;
        }
        // A seed skips the mirror derivation, so it writes the links itself.
        write_links_or_clear(&mut txn, note_id, &links::scan(body), writer).await;
        txn.commit().await?;
        self.db.moved();
        Ok(())
    }

    /// For clients without a doc, such as REST. Clients with a doc generate their own id and call
    /// [`Docs::open_creatable`] instead.
    pub async fn create_note(&self, new: NewNote) -> Result<Note, DocsError> {
        self.create_note_as(new, false).await
    }

    pub async fn create_note_as(&self, new: NewNote, private: bool) -> Result<Note, DocsError> {
        let new = NewNote {
            tags: tags::admit(&[], &new.tags),
            ..new
        };
        let note = notes::create_as(&self.db, new, private).await?;
        let writer = Writer::User(&note.owner);
        // The row's commit resolved the waiting links whether or not the seed succeeds.
        let seeded = self
            .seed_as(&note.id, &note.title, &note.body, &note.tags, writer)
            .await;
        if !private {
            self.tell_linkers(&note.id).await;
        }
        seeded?;
        // The seed is this body, at the first seq of a log that was empty.
        Ok(Note {
            seq: Some(UpdateSeq(0)),
            ..note
        })
    }

    /// `NoSuchDoc` from here means the note row is gone.
    pub async fn open_seeded(&self, note_id: &str) -> Result<Arc<OpenDoc>, DocsError> {
        match self.open(note_id).await {
            Err(DocsError::NoSuchDoc { .. }) => {
                let note = notes::get_unscoped(&self.db, note_id)
                    .await?
                    .ok_or_else(|| no_such_doc(note_id))?;
                // A provisional doc can be open for an id that `crate::encrypted::push` then
                // created.
                if note.encrypted {
                    return Err(encrypted(note_id));
                }
                self.seed(&note.id, &note.title, &note.body, &note.tags)
                    .await?;
                self.open(note_id).await
            }
            other => other,
        }
    }

    /// Only for a caller whose client asked to create the note. Any other open of an unknown id
    /// must 404, or a mistyped note URL would create a note.
    pub async fn open_creatable(
        &self,
        note_id: &str,
        owner: &str,
    ) -> Result<Arc<OpenDoc>, DocsError> {
        self.open_creatable_as(note_id, owner, false).await
    }

    /// `private` changes nothing for a note that has a row.
    pub async fn open_creatable_as(
        &self,
        note_id: &str,
        owner: &str,
        private: bool,
    ) -> Result<Arc<OpenDoc>, DocsError> {
        // Unscoped, so another owner's id never opens a provisional doc that would shadow their
        // note.
        let doc = match self.open_seeded(note_id).await {
            Err(DocsError::NoSuchDoc { .. }) => self.open_provisional(note_id, owner).await?,
            // Anyone but the owner gets the error for an id that no note has.
            Err(error @ DocsError::Encrypted { .. }) => {
                let own: Option<i64> =
                    sqlx::query_scalar("SELECT 1 FROM notes WHERE id = ?1 AND owner = ?2")
                        .bind(note_id)
                        .bind(owner)
                        .fetch_optional(&self.db.readers)
                        .await?;
                return Err(own.map_or_else(|| no_such_doc(note_id), |_| error));
            }
            other => other?,
        };
        if doc.owner != owner {
            return Err(no_such_doc(note_id));
        }
        if private {
            doc.private.store(true, Ordering::Relaxed);
        }
        Ok(doc)
    }

    pub async fn seed_missing(&self) -> Result<u64, DocsError> {
        // Rows are loaded one at a time to bound startup memory.
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM notes n \
             WHERE n.encrypted = 0 AND NOT EXISTS (SELECT 1 FROM updates u WHERE u.note_id = n.id)",
        )
        .fetch_all(&self.db.readers)
        .await?;
        let mut seeded = 0;
        for id in ids {
            let Some(note) = notes::get_unscoped(&self.db, &id).await? else {
                continue;
            };
            tracing::info!(note_id = %id, "seeding doc for pre-doc note");
            match self
                .seed(&note.id, &note.title, &note.body, &note.tags)
                .await
            {
                // Deleted or encrypted since the read above.
                Err(DocsError::NoSuchDoc { .. } | DocsError::Encrypted { .. }) => continue,
                other => other?,
            }
            seeded += 1;
        }
        Ok(seeded)
    }

    /// Returns how many notes it tried, including those whose write failed again.
    pub async fn reconcile(&self) -> Result<u64, DocsError> {
        let stale: Vec<(String, UpdateSeq)> = sqlx::query_as(
            "SELECT n.id, u.head FROM notes n \
             JOIN (SELECT note_id, MAX(seq) AS head FROM updates GROUP BY note_id) u \
               ON u.note_id = n.id \
             WHERE n.encrypted = 0 AND (n.indexed_seq IS NULL OR n.indexed_seq < u.head)",
        )
        .fetch_all(&self.db.readers)
        .await?;
        let mut fixed = 0;
        for (note_id, head) in stale {
            tracing::info!(%note_id, head = head.0, "reconciling stale mirror");
            let already_open = self.open.lock().await.get(&note_id).cloned();
            match already_open {
                Some(doc) => match doc.lock().await {
                    Ok(state) => self.index(&note_id, &state, Origin::Edit).await,
                    // The doc refuses edits; whoever opens it next loads it again.
                    Err(_) => false,
                },
                // Loaded, not registered, so reconciling doesn't keep the whole stale set in
                // memory.
                None => match self.load(&note_id).await {
                    Ok((_, state)) => self.index(&note_id, &state, Origin::Edit).await,
                    // Deleted or encrypted since the scan.
                    Err(DocsError::NoSuchDoc { .. } | DocsError::Encrypted { .. }) => continue,
                    Err(error) => return Err(error),
                },
            };
            fixed += 1;
        }
        Ok(fixed)
    }

    /// A titled note gets its row title typed into the doc, so links to it keep resolving. The row
    /// title is unique, and a derived one may not be.
    pub async fn title_drafts(&self) -> Result<TitlePass, DocsError> {
        let stamped: Option<String> =
            sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'title_rule'")
                .fetch_optional(&self.db.readers)
                .await?;
        if stamped.as_deref() == Some(TITLE_RULE) {
            return Ok(TitlePass::default());
        }
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id, title FROM notes WHERE titled = 1 AND encrypted = 0")
                .fetch_all(&self.db.readers)
                .await?;
        let mut pass = TitlePass {
            ran: true,
            ..TitlePass::default()
        };
        for (note_id, title) in rows {
            match self.title_draft(&note_id, &title).await {
                Ok(None) => {}
                Ok(Some(true)) => pass.titled += 1,
                Ok(Some(false)) => pass.drafted += 1,
                Err(error) => {
                    tracing::error!(%note_id, %error, "title pass could not write the note");
                    pass.skipped += 1;
                }
            }
        }
        if pass.skipped == 0 {
            sqlx::query(
                "INSERT INTO index_state (key, value) VALUES ('title_rule', ?1) \
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            )
            .bind(TITLE_RULE)
            .execute(&self.db.writer)
            .await?;
        }
        Ok(pass)
    }

    /// `None` when the doc already has a typed title; `Some(true)` when it got `title`, and
    /// `Some(false)` when it became a draft.
    async fn title_draft(&self, note_id: &str, title: &str) -> Result<Option<bool>, DocsError> {
        let resident = self.is_open(note_id).await;
        let doc = self.open_seeded(note_id).await?;
        let mut state = doc.lock().await?;
        let mirror = derive_mirror(&state);
        let typed = if mirror.given.is_some() {
            Ok(None)
        } else if title_line(&mirror.body).is_none() {
            if self.index(note_id, &state, Origin::Rewrite).await {
                Ok(Some(false))
            } else {
                Err(DocsError::Rejected {
                    note_id: note_id.to_owned(),
                    reason: "the mirror write failed".to_owned(),
                })
            }
        } else {
            state.dirty = true;
            let ydoc = state.awareness.doc();
            let meta = ydoc.get_or_insert_map(META);
            let (blob, clients, changed) = {
                let mut txn = ydoc.transact_mut();
                meta.insert(&mut txn, "title", Any::from(title));
                txn.commit();
                let changed = update_changed_the_doc(&txn);
                (txn.encode_update_v1(), hands::advanced(&txn), changed)
            };
            let row = Row {
                blob: &blob,
                hand: &doc.owner,
                clients,
            };
            self.commit(
                &doc,
                state,
                &[row],
                changed,
                Origin::Rewrite,
                Writer::Server(None),
            )
            .await
            .map(|_| Some(true))
        };
        if !resident {
            self.evict(&doc).await;
        }
        typed
    }

    pub async fn record_markers(&self) -> Result<Option<u64>, DocsError> {
        let stamped: Option<String> =
            sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'taken_by'")
                .fetch_optional(&self.db.readers)
                .await?;
        if stamped.is_some() {
            return Ok(None);
        }
        let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM notes WHERE encrypted = 0")
            .fetch_all(&self.db.readers)
            .await?;
        let mut recorded = 0;
        for id in ids {
            let (taken, head) = match self.load(&id).await {
                Ok((_, state)) => (derive_mirror(&state).taken, state.last_seq),
                // Deleted or encrypted since the scan.
                Err(DocsError::NoSuchDoc { .. } | DocsError::Encrypted { .. }) => continue,
                Err(error) => return Err(error),
            };
            // A commit since the load has recorded its own marker, which is newer.
            let written = sqlx::query(
                "UPDATE notes SET taken_by = ?2 WHERE id = ?1 AND taken_by IS NOT ?2 \
                 AND ?3 = (SELECT MAX(seq) FROM updates WHERE note_id = ?1)",
            )
            .bind(&id)
            .bind(taken)
            .bind(head)
            .execute(&self.db.writer)
            .await?;
            recorded += written.rows_affected();
        }
        sqlx::query("INSERT OR IGNORE INTO index_state (key, value) VALUES ('taken_by', '1')")
            .execute(&self.db.writer)
            .await?;
        Ok(Some(recorded))
    }

    /// Skips the snapshot; the log has the commit, and the cadence bounds the replay.
    pub(crate) async fn evict(&self, doc: &Arc<OpenDoc>) {
        let mut open = self.open.lock().await;
        // Two refs are the map's and the caller's; a third means a task could still write through
        // the doc.
        if doc.connections.load(Ordering::Relaxed) == 0 && Arc::strong_count(doc) == 2 {
            deregister(&mut open, doc);
        }
    }

    pub async fn evict_idle(&self, idle: Duration) {
        let mut open = self.open.lock().await;
        let now = Instant::now();
        let candidates: Vec<Arc<OpenDoc>> = open
            .values()
            .filter(|doc| {
                doc.connections.load(Ordering::Relaxed) == 0
                    && now.duration_since(*doc.last_used.lock().expect("last_used lock poisoned"))
                        >= idle
            })
            .cloned()
            .collect();
        for doc in candidates {
            self.flush(&doc).await;
            // Two refs are the map's and this clone. A third is a task that could still write
            // through the doc, and evicting would fork the note into two live docs. The map lock
            // keeps new refs out.
            if doc.connections.load(Ordering::Relaxed) == 0 && Arc::strong_count(&doc) == 2 {
                open.remove(&doc.note_id);
            }
        }
    }

    pub async fn flush_all(&self) {
        let docs: Vec<Arc<OpenDoc>> = self.open.lock().await.values().cloned().collect();
        for doc in docs {
            self.flush(&doc).await;
        }
    }

    async fn flush(&self, doc: &OpenDoc) {
        let mut state = doc.state.lock().await;
        if state.since_snapshot > 0 {
            self.write_snapshot(&doc.note_id, &mut state).await;
        }
    }

    pub async fn open_count(&self) -> usize {
        self.open.lock().await.len()
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;
    use crate::db::{self, Db};
    use crate::links::tests::tricky_text;
    use crate::notes::{self, NewNote};

    const OWNER: &str = "owner";

    impl Docs {
        async fn update_doc(
            &self,
            doc: &Arc<OpenDoc>,
            changes: &UpdateNote,
            rights: &Rights,
        ) -> Result<UpdateSeq, DocsError> {
            let state = doc.lock().await?;
            self.update_note_locked(doc, state, changes, rights).await
        }
    }

    async fn engine_db() -> (Arc<Docs>, Db, tempfile::TempDir) {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        (Arc::new(Docs::new(db.clone())), db, guard)
    }

    /// A note row with no log.
    async fn placeholder_note(db: &Db, title: &str, body: &str) -> Note {
        notes::create(
            db,
            NewNote {
                owner: OWNER.to_owned(),
                title: title.to_owned(),
                body: body.to_owned(),
                tags: Vec::new(),
            },
        )
        .await
        .unwrap()
    }

    async fn seeded_note(docs: &Docs, title: &str, body: &str) -> String {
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

    async fn replica(doc: &Arc<OpenDoc>) -> yrs::Doc {
        let frame = doc.sync_step2_for(&StateVector::default()).await.unwrap();
        let client = yrs::Doc::new();
        apply_frame(&client, &frame);
        client
    }

    fn apply_frame(client: &yrs::Doc, frame: &[u8]) {
        let mut decoder = yrs::updates::decoder::DecoderV1::from(frame);
        for message in yrs::sync::MessageReader::new(&mut decoder) {
            if let Message::Sync(SyncMessage::SyncStep2(update) | SyncMessage::Update(update)) =
                message.unwrap()
            {
                client
                    .transact_mut()
                    .apply_update(Update::decode_v1(&update).unwrap())
                    .unwrap();
            }
        }
    }

    fn edit<F>(client: &yrs::Doc, f: F) -> Vec<u8>
    where
        F: FnOnce(&mut yrs::TransactionMut),
    {
        let before = client.transact().state_vector();
        f(&mut client.transact_mut());
        client.transact().encode_state_as_update_v1(&before)
    }

    fn insert_text(client: &yrs::Doc, index: u32, chunk: &str) -> Vec<u8> {
        let text = client.get_or_insert_text(CONTENT);
        edit(client, |txn| text.insert(txn, index, chunk))
    }

    fn body_of(doc: &yrs::Doc) -> String {
        let txn = doc.transact();
        txn.get_text(CONTENT)
            .map(|text| text.get_string(&txn))
            .unwrap_or_default()
    }

    async fn body_text(doc: &Arc<OpenDoc>) -> String {
        body_of(doc.state.lock().await.awareness.doc())
    }

    async fn log_len(db: &Db, note_id: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM updates WHERE note_id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn indexed_seq(db: &Db, note_id: &str) -> Option<UpdateSeq> {
        sqlx::query_scalar("SELECT indexed_seq FROM notes WHERE id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn seed_builds_the_doc_from_the_note() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Seeded", "hello doc").await;

        assert_eq!(log_len(&db, &id).await, 1);
        assert_eq!(indexed_seq(&db, &id).await, Some(UpdateSeq(0)));
        let doc = docs.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "hello doc");
    }

    #[tokio::test]
    async fn seed_is_idempotent() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Once", "body").await;
        // A retried seed with different content must not fork the doc.
        docs.seed(&id, "Once", "other body", &[]).await.unwrap();
        assert_eq!(log_len(&db, &id).await, 1);
        let doc = docs.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "body");
    }

    #[tokio::test]
    async fn seed_without_note_row_is_no_such_doc() {
        let (docs, _db, _guard) = engine_db().await;
        let err = docs.seed("no-such-id", "t", "b", &[]).await.unwrap_err();
        assert!(matches!(err, DocsError::NoSuchDoc { .. }));
    }

    async fn mirror_cursor(db: &Db) -> MirrorSeq {
        sqlx::query_scalar("SELECT seq FROM mirror_cursor WHERE id = 0")
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn mirror_seq(db: &Db, note_id: &str) -> MirrorSeq {
        sqlx::query_scalar("SELECT mirror_seq FROM notes WHERE id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn mirror_writes_stamp_a_seq_and_seeding_does_not() {
        let (docs, db, _guard) = engine_db().await;
        let note = placeholder_note(&db, "Placeholder", "text").await;
        let created = mirror_cursor(&db).await;
        assert_eq!(mirror_seq(&db, &note.id).await, created);

        docs.seed(&note.id, &note.title, &note.body, &note.tags)
            .await
            .unwrap();
        assert_eq!(mirror_cursor(&db).await, created);
        assert_eq!(mirror_seq(&db, &note.id).await, created);

        let doc = docs.open(&note.id).await.unwrap();
        docs.update_doc(
            &doc,
            &UpdateNote {
                body: Some("edited".into()),
                ..Default::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let edited = mirror_cursor(&db).await;
        assert!(edited > created);
        assert_eq!(mirror_seq(&db, &note.id).await, edited);
    }

    #[tokio::test]
    async fn open_without_log_is_no_such_doc() {
        let (docs, db, _guard) = engine_db().await;
        let note = placeholder_note(&db, "Placeholder-only", "").await;
        let err = docs.open(&note.id).await.unwrap_err();
        assert!(matches!(err, DocsError::NoSuchDoc { .. }));
        assert!(matches!(
            docs.open("missing-entirely").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
    }

    #[tokio::test]
    async fn updates_persist_and_reload_across_engines() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Persist", "start").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 5, " and more"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(body_text(&doc).await, "start and more");

        let fresh = Docs::new(db.clone());
        let doc = fresh.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "start and more");
    }

    #[tokio::test]
    async fn updates_refresh_the_mirror_and_fts() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Mirror", "original text").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        let text = client.get_or_insert_text(CONTENT);
        let blob = edit(&client, |txn| {
            let len = u32::try_from(text.get_string(txn).len()).unwrap();
            text.remove_range(txn, 0, len);
            text.insert(txn, 0, "replacement wording");
        });
        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
            .await
            .unwrap();

        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.body, "replacement wording");
        assert_eq!(indexed_seq(&db, &id).await, Some(UpdateSeq(1)));
        // The mirror write fires the FTS triggers.
        let hits = notes::search(&db, OWNER, "replacement").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert!(
            notes::search(&db, OWNER, "original")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn meta_title_and_tags_flow_to_the_mirror() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Old title", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        let meta = client.get_or_insert_map(META);
        let blob = edit(&client, |txn| {
            meta.insert(txn, "title", Any::from("New title"));
            meta.insert(txn, "tags", Any::from(vec![Any::from("method")]));
        });
        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
            .await
            .unwrap();

        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.title, "New title");
        assert_eq!(note.tags, vec!["method"]);
    }

    async fn sessions(db: &Db, id: &str) -> Vec<(String, i64)> {
        sqlx::query_as(
            "SELECT user_id, sessions FROM edit_sessions WHERE note_id = ?1 ORDER BY user_id",
        )
        .bind(id)
        .fetch_all(&db.readers)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn each_person_edits_in_sessions_of_their_own() {
        async fn last_wrote(db: &Db, user: &str, minutes_ago: i64) {
            sqlx::query(&format!(
                "UPDATE edit_sessions \
                 SET last_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-{minutes_ago} minutes') \
                 WHERE user_id = ?1"
            ))
            .bind(user)
            .execute(&db.writer)
            .await
            .unwrap();
        }

        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Tidepools", "low tide").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        for rights in [Rights::owner(OWNER), finder(), finder()] {
            let blob = edit(&client, |txn| text.insert(txn, 0, "x"));
            docs.apply_update(&doc, &blob, &rights).await.unwrap();
        }
        assert_eq!(
            sessions(&db, &id).await,
            vec![("bob".into(), 1), (OWNER.into(), 1)]
        );

        last_wrote(&db, OWNER, 31).await;
        last_wrote(&db, "bob", 29).await;
        for rights in [Rights::owner(OWNER), finder()] {
            let blob = edit(&client, |txn| text.insert(txn, 0, "x"));
            docs.apply_update(&doc, &blob, &rights).await.unwrap();
        }
        assert_eq!(
            sessions(&db, &id).await,
            vec![("bob".into(), 1), (OWNER.into(), 2)]
        );
        assert_eq!(notes::meta(&db, OWNER, &id).await.unwrap().edits, 3);

        // A rename's rewrite is the server's write, and counts for nobody.
        let other = seeded_note(&docs, "Rockpools", "see [[Tidepools]]").await;
        let referrer = docs.open(&other).await.unwrap();
        last_wrote(&db, OWNER, 31).await;
        docs.rewrite_referrer(&referrer, "Tidepools", "Tide pools", "bob")
            .await
            .unwrap();
        assert_eq!(log_len(&db, &other).await, 2);
        assert_eq!(sessions(&db, &other).await, vec![(OWNER.into(), 1)]);
    }

    #[tokio::test]
    async fn empty_update_is_not_logged() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Quiet", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let before = notes::get(&db, OWNER, &id).await.unwrap().unwrap();

        let empty = Update::default().encode_v1();
        let seq = docs
            .apply_update(&doc, &empty, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(seq, UpdateSeq(0));
        assert_eq!(log_len(&db, &id).await, 1);
        let after = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(after.updated_at, before.updated_at);
    }

    #[tokio::test]
    async fn reconnect_after_a_deletion_does_not_bump() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Edited", "hello world").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        let text = client.get_or_insert_text(CONTENT);
        let deletion = edit(&client, |txn| text.remove_range(txn, 5, 6));
        docs.apply_update(&doc, &deletion, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "hello");
        let before = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        let log_before = log_len(&db, &id).await;

        let server_sv = {
            let state = doc.state.lock().await;
            state.awareness.doc().transact().state_vector()
        };
        let reply = client.transact().encode_state_as_update_v1(&server_sv);
        assert_ne!(
            reply,
            Update::default().encode_v1(),
            "delete set makes it non-empty"
        );
        docs.apply_update(&doc, &reply, &Rights::owner(OWNER))
            .await
            .unwrap();

        let after = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(
            after.updated_at, before.updated_at,
            "mere reconnect bumped updated_at"
        );
        assert_eq!(
            log_len(&db, &id).await,
            log_before,
            "mere reconnect appended a log row"
        );
    }

    #[tokio::test]
    async fn garbage_update_is_quarantined_not_applied() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Sturdy", "body").await;
        let doc = docs.open(&id).await.unwrap();

        let err = docs
            .apply_update(&doc, b"not a yrs update", &Rights::owner(OWNER))
            .await
            .unwrap_err();
        assert!(matches!(err, DocsError::Rejected { .. }));
        assert_eq!(docs.quarantined_count().await.unwrap(), 1);
        assert_eq!(log_len(&db, &id).await, 1);
        assert_eq!(body_text(&doc).await, "body");
    }

    fn char_at(client: &yrs::Doc, index: u32) -> yrs::ID {
        let text = client.get_or_insert_text(CONTENT);
        let txn = client.transact();
        *text
            .sticky_index(&txn, index, Assoc::After)
            .unwrap()
            .id()
            .unwrap()
    }

    fn any_after(client: &yrs::Doc, index: u32) -> Vec<u8> {
        any_at(0, client, index)
    }

    fn any_at(clock: u32, client: &yrs::Doc, index: u32) -> Vec<u8> {
        use yrs::updates::encoder::Encoder;
        ingress::item_at(clock, char_at(client, index), 8, |e| {
            e.write_len(1);
            e.write_any(&Any::from("x"));
        })
    }

    #[tokio::test]
    async fn an_any_that_parked_is_measured_when_a_later_update_integrates_it() {
        use yrs::encoding::write::Write;
        let (docs, _db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Parked", "ab").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let waits = any_at(1, &client, 0);
        let first = ingress::item_after(char_at(&client, 0), 4, |e| e.write_string("c"));

        docs.apply_update(&doc, &waits, &Rights::owner(OWNER))
            .await
            .unwrap();
        let err = docs
            .apply_update(&doc, &first, &Rights::owner(OWNER))
            .await
            .unwrap_err();
        assert!(matches!(err, DocsError::Rejected { .. }), "{err:?}");
        assert_eq!(docs.open_count().await, 0);
        let doc = docs.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "ab");
        let state = doc.state.lock().await;
        assert_eq!(ingress::gap(&state.awareness.doc().transact()), 0);
    }

    #[tokio::test]
    async fn an_update_a_browser_cannot_decode_is_quarantined_before_it_applies() {
        use yrs::encoding::write::Write;
        use yrs::{Array, MapPrelim};
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Sturdy", "ab").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let list = client.get_or_insert_array("list");
        let wide_ref = ingress::item_after(char_at(&client, 0), 0x14, |e| {
            e.write_string("hi");
        });
        let moved = edit(&client, |txn| {
            list.insert_range(txn, 0, [1, 2]);
            list.move_to(txn, 0, 2);
        });
        let nested = edit(&client, |txn| {
            list.insert(txn, 0, MapPrelim::default());
        });

        for blob in [wide_ref, moved, nested] {
            let err = docs
                .apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap_err();
            assert!(matches!(err, DocsError::Rejected { .. }), "{err:?}");
        }
        assert_eq!(docs.quarantined_count().await.unwrap(), 3);
        assert_eq!(log_len(&db, &id).await, 1);
        assert_eq!(docs.open_count().await, 1);
        assert_eq!(body_text(&doc).await, "ab");
    }

    #[tokio::test]
    async fn an_any_in_the_text_is_quarantined_but_one_already_there_takes_edits() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Wide", "ab").await;
        let doc = docs.open(&id).await.unwrap();
        let any = any_after(&replica(&doc).await, 0);
        let err = docs
            .apply_update(&doc, &any, &Rights::owner(OWNER))
            .await
            .unwrap_err();
        assert!(matches!(err, DocsError::Rejected { .. }), "{err:?}");
        assert_eq!(docs.quarantined_count().await.unwrap(), 1);
        assert_eq!(log_len(&db, &id).await, 1);
        assert_eq!(docs.open_count().await, 0);

        sqlx::query("INSERT INTO updates (note_id, seq, update_blob, ts) VALUES (?1, 1, ?2, '')")
            .bind(&id)
            .bind(&any)
            .execute(&db.writer)
            .await
            .unwrap();
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        // A text delete skips the item, so only a delete set that lists its id removes it.
        let mut item = yrs::IdSet::new();
        item.insert(yrs::ID::new(ClientID::new(7), 0), 1);
        let mut deletion = vec![0];
        deletion.extend(item.encode_v1());
        for blob in [
            set_title(&client, "Wider"),
            insert_text(&client, 0, "z"),
            deletion,
        ] {
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
        }
        assert_eq!(body_text(&doc).await, "zab");
        let state = doc.state.lock().await;
        let txn = state.awareness.doc().transact();
        assert_eq!(ingress::gap(&txn), 0);
    }

    #[tokio::test]
    async fn update_for_deleted_note_is_quarantined_and_doc_discarded() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Doomed", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let mut frames = doc.subscribe();

        // Deleting the note cascades the log away while the doc is open.
        assert!(notes::delete(&db, OWNER, &id).await.unwrap());
        let err = docs
            .apply_update(
                &doc,
                &insert_text(&client, 0, "late"),
                &Rights::owner(OWNER),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, DocsError::Rejected { .. }));
        assert_eq!(docs.quarantined_count().await.unwrap(), 1);
        assert_eq!(docs.open_count().await, 0);
        assert_eq!(frames.recv().await.unwrap(), Vec::<u8>::new());
    }

    async fn doc_taken(doc: &Arc<OpenDoc>) -> Option<Taken> {
        let client = replica(doc).await;
        let meta = client.get_or_insert_map(META);
        Taken::read(&meta, &client.transact())
    }

    async fn held_by(db: &Db, title: &str) -> Option<Taken> {
        Some(Taken {
            title: title.to_owned(),
            id: seeded_id(db, title).await,
            owner: OWNER.to_owned(),
        })
    }

    #[tokio::test]
    async fn a_rename_onto_a_taken_title_keeps_the_row_and_marks_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Taken", "a-body").await;
        let id = seeded_note(&docs, "Mine", "b-body").await;
        seeded_note(&docs, "Source", "see [[Mine]]").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        let blob = set_title(&client, "Taken");
        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
            .await
            .unwrap();

        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.title, "Mine");
        assert!(note.titled);
        assert_eq!(note.body, "b-body");
        assert!(journal(&db).await.is_empty());
        assert_eq!(seeded_id(&db, "Mine").await, id);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Taken"));
        assert_eq!(doc_taken(&doc).await, held_by(&db, "Taken").await);
        // The marker is its own commit, and the next edit doesn't write a marker again.
        let head = UpdateSeq(log_len(&db, &id).await - 1);
        assert_eq!(indexed_seq(&db, &id).await, Some(head));
        assert_eq!(docs.reconcile().await.unwrap(), 0);
        let client = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&client, 0, "x"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(log_len(&db, &id).await, head.0 + 2);
        let marker = logged(&db, &id, head).await;
        assert_eq!(inserts(&marker), [live_id(&doc).await]);
        assert_every_insert_mapped(&db, &id, UpdateSeq::NONE).await;
    }

    /// The next commit is a finder's, and it still takes the title.
    #[tokio::test]
    async fn a_freed_title_is_taken_by_the_next_commit() {
        let (docs, db, _guard) = engine_db().await;
        let holder = seeded_note(&docs, "Tidepools", "").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(Some("Tidepools"), "anemones"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert!(doc_taken(&doc).await.is_some());

        docs.update_doc(
            &docs.open(&holder).await.unwrap(),
            &retitle("Rockpools"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        // Nobody has edited the note since, so it's still a draft.
        assert!(
            !notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .titled
        );

        let client = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&client, 8, "!"), &finder())
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Tidepools");
        assert!(note.titled);
        assert_eq!(doc_taken(&doc).await, None);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Tidepools"));
    }

    #[tokio::test]
    async fn a_deleted_holder_frees_its_title() {
        let (docs, db, _guard) = engine_db().await;
        let holder = seeded_note(&docs, "Tidepools", "").await;
        let id = seeded_note(&docs, "Mine", "b-body").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &set_title(&client, "tidepools"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            doc_taken(&doc).await,
            Some(Taken {
                title: "tidepools".into(),
                id: holder.clone(),
                owner: OWNER.into(),
            })
        );

        assert!(notes::delete(&db, OWNER, &holder).await.unwrap());
        let client = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&client, 0, "x"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.title, "tidepools");
        assert_eq!(doc_taken(&doc).await, None);
    }

    #[tokio::test]
    async fn a_vacant_title_clears_the_marker() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Tidepools", "").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(Some("Tidepools"), "anemones"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert!(doc_taken(&doc).await.is_some());

        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Anemones"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Anemones");
        assert!(note.titled);
        assert_eq!(doc_taken(&doc).await, None);
    }

    async fn seeded_id(db: &Db, title: &str) -> String {
        notes::holder(&db.readers, title, None, None)
            .await
            .unwrap()
            .unwrap()
            .0
    }

    fn doc_from(update: &[u8]) -> yrs::Doc {
        let doc = yrs::Doc::new();
        apply_blob(&mut doc.transact_mut(), update).unwrap();
        doc
    }

    fn text_of(doc: &yrs::Doc) -> String {
        let txn = doc.transact();
        txn.get_text(CONTENT)
            .map(|text| text.get_string(&txn))
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn state_at_rebuilds_each_seq_across_a_snapshot() {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let docs = Docs::with_snapshot_every(db.clone(), 2);
        let _guard = guard;
        let id = seeded_note(&docs, "Versions", "").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        for chunk in ["a", "b", "c", "d", "e"] {
            let blob = insert_text(&client, 0, chunk);
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
        }

        for (seq, want) in [(0, ""), (1, "a"), (2, "ba"), (3, "cba"), (5, "edcba")] {
            let state = docs.state_at(&id, UpdateSeq(seq)).await.unwrap();
            assert_eq!(text_of(&doc_from(&state)), want, "seq {seq}");
        }
        let now = docs.state_at(&id, UpdateSeq(i64::MAX)).await.unwrap();
        assert_eq!(text_of(&doc_from(&now)), "edcba");
        assert!(matches!(
            docs.state_at("01nonexistentnote000000000", UpdateSeq(0))
                .await,
            Err(DocsError::NoSuchDoc { .. })
        ));
    }

    async fn edited_note(docs: &Docs, changes: &[(u32, u32, &str)]) -> String {
        let id = seeded_note(docs, "Sittings", "").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        for &(at, removed, inserted) in changes {
            let blob = edit(&client, |txn| {
                text.remove_range(txn, at, removed);
                text.insert(txn, at, inserted);
            });
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
        }
        id
    }

    async fn date_rows(db: &Db, note_id: &str, ts: &[&str]) {
        for (seq, ts) in (0_i64..).zip(ts) {
            sqlx::query("UPDATE updates SET ts = ?3 WHERE note_id = ?1 AND seq = ?2")
                .bind(note_id)
                .bind(seq)
                .bind(ts)
                .execute(&db.writer)
                .await
                .unwrap();
        }
    }

    fn holds(update: &[u8], word: &str) -> bool {
        update.windows(word.len()).any(|w| w == word.as_bytes())
    }

    #[tokio::test]
    async fn history_breaks_sittings_at_pauses_over_30_minutes() {
        let (docs, db, _guard) = engine_db().await;
        let id = edited_note(&docs, &[(0, 0, "a"), (1, 0, "b"), (2, 0, "c")]).await;
        date_rows(
            &db,
            &id,
            &[
                "2026-09-24T09:00:00.000Z",
                "2026-09-24T09:20:00.000Z",
                "2026-09-24T09:50:00.000Z",
                "2026-09-24T10:20:00.001Z",
            ],
        )
        .await;

        let sittings = docs.history(&id, UpdateSeq::NONE).await.unwrap();
        let ats: Vec<u64> = sittings.iter().map(|sitting| sitting.at).collect();
        assert_eq!(ats, [1_790_240_400, 1_790_245_200]);
        let doc = yrs::Doc::new();
        let bodies: Vec<String> = (sittings.iter())
            .map(|sitting| {
                apply_blob(&mut doc.transact_mut(), &sitting.update).unwrap();
                text_of(&doc)
            })
            .collect();
        assert_eq!(bodies, ["ab", "abc"]);
    }

    #[tokio::test]
    async fn a_sitting_merges_its_rows() {
        let (docs, db, _guard) = engine_db().await;
        let changes = [
            (0, 0, "hello"),
            (5, 0, " world"),
            (0, 6, ""),
            (0, 0, "big "),
            (4, 2, ""),
            (7, 0, "!"),
        ];
        let id = edited_note(&docs, &changes).await;
        date_rows(
            &db,
            &id,
            &[
                "2026-09-24T09:00:00.000Z",
                "2026-09-24T09:01:00.000Z",
                "2026-09-24T09:02:00.000Z",
                "2026-09-24T11:00:00.000Z",
                "2026-09-24T11:05:00.000Z",
                "2026-09-24T14:00:00.000Z",
                "2026-09-24T14:01:00.000Z",
            ],
        )
        .await;

        for (after, lasts) in [(UpdateSeq::NONE, &[2, 4, 6][..]), (UpdateSeq(2), &[4, 6])] {
            let doc = yrs::Doc::new();
            if after != UpdateSeq::NONE {
                let base = docs.state_at(&id, after).await.unwrap();
                apply_blob(&mut doc.transact_mut(), &base).unwrap();
            }
            let sittings = docs.history(&id, after).await.unwrap();
            assert_eq!(sittings.len(), lasts.len(), "after {after:?}");
            for (sitting, &last) in sittings.iter().zip(lasts) {
                apply_blob(&mut doc.transact_mut(), &sitting.update).unwrap();
                let want = doc_from(&docs.state_at(&id, UpdateSeq(last)).await.unwrap());
                assert_eq!(text_of(&doc), text_of(&want), "after {after:?}, seq {last}");
            }
        }
    }

    #[tokio::test]
    async fn a_long_sitting_keeps_every_insert() {
        let (docs, _db, _guard) = engine_db().await;
        let mut changes = Vec::new();
        let words: Vec<String> = (0..150).map(|i| format!("w{i:03} ")).collect();
        for (i, word) in words.iter().enumerate() {
            changes.push((0, 0, word.as_str()));
            if i % 3 == 2 {
                changes.push((0, 5, ""));
            }
        }
        let id = edited_note(&docs, &changes).await;

        let sittings = docs.history(&id, UpdateSeq::NONE).await.unwrap();
        assert_eq!(sittings.len(), 1);
        let update = &sittings[0].update;
        assert!(words.iter().all(|word| holds(update, word)));
        let now = doc_from(&docs.state_at(&id, UpdateSeq(i64::MAX)).await.unwrap());
        assert_eq!(text_of(&doc_from(update)), text_of(&now));
    }

    #[tokio::test]
    async fn the_history_rows_range_the_primary_key() {
        let (_docs, db, _guard) = engine_db().await;
        let plan: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {HISTORY_ROWS}"))
                .fetch_all(&db.readers)
                .await
                .unwrap();
        let plan: Vec<String> = plan.into_iter().map(|row| row.3).collect();
        assert!(
            plan.len() == 1
                && plan[0].starts_with("SEARCH updates USING ")
                && plan[0].ends_with("(note_id=? AND seq>?)"),
            "{plan:?}"
        );
    }

    #[tokio::test]
    async fn a_finders_history_starts_at_their_access() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Diary", "the plan").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        let typed = edit(&client, |txn| text.insert(txn, 8, " secret"));
        let deleted = edit(&client, |txn| text.remove_range(txn, 8, 7));
        for blob in [typed, deleted] {
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
        }
        let mut txn = db.writer.begin().await.unwrap();
        access::grant(&mut txn, &id, "bob", Via::Follow, None)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        let later = edit(&client, |txn| text.insert(txn, 8, " later"));
        docs.apply_update(&doc, &later, &Rights::owner(OWNER))
            .await
            .unwrap();

        let first = access::first_seq(&db.readers, "bob", &id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first, UpdateSeq(2));
        let base = docs.state_at(&id, first).await.unwrap();
        assert!(!holds(&base, "secret"));
        let sittings = docs.history(&id, first).await.unwrap();
        assert_eq!(sittings.len(), 1);
        let rows = Update::decode_v1(&later).unwrap().insertions(true);
        let sitting = Update::decode_v1(&sittings[0].update).unwrap();
        assert_eq!(sitting.insertions(true), rows);
        let found = doc_from(&base);
        apply_blob(&mut found.transact_mut(), &sittings[0].update).unwrap();
        assert_eq!(text_of(&found), "the plan later");

        let owners = docs.history(&id, UpdateSeq::NONE).await.unwrap();
        assert_eq!(owners.len(), 1);
        assert!(holds(&owners[0].update, "secret"));
        let owned = doc_from(&owners[0].update);
        assert_eq!(text_of(&owned), "the plan later");
    }

    #[derive(serde::Deserialize)]
    struct HistoryFixture {
        base: String,
        sittings: Vec<FixtureSitting>,
        answer: String,
    }

    #[derive(serde::Deserialize)]
    struct FixtureSitting {
        at: u64,
        update: String,
    }

    fn unhex(hex: &str) -> Vec<u8> {
        (hex.as_bytes().chunks(2))
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    #[test]
    fn the_history_matches_the_shared_fixture() {
        let fixture: HistoryFixture =
            serde_json::from_str(include_str!("../../web/src/lib/notes/replay-answer.json"))
                .expect("the fixture parses");
        let sittings: Vec<Sitting> = (fixture.sittings.iter())
            .map(|sitting| Sitting {
                at: sitting.at,
                update: unhex(&sitting.update),
            })
            .collect();
        let base = unhex(&fixture.base);
        assert_eq!(encode_history(&base, &sittings), unhex(&fixture.answer));
        let doc = doc_from(&base);
        for sitting in &sittings {
            apply_blob(&mut doc.transact_mut(), &sitting.update).unwrap();
        }
        assert_eq!(text_of(&doc), "Flour, water, yeast.\nMix, wait.\n");
    }

    #[tokio::test]
    async fn an_offline_insert_beside_text_deleted_since_still_lands() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Tombstones", "a b c").await;
        let base = indexed_seq(&db, &id).await.unwrap();
        let doc = docs.open(&id).await.unwrap();

        let other = replica(&doc).await;
        let text = other.get_or_insert_text(CONTENT);
        let deletion = edit(&other, |txn| text.remove_range(txn, 2, 2));
        docs.apply_update(&doc, &deletion, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "a c");

        let offline = doc_from(&docs.state_at(&id, base).await.unwrap());
        assert_eq!(text_of(&offline), "a b c");
        let text = offline.get_or_insert_text(CONTENT);
        let blob = edit(&offline, |txn| text.insert(txn, 3, "X"));
        docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "a Xc");

        // A snapshot keeps the deleted items the insert names, so a cold load agrees.
        let fresh = Docs::new(db.clone());
        let doc = fresh.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "a Xc");
    }

    #[tokio::test]
    async fn snapshots_regenerate_on_cadence() {
        let (db, guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let docs = Docs::with_snapshot_every(db.clone(), 2);
        let _guard = guard;
        let id = seeded_note(&docs, "Snappy", "").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        for chunk in ["a", "b", "c", "d"] {
            let blob = insert_text(&client, 0, chunk);
            docs.apply_update(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
        }
        let (last_seq,): (i64,) =
            sqlx::query_as("SELECT last_seq FROM snapshots WHERE note_id = ?1")
                .bind(&id)
                .fetch_one(&db.readers)
                .await
                .unwrap();
        assert!(
            last_seq >= 2,
            "snapshot after every 2 updates, got {last_seq}"
        );

        let fresh = Docs::new(db.clone());
        let doc = fresh.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "dcba");
    }

    #[tokio::test]
    async fn eviction_flushes_a_snapshot_and_reload_roundtrips() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Idle", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 4, " grows"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        drop(doc);

        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(docs.open_count().await, 0);
        let (last_seq,): (i64,) =
            sqlx::query_as("SELECT last_seq FROM snapshots WHERE note_id = ?1")
                .bind(&id)
                .fetch_one(&db.readers)
                .await
                .unwrap();
        assert_eq!(last_seq, 1);
        let doc = docs.open(&id).await.unwrap();
        assert_eq!(body_text(&doc).await, "body grows");
    }

    #[tokio::test]
    async fn attached_connections_block_eviction() {
        let (docs, _db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Held", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let conn = doc.attach();
        drop(doc);

        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(docs.open_count().await, 1);
        drop(conn);
        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(docs.open_count().await, 0);
    }

    #[tokio::test]
    async fn a_held_doc_reference_blocks_eviction() {
        let (docs, _db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Referenced", "body").await;
        let doc = docs.open(&id).await.unwrap();

        // Evicting now would let a second live doc exist for this note.
        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(docs.open_count().await, 1);
        drop(doc);
        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(docs.open_count().await, 0);
    }

    #[tokio::test]
    async fn reconcile_rederives_a_stale_mirror() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Crashy", "true body").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 0, "the "),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        sqlx::query("UPDATE notes SET body = 'stale', indexed_seq = 0 WHERE id = ?1")
            .bind(&id)
            .execute(&db.writer)
            .await
            .unwrap();

        let fresh = Docs::new(db.clone());
        assert_eq!(fresh.reconcile().await.unwrap(), 1);
        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.body, "the true body");
        assert_eq!(indexed_seq(&db, &id).await, Some(UpdateSeq(1)));
        assert_eq!(fresh.open_count().await, 0);
        assert_eq!(fresh.reconcile().await.unwrap(), 0);
    }

    #[tokio::test]
    async fn broadcast_fans_updates_out_to_subscribers() {
        let (docs, _db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Loud", "").await;
        let doc = docs.open(&id).await.unwrap();
        let client_a = replica(&doc).await;
        let client_b = replica(&doc).await;
        let mut frames = doc.subscribe();

        docs.apply_update(
            &doc,
            &insert_text(&client_a, 0, "hi"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        for frame in drain(&mut frames) {
            apply_frame(&client_b, &frame);
        }
        let text = client_b.get_or_insert_text(CONTENT);
        assert_eq!(text.get_string(&client_b.transact()), "hi");
    }

    proptest! {
        #[test]
        fn a_derived_title_comes_from_the_head_of_the_body(body in tricky_text()) {
            let title = derived_title(&body);
            prop_assert!(!title.is_empty());
            prop_assert!(title.chars().count() <= DERIVED_TITLE_MAX + 1);
            prop_assert!(!title.contains('\n'));
            prop_assert_eq!(title.trim_matches(links::js_space), title.as_str());
            // "untitled" means no line had words, and a later line can still supply some.
            if title != "untitled" {
                prop_assert_eq!(derived_title(&format!("{body}\nlater line")), title);
            }
        }
    }

    #[tokio::test]
    async fn update_note_applies_changes_through_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Before", "one three").await;
        let doc = docs.open(&id).await.unwrap();
        let mut frames = doc.subscribe();

        let seq = docs
            .update_doc(
                &doc,
                &UpdateNote {
                    title: Some("After".into()),
                    body: Some("one two three".into()),
                    tags: Some(vec!["method".into()]),
                },
                &Rights::owner(OWNER),
            )
            .await
            .unwrap();
        assert_eq!(seq, UpdateSeq(1));
        assert_eq!(log_len(&db, &id).await, 2);
        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.title, "After");
        assert_eq!(note.body, "one two three");
        assert_eq!(note.tags, vec!["method"]);
        let client = yrs::Doc::new();
        let sync = doc.sync_step2_for(&StateVector::default()).await.unwrap();
        apply_frame(&client, &sync);
        for frame in drain(&mut frames) {
            apply_frame(&client, &frame);
        }
        let text = client.get_or_insert_text(CONTENT);
        assert_eq!(text.get_string(&client.transact()), "one two three");
    }

    #[tokio::test]
    async fn written_tags_take_the_charset_and_held_ones_keep_their_spelling() {
        let (docs, db, _guard) = engine_db().await;
        // The doc layer would normalize this tag, so seed the row directly.
        let id = notes::create(
            &db,
            NewNote {
                owner: OWNER.to_owned(),
                title: "Log".to_owned(),
                body: String::new(),
                tags: vec!["reading log".into()],
            },
        )
        .await
        .unwrap()
        .id;
        let doc = docs.open_seeded(&id).await.unwrap();
        let tags = [
            "reading log",
            "side project",
            "café",
            "-x",
            "🍄",
            "side-project",
        ];
        docs.update_doc(
            &doc,
            &UpdateNote {
                tags: Some(tags.map(String::from).to_vec()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(note.tags, ["reading log", "side-project", "caf", "x"]);
    }

    #[tokio::test]
    async fn a_created_note_takes_the_charset() {
        let (docs, _db, _guard) = engine_db().await;
        let note = docs
            .create_note(NewNote {
                owner: OWNER.to_owned(),
                title: "Fresh".to_owned(),
                body: String::new(),
                tags: vec!["reading log".into(), "a/b".into()],
            })
            .await
            .unwrap();
        assert_eq!(note.tags, ["reading-log", "ab"]);
    }

    #[tokio::test]
    async fn update_note_noop_appends_nothing() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Still", "body").await;
        let doc = docs.open(&id).await.unwrap();
        let before = notes::get(&db, OWNER, &id).await.unwrap().unwrap();

        let seq = docs
            .update_doc(
                &doc,
                &UpdateNote {
                    title: Some("Still".into()),
                    body: Some("body".into()),
                    tags: None,
                },
                &Rights::owner(OWNER),
            )
            .await
            .unwrap();
        assert_eq!(seq, UpdateSeq(0));
        assert_eq!(log_len(&db, &id).await, 1);
        let after = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
        assert_eq!(after.updated_at, before.updated_at);
    }

    #[tokio::test]
    async fn update_note_to_taken_title_is_rejected_before_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Taken", "").await;
        let id = seeded_note(&docs, "Mine", "").await;
        let doc = docs.open(&id).await.unwrap();

        let err = docs
            .update_doc(
                &doc,
                &UpdateNote {
                    title: Some("taken".into()),
                    ..UpdateNote::default()
                },
                &Rights::owner(OWNER),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            DocsError::Notes(NotesError::DuplicateTitle { title }) if title == "taken"
        ));
        assert_eq!(log_len(&db, &id).await, 1);
        docs.update_doc(
            &doc,
            &UpdateNote {
                title: Some("MINE".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, &id).await.unwrap().unwrap().title,
            "MINE"
        );
    }

    #[tokio::test]
    async fn server_splice_merges_with_a_concurrent_client_edit() {
        let (docs, _db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Merge", "one three").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let stale_edit = insert_text(&client, 9, "!");

        docs.update_doc(
            &doc,
            &UpdateNote {
                body: Some("one two three".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        docs.apply_update(&doc, &stale_edit, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "one two three!");
    }

    async fn list_len(db: &Db) -> usize {
        notes::list(db, OWNER, None).await.unwrap().len()
    }

    /// Ids in the shape a client mints them: canonical lowercase ULIDs.
    const MINTED_A: &str = "01k0aaaaaaaaaaaaaaaaaaaaaa";
    const MINTED_B: &str = "01k0bbbbbbbbbbbbbbbbbbbbbb";

    fn set_title(client: &yrs::Doc, title: &str) -> Vec<u8> {
        let meta = client.get_or_insert_map(META);
        edit(client, |txn| {
            meta.insert(txn, "title", Any::from(title));
        })
    }

    fn draft(title: Option<&str>, body: &str) -> Vec<u8> {
        let client = yrs::Doc::new();
        let text = client.get_or_insert_text(CONTENT);
        let meta = client.get_or_insert_map(META);
        {
            let mut txn = client.transact_mut();
            text.insert(&mut txn, 0, body);
            if let Some(title) = title {
                meta.insert(&mut txn, "title", Any::from(title));
            }
        }
        client
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    #[tokio::test]
    async fn a_provisional_doc_mints_nothing_until_it_has_content() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();

        // A transaction with no title, body or tags changes the doc.
        let client = yrs::Doc::new();
        let meta = client.get_or_insert_map(META);
        let blank = edit(&client, |txn| {
            meta.insert(txn, "tags", Any::from(Vec::<Any>::new()));
        });
        docs.apply_update(&doc, &blank, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(list_len(&db).await, 0);
        assert_eq!(log_len(&db, MINTED_A).await, 0);

        // Until it has a note, `open` and `open_seeded` still fail, or `PUT /api/notes/{id}` would
        // create a note at an id the caller picked.
        assert!(matches!(
            docs.open(MINTED_A).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        assert!(matches!(
            docs.open_seeded(MINTED_A).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));

        docs.apply_update(
            &doc,
            &draft(Some("Ideas"), "content at last"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Ideas");
        assert_eq!(note.body, "content at last");
        assert_eq!(log_len(&db, MINTED_A).await, 1);
        assert_eq!(indexed_seq(&db, MINTED_A).await, Some(UpdateSeq(0)));
    }

    /// Another user's provisional doc at this id would 404 the owner's note, and a doc handed to
    /// another user would let them write into it.
    #[tokio::test]
    async fn only_the_minter_or_owner_opens_a_creatable_doc() {
        const OTHER: &str = "other";
        let (docs, db, _guard) = engine_db().await;
        let provisional = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        assert!(matches!(
            docs.open_creatable(MINTED_A, OTHER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        docs.apply_update(
            &provisional,
            &draft(Some("Mine"), "body"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        for _ in 0..2 {
            assert!(matches!(
                docs.open_creatable(MINTED_A, OTHER).await.unwrap_err(),
                DocsError::NoSuchDoc { .. }
            ));
            docs.open_creatable(MINTED_A, OWNER).await.unwrap();
            // Again from cold, where the refusal comes from the row instead of the open doc.
            docs.flush_all().await;
            docs.evict_idle(Duration::ZERO).await;
        }
        assert_eq!(
            notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .title,
            "Mine"
        );
    }

    /// A device that still has the note open keeps its text as a new private draft.
    #[tokio::test]
    async fn a_deleted_note_still_open_is_not_created_again() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(Some("Kept"), "first life"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        // Loaded from the log this time, as on any device after an eviction or a restart.
        docs.flush_all().await;
        docs.evict_idle(Duration::ZERO).await;
        docs.open_seeded(MINTED_A).await.unwrap();
        assert!(notes::delete(&db, OWNER, MINTED_A).await.unwrap());

        assert!(matches!(
            docs.open_creatable(MINTED_A, "other").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        let stale = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        assert!(
            docs.apply_update(
                &stale,
                &draft(Some("Kept"), "offline edit"),
                &Rights::owner(OWNER)
            )
            .await
            .is_err()
        );
        assert!(matches!(
            docs.open_creatable(MINTED_A, OWNER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        assert!(notes::get(&db, OWNER, MINTED_A).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn delete_if_empty_spares_a_note_with_content() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(Some("abc"), ""), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&doc).await;
        let meta = client.get_or_insert_map(META);
        let erase = edit(&client, |txn| {
            meta.remove(txn, "title");
        });
        docs.apply_update(&doc, &erase, &Rights::owner(OWNER))
            .await
            .unwrap();

        docs.apply_update(
            &doc,
            &insert_text(&client, 0, "call mom"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert!(!docs.delete_if_empty(MINTED_A, OWNER).await.unwrap());
        let text = client.get_or_insert_text(CONTENT);
        let clear = edit(&client, |txn| {
            let len = text.len(txn);
            text.remove_range(txn, 0, len);
        });
        docs.apply_update(&doc, &clear, &Rights::owner(OWNER))
            .await
            .unwrap();

        assert!(matches!(
            docs.delete_if_empty(MINTED_A, "other").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        assert!(docs.delete_if_empty(MINTED_A, OWNER).await.unwrap());
        assert!(notes::get(&db, OWNER, MINTED_A).await.unwrap().is_none());
        assert!(matches!(
            docs.delete_if_empty(MINTED_A, OWNER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
    }

    #[tokio::test]
    async fn delete_if_empty_keeps_a_given_title_or_a_tag() {
        let (docs, db, _guard) = engine_db().await;
        let titled = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&titled, &draft(Some("untitled"), ""), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(!docs.delete_if_empty(MINTED_A, OWNER).await.unwrap());

        let tagged = docs.open_creatable(MINTED_B, OWNER).await.unwrap();
        docs.apply_update(&tagged, &draft(None, "x"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&tagged).await;
        let text = client.get_or_insert_text(CONTENT);
        let meta = client.get_or_insert_map(META);
        let swap = edit(&client, |txn| {
            text.remove_range(txn, 0, 1);
            meta.insert(txn, "tags", Any::from(vec![Any::from("errand")]));
        });
        docs.apply_update(&tagged, &swap, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(!docs.delete_if_empty(MINTED_B, OWNER).await.unwrap());
        assert!(notes::get(&db, OWNER, MINTED_B).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn delete_if_empty_leaves_a_provisional_doc_open() {
        let (docs, _db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        assert!(matches!(
            docs.delete_if_empty(MINTED_A, OWNER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        docs.apply_update(&doc, &draft(Some("Late"), ""), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(!docs.delete_if_empty(MINTED_A, OWNER).await.unwrap());
    }

    /// Clearing the tombstone would hide the delete from the first owner's devices that haven't
    /// synced it.
    #[tokio::test]
    async fn another_owners_deleted_id_cannot_be_reminted() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(Some("Gone"), "body"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(notes::delete(&db, OWNER, MINTED_A).await.unwrap());
        docs.flush_all().await;
        docs.evict_idle(Duration::ZERO).await;

        assert!(matches!(
            docs.open_creatable(MINTED_A, "other").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        let (_, tombstones) = notes::delta(&db, OWNER, MirrorSeq(0)).await.unwrap();
        assert_eq!(tombstones, [MINTED_A]);
    }

    #[tokio::test]
    async fn an_id_deleted_with_content_cannot_be_reminted_by_its_owner() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable_as(MINTED_A, OWNER, true).await.unwrap();
        docs.apply_update(&doc, &draft(Some("Gone"), "body"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(notes::delete(&db, OWNER, MINTED_A).await.unwrap());
        drop(doc);
        docs.flush_all().await;
        docs.evict_idle(Duration::ZERO).await;

        assert!(matches!(
            docs.open_creatable(MINTED_A, OWNER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        assert!(
            notes::deleted_with_content(&db, OWNER, MINTED_A)
                .await
                .unwrap()
        );
        assert!(
            !notes::deleted_with_content(&db, "other", MINTED_A)
                .await
                .unwrap()
        );
        let (_, tombstones) = notes::delta(&db, OWNER, MirrorSeq(0)).await.unwrap();
        assert_eq!(tombstones, [MINTED_A]);
    }

    #[tokio::test]
    async fn an_id_deleted_empty_can_be_reminted_by_its_owner() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "x"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        let clear = edit(&client, |txn| text.remove_range(txn, 0, 1));
        docs.apply_update(&doc, &clear, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(docs.delete_if_empty(MINTED_A, OWNER).await.unwrap());
        drop(doc);
        docs.flush_all().await;
        docs.evict_idle(Duration::ZERO).await;

        assert!(
            !notes::deleted_with_content(&db, OWNER, MINTED_A)
                .await
                .unwrap()
        );
        assert!(matches!(
            docs.open_creatable(MINTED_A, "other").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        let again = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&again, &draft(None, "back"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(notes::get(&db, OWNER, MINTED_A).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_tombstone_from_before_the_flag_counts_as_deleted_with_content() {
        let (docs, db, _guard) = engine_db().await;
        sqlx::query("INSERT INTO tombstones (id, owner, seq) VALUES (?1, ?2, 1)")
            .bind(MINTED_A)
            .bind(OWNER)
            .execute(&db.writer)
            .await
            .unwrap();
        assert!(matches!(
            docs.open_creatable(MINTED_A, OWNER).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
    }

    #[tokio::test]
    async fn a_minted_note_keeps_editing_through_the_ordinary_path() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(Some("Ideas"), "one"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(notes::meta(&db, OWNER, MINTED_A).await.unwrap().edits, 1);

        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 3, " two"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(log_len(&db, MINTED_A).await, 2);
        assert_eq!(
            notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .body,
            "one two"
        );
        // Reopening loads it off the log like any other note.
        docs.evict_idle(Duration::ZERO).await;
        assert_eq!(
            body_text(&docs.open(MINTED_A).await.unwrap()).await,
            "one two"
        );
    }

    #[tokio::test]
    async fn a_minted_note_under_a_taken_title_is_a_draft_with_the_marker() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Ideas", "").await;

        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(Some("Ideas"), "from the phone"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        assert_eq!(list_len(&db).await, 2);
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "from the phone");
        assert!(!note.titled);
        // The marker is in the seed, so the first sync has it.
        assert_eq!(log_len(&db, MINTED_A).await, 1);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Ideas"));
        assert_eq!(doc_taken(&doc).await, held_by(&db, "Ideas").await);
    }

    #[tokio::test]
    async fn a_held_title_over_no_words_labels_its_draft() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Ideas", "").await;

        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(Some("Ideas"), ""), &Rights::owner(OWNER))
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Ideas");
        assert!(!note.titled);
        assert_ne!(seeded_id(&db, "Ideas").await, MINTED_A);

        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 0, "from the phone"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "from the phone");
        assert!(!note.titled);
    }

    #[tokio::test]
    async fn a_blank_title_over_an_empty_body_mints_nothing() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_B, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(Some("   "), ""), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(list_len(&db).await, 0);
    }

    /// Without its row, a tag-only doc is only in memory, yet a `MSG_STORED` echo would report it
    /// as stored.
    #[tokio::test]
    async fn a_tag_alone_mints_the_note() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_B, OWNER).await.unwrap();
        let client = yrs::Doc::new();
        let meta = client.get_or_insert_map(META);
        let tagged = edit(&client, |txn| {
            meta.insert(txn, "tags", Any::from(vec![Any::from("errand")]));
        });
        docs.apply_update(&doc, &tagged, &Rights::owner(OWNER))
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, MINTED_B).await.unwrap().unwrap();
        assert_eq!(note.tags, ["errand"]);
        assert_eq!(log_len(&db, MINTED_B).await, 1);
    }

    #[tokio::test]
    async fn a_draft_with_no_title_takes_one_from_its_first_line() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_B, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(None, "\n  \nthe thought itself\nand more"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, MINTED_B)
                .await
                .unwrap()
                .unwrap()
                .title,
            "the thought itself"
        );
    }

    #[tokio::test]
    async fn a_derived_title_follows_the_first_line_as_it_grows() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "H"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .title,
            "H"
        );

        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 1, "ello there"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Hello there");
        assert_eq!(note.body, "Hello there");
        assert_eq!(notes::search(&db, OWNER, "there").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_draft_label_takes_no_suffix() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Hello there", "").await;

        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "H"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 1, "ello there"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Hello there");
        assert!(!note.titled);
        assert_eq!(note.body, "Hello there");
        assert_eq!(indexed_seq(&db, MINTED_A).await, Some(UpdateSeq(1)));
    }

    #[tokio::test]
    async fn a_title_committed_into_a_collision_leaves_the_draft_a_draft() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "My Chosen Title", "").await;

        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "a body"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &set_title(&client, "My Chosen Title"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "a body");
        assert!(!note.titled);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("My Chosen Title"));
        assert_eq!(doc_taken(&doc).await, held_by(&db, "My Chosen Title").await);
        let head = UpdateSeq(log_len(&db, MINTED_A).await - 1);
        assert_eq!(indexed_seq(&db, MINTED_A).await, Some(head));

        let client = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&client, 6, "!"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "a body!");
        assert!(!note.titled);
        assert!(journal(&db).await.is_empty());
    }

    #[tokio::test]
    async fn a_failed_materialise_discards_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        let mut txn = db.writer.begin().await.unwrap();
        let row = notes::Minted {
            title: "Squatter",
            typed: true,
            body: "",
            tags: "[]",
            taken_by: None,
            private: false,
        };
        notes::insert_minted(&mut txn, MINTED_A, OWNER, &row)
            .await
            .unwrap();
        txn.commit().await.unwrap();

        assert!(
            docs.apply_update(&doc, &draft(Some("Mine"), "typed"), &Rights::owner(OWNER))
                .await
                .is_err()
        );
        assert_eq!(docs.open_count().await, 0);
        assert_eq!(log_len(&db, MINTED_A).await, 0);
        assert_eq!(
            notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .title,
            "Squatter"
        );
    }

    /// `deriveTitle` (`web/src/lib/notes/title.ts`) must return the same for each of these.
    #[test]
    fn derived_titles_match_the_client_grammar() {
        assert_eq!(derived_title(""), "untitled");
        assert_eq!(derived_title("   \n\t"), "untitled");
        assert_eq!(
            derived_title("\n  \nfirst real line\nsecond"),
            "first real line"
        );
        assert_eq!(
            derived_title("- **shipped** the `thing`"),
            "shipped the thing"
        );
        assert_eq!(derived_title("- listed"), "listed");
        assert_eq!(derived_title("-not-a-bullet"), "-not-a-bullet");
        assert_eq!(
            derived_title("a   spaced\tout   thought"),
            "a spaced out thought"
        );
        assert_eq!(derived_title("```"), "```");
        assert_eq!(derived_title("TODO [urgent] | later"), "TODO urgent later");

        let long =
            "a very long opening line that keeps going well past any reasonable title length limit";
        let cut = derived_title(long);
        assert_eq!(
            cut,
            "a very long opening line that keeps going well past any…"
        );
        assert!(cut.chars().count() <= DERIVED_TITLE_MAX + 1);

        // The cap counts code points.
        let sprout = "🌱".repeat(50);
        assert_eq!(derived_title(&sprout), sprout);
        assert_eq!(derived_title(&"🌱".repeat(65)).chars().count(), 65);

        // JS's `\s` and Rust's `char::is_whitespace` disagree about these two characters
        // (`links::js_space`).
        assert_eq!(derived_title("\u{feff} hello"), "hello");
        assert_eq!(derived_title("one\u{85}two"), "one\u{85}two");
        let a63 = "a".repeat(63);
        let b10 = "b".repeat(10);
        assert_eq!(
            derived_title(&format!("{a63}\u{85}{b10}")),
            format!("{a63}\u{85}…")
        );
        assert_eq!(
            derived_title(&format!("{a63}\u{feff}{b10}")),
            format!("{a63}…")
        );
    }

    /// A note that opens with a pasted image would otherwise be titled after a content address.
    #[test]
    fn a_whole_line_image_reference_is_skipped_like_a_blank_line() {
        let name = "3f7ac09b41d2e8a600112dd15e93b7ce-642x402.png";
        assert_eq!(
            derived_title(&format!("![teglon sweep]({name})\n\nthe sweep, annotated")),
            "the sweep, annotated"
        );
        assert_eq!(derived_title(&format!("![]({name})")), "untitled");
        assert_eq!(
            derived_title(&format!("before ![]({name})")),
            format!("before !({name})")
        );
    }

    #[tokio::test]
    async fn an_existing_note_is_opened_not_recreated() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Already here", "body").await;
        let doc = docs.open_creatable(&id, OWNER).await.unwrap();
        assert_eq!(body_text(&doc).await, "body");
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Renamed"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(list_len(&db).await, 1);
        assert_eq!(
            notes::get(&db, OWNER, &id).await.unwrap().unwrap().title,
            "Renamed"
        );
    }

    #[tokio::test]
    async fn open_seeded_heals_a_create_that_missed_its_seed() {
        let (docs, db, _guard) = engine_db().await;
        let note = placeholder_note(&db, "Interrupted", "survived").await;
        assert!(matches!(
            docs.open(&note.id).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));

        let doc = docs.open_seeded(&note.id).await.unwrap();
        assert_eq!(body_text(&doc).await, "survived");
        assert!(matches!(
            docs.open_seeded("missing-entirely").await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
    }

    async fn link_rows(db: &Db, src_id: &str) -> Vec<(String, Option<String>)> {
        sqlx::query_as("SELECT anchor, dst_id FROM links WHERE src_id = ?1 ORDER BY anchor")
            .bind(src_id)
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn links_are_indexed_at_seed_and_resolve_by_title() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Target", "").await;
        let src = seeded_note(&docs, "Source", "see [[Target]] and [[Ghost]]").await;

        assert_eq!(
            link_rows(&db, &src).await,
            [
                ("Ghost".into(), None),
                ("Target".into(), Some(target.clone()))
            ]
        );
        let ghost = seeded_note(&docs, "Ghost", "").await;
        assert_eq!(
            link_rows(&db, &src).await,
            [
                ("Ghost".into(), Some(ghost)),
                ("Target".into(), Some(target))
            ]
        );
    }

    #[tokio::test]
    async fn links_follow_body_edits_and_retitles() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Target", "").await;
        let src = seeded_note(&docs, "Source", "see [[target]]").await;
        assert_eq!(
            link_rows(&db, &src).await,
            [("target".into(), Some(target.clone()))]
        );
        let src_doc = docs.open(&src).await.unwrap();

        for body in ["see [[target]] plus", "see [[target]] plus prose"] {
            docs.update_doc(
                &src_doc,
                &UpdateNote {
                    body: Some(body.into()),
                    ..UpdateNote::default()
                },
                &Rights::owner(OWNER),
            )
            .await
            .unwrap();
            assert_eq!(
                link_rows(&db, &src).await,
                [("target".into(), Some(target.clone()))]
            );
        }

        docs.update_doc(
            &src_doc,
            &UpdateNote {
                body: Some("now [[Elsewhere]]".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(link_rows(&db, &src).await, [("Elsewhere".into(), None)]);

        let target_doc = docs.open(&target).await.unwrap();
        docs.update_doc(
            &target_doc,
            &UpdateNote {
                title: Some("ELSEWHERE".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            link_rows(&db, &src).await,
            [("Elsewhere".into(), Some(target.clone()))]
        );
        docs.update_doc(
            &target_doc,
            &UpdateNote {
                title: Some("Away".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(link_rows(&db, &src).await, [("Elsewhere".into(), None)]);
    }

    #[tokio::test]
    async fn deleting_notes_cascades_and_unresolves_links() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Target", "").await;
        let src = seeded_note(&docs, "Source", "[[Target]]").await;

        assert!(notes::delete(&db, OWNER, &target).await.unwrap());
        assert_eq!(link_rows(&db, &src).await, [("Target".into(), None)]);
        assert!(notes::delete(&db, OWNER, &src).await.unwrap());
        assert!(link_rows(&db, &src).await.is_empty());
    }

    #[tokio::test]
    async fn a_case_only_retitle_keeps_inbound_links() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Target", "").await;
        let src = seeded_note(&docs, "Source", "see [[target]]").await;

        let doc = docs.open(&target).await.unwrap();
        docs.update_doc(&doc, &retitle("TARGET"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, &target)
                .await
                .unwrap()
                .unwrap()
                .title,
            "TARGET"
        );
        assert_eq!(
            link_rows(&db, &src).await,
            [("target".into(), Some(target))]
        );
    }

    async fn plan(db: &Db, sql: &str) -> Vec<String> {
        let plan: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {sql}"))
                .fetch_all(&db.writer)
                .await
                .unwrap();
        plan.into_iter().map(|row| row.3).collect()
    }

    /// The JSON input and a `SELECT` with no table are the only scans that cost nothing per note.
    fn scans_a_table(plan: &[String]) -> bool {
        plan.iter().any(|step| {
            step.starts_with("SCAN ")
                && step != "SCAN CONSTANT ROW"
                && !step.contains("VIRTUAL TABLE")
        })
    }

    #[tokio::test]
    async fn inbound_resolution_ranges_its_indexes() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Source", "[[A]] [[B]]").await;
        for (sql, index) in [
            (
                release_sql(),
                "SEARCH links USING INDEX links_dst (dst_id=?)",
            ),
            (
                RESOLVE_INBOUND.to_owned(),
                "SEARCH links USING INDEX links_anchor (anchor=?)",
            ),
            (
                claim_private_sql(),
                "SEARCH links USING INDEX links_anchor (anchor=?)",
            ),
            (
                journal_sql(),
                "SEARCH links USING COVERING INDEX links_dst (dst_id=?)",
            ),
        ] {
            let plan = plan(&db, &sql).await;
            assert!(
                plan.iter().any(|step| step == index) && !scans_a_table(&plan),
                "{plan:?}"
            );
        }
    }

    /// A title lookup must filter on `titled = 1` and `private`, or the partial indexes can't serve
    /// it.
    #[tokio::test]
    async fn title_lookups_use_the_partial_index() {
        let (_docs, db, _guard) = engine_db().await;
        let plan = plan(&db, &insert_links_sql()).await;
        for index in [
            "USING INDEX notes_public_title (title=?)",
            "USING INDEX notes_private_title (owner=? AND title=?)",
        ] {
            assert!(plan.iter().any(|step| step.contains(index)), "{plan:?}");
        }
        assert!(!scans_a_table(&plan), "{plan:?}");
    }

    async fn link_writers(db: &Db, src_id: &str) -> Vec<(String, String)> {
        sqlx::query_as("SELECT anchor, writer FROM links WHERE src_id = ?1 ORDER BY anchor")
            .bind(src_id)
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }

    async fn create_for(docs: &Docs, owner: &str, title: &str) -> String {
        docs.create_note(NewNote {
            owner: owner.into(),
            title: title.into(),
            body: String::new(),
            tags: Vec::new(),
        })
        .await
        .unwrap()
        .id
    }

    #[tokio::test]
    async fn an_added_link_grants_its_writer_and_a_kept_one_keeps_its_writer() {
        let (docs, db, _guard) = engine_db().await;
        let garden = create_for(&docs, "cara", "Garden").await;
        let pond = create_for(&docs, "cara", "Pond").await;
        seeded_note(&docs, "Mine", "").await;
        let src = seeded_note(&docs, "Source", "see [[Garden]], [[Mine]], [[Ghost]]").await;
        assert_eq!(
            link_writers(&db, &src).await,
            [
                ("Garden".into(), OWNER.into()),
                ("Ghost".into(), OWNER.into()),
                ("Mine".into(), OWNER.into()),
            ]
        );
        assert_eq!(
            access_rows(&db).await,
            [(
                garden.clone(),
                OWNER.into(),
                "link".into(),
                Some(src.clone())
            )]
        );

        let doc = docs.open(&src).await.unwrap();
        docs.update_doc(
            &doc,
            &UpdateNote {
                body: Some("see [[garden]] and [[Pond]]".into()),
                ..UpdateNote::default()
            },
            &finder(),
        )
        .await
        .unwrap();
        assert_eq!(
            link_writers(&db, &src).await,
            [
                ("Garden".into(), OWNER.into()),
                ("Pond".into(), "bob".into())
            ]
        );
        let mut rows = access_rows(&db).await;
        rows.sort_by(|a, b| a.1.cmp(&b.1));
        assert_eq!(
            rows,
            [
                (pond, "bob".into(), "link".into(), Some(src.clone())),
                (garden, OWNER.into(), "link".into(), Some(src)),
            ]
        );
    }

    #[tokio::test]
    async fn an_edit_names_only_the_notes_it_granted() {
        let (docs, db, _guard) = engine_db().await;
        let garden = create_for(&docs, "cara", "Garden").await;
        let shared = create_for(&docs, "cara", "Shared").await;
        let mut txn = db.writer.begin().await.unwrap();
        access::grant(&mut txn, &shared, OWNER, Via::Follow, None)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        seeded_note(&docs, "Mine", "").await;
        let heron = docs.open_creatable(MINTED_A, "cara").await.unwrap();
        docs.apply_update(&heron, &draft(None, "Heron\ngrey"), &Rights::owner("cara"))
            .await
            .unwrap();
        let doc = docs
            .open(&seeded_note(&docs, "Source", "").await)
            .await
            .unwrap();
        let client = replica(&doc).await;
        let mut granted = Vec::new();
        for chunk in [
            "[[Ghost]] [[Mine]] [[Heron]] [[Shared]]",
            " [[Garden]]",
            " [[garden]]",
        ] {
            let end = client.get_or_insert_text(CONTENT).len(&client.transact());
            let blob = insert_text(&client, end, chunk);
            let applied = docs
                .apply_edit(&doc, &blob, &Rights::owner(OWNER))
                .await
                .unwrap();
            granted.push(applied.granted);
        }
        assert_eq!(granted, [vec![], vec![garden], vec![]]);
    }

    #[tokio::test]
    async fn the_links_pass_and_reconciliation_grant_nothing() {
        let (docs, db, _guard) = engine_db().await;
        create_for(&docs, "cara", "Target").await;
        let legacy = placeholder_note(&db, "Legacy", "see [[Target]]").await;
        backfill_links(&db).await.unwrap();
        assert_eq!(
            link_writers(&db, &legacy.id).await,
            [("Target".into(), OWNER.into())]
        );

        let stale = seeded_note(&docs, "Stale", "see [[Elsewhere]]").await;
        sqlx::query("DELETE FROM links WHERE src_id = ?1")
            .bind(&stale)
            .execute(&db.writer)
            .await
            .unwrap();
        // Created only now, so no waiting link answers it.
        create_for(&docs, "cara", "Elsewhere").await;
        sqlx::query("UPDATE notes SET indexed_seq = NULL WHERE id = ?1")
            .bind(&stale)
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(Docs::new(db.clone()).reconcile().await.unwrap(), 1);
        assert_eq!(
            link_writers(&db, &stale).await,
            [("Elsewhere".into(), OWNER.into())]
        );
        assert!(access_rows(&db).await.is_empty());
    }

    #[tokio::test]
    async fn a_rename_rewrite_keeps_the_referrers_writer() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Old", "").await;
        let src = seeded_note(&docs, "Source", "a plan").await;
        let doc = docs.open(&src).await.unwrap();
        docs.update_doc(
            &doc,
            &UpdateNote {
                body: Some("a plan for [[Old]]".into()),
                ..UpdateNote::default()
            },
            &finder(),
        )
        .await
        .unwrap();

        let target_doc = docs.open(&target).await.unwrap();
        docs.update_doc(&target_doc, &retitle("New"), &Rights::owner(OWNER))
            .await
            .unwrap();
        crate::renames::drain(&docs).await;

        assert_eq!(
            notes::get(&db, OWNER, &src).await.unwrap().unwrap().body,
            "a plan for [[New]]"
        );
        assert_eq!(
            link_writers(&db, &src).await,
            [("New".into(), "bob".into())]
        );
    }

    #[tokio::test]
    async fn a_title_the_row_could_not_take_journals_nothing() {
        let (docs, db, _guard) = engine_db().await;
        let pools = seeded_note(&docs, "Tidepools", "low tide").await;
        sqlx::query("UPDATE notes SET title = 'Tidepools · 2' WHERE id = ?1")
            .bind(&pools)
            .execute(&db.writer)
            .await
            .unwrap();
        seeded_note(&docs, "Tidepools", "").await;
        seeded_note(&docs, "Source", "see [[Tidepools · 2]]").await;

        let doc = docs.open(&pools).await.unwrap();
        docs.update_doc(
            &doc,
            &UpdateNote {
                body: Some("low tide, and herons".into()),
                ..UpdateNote::default()
            },
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, &pools).await.unwrap().unwrap().title,
            "Tidepools · 2"
        );
        assert!(journal(&db).await.is_empty());
    }

    async fn access_rows(db: &Db) -> Vec<(String, String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT note_id, user_id, via, from_note_id FROM note_access ORDER BY note_id",
        )
        .fetch_all(&db.readers)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_link_no_edit_wrote_never_grants_and_still_answers() {
        let (docs, db, _guard) = engine_db().await;
        let pond = docs
            .create_note(NewNote {
                owner: "cara".into(),
                title: "Pond".into(),
                body: String::new(),
                tags: Vec::new(),
            })
            .await
            .unwrap()
            .id;
        let bobs = notes::create(
            &db,
            NewNote {
                owner: "bob".into(),
                title: "Walks".into(),
                body: "to the [[Pond]] and the [[Garden]]".into(),
                tags: Vec::new(),
            },
        )
        .await
        .unwrap()
        .id;
        backfill_links(&db).await.unwrap();
        assert!(access_rows(&db).await.is_empty());
        assert_eq!(
            link_rows(&db, &bobs).await,
            [("Garden".into(), None), ("Pond".into(), Some(pond))]
        );

        let garden = docs
            .create_note(NewNote {
                owner: "cara".into(),
                title: "Garden".into(),
                body: String::new(),
                tags: Vec::new(),
            })
            .await
            .unwrap()
            .id;
        assert_eq!(
            access_rows(&db).await,
            [(garden, "bob".into(), "answer".into(), Some(bobs))]
        );
    }

    async fn grammar_stamp(db: &Db) -> Option<String> {
        sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'links_grammar'")
            .fetch_optional(&db.readers)
            .await
            .unwrap()
    }

    async fn stamp_grammar(db: &Db, version: &str) {
        sqlx::query(
            "INSERT INTO index_state (key, value) VALUES ('links_grammar', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .bind(version)
        .execute(&db.writer)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn backfill_links_indexes_pre_links_notes_without_bumping() {
        let (docs, db, _guard) = engine_db().await;
        stamp_grammar(&db, links::GRAMMAR).await;
        // The back-reference gives Target link rows of its own; a zero-link note would match the
        // backfill predicate every run.
        let target = seeded_note(&docs, "Target", "[[Legacy]]").await;
        let legacy = placeholder_note(&db, "Legacy", "see [[Target]]").await;
        let before = notes::get(&db, OWNER, &legacy.id).await.unwrap().unwrap();

        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 1,
                filled: 1,
                cleared: 0,
                skipped: 0,
                rebuilt: false
            }
        );
        assert_eq!(
            link_rows(&db, &legacy.id).await,
            [("Target".into(), Some(target))]
        );
        let after = notes::get(&db, OWNER, &legacy.id).await.unwrap().unwrap();
        assert_eq!(after.updated_at, before.updated_at);
        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 0,
                filled: 0,
                cleared: 0,
                skipped: 0,
                rebuilt: false
            }
        );
    }

    #[tokio::test]
    async fn backfill_rebuilds_on_grammar_bump() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Design Notes", "").await;
        let src = seeded_note(&docs, "Source", "see [[Design\nNotes]] here").await;
        sqlx::query("DELETE FROM links WHERE src_id = ?1")
            .bind(&src)
            .execute(&db.writer)
            .await
            .unwrap();
        stamp_grammar(&db, "1").await;
        let before = notes::get(&db, OWNER, &src).await.unwrap().unwrap();

        // The empty-bodied target has no anchors and no rows, so the rebuild doesn't open a
        // writer for it.
        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 2,
                filled: 1,
                cleared: 0,
                skipped: 0,
                rebuilt: true
            }
        );
        assert_eq!(
            link_rows(&db, &src).await,
            [("Design Notes".into(), Some(target))]
        );
        let after = notes::get(&db, OWNER, &src).await.unwrap().unwrap();
        assert_eq!(after.updated_at, before.updated_at);
        assert_eq!(grammar_stamp(&db).await.as_deref(), Some(links::GRAMMAR));
        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 1,
                filled: 0,
                cleared: 0,
                skipped: 0,
                rebuilt: false
            }
        );
    }

    #[tokio::test]
    async fn interrupted_rebuild_reruns() {
        let (docs, db, _guard) = engine_db().await;
        let src = seeded_note(&docs, "Source", "see [[Ghost]]").await;
        assert_eq!(grammar_stamp(&db).await, None);

        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 1,
                filled: 1,
                cleared: 0,
                skipped: 0,
                rebuilt: true
            }
        );
        assert_eq!(grammar_stamp(&db).await.as_deref(), Some(links::GRAMMAR));

        sqlx::query("DELETE FROM index_state WHERE key = 'links_grammar'")
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 1,
                filled: 1,
                cleared: 0,
                skipped: 0,
                rebuilt: true
            }
        );
        assert_eq!(link_rows(&db, &src).await, [("Ghost".into(), None)]);

        sqlx::query("DELETE FROM index_state WHERE key = 'links_grammar'")
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER refuse_links BEFORE INSERT ON links \
             BEGIN SELECT RAISE(ABORT, 'no links today'); END",
        )
        .execute(&db.writer)
        .await
        .unwrap();
        assert_eq!(
            backfill_links(&db).await.unwrap(),
            LinksPass {
                scanned: 1,
                filled: 0,
                cleared: 0,
                skipped: 1,
                rebuilt: true
            }
        );
        assert_eq!(grammar_stamp(&db).await, None);
    }

    #[tokio::test]
    async fn backlinks_are_ordered_and_exclude_self() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Hub", "[[Hub]] cites itself").await;
        let a = seeded_note(&docs, "A", "[[Hub]]").await;
        beat_timestamp_resolution();
        let b = seeded_note(&docs, "B", "via [[hub]] again [[Hub]]").await;
        seeded_note(&docs, "Bystander", "no links").await;

        let hits = notes::backlinks(&db, OWNER, &target)
            .await
            .unwrap()
            .backlinks;
        let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, [b.as_str(), a.as_str()]);
        assert_eq!(hits[0].title, "B");
        assert!(
            notes::backlinks(&db, OWNER, &a)
                .await
                .unwrap()
                .backlinks
                .is_empty()
        );
    }

    async fn journal(db: &Db) -> Vec<(String, String, String)> {
        sqlx::query_as("SELECT note_id, old_title, new_title FROM renames ORDER BY id")
            .fetch_all(&db.readers)
            .await
            .unwrap()
    }

    fn retitle(title: &str) -> UpdateNote {
        UpdateNote {
            title: Some(title.to_owned()),
            ..UpdateNote::default()
        }
    }

    #[tokio::test]
    async fn journal_written_iff_referrers_exist() {
        let (docs, db, _guard) = engine_db().await;
        let lonely = seeded_note(&docs, "Lonely", "nothing points here").await;
        let hub = seeded_note(&docs, "Hub", "").await;
        seeded_note(&docs, "Source", "see [[Hub]]").await;

        let doc = docs.open_seeded(&lonely).await.unwrap();
        docs.update_doc(&doc, &retitle("Solitary"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(journal(&db).await.is_empty());

        let doc = docs.open_seeded(&hub).await.unwrap();
        docs.update_doc(&doc, &retitle("Nexus"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(
            journal(&db).await,
            [(hub.clone(), "Hub".into(), "Nexus".into())]
        );
        assert_eq!(
            notes::get(&db, OWNER, &hub).await.unwrap().unwrap().title,
            "Nexus"
        );
    }

    /// No link reaches a draft, so neither its label moving nor the draft taking a title is a
    /// rename.
    #[tokio::test]
    async fn capture_derived_retitle_does_not_journal() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Source", "[[Foo]] and [[Foo bar]]").await;

        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "Foo"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 3, " bar"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(
            notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .title,
            "Foo bar"
        );
        assert!(journal(&db).await.is_empty());

        docs.update_doc(&doc, &retitle("Zed"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(journal(&db).await.is_empty());
    }

    async fn title_stamp(db: &Db) -> Option<String> {
        sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'title_rule'")
            .fetch_optional(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn the_title_pass_keeps_every_link_resolving() {
        const MINTED_C: &str = "01k0cccccccccccccccccccccc";
        const IMAGE: &str = "01k0dddddddddddddddddddddd";
        let (docs, db, _guard) = engine_db().await;
        let owner = Rights::owner(OWNER);
        for (id, body) in [
            (MINTED_A, "Tidepools\nlow tide"),
            (MINTED_B, "Tidepools\nhigh tide"),
            (MINTED_C, "soon gone"),
            (IMAGE, "![](3f7ac09b41d2e8a600112dd15e93b7ce-642x402.png)"),
        ] {
            let doc = docs.open_creatable(id, OWNER).await.unwrap();
            docs.apply_update(&doc, &draft(None, body), &owner)
                .await
                .unwrap();
        }
        let doc = docs.open(MINTED_C).await.unwrap();
        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        let erased = edit(&client, |txn| text.remove_range(txn, 0, 9));
        docs.apply_update(&doc, &erased, &owner).await.unwrap();
        let garden = seeded_note(&docs, "Garden", "").await;
        let src = seeded_note(
            &docs,
            "Source",
            "[[Tidepools]] [[Tidepools · 2]] [[Garden]] [[untitled]] [[untitled · 2]]",
        )
        .await;
        for sql in [
            "UPDATE notes SET title = 'Tidepools · 2' WHERE id = '01k0bbbbbbbbbbbbbbbbbbbbbb'",
            "UPDATE notes SET title = 'untitled · 2' WHERE id = '01k0dddddddddddddddddddddd'",
            "UPDATE notes SET titled = 1",
            "UPDATE links SET dst_id = (SELECT id FROM notes WHERE title = links.anchor)",
            "DELETE FROM index_state WHERE key = 'title_rule'",
        ] {
            sqlx::query(sql).execute(&db.writer).await.unwrap();
        }
        let before = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        beat_timestamp_resolution();

        let rebooted = Docs::new(db.clone());
        assert_eq!(
            rebooted.title_drafts().await.unwrap(),
            TitlePass {
                titled: 2,
                drafted: 2,
                skipped: 0,
                ran: true
            }
        );
        assert_eq!(
            link_rows(&db, &src).await,
            [
                ("Garden".into(), Some(garden)),
                ("Tidepools".into(), Some(MINTED_A.into())),
                ("Tidepools · 2".into(), Some(MINTED_B.into())),
                ("untitled".into(), None),
                ("untitled · 2".into(), None),
            ]
        );
        let after = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(after.title, "Tidepools");
        assert!(after.titled);
        assert_eq!(after.updated_at, before.updated_at);
        assert_eq!(
            doc_title(&rebooted.open(MINTED_B).await.unwrap())
                .await
                .as_deref(),
            Some("Tidepools · 2")
        );
        assert!(journal(&db).await.is_empty());
        assert_eq!(title_stamp(&db).await.as_deref(), Some(TITLE_RULE));
        for id in [MINTED_A, MINTED_B] {
            assert_every_insert_mapped(&db, id, UpdateSeq::NONE).await;
        }

        sqlx::query("DELETE FROM index_state WHERE key = 'title_rule'")
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(
            rebooted.title_drafts().await.unwrap(),
            TitlePass {
                ran: true,
                ..TitlePass::default()
            }
        );
    }

    #[tokio::test]
    async fn a_draft_is_no_links_target() {
        let (docs, db, _guard) = engine_db().await;
        let mira = Rights::owner("mira");
        let doc = docs.open_creatable(MINTED_A, "mira").await.unwrap();
        docs.apply_update(&doc, &draft(None, "Tidepools\nlow tide"), &mira)
            .await
            .unwrap();
        let note = |owner: &str, title: &str, body: &str| NewNote {
            owner: owner.into(),
            title: title.into(),
            body: body.into(),
            tags: Vec::new(),
        };
        let bobs = docs
            .create_note(note("bob", "Walk", "to the [[Tidepools]]"))
            .await
            .unwrap()
            .id;
        let miras = docs
            .create_note(note("mira", "Log", "see [[Tidepools]]"))
            .await
            .unwrap()
            .id;
        let reached = |id: Option<&str>| vec![("Tidepools".to_owned(), id.map(str::to_owned))];
        for src in [&bobs, &miras] {
            assert_eq!(link_rows(&db, src).await, reached(None));
        }

        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Tidepools"), &mira)
            .await
            .unwrap();
        for src in [&bobs, &miras] {
            assert_eq!(link_rows(&db, src).await, reached(Some(MINTED_A)));
        }
        assert_eq!(
            access_rows(&db).await,
            [(
                MINTED_A.into(),
                "bob".into(),
                "answer".into(),
                Some(bobs.clone())
            )]
        );

        let client = replica(&doc).await;
        let meta = client.get_or_insert_map(META);
        let cleared = edit(&client, |txn| {
            meta.remove(txn, "title");
        });
        docs.apply_update(&doc, &cleared, &mira).await.unwrap();
        let row = notes::get(&db, "mira", MINTED_A).await.unwrap().unwrap();
        assert_eq!(row.title, "Tidepools");
        assert!(!row.titled);
        for src in [&bobs, &miras] {
            assert_eq!(link_rows(&db, src).await, reached(None));
        }
    }

    #[tokio::test]
    async fn a_draft_label_holds_no_title() {
        let (docs, db, _guard) = engine_db().await;
        for id in [MINTED_A, MINTED_B] {
            let doc = docs.open_creatable(id, OWNER).await.unwrap();
            docs.apply_update(
                &doc,
                &draft(None, "Tidepools\nlow tide"),
                &Rights::owner(OWNER),
            )
            .await
            .unwrap();
        }
        let title = |id: String| {
            let db = db.clone();
            async move { notes::get(&db, OWNER, &id).await.unwrap().unwrap().title }
        };
        assert_eq!(title(MINTED_B.into()).await, "Tidepools");

        let typed = seeded_note(&docs, "TIDEPOOLS", "").await;
        assert_eq!(title(typed.clone()).await, "TIDEPOOLS");
        assert!(notes::delete(&db, OWNER, &typed).await.unwrap());
        let doc = docs.open(MINTED_B).await.unwrap();
        docs.update_doc(&doc, &retitle("tidepools"), &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(title(MINTED_B.into()).await, "tidepools");
        assert_eq!(title(MINTED_A.into()).await, "Tidepools");
    }

    async fn doc_title(doc: &Arc<OpenDoc>) -> Option<String> {
        let state = doc.state.lock().await;
        let ydoc = state.awareness.doc();
        meta_title(&ydoc.get_or_insert_map(META), &ydoc.transact())
    }

    #[tokio::test]
    async fn a_typed_title_is_cleaned_where_every_path_converges() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Before", "a body").await;
        let src = seeded_note(&docs, "Source", "see [[Before]]").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;

        docs.apply_update(
            &doc,
            &set_title(&client, "TODO [urgent] | later"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();

        assert_eq!(
            notes::get(&db, OWNER, &id).await.unwrap().unwrap().title,
            "TODO urgent later"
        );
        assert_eq!(doc_title(&doc).await.as_deref(), Some("TODO urgent later"));
        // The rename is ordinary from here: journaled, drained, nothing parked.
        crate::renames::drain(&docs).await;
        assert_eq!(
            notes::get(&db, OWNER, &src).await.unwrap().unwrap().body,
            "see [[TODO urgent later]]"
        );
        assert_eq!(
            crate::renames::pending(&db, std::time::Duration::ZERO)
                .await
                .unwrap(),
            0
        );
    }

    /// The blob is the worker's, so it isn't quarantined.
    #[tokio::test]
    async fn a_rewrite_of_a_deleted_referrer_is_not_quarantined() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Old", "").await;
        let src = seeded_note(&docs, "Source", "[[Old]] stands").await;
        let doc = docs.open(&src).await.unwrap();
        assert!(notes::delete(&db, OWNER, &src).await.unwrap());

        let rejected = docs
            .rewrite_referrer(&doc, "Old", "New", OWNER)
            .await
            .unwrap_err();
        assert!(
            matches!(rejected, DocsError::Rejected { .. }),
            "{rejected:?}"
        );
        assert_eq!(docs.quarantined_count().await.unwrap(), 0);
    }

    /// Long enough for a write to reach the writer connection the test holds.
    const CUT_OFF: Duration = Duration::from_millis(200);

    async fn refuse_appends(db: &Db) {
        sqlx::query(
            "CREATE TRIGGER refuse_appends BEFORE INSERT ON updates \
             BEGIN SELECT RAISE(ABORT, 'no appends today'); END",
        )
        .execute(&db.writer)
        .await
        .unwrap();
    }

    async fn allow_appends(db: &Db) {
        sqlx::query("DROP TRIGGER refuse_appends")
            .execute(&db.writer)
            .await
            .unwrap();
    }

    fn body_of_blob(blob: &[u8]) -> String {
        let doc = yrs::Doc::new();
        apply_blob(&mut doc.transact_mut(), blob).unwrap();
        body_of(&doc)
    }

    async fn logged_body(docs: &Docs, db: &Db, note_id: &str) -> String {
        let seq = head(db, note_id).await;
        body_of_blob(&docs.state_at(note_id, seq).await.unwrap())
    }

    async fn served(doc: &Arc<OpenDoc>) -> Option<String> {
        doc.start_frames().await.ok()?;
        let frame = doc.sync_step2_for(&StateVector::default()).await.ok()?;
        let client = yrs::Doc::new();
        apply_frame(&client, &frame);
        Some(body_of(&client))
    }

    async fn assert_kept_back(docs: &Docs, db: &Db, doc: &Arc<OpenDoc>, unlogged: &str) {
        let served = served(doc).await;
        assert!(
            served.as_ref().is_none_or(|body| !body.contains(unlogged)),
            "served {served:?}"
        );
        let tags = UpdateNote {
            tags: Some(vec!["parked".to_owned()]),
            ..UpdateNote::default()
        };
        let parked = docs.update_doc(doc, &tags, &Rights::owner(OWNER)).await;
        let row = notes::get(db, OWNER, doc.note_id()).await.unwrap().unwrap();
        assert!(!row.body.contains(unlogged), "the row took {:?}", row.body);
        assert!(
            matches!(parked, Err(DocsError::Diverged { .. })),
            "{parked:?}"
        );
        docs.flush(doc).await;
        let snapshot: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT state_blob FROM snapshots WHERE note_id = ?1")
                .bind(doc.note_id())
                .fetch_optional(&db.readers)
                .await
                .unwrap();
        let snapshot = snapshot.map(|blob| body_of_blob(&blob));
        assert!(
            snapshot
                .as_ref()
                .is_none_or(|body| !body.contains(unlogged)),
            "snapshotted {snapshot:?}"
        );
    }

    async fn assert_reloaded(
        docs: &Docs,
        old: &Arc<OpenDoc>,
        mut frames: broadcast::Receiver<Vec<u8>>,
        unlogged: &str,
    ) {
        let fresh = docs.open(old.note_id()).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh, old));
        let body = body_text(&fresh).await;
        assert!(!body.contains(unlogged), "reloaded {body:?}");
        assert!(
            std::iter::from_fn(|| frames.try_recv().ok()).any(|frame| frame.is_empty()),
            "the old doc's sockets were not told to drop"
        );
    }

    /// The failed commit unlocks the doc, then waits on the registry lock to discard it.
    #[tokio::test]
    async fn a_failed_append_is_kept_back() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let unlogged = insert_text(&replica(&doc).await, 0, "unlogged ");
        let frames = doc.subscribe();
        refuse_appends(&db).await;
        let registry = docs.open.lock().await;
        let failed = tokio::spawn({
            let (docs, doc) = (docs.clone(), doc.clone());
            async move {
                docs.apply_update(&doc, &unlogged, &Rights::owner(OWNER))
                    .await
            }
        });
        let let_go = async {
            while !doc
                .state
                .try_lock()
                .is_ok_and(|state| body_of(state.awareness.doc()).starts_with("unlogged"))
            {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), let_go)
            .await
            .expect("the commit failed and let go of the doc");
        allow_appends(&db).await;

        assert_kept_back(&docs, &db, &doc, "unlogged").await;
        drop(registry);
        assert!(failed.await.unwrap().is_err());
        assert_reloaded(&docs, &doc, frames, "unlogged").await;
    }

    /// The title edit in the finder's update waits on state the server lacks.
    #[tokio::test]
    async fn a_quarantined_update_partly_applied_is_kept_back() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let adas_title = set_title(&replica(&doc).await, "Ada's plan");
        let bob = replica(&doc).await;
        bob.transact_mut()
            .apply_update(Update::decode_v1(&adas_title).unwrap())
            .unwrap();
        let (text, meta) = (bob.get_or_insert_text(CONTENT), bob.get_or_insert_map(META));
        let bobs = edit(&bob, |txn| {
            text.insert(txn, 8, ", unlogged");
            meta.insert(txn, "title", Any::from("Bob's plan"));
        });
        let frames = doc.subscribe();
        let rejected = docs.apply_update(&doc, &bobs, &finder()).await.unwrap_err();
        assert!(
            matches!(rejected, DocsError::Rejected { .. }),
            "{rejected:?}"
        );
        assert_eq!(body_text(&doc).await, "the plan, unlogged");

        assert_kept_back(&docs, &db, &doc, "unlogged").await;
        assert_reloaded(&docs, &doc, frames, "unlogged").await;
    }

    #[tokio::test]
    async fn a_failed_write_as_in_a_rest_write_is_kept_back() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        doc.state.lock().await.fail_write_as = true;
        let frames = doc.subscribe();
        let failed = docs
            .update_doc(&doc, &body_change("the plan, unlogged"), &finder())
            .await
            .unwrap_err();
        assert!(matches!(failed, DocsError::Diverged { .. }), "{failed:?}");
        assert_eq!(body_text(&doc).await, "the plan, unlogged");

        assert_kept_back(&docs, &db, &doc, "unlogged").await;
        assert_reloaded(&docs, &doc, frames, "unlogged").await;
    }

    #[tokio::test]
    async fn a_failed_write_as_in_a_rename_rewrite_is_kept_back() {
        let (docs, db, _guard) = engine_db().await;
        let index = seeded_note(&docs, "Index", "[[Old]] early\n").await;
        let doc = docs.open(&index).await.unwrap();
        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 14, "[[Old]] bob\n"), &finder())
            .await
            .unwrap();
        doc.state.lock().await.fail_write_as = true;
        let frames = doc.subscribe();
        let failed = docs
            .rewrite_referrer(&doc, "Old", "New", OWNER)
            .await
            .unwrap_err();
        assert!(matches!(failed, DocsError::Diverged { .. }), "{failed:?}");
        assert_eq!(body_text(&doc).await, "[[New]] early\n[[New]] bob\n");

        assert_kept_back(&docs, &db, &doc, "[[New]]").await;
        assert_reloaded(&docs, &doc, frames, "[[New]]").await;
    }

    #[tokio::test]
    async fn a_rest_write_cut_off_mid_commit_is_kept_back() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let frames = doc.subscribe();
        let writer = db.writer.begin().await.unwrap();
        let (change, owner) = (body_change("the plan, unlogged"), Rights::owner(OWNER));
        let write = docs.update_doc(&doc, &change, &owner);
        assert!(tokio::time::timeout(CUT_OFF, write).await.is_err());
        drop(writer);
        assert_eq!(body_text(&doc).await, "the plan, unlogged");

        assert_kept_back(&docs, &db, &doc, "unlogged").await;
        assert_reloaded(&docs, &doc, frames, "unlogged").await;
    }

    /// A panic in the referrer's task between the splice and the commit drops the state guard
    /// just as cutting the future off does.
    #[tokio::test]
    async fn a_rename_rewrite_cut_off_mid_commit_is_kept_back_and_retried() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Old", "").await;
        let src = seeded_note(&docs, "Source", "[[Old]] stands").await;
        let target_doc = docs.open(&target).await.unwrap();
        docs.update_doc(&target_doc, &retitle("New"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let doc = docs.open(&src).await.unwrap();
        let frames = doc.subscribe();
        let writer = db.writer.begin().await.unwrap();
        let rewrite = docs.rewrite_referrer(&doc, "Old", "New", OWNER);
        assert!(tokio::time::timeout(CUT_OFF, rewrite).await.is_err());
        drop(writer);
        assert_eq!(body_text(&doc).await, "[[New]] stands");

        assert_kept_back(&docs, &db, &doc, "[[New]]").await;
        assert_reloaded(&docs, &doc, frames, "[[New]]").await;
        assert!(!crate::renames::drain(&docs).await);
        assert_eq!(logged_body(&docs, &db, &src).await, "[[New]] stands");
        let pending = crate::renames::pending(&db, Duration::ZERO).await;
        assert_eq!(pending.unwrap(), 0);
    }

    #[tokio::test]
    async fn a_rewrite_refused_by_a_doc_ahead_of_its_log_stays_pending() {
        let (docs, db, _guard) = engine_db().await;
        let target = seeded_note(&docs, "Old", "").await;
        let src = seeded_note(&docs, "Source", "[[Old]] stands").await;
        let target_doc = docs.open(&target).await.unwrap();
        docs.update_doc(&target_doc, &retitle("New"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let doc = docs.open(&src).await.unwrap();
        let writer = db.writer.begin().await.unwrap();
        let (change, owner) = (
            body_change("[[Old]] stands, unlogged"),
            Rights::owner(OWNER),
        );
        let write = docs.update_doc(&doc, &change, &owner);
        assert!(tokio::time::timeout(CUT_OFF, write).await.is_err());
        drop(writer);

        let held = doc.state.lock().await;
        let drained = tokio::spawn({
            let docs = docs.clone();
            async move { crate::renames::drain(&docs).await }
        });
        let opened = async {
            while Arc::strong_count(&doc) < 3 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), opened)
            .await
            .expect("the worker opened the referrer");
        drop(held);
        assert!(drained.await.unwrap(), "the drain reported no error");
        let pending = crate::renames::pending(&db, Duration::ZERO).await;
        assert_eq!(pending.unwrap(), 1);
        assert_eq!(logged_body(&docs, &db, &src).await, "[[Old]] stands");

        assert!(!crate::renames::drain(&docs).await);
        let pending = crate::renames::pending(&db, Duration::ZERO).await;
        assert_eq!(pending.unwrap(), 0);
        assert_eq!(logged_body(&docs, &db, &src).await, "[[New]] stands");
    }

    #[tokio::test]
    async fn an_open_during_a_commit_keeps_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let mut frames = doc.subscribe();
        let writer = db.writer.begin().await.unwrap();
        let committing = tokio::spawn({
            let (docs, doc) = (docs.clone(), doc.clone());
            async move {
                let change = body_change("the plan, logged");
                docs.update_doc(&doc, &change, &Rights::owner(OWNER)).await
            }
        });
        let held = async {
            while doc.state.try_lock().is_ok() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), held)
            .await
            .expect("the commit took the doc");

        let opened = tokio::time::timeout(Duration::from_secs(5), docs.open(&plan))
            .await
            .expect("an open waits on no commit");
        assert!(Arc::ptr_eq(&opened.unwrap(), &doc));
        drop(writer);
        committing.await.unwrap().unwrap();
        assert_eq!(served(&doc).await.as_deref(), Some("the plan, logged"));
        assert!(!frames.recv().await.unwrap().is_empty());
    }

    /// `waiting` is applied twice, as a peer sends it again on reconnect.
    #[tokio::test]
    async fn an_update_left_waiting_is_logged_once() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        let first = insert_text(&ada, 0, "first ");
        let waiting = insert_text(&ada, 0, "waiting ");
        let owner = Rights::owner(OWNER);
        docs.apply_update(&doc, &waiting, &owner).await.unwrap();
        let logged = log_len(&db, &plan).await;
        docs.apply_update(&doc, &waiting, &owner).await.unwrap();
        assert_eq!(log_len(&db, &plan).await, logged);
        docs.apply_update(&doc, &first, &owner).await.unwrap();
        assert_eq!(body_text(&doc).await, "waiting first the plan");
        assert_eq!(
            logged_body(&docs, &db, &plan).await,
            "waiting first the plan"
        );
        assert_every_insert_mapped(&db, &plan, UpdateSeq::NONE).await;
    }

    /// Timestamps have millisecond precision; anything asserting order must put more than one tick
    /// between writes.
    fn beat_timestamp_resolution() {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    #[tokio::test]
    async fn seed_missing_moves_placeholder_notes_onto_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        for title in ["Legacy one", "Legacy two"] {
            notes::create(
                &db,
                NewNote {
                    owner: OWNER.to_owned(),
                    title: title.into(),
                    body: format!("{title} body"),
                    tags: vec!["old".into()],
                },
            )
            .await
            .unwrap();
        }
        seeded_note(&docs, "Already on the doc", "").await;

        assert_eq!(docs.seed_missing().await.unwrap(), 2);
        for note in notes::list(&db, OWNER, None).await.unwrap() {
            let doc = docs.open(&note.id).await.unwrap();
            assert_eq!(body_text(&doc).await, note.body);
        }
        assert_eq!(docs.seed_missing().await.unwrap(), 0);
    }

    fn finder() -> Rights {
        Rights {
            user: "bob".to_owned(),
            role: crate::access::Role::Finder,
        }
    }

    async fn row_stamps(db: &Db, note_id: &str) -> (String, String, String, MirrorSeq) {
        sqlx::query_as("SELECT title, updated_at, updated_by, mirror_seq FROM notes WHERE id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_finders_title_is_put_back_and_only_a_real_edit_names_them() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        // A retitle of a linked note journals a rename.
        seeded_note(&docs, "Index", "see [[Plan]]").await;
        let doc = docs.open(&plan).await.unwrap();
        let created = row_stamps(&db, &plan).await;
        assert_eq!(created.2, OWNER);

        beat_timestamp_resolution();
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Bob's plan"), &finder())
            .await
            .unwrap();
        assert_eq!(log_len(&db, &plan).await, 3);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Plan"));
        assert_eq!(row_stamps(&db, &plan).await, created);
        assert_eq!(indexed_seq(&db, &plan).await, Some(UpdateSeq(2)));
        assert_eq!(sessions(&db, &plan).await, vec![(OWNER.into(), 1)]);

        let client = replica(&doc).await;
        let text = client.get_or_insert_text(CONTENT);
        let meta = client.get_or_insert_map(META);
        let both = edit(&client, |txn| {
            meta.insert(txn, "title", Any::from("Bob's plan"));
            text.insert(txn, 8, " and bob's");
        });
        docs.apply_update(&doc, &both, &finder()).await.unwrap();
        assert_eq!(log_len(&db, &plan).await, 5);
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Plan"));
        let (title, updated_at, updated_by, seq) = row_stamps(&db, &plan).await;
        assert_eq!(title, "Plan");
        assert!(updated_at > created.1);
        assert_eq!(updated_by, "bob");
        assert!(seq > created.3);
        assert!(journal(&db).await.is_empty());
        let both_wrote = vec![("bob".into(), 1), (OWNER.into(), 1)];
        assert_eq!(sessions(&db, &plan).await, both_wrote);
    }

    #[tokio::test]
    async fn a_finder_cannot_title_a_draft() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Plan", "").await;
        let index = seeded_note(&docs, "Index", "see [[Hello there]]").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(None, "Hello there\nsee [[Plan]]"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        let client = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&client, 0, "Big "), &finder())
            .await
            .unwrap();
        // A draft's label is re-derived from its first line, whoever edits it.
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Big Hello there");
        assert!(!note.titled);
        assert_eq!(note.body, "Big Hello there\nsee [[Plan]]");
        assert_eq!(note.updated_by, "bob");
        assert_eq!(doc_title(&doc).await, None);
        assert_eq!(log_len(&db, MINTED_A).await, 2);

        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Hello there"), &finder())
            .await
            .unwrap();
        assert_eq!(doc_title(&doc).await, None);
        assert!(
            !notes::get(&db, OWNER, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .titled
        );
        assert_eq!(link_rows(&db, &index).await, [("Hello there".into(), None)]);
        assert!(journal(&db).await.is_empty());

        docs.rewrite_referrer(&doc, "Plan", "Plan B", OWNER)
            .await
            .unwrap();
        assert!(
            docs.index(MINTED_A, &*doc.state.lock().await, Origin::Edit)
                .await
        );
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.body, "Big Hello there\nsee [[Plan B]]");
        assert_eq!(note.updated_by, "bob");
    }

    #[tokio::test]
    async fn a_finders_rest_edit_may_not_retitle() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        assert!(matches!(
            docs.update_doc(&doc, &retitle("Bob's plan"), &finder())
                .await
                .unwrap_err(),
            DocsError::Forbidden { .. }
        ));
        let mixed = UpdateNote {
            title: Some("Bob's plan".to_owned()),
            body: Some("defaced".to_owned()),
            tags: None,
        };
        assert!(matches!(
            docs.update_doc(&doc, &mixed, &finder()).await.unwrap_err(),
            DocsError::Forbidden { .. }
        ));
        assert_eq!(body_text(&doc).await, "the plan");
        assert_eq!(log_len(&db, &plan).await, 1);

        let changes = UpdateNote {
            title: Some("Plan".to_owned()),
            body: Some("the plan, as bob has it".to_owned()),
            tags: Some(vec!["shared".to_owned()]),
        };
        docs.update_doc(&doc, &changes, &finder()).await.unwrap();
        let note = notes::get(&db, OWNER, &plan).await.unwrap().unwrap();
        assert_eq!(note.title, "Plan");
        assert_eq!(note.body, "the plan, as bob has it");
        assert_eq!(note.tags, ["shared"]);
        assert_eq!(note.updated_by, "bob");
    }

    #[tokio::test]
    async fn a_finder_may_echo_a_derived_title() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Hello there", "").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(&doc, &draft(None, "Hello there"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let changes = UpdateNote {
            title: Some("Hello there".to_owned()),
            body: Some("Hello there\nfrom bob".to_owned()),
            tags: None,
        };
        docs.update_doc(&doc, &changes, &finder()).await.unwrap();
        let note = notes::get(&db, OWNER, MINTED_A).await.unwrap().unwrap();
        assert_eq!(note.title, "Hello there");
        assert_eq!(note.body, "Hello there\nfrom bob");
        assert_eq!(doc_title(&doc).await, None);
    }

    #[tokio::test]
    async fn a_finders_update_that_waits_on_unseen_state_is_quarantined() {
        let (docs, _db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        let adas_title = set_title(&ada, "Ada's plan");
        let bob = replica(&doc).await;
        bob.transact_mut()
            .apply_update(Update::decode_v1(&adas_title).unwrap())
            .unwrap();
        let bobs_title = set_title(&bob, "Bob's plan");

        assert!(matches!(
            docs.apply_update(&doc, &bobs_title, &finder())
                .await
                .unwrap_err(),
            DocsError::Rejected { .. }
        ));
        assert_eq!(docs.quarantined_count().await.unwrap(), 1);
        let doc = docs.open(&plan).await.unwrap();
        docs.apply_update(&doc, &adas_title, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Ada's plan"));
    }

    #[tokio::test]
    async fn state_an_owner_left_parked_does_not_lock_a_finder_out() {
        let (docs, _db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        let _unsent = insert_text(&ada, 0, "unsent ");
        let waiting = insert_text(&ada, 0, "waiting ");
        docs.apply_update(&doc, &waiting, &Rights::owner(OWNER))
            .await
            .unwrap();
        assert!(
            doc.state
                .lock()
                .await
                .awareness
                .doc()
                .transact()
                .has_missing_updates()
        );

        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 8, "!"), &finder())
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "the plan!");
    }

    async fn live_id(doc: &Arc<OpenDoc>) -> ClientID {
        doc.state.lock().await.awareness.doc().client_id()
    }

    async fn hand_of(db: &Db, note_id: &str, client: ClientID) -> Option<String> {
        sqlx::query_scalar("SELECT user_id FROM note_clients WHERE note_id = ?1 AND client_id = ?2")
            .bind(note_id)
            .bind(hands::sql_id(client))
            .fetch_optional(&db.readers)
            .await
            .unwrap()
    }

    async fn head(db: &Db, note_id: &str) -> UpdateSeq {
        sqlx::query_scalar("SELECT max(seq) FROM updates WHERE note_id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn logged(db: &Db, note_id: &str, seq: UpdateSeq) -> Update {
        let blob: Vec<u8> =
            sqlx::query_scalar("SELECT update_blob FROM updates WHERE note_id = ?1 AND seq = ?2")
                .bind(note_id)
                .bind(seq)
                .fetch_one(&db.readers)
                .await
                .unwrap();
        Update::decode_v1(&blob).unwrap()
    }

    fn inserts(update: &Update) -> Vec<ClientID> {
        hands::inserted(update, &StateVector::default())
    }

    async fn hand_count(db: &Db, note_id: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM note_clients WHERE note_id = ?1")
            .bind(note_id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn reload(docs: &Docs, note_id: &str) -> Arc<OpenDoc> {
        docs.open.lock().await.remove(note_id);
        docs.open(note_id).await.unwrap()
    }

    async fn unrecord(docs: &Docs, db: &Db, note_id: &str) -> Arc<OpenDoc> {
        sqlx::query("DELETE FROM note_clients WHERE note_id = ?1")
            .bind(note_id)
            .execute(&db.writer)
            .await
            .unwrap();
        reload(docs, note_id).await
    }

    async fn assert_every_insert_mapped(db: &Db, note_id: &str, since: UpdateSeq) {
        let rows: Vec<(UpdateSeq, Vec<u8>)> = sqlx::query_as(
            "SELECT seq, update_blob FROM updates WHERE note_id = ?1 AND seq > ?2 ORDER BY seq",
        )
        .bind(note_id)
        .bind(since)
        .fetch_all(&db.readers)
        .await
        .unwrap();
        for (seq, blob) in rows {
            for client in inserts(&Update::decode_v1(&blob).unwrap()) {
                assert!(
                    hand_of(db, note_id, client).await.is_some(),
                    "seq {} inserts under {client:?}, which no row maps",
                    seq.0
                );
            }
        }
    }

    fn body_change(body: &str) -> UpdateNote {
        UpdateNote {
            title: None,
            body: Some(body.to_owned()),
            tags: None,
        }
    }

    #[tokio::test]
    async fn a_socket_update_maps_its_inserts_to_its_user() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        let owner = Rights::owner(OWNER);
        docs.apply_update(&doc, &insert_text(&ada, 0, "my "), &owner)
            .await
            .unwrap();
        assert_eq!(
            hand_of(&db, &plan, ada.client_id()).await.as_deref(),
            Some(OWNER)
        );
        assert!(doc.state.lock().await.hands.contains_key(&ada.client_id()));
        docs.apply_update(&doc, &insert_text(&ada, 0, "so "), &owner)
            .await
            .unwrap();
        assert_eq!(hand_count(&db, &plan).await, 2);
        assert_every_insert_mapped(&db, &plan, UpdateSeq::NONE).await;
    }

    #[tokio::test]
    async fn a_delete_maps_nobody() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&ada, 8, " today"), &Rights::owner(OWNER))
            .await
            .unwrap();
        let doc = unrecord(&docs, &db, &plan).await;
        let since = head(&db, &plan).await;
        let bob = replica(&doc).await;
        let text = bob.get_or_insert_text(CONTENT);
        let cut = edit(&bob, |txn| text.remove_range(txn, 8, 6));
        docs.apply_update(&doc, &cut, &finder()).await.unwrap();
        assert_eq!(body_text(&doc).await, "the plan");
        assert_eq!(head(&db, &plan).await, UpdateSeq(since.0 + 1));
        assert_eq!(hand_count(&db, &plan).await, 0);
    }

    #[tokio::test]
    async fn offline_sessions_map_to_the_reconnecting_user() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let first = replica(&doc).await;
        insert_text(&first, 0, "one ");
        let second = yrs::Doc::new();
        let state = first
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        second
            .transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        insert_text(&second, 0, "two ");
        let bob = yrs::Doc::new();
        let state = second
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        bob.transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();

        let since = head(&db, &plan).await;
        let held = doc
            .state
            .lock()
            .await
            .awareness
            .doc()
            .transact()
            .state_vector();
        let step2 = bob.transact().encode_state_as_update_v1(&held);
        docs.apply_update(&doc, &step2, &finder()).await.unwrap();
        assert_eq!(body_text(&doc).await, "two one the plan");
        for session in [&first, &second] {
            let hand = hand_of(&db, &plan, session.client_id()).await;
            assert_eq!(hand.as_deref(), Some("bob"));
        }
        assert_eq!(hand_of(&db, &plan, bob.client_id()).await, None);
        assert_every_insert_mapped(&db, &plan, since).await;
    }

    #[tokio::test]
    async fn a_resent_copy_maps_only_what_is_new() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = unrecord(&docs, &db, &plan).await;
        let bob = replica(&doc).await;
        insert_text(&bob, 8, ", offline");
        let stored = bob
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let seed = inserts(&logged(&db, &plan, UpdateSeq(0)).await);
        docs.apply_update(&doc, &stored, &finder()).await.unwrap();
        assert_eq!(body_text(&doc).await, "the plan, offline");
        let hand = hand_of(&db, &plan, bob.client_id()).await;
        assert_eq!(hand.as_deref(), Some("bob"));
        assert_eq!(hand_count(&db, &plan).await, 1);
        for client in seed {
            assert_eq!(hand_of(&db, &plan, client).await, None);
        }
    }

    #[tokio::test]
    async fn the_first_mapping_wins() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&ada, 0, "my "), &Rights::owner(OWNER))
            .await
            .unwrap();
        // Reload so the conflict is resolved by the row and not the cache.
        let doc = reload(&docs, &plan).await;
        let forged = yrs::Doc::with_client_id(ada.client_id().get());
        let state = ada
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        forged
            .transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        let since = head(&db, &plan).await;
        for word in ["bob ", "again "] {
            docs.apply_update(&doc, &insert_text(&forged, 0, word), &finder())
                .await
                .unwrap();
        }
        assert_eq!(body_text(&doc).await, "again bob my the plan");
        assert_eq!(head(&db, &plan).await, UpdateSeq(since.0 + 2));
        assert_eq!(
            hand_of(&db, &plan, ada.client_id()).await.as_deref(),
            Some(OWNER)
        );
        assert_eq!(doc.state.lock().await.warned.len(), 1);
    }

    #[tokio::test]
    async fn a_quarantined_update_maps_nothing() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        let adas_title = set_title(&ada, "Ada's plan");
        let bob = replica(&doc).await;
        bob.transact_mut()
            .apply_update(Update::decode_v1(&adas_title).unwrap())
            .unwrap();
        let bobs = set_title(&bob, "Bob's plan");
        assert!(docs.apply_update(&doc, &bobs, &finder()).await.is_err());
        assert_eq!(docs.quarantined_count().await.unwrap(), 1);
        assert_eq!(hand_of(&db, &plan, bob.client_id()).await, None);
        assert_eq!(hand_of(&db, &plan, ada.client_id()).await, None);
    }

    #[tokio::test]
    async fn rest_writes_map_to_their_caller() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let live = live_id(&doc).await;
        let owner = Rights::owner(OWNER);
        docs.update_doc(&doc, &body_change("the plan, by ada"), &owner)
            .await
            .unwrap();
        assert_eq!(hand_of(&db, &plan, live).await.as_deref(), Some(OWNER));

        let since = head(&db, &plan).await;
        docs.update_doc(&doc, &body_change("the plan, by bob"), &finder())
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "the plan, by bob");
        let minted = doc.state.lock().await.minted["bob"];
        assert_ne!(minted, live);
        assert_eq!(hand_of(&db, &plan, minted).await.as_deref(), Some("bob"));
        assert_eq!(hand_of(&db, &plan, live).await.as_deref(), Some(OWNER));
        let bobs = logged(&db, &plan, UpdateSeq(since.0 + 1)).await;
        assert_eq!(inserts(&bobs), [minted]);
        let removed = bobs.delete_set();
        assert_eq!(removed.len(), 1);
        for clock in 0..9 {
            let named = removed.contains(&yrs::ID::new(live, clock));
            assert_eq!(named, (5..8).contains(&clock), "clock {clock}");
        }

        docs.update_doc(&doc, &body_change("the plan, by bob!"), &finder())
            .await
            .unwrap();
        assert_eq!(doc.state.lock().await.minted["bob"], minted);
        assert_every_insert_mapped(&db, &plan, UpdateSeq::NONE).await;
    }

    #[tokio::test]
    async fn a_restore_is_the_owners() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let live = live_id(&doc).await;
        let bob = replica(&doc).await;
        let since = head(&db, &plan).await;
        docs.apply_update(&doc, &set_title(&bob, "Bob's plan"), &finder())
            .await
            .unwrap();
        assert_eq!(doc_title(&doc).await.as_deref(), Some("Plan"));
        assert_eq!(head(&db, &plan).await, UpdateSeq(since.0 + 2));
        let restore = logged(&db, &plan, UpdateSeq(since.0 + 2)).await;
        assert_eq!(inserts(&restore), [live]);
        assert_eq!(hand_of(&db, &plan, live).await.as_deref(), Some(OWNER));
        let hand = hand_of(&db, &plan, bob.client_id()).await;
        assert_eq!(hand.as_deref(), Some("bob"));
        assert_every_insert_mapped(&db, &plan, since).await;
    }

    #[tokio::test]
    async fn a_seed_and_a_materialize_are_the_owners() {
        let (docs, db, _guard) = engine_db().await;
        let created = seeded_note(&docs, "Plan", "the plan").await;
        let healed = placeholder_note(&db, "Old", "an old note").await.id;
        docs.open_seeded(&healed).await.unwrap();
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        let capture = draft(Some("Capture"), "captured");
        docs.apply_update(&doc, &capture, &Rights::owner(OWNER))
            .await
            .unwrap();
        for note in [created.as_str(), &healed, MINTED_A] {
            let clients = inserts(&logged(&db, note, UpdateSeq(0)).await);
            assert!(!clients.is_empty());
            for client in clients {
                assert_eq!(hand_of(&db, note, client).await.as_deref(), Some(OWNER));
            }
            assert_every_insert_mapped(&db, note, UpdateSeq::NONE).await;
        }
        let before = hand_count(&db, &created).await;
        docs.seed(&created, "Plan", "the plan", &[]).await.unwrap();
        assert_eq!(hand_count(&db, &created).await, before);
    }

    #[tokio::test]
    async fn a_rename_rewrite_writes_as_the_spans_first_author() {
        let (docs, db, _guard) = engine_db().await;
        let index = seeded_note(&docs, "Index", "[[Old]] early\n").await;
        let doc = unrecord(&docs, &db, &index).await;
        let ada = replica(&doc).await;
        let adas = insert_text(&ada, 14, "[[Old]] ada\n");
        docs.apply_update(&doc, &adas, &Rights::owner(OWNER))
            .await
            .unwrap();
        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 26, "[[Old]] bob\n"), &finder())
            .await
            .unwrap();
        let since = head(&db, &index).await;
        let doc = reload(&docs, &index).await;

        docs.rewrite_referrer(&doc, "Old", "New", OWNER)
            .await
            .unwrap();
        let body = body_text(&doc).await;
        assert_eq!(body, "[[New]] early\n[[New]] ada\n[[New]] bob\n");
        assert_eq!(head(&db, &index).await, UpdateSeq(since.0 + 2));
        let firsts = {
            let state = doc.state.lock().await;
            let txn = state.awareness.doc().transact();
            let text = txn.get_text(CONTENT).unwrap();
            (links::scan(&body).iter())
                .map(|span| first_client(&text, &txn, span.range.start).unwrap())
                .collect::<Vec<_>>()
        };
        let mut authors = Vec::new();
        for client in firsts {
            authors.push(hand_of(&db, &index, client).await.unwrap());
        }
        assert_eq!(authors, [OWNER, OWNER, "bob"]);
        let writers: Vec<String> = sqlx::query_scalar("SELECT writer FROM links WHERE src_id = ?1")
            .bind(&index)
            .fetch_all(&db.readers)
            .await
            .unwrap();
        assert_eq!(writers, [OWNER]);
        assert_every_insert_mapped(&db, &index, since).await;
    }

    #[test]
    fn sticky_index_after_names_the_character_at_start() {
        let ada = yrs::Doc::with_client_id(1);
        let text = ada.get_or_insert_text(CONTENT);
        text.insert(&mut ada.transact_mut(), 0, "café [[Old]]");
        let bob = yrs::Doc::with_client_id(2);
        let state = ada
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        bob.transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        let bobs = insert_text(&bob, 13, "ü [[Old]]");
        ada.transact_mut()
            .apply_update(Update::decode_v1(&bobs).unwrap())
            .unwrap();

        let txn = ada.transact();
        let body = text.get_string(&txn);
        assert_eq!(body, "café [[Old]]ü [[Old]]");
        let client = |at| first_client(&text, &txn, at).map(|id| id.get());
        let spans = links::scan(&body);
        assert_eq!(client(spans[0].range.start), Some(1));
        assert_eq!(client(spans[1].range.start), Some(2));
        assert_eq!(client(12), Some(1));
        assert_eq!(client(13), Some(2));
        assert_eq!(client(body.len()), None);
    }

    #[test]
    fn a_live_doc_whose_id_the_log_holds_is_rebuilt_under_another() {
        let logged = draft(Some("Plan"), "the plan");
        let taken = inserts(&Update::decode_v1(&logged).unwrap())[0];
        let mut draws = [taken, ClientID::new(8)].into_iter();
        let Ok(state) = live_doc(
            || draws.next().unwrap(),
            |doc| {
                apply_blob(&mut doc.transact_mut(), &logged).unwrap();
                Ok::<_, std::convert::Infallible>(DocState::new(doc, UpdateSeq(0), 0))
            },
        );
        assert_eq!(state.awareness.doc().client_id(), ClientID::new(8));
    }

    fn drain(frames: &mut broadcast::Receiver<Vec<u8>>) -> Vec<Vec<u8>> {
        std::iter::from_fn(|| frames.try_recv().ok()).collect()
    }

    fn kinds(frames: &[Vec<u8>]) -> Vec<&'static str> {
        (frames.iter())
            .map(|frame| match Message::decode_v1(frame) {
                Ok(Message::Custom(MSG_HANDS, _)) => "hands",
                Ok(Message::Custom(MSG_ANSWERED, _)) => "answered",
                Ok(Message::Sync(SyncMessage::SyncStep1(_))) => "step1",
                Ok(Message::Sync(SyncMessage::Update(_))) => "update",
                Ok(Message::Awareness(_)) => "awareness",
                _ => "other",
            })
            .collect()
    }

    fn named(frame: &[u8]) -> Vec<(ClientID, String)> {
        let rows = hands::read(frame).expect("a hands frame");
        (rows.into_iter())
            .map(|(client, hand)| (client, hand.user))
            .collect()
    }

    #[tokio::test]
    async fn guest_rows_load_with_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&ada, 0, "my "), &Rights::owner(OWNER))
            .await
            .unwrap();
        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 0, "our "), &finder())
            .await
            .unwrap();
        let at: u64 = sqlx::query_scalar(
            "SELECT unixepoch(at) FROM note_clients \
             WHERE note_id = ?1 AND client_id = ?2",
        )
        .bind(&plan)
        .bind(hands::sql_id(bob.client_id()))
        .fetch_one(&db.readers)
        .await
        .unwrap();
        let user = "bob".to_owned();
        let bobs = HashMap::from([(bob.client_id(), Hand { user, at })]);
        assert_eq!(doc.state.lock().await.guests, bobs);

        let doc = reload(&docs, &plan).await;
        assert_eq!(doc.state.lock().await.guests, bobs);
        assert_eq!(hand_count(&db, &plan).await, 3);
    }

    #[tokio::test]
    async fn a_new_id_is_named_before_its_text() {
        let (docs, db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let (bob, ada) = (replica(&doc).await, replica(&doc).await);
        let mut frames = doc.subscribe();
        for (client, rights) in [(&bob, finder()), (&ada, Rights::owner(OWNER))] {
            docs.apply_update(&doc, &insert_text(client, 0, "a "), &rights)
                .await
                .unwrap();
            let sent = drain(&mut frames);
            assert_eq!(kinds(&sent), ["hands", "update"]);
            assert_eq!(named(&sent[0]), [(client.client_id(), rights.user.clone())]);
            docs.apply_update(&doc, &insert_text(client, 0, "b "), &rights)
                .await
                .unwrap();
            assert_eq!(kinds(&drain(&mut frames)), ["update"]);
        }

        // The held title makes the materialize write the doc back.
        seeded_note(&docs, "Taken", "").await;
        let capture = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        let mut frames = capture.subscribe();
        let first = draft(Some("Taken"), "captured");
        docs.apply_update(&capture, &first, &Rights::owner(OWNER))
            .await
            .unwrap();
        let sent = drain(&mut frames);
        assert_eq!(kinds(&sent), ["hands", "update", "update"]);
        let mut seed = inserts(&logged(&db, MINTED_A, UpdateSeq(0)).await);
        seed.sort_unstable();
        let owners: Vec<_> = (seed.into_iter())
            .map(|client| (client, OWNER.to_owned()))
            .collect();
        assert_eq!(owners.len(), 2, "the capture's id and the writeback's");
        assert_eq!(named(&sent[0]), owners);
        assert!(doc_taken(&capture).await.is_some());
    }

    #[tokio::test]
    async fn minted_ids_are_named() {
        let (docs, _db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let mut frames = doc.subscribe();
        docs.update_doc(&doc, &body_change("the plan, by bob"), &finder())
            .await
            .unwrap();
        let minted = doc.state.lock().await.minted["bob"];
        let sent = drain(&mut frames);
        assert_eq!(kinds(&sent), ["hands", "update"]);
        assert_eq!(named(&sent[0]), [(minted, "bob".to_owned())]);

        let index = seeded_note(&docs, "Index", "early\n").await;
        let doc = docs.open(&index).await.unwrap();
        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 6, "[[Old]] bob\n"), &finder())
            .await
            .unwrap();
        let mut frames = doc.subscribe();
        docs.rewrite_referrer(&doc, "Old", "New", OWNER)
            .await
            .unwrap();
        assert_eq!(body_text(&doc).await, "early\n[[New]] bob\n");
        let minted = doc.state.lock().await.minted["bob"];
        let sent = drain(&mut frames);
        assert_eq!(kinds(&sent), ["hands", "update", "answered"]);
        assert_eq!(named(&sent[0]), [(minted, "bob".to_owned())]);
    }

    #[tokio::test]
    async fn the_opening_frames_name_every_guest() {
        let (docs, _db, _guard) = engine_db().await;
        let plan = seeded_note(&docs, "Plan", "the plan").await;
        let doc = docs.open(&plan).await.unwrap();
        let ada = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&ada, 0, "my "), &Rights::owner(OWNER))
            .await
            .unwrap();
        let start = doc.start_frames().await.unwrap();
        assert_eq!(kinds(&start), ["step1", "awareness"]);

        let bob = replica(&doc).await;
        docs.apply_update(&doc, &insert_text(&bob, 0, "our "), &finder())
            .await
            .unwrap();
        docs.update_doc(&doc, &body_change("our plan, by bob"), &finder())
            .await
            .unwrap();
        let minted = doc.state.lock().await.minted["bob"];
        let doc = reload(&docs, &plan).await;
        let start = doc.start_frames().await.unwrap();
        assert_eq!(kinds(&start), ["hands", "step1", "awareness"]);
        let mut bobs = vec![
            (bob.client_id(), "bob".to_owned()),
            (minted, "bob".to_owned()),
        ];
        bobs.sort();
        assert_eq!(named(&start[0]), bobs);
    }

    const ADA: &str = "ada";
    const BOB: &str = "bob";
    const CARA: &str = "cara";
    const DAN: &str = "dan";

    async fn page(docs: &Docs, owner: &str, title: &str, body: &str) -> String {
        docs.create_note(NewNote {
            owner: owner.into(),
            title: title.into(),
            body: body.into(),
            tags: Vec::new(),
        })
        .await
        .unwrap()
        .id
    }

    async fn set(
        db: &Db,
        owner: &str,
        id: &str,
        state: notes::State,
        people: &[&str],
    ) -> notes::Readers {
        let people = (!people.is_empty()).then(|| people.iter().map(|&p| p.to_owned()).collect());
        notes::set_readers(db, owner, id, state, people, None)
            .await
            .unwrap()
            .unwrap()
    }

    fn finder_as(user: &str) -> Rights {
        Rights {
            user: user.to_owned(),
            role: crate::access::Role::Finder,
        }
    }

    async fn write(docs: &Docs, id: &str, rights: &Rights, body: &str) {
        let doc = docs.open_seeded(id).await.unwrap();
        docs.update_doc(&doc, &body_change(body), rights)
            .await
            .unwrap();
    }

    async fn follow(db: &Db, note: &str, user: &str) {
        let mut txn = db.writer.begin().await.unwrap();
        assert!(
            access::grant(&mut txn, note, user, Via::Follow, None)
                .await
                .unwrap()
        );
        txn.commit().await.unwrap();
    }

    async fn via(db: &Db, note: &str, user: &str) -> Option<String> {
        sqlx::query_scalar("SELECT via FROM note_access WHERE note_id = ?1 AND user_id = ?2")
            .bind(note)
            .bind(user)
            .fetch_optional(&db.readers)
            .await
            .unwrap()
    }

    async fn dst(db: &Db, src: &str, anchor: &str) -> Option<String> {
        let stale: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM links \
             WHERE src_owner IS NOT (SELECT owner FROM notes WHERE id = src_id) \
                OR dst_owner IS NOT (SELECT owner FROM notes WHERE id = dst_id)",
        )
        .fetch_one(&db.readers)
        .await
        .unwrap();
        assert_eq!(stale, 0);
        sqlx::query_scalar("SELECT dst_id FROM links WHERE src_id = ?1 AND anchor = ?2")
            .bind(src)
            .bind(anchor)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    async fn taken_by(db: &Db, id: &str) -> Option<String> {
        sqlx::query_scalar("SELECT taken_by FROM notes WHERE id = ?1")
            .bind(id)
            .fetch_one(&db.readers)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_private_title_has_a_public_twin() {
        let (docs, db, _guard) = engine_db().await;
        let adas = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &adas, notes::State::Private, &[]).await;
        let bobs = page(&docs, BOB, "Journal", "").await;
        let diary = page(&docs, ADA, "Diary", "").await;
        set(&db, ADA, &diary, notes::State::Private, &[]).await;
        write(&docs, &diary, &Rights::owner(ADA), "see [[Journal]]").await;
        let index = page(&docs, ADA, "Index", "see [[Journal]]").await;
        let walks = page(&docs, BOB, "Walks", "see [[Journal]]").await;
        let plans = page(&docs, CARA, "Plans", "see [[Journal]]").await;
        assert_eq!(dst(&db, &diary, "Journal").await.as_ref(), Some(&adas));
        for src in [&index, &walks, &plans] {
            assert_eq!(dst(&db, src, "Journal").await.as_ref(), Some(&bobs));
        }

        let doc = docs.open_creatable(MINTED_A, ADA).await.unwrap();
        docs.apply_update(&doc, &draft(None, "more notes"), &Rights::owner(ADA))
            .await
            .unwrap();
        set(&db, ADA, MINTED_A, notes::State::Private, &[]).await;
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "journal"), &Rights::owner(ADA))
            .await
            .unwrap();
        assert!(
            !notes::get(&db, ADA, MINTED_A)
                .await
                .unwrap()
                .unwrap()
                .titled
        );
        let marker = Taken {
            title: "journal".into(),
            id: adas.clone(),
            owner: ADA.into(),
        };
        assert_eq!(doc_taken(&doc).await, Some(marker));
        assert_eq!(taken_by(&db, MINTED_A).await, Some(adas));
    }

    #[tokio::test]
    async fn going_private_takes_a_page_from_everyone_else() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        let walks = page(&docs, BOB, "Walks", "to the [[Tidepools]]").await;
        let plans = page(&docs, CARA, "Plans", "[[Tidepools]]").await;
        set(&db, CARA, &plans, notes::State::Private, &[]).await;
        let index = page(&docs, ADA, "Index", "[[Tidepools]]").await;
        let diary = page(&docs, ADA, "Diary", "[[Tidepools]]").await;
        set(&db, ADA, &diary, notes::State::Private, &[]).await;
        assert_eq!(dst(&db, &plans, "Tidepools").await.as_ref(), Some(&pools));

        assert!(
            set(&db, ADA, &pools, notes::State::Private, &[])
                .await
                .revoked
        );
        let seq = mirror_seq(&db, &pools).await;
        let paused: Vec<String> =
            sqlx::query_scalar("SELECT user_id FROM paused_access WHERE note_id = ?1 ORDER BY 1")
                .bind(&pools)
                .fetch_all(&db.readers)
                .await
                .unwrap();
        assert_eq!(paused, [BOB, CARA]);
        let revoked: Vec<(String, MirrorSeq)> =
            sqlx::query_as("SELECT user_id, seq FROM revoked WHERE note_id = ?1 ORDER BY 1")
                .bind(&pools)
                .fetch_all(&db.readers)
                .await
                .unwrap();
        assert_eq!(revoked, [(BOB.into(), seq), (CARA.into(), seq)]);
        assert!(access_rows(&db).await.iter().all(|row| row.0 != pools));
        for src in [&walks, &index, &plans] {
            assert_eq!(dst(&db, src, "Tidepools").await, None);
        }
        assert_eq!(dst(&db, &diary, "Tidepools").await.as_ref(), Some(&pools));

        let garden = page(&docs, ADA, "Garden", "").await;
        follow(&db, &garden, BOB).await;
        write(&docs, &garden, &finder_as(BOB), "[[Tidepools]]").await;
        assert_eq!(dst(&db, &garden, "Tidepools").await, None);
        assert_eq!(via(&db, &pools, BOB).await, None);
    }

    #[tokio::test]
    async fn a_notes_own_links_follow_its_namespace() {
        let (docs, db, _guard) = engine_db().await;
        let adas = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &adas, notes::State::Private, &[]).await;
        let bobs = page(&docs, BOB, "Journal", "").await;
        let pools = page(&docs, ADA, "Tidepools", "[[Journal]]").await;
        assert_eq!(dst(&db, &pools, "Journal").await.as_ref(), Some(&bobs));
        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        assert_eq!(dst(&db, &pools, "Journal").await.as_ref(), Some(&adas));
        set(&db, ADA, &pools, notes::State::Public, &[]).await;
        assert_eq!(dst(&db, &pools, "Journal").await.as_ref(), Some(&bobs));
    }

    #[tokio::test]
    async fn a_public_twin_refuses_the_swap_back_until_it_moves() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        let trip = page(&docs, DAN, "Trip", "[[Tidepools]]").await;
        assert_eq!(dst(&db, &trip, "Tidepools").await, None);
        let caras = page(&docs, CARA, "Tidepools", "").await;

        let before = mirror_cursor(&db).await;
        let refused = notes::set_readers(&db, ADA, &pools, notes::State::Public, None, None).await;
        assert!(matches!(refused, Err(NotesError::DuplicateTitle { .. })));
        assert_eq!(mirror_cursor(&db).await, before);
        assert!(notes::get(&db, ADA, &pools).await.unwrap().unwrap().private);

        let doc = docs.open_seeded(&caras).await.unwrap();
        docs.update_doc(&doc, &retitle("Rockpools"), &Rights::owner(CARA))
            .await
            .unwrap();
        set(&db, ADA, &pools, notes::State::Public, &[]).await;
        assert_eq!(dst(&db, &trip, "Tidepools").await.as_ref(), Some(&pools));
        assert_eq!(via(&db, &pools, DAN).await.as_deref(), Some("answer"));
    }

    #[tokio::test]
    async fn a_private_title_let_go_hands_its_links_to_the_public_twin() {
        let (docs, db, _guard) = engine_db().await;
        let adas = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &adas, notes::State::Private, &[]).await;
        let bobs = page(&docs, BOB, "Journal", "").await;
        let diary = page(&docs, ADA, "Diary", "").await;
        set(&db, ADA, &diary, notes::State::Private, &[]).await;
        write(&docs, &diary, &Rights::owner(ADA), "[[Journal]]").await;

        let doc = docs.open_seeded(&adas).await.unwrap();
        for (title, reaches) in [
            ("Log", &bobs),
            ("Journal", &adas),
            ("", &bobs),
            ("Journal", &adas),
        ] {
            docs.update_doc(&doc, &retitle(title), &Rights::owner(ADA))
                .await
                .unwrap();
            let reached = dst(&db, &diary, "Journal").await;
            assert_eq!(reached.as_ref(), Some(reaches), "{title}");
        }
        assert!(notes::delete(&db, ADA, &adas).await.unwrap());
        assert_eq!(dst(&db, &diary, "Journal").await.as_ref(), Some(&bobs));
        assert!(access_rows(&db).await.is_empty());
    }

    fn answered(frames: &mut broadcast::Receiver<Vec<u8>>) -> Vec<String> {
        (drain(frames).iter())
            .filter_map(|frame| match Message::decode_v1(frame) {
                Ok(Message::Custom(MSG_ANSWERED, title)) => Some(String::from_utf8(title).unwrap()),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn no_linker_hears_a_private_title() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        let diary = page(&docs, ADA, "Diary", "[[Tidepools]]").await;
        set(&db, ADA, &diary, notes::State::Private, &[]).await;
        let mut frames = docs.open_seeded(&diary).await.unwrap().subscribe();
        docs.tell_linkers(&pools).await;
        assert_eq!(answered(&mut frames), ["Tidepools"]);

        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        assert_eq!(dst(&db, &diary, "Tidepools").await.as_ref(), Some(&pools));
        docs.tell_linkers(&pools).await;
        assert!(answered(&mut frames).is_empty());
    }

    #[tokio::test]
    async fn taken_by_follows_the_docs_marker() {
        let (docs, db, _guard) = engine_db().await;
        let held = seeded_note(&docs, "Tidepools", "").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        docs.apply_update(
            &doc,
            &draft(Some("Tidepools"), "anemones"),
            &Rights::owner(OWNER),
        )
        .await
        .unwrap();
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&held));

        sqlx::query("UPDATE notes SET taken_by = NULL, indexed_seq = NULL WHERE id = ?1")
            .bind(MINTED_A)
            .execute(&db.writer)
            .await
            .unwrap();
        assert_eq!(docs.reconcile().await.unwrap(), 1);
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&held));

        sqlx::query("UPDATE notes SET taken_by = NULL WHERE id = ?1")
            .bind(MINTED_A)
            .execute(&db.writer)
            .await
            .unwrap();
        let before = mirror_seq(&db, MINTED_A).await;
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "Rockpools"), &finder())
            .await
            .unwrap();
        assert_eq!(mirror_seq(&db, MINTED_A).await, before);
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&held));

        for (title, marked) in [("Anemones", false), ("tidepools", true)] {
            let client = replica(&doc).await;
            docs.apply_update(&doc, &set_title(&client, title), &Rights::owner(OWNER))
                .await
                .unwrap();
            assert_eq!(doc_taken(&doc).await.is_some(), marked, "{title}");
            let marker = marked.then(|| held.clone());
            assert_eq!(taken_by(&db, MINTED_A).await, marker, "{title}");
        }
    }

    #[tokio::test]
    async fn a_shared_note_names_no_other_private_note() {
        let (docs, db, _guard) = engine_db().await;
        let journal = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &journal, notes::State::Private, &[]).await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        set(&db, ADA, &pools, notes::State::Shared, &[BOB]).await;

        let doc = docs.open_seeded(&pools).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "journal"), &Rights::owner(ADA))
            .await
            .unwrap();
        assert_eq!(
            notes::get(&db, ADA, &pools).await.unwrap().unwrap().title,
            "Tidepools"
        );
        assert_eq!(doc_taken(&doc).await, None);
        assert_eq!(taken_by(&db, &pools).await, None);
    }

    #[tokio::test]
    async fn a_shared_notes_links_resolve_in_public() {
        let (docs, db, _guard) = engine_db().await;
        let caras = page(&docs, CARA, "Diary", "").await;
        let journal = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &journal, notes::State::Shared, &[BOB]).await;
        write(&docs, &journal, &finder_as(BOB), "[[Diary]]").await;
        assert_eq!(dst(&db, &journal, "Diary").await.as_ref(), Some(&caras));
        assert_eq!(via(&db, &caras, BOB).await.as_deref(), Some("link"));
        let listed = notes::backlinks(&db, BOB, &caras).await.unwrap();
        assert_eq!(listed.backlinks[0].id, journal);

        let adas = page(&docs, ADA, "Draft", "").await;
        set(&db, ADA, &adas, notes::State::Private, &[]).await;
        let doc = docs.open_seeded(&adas).await.unwrap();
        docs.update_doc(&doc, &retitle("Diary"), &Rights::owner(ADA))
            .await
            .unwrap();
        write(&docs, &journal, &finder_as(BOB), "").await;
        write(&docs, &journal, &finder_as(BOB), "[[Diary]]").await;
        assert_eq!(dst(&db, &journal, "Diary").await.as_ref(), Some(&caras));

        set(&db, ADA, &journal, notes::State::Private, &[]).await;
        assert_eq!(dst(&db, &journal, "Diary").await.as_ref(), Some(&adas));
        set(&db, ADA, &journal, notes::State::Shared, &[]).await;
        assert_eq!(dst(&db, &journal, "Diary").await.as_ref(), Some(&caras));
    }

    #[tokio::test]
    async fn a_shared_note_names_none_of_its_owners_other_private_notes() {
        let (docs, db, _guard) = engine_db().await;
        let secret = page(&docs, ADA, "Secret", "[[Journal]]").await;
        let journal = page(&docs, ADA, "Journal", "[[Secret]]").await;
        set(&db, ADA, &secret, notes::State::Private, &[]).await;
        set(&db, ADA, &journal, notes::State::Shared, &[BOB]).await;
        assert_eq!(dst(&db, &secret, "Journal").await.as_ref(), Some(&journal));
        assert_eq!(dst(&db, &journal, "Secret").await, None);

        let around = notes::neighbors(&db, BOB).await.unwrap();
        assert!(around.stubs.is_empty(), "{around:?}");
        let inbound = notes::backlinks(&db, BOB, &journal).await.unwrap();
        assert!(inbound.backlinks.is_empty() && inbound.stubs.is_empty());
        let titled = notes::titles(&db, BOB, &["Secret".into(), "Journal".into()]).await;
        assert!(titled.unwrap().is_empty());
        assert_eq!(
            notes::discover(&db, BOB, &secret, &journal).await.unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn no_read_path_names_someone_elses_private_note() {
        let (docs, db, _guard) = engine_db().await;
        let index = page(&docs, ADA, "Index", "[[Plans]]").await;
        let plans = page(&docs, BOB, "Plans", "").await;
        let secret = page(&docs, BOB, "Secret", "[[Index]]").await;
        assert_eq!(via(&db, &plans, ADA).await.as_deref(), Some("answer"));
        set(&db, BOB, &plans, notes::State::Private, &[]).await;
        set(&db, BOB, &secret, notes::State::Private, &[]).await;
        assert_eq!(dst(&db, &secret, "Index").await.as_ref(), Some(&index));

        let named = |text: String| text.contains(&plans) || text.contains(&secret);
        let around = notes::neighbors(&db, ADA).await.unwrap();
        assert!(!named(format!("{around:?}")));
        let inbound = notes::backlinks(&db, ADA, &index).await.unwrap();
        assert!(!named(format!("{inbound:?}")));
        let asked = ["Plans".to_owned(), "Secret".to_owned()];
        assert!(notes::titles(&db, ADA, &asked).await.unwrap().is_empty());
        for id in [&plans, &secret] {
            assert_eq!(notes::discover(&db, ADA, id, &index).await.unwrap(), None);
        }
        assert_eq!(
            notes::discover_title(&db, ADA, "Plans", false)
                .await
                .unwrap(),
            None
        );
    }

    fn new_page(owner: &str, title: &str, body: &str) -> NewNote {
        NewNote {
            owner: owner.into(),
            title: title.into(),
            body: body.into(),
            tags: Vec::new(),
        }
    }

    #[tokio::test]
    async fn a_note_created_private_claims_only_its_owners_private_links() {
        let (docs, db, _guard) = engine_db().await;
        let walk = page(&docs, CARA, "Walk", "past the [[Diary]]").await;
        let index = page(&docs, ADA, "Index", "[[Diary]]").await;
        let log = new_page(ADA, "Log", "see [[Diary]]");
        let log = docs.create_note_as(log, true).await.unwrap().id;
        let mut linker = docs.open_seeded(&walk).await.unwrap().subscribe();

        let diary = new_page(ADA, "Diary", "");
        let diary = docs.create_note_as(diary, true).await.unwrap();
        assert!(diary.private && !diary.shared);
        assert_eq!(dst(&db, &log, "Diary").await.as_ref(), Some(&diary.id));
        for src in [&walk, &index] {
            assert_eq!(dst(&db, src, "Diary").await, None);
        }
        assert!(access_rows(&db).await.is_empty());
        assert!(answered(&mut linker).is_empty());
        let again = docs.create_note_as(new_page(ADA, "diary", ""), true).await;
        assert!(matches!(
            again,
            Err(DocsError::Notes(NotesError::DuplicateTitle { .. }))
        ));

        let own = notes::discover_title(&db, ADA, "diary", true).await;
        assert_eq!(own.unwrap().unwrap().id, diary.id);
        for private in [true, false] {
            let caras = notes::discover_title(&db, CARA, "Diary", private).await;
            assert_eq!(caras.unwrap(), None);
        }
        let twin = page(&docs, CARA, "Diary", "").await;
        assert_eq!(dst(&db, &index, "Diary").await.as_ref(), Some(&twin));
        assert_eq!(dst(&db, &log, "Diary").await.as_ref(), Some(&diary.id));
        let public = notes::discover_title(&db, DAN, "Diary", false).await;
        assert_eq!(public.unwrap().unwrap().id, twin);
        assert_eq!(via(&db, &twin, DAN).await.as_deref(), Some("palette"));
        assert_eq!(via(&db, &diary.id, CARA).await, None);
    }

    #[tokio::test]
    async fn a_note_minted_private_claims_only_its_owners_private_links() {
        const MINTED_C: &str = "01k0cccccccccccccccccccccc";
        let (docs, db, _guard) = engine_db().await;
        let walk = page(&docs, CARA, "Walk", "past the [[Diary]]").await;
        let index = page(&docs, ADA, "Index", "[[Diary]]").await;
        let log = new_page(ADA, "Log", "see [[Diary]]");
        let log = docs.create_note_as(log, true).await.unwrap().id;
        let mut linker = docs.open_seeded(&walk).await.unwrap().subscribe();

        let doc = docs.open_creatable_as(MINTED_A, ADA, true).await.unwrap();
        let kept = draft(Some("Diary"), "the kept text");
        docs.apply_update(&doc, &kept, &Rights::owner(ADA))
            .await
            .unwrap();
        let diary = notes::get(&db, ADA, MINTED_A).await.unwrap().unwrap();
        assert!(diary.private && !diary.shared && diary.titled);
        assert_eq!(dst(&db, &log, "Diary").await.as_deref(), Some(MINTED_A));
        for src in [&walk, &index] {
            assert_eq!(dst(&db, src, "Diary").await, None);
        }
        assert!(access_rows(&db).await.is_empty());
        assert!(answered(&mut linker).is_empty());
        assert!(notes::get(&db, CARA, MINTED_A).await.unwrap().is_none());
        let caras = notes::discover_title(&db, CARA, "Diary", false).await;
        assert_eq!(caras.unwrap(), None);

        let doc = docs.open_creatable_as(MINTED_B, ADA, true).await.unwrap();
        let held = draft(Some("Log"), "a second draft");
        docs.apply_update(&doc, &held, &Rights::owner(ADA))
            .await
            .unwrap();
        let second = notes::get(&db, ADA, MINTED_B).await.unwrap().unwrap();
        assert!(second.private && !second.titled);
        assert_eq!(doc_taken(&doc).await.map(|taken| taken.id), Some(log));
        let doc = docs.open_creatable_as(MINTED_C, ADA, true).await.unwrap();
        docs.apply_update(&doc, &draft(Some("Walk"), ""), &Rights::owner(ADA))
            .await
            .unwrap();
        let third = notes::get(&db, ADA, MINTED_C).await.unwrap().unwrap();
        assert!(third.private && third.titled);
        assert_eq!(third.title, "Walk");
    }

    #[tokio::test]
    async fn only_the_creator_makes_a_minted_note_private() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, ADA).await.unwrap();
        assert!(matches!(
            docs.open_creatable_as(MINTED_A, BOB, true)
                .await
                .unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        docs.apply_update(&doc, &draft(None, "ada's draft"), &Rights::owner(ADA))
            .await
            .unwrap();
        let note = notes::get(&db, ADA, MINTED_A).await.unwrap().unwrap();
        assert!(!note.private);

        let open = page(&docs, ADA, "Open", "public").await;
        follow(&db, &open, BOB).await;
        assert!(matches!(
            docs.open_creatable_as(&open, BOB, true).await.unwrap_err(),
            DocsError::NoSuchDoc { .. }
        ));
        let doc = docs.open_creatable_as(&open, ADA, true).await.unwrap();
        let client = replica(&doc).await;
        docs.apply_update(
            &doc,
            &insert_text(&client, 0, "still "),
            &Rights::owner(ADA),
        )
        .await
        .unwrap();
        let note = notes::get(&db, BOB, &open).await.unwrap().unwrap();
        assert_eq!(note.body, "still public");
        assert!(!note.private);
    }

    type Changing = tokio::task::JoinHandle<Result<Option<Readers>, DocsError>>;

    /// Returns once the change has the doc's lock. The caller must hold the database writer, which
    /// keeps the change waiting under that lock.
    async fn going_private(docs: &Arc<Docs>, doc: &OpenDoc, owner: &'static str) -> Changing {
        let (docs, id) = (docs.clone(), doc.note_id.clone());
        let change = tokio::spawn(async move {
            docs.set_readers(&id, owner, notes::State::Private, None)
                .await
        });
        let locked = async {
            while doc.state.try_lock().is_ok() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), locked)
            .await
            .expect("the change took the doc's lock");
        change
    }

    #[tokio::test]
    async fn taking_access_fails_an_edit_that_waits_on_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        follow(&db, &pools, BOB).await;
        write(&docs, &pools, &finder_as(BOB), "low tide, herons").await;
        let doc = docs.open(&pools).await.unwrap();
        let mut frames = doc.subscribe();
        let late = insert_text(&replica(&doc).await, 0, "late ");

        let writer = db.writer.begin().await.unwrap();
        let change = going_private(&docs, &doc, ADA).await;
        let edit = tokio::spawn({
            let (docs, doc) = (docs.clone(), doc.clone());
            async move { docs.apply_update(&doc, &late, &finder_as(BOB)).await }
        });
        tokio::task::yield_now().await;
        drop(writer);

        let gone = change.await.unwrap().unwrap().unwrap();
        assert!(gone.revoked && gone.note.private);
        let refused = edit.await.unwrap();
        assert!(
            matches!(refused, Err(DocsError::Diverged { .. })),
            "{refused:?}"
        );
        let sent = drain(&mut frames);
        assert!(
            !sent.is_empty() && sent.iter().all(Vec::is_empty),
            "{sent:?}"
        );
        assert!(doc.start_frames().await.is_err());

        let fresh = docs.open(&pools).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh, &doc));
        assert_eq!(body_text(&fresh).await, "low tide, herons");
        assert_eq!(log_len(&db, &pools).await, 2);
    }

    type Editing = tokio::task::JoinHandle<Result<UpdateSeq, DocsError>>;

    /// Returns once each edit has opened `doc` and waits on its lock, which the caller must hold
    /// or have a change hold.
    async fn rest_edits(
        docs: &Arc<Docs>,
        doc: &Arc<OpenDoc>,
        edits: &[(&str, &str)],
    ) -> Vec<Editing> {
        let held = Arc::strong_count(doc);
        let editing = (edits.iter())
            .map(|&(user, body)| {
                let (docs, id) = (docs.clone(), doc.note_id.clone());
                let (user, change) = (user.to_owned(), body_change(body));
                tokio::spawn(async move { docs.update_note(&id, &user, &change).await })
            })
            .collect();
        let opened = async {
            while Arc::strong_count(doc) < held + edits.len() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), opened)
            .await
            .expect("each edit opened the doc");
        editing
    }

    #[tokio::test]
    async fn a_rest_edit_that_waits_on_a_revoke_reads_its_rights_on_the_fresh_doc() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        follow(&db, &pools, BOB).await;
        let doc = docs.open(&pools).await.unwrap();

        let writer = db.writer.begin().await.unwrap();
        let change = going_private(&docs, &doc, ADA).await;
        let edits = [(BOB, "low tide, bob"), (ADA, "low tide, ada")];
        let mut editing = rest_edits(&docs, &doc, &edits).await;
        drop(writer);

        assert!(change.await.unwrap().unwrap().unwrap().revoked);
        let adas = editing.pop().unwrap().await.unwrap();
        let bobs = editing.pop().unwrap().await.unwrap();
        assert!(matches!(bobs, Err(DocsError::NoSuchDoc { .. })), "{bobs:?}");
        assert_eq!(adas.unwrap(), UpdateSeq(1));
        let fresh = docs.open(&pools).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh, &doc));
        assert_eq!(body_text(&fresh).await, "low tide, ada");
        assert_eq!(log_len(&db, &pools).await, 2);

        let late = docs.update_note(&pools, BOB, &body_change("late")).await;
        assert!(matches!(late, Err(DocsError::NoSuchDoc { .. })), "{late:?}");
        assert_eq!(body_text(&fresh).await, "low tide, ada");
    }

    #[tokio::test]
    async fn a_rest_edit_reads_its_rights_once_for_each_load_of_the_doc() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        follow(&db, &pools, BOB).await;
        let first = body_change("low tide, bob");
        docs.update_note(&pools, BOB, &first).await.unwrap();

        let mut taken = Vec::new();
        for _ in 0..db.readers.options().get_max_connections() {
            taken.push(db.readers.acquire().await.unwrap());
        }
        let again = body_change("low tide, bob again");
        let known = docs.update_note(&pools, BOB, &again);
        let known = tokio::time::timeout(Duration::from_secs(5), known).await;
        known.expect("the edit didn't read any rights").unwrap();
        let adas = body_change("low tide, ada");
        let unknown = docs.update_note(&pools, ADA, &adas);
        assert!(tokio::time::timeout(CUT_OFF, unknown).await.is_err());
    }

    #[tokio::test]
    async fn a_failed_re_arbitration_leaves_its_doc_refusing_edits() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        let doc = docs.open(&pools).await.unwrap();
        db.writer.close().await;

        let failed = docs.rearbitrate(&pools).await;
        assert!(matches!(failed, Err(DocsError::Db(_))), "{failed:?}");
        assert!(!docs.is_open(&pools).await);
        assert!(doc.start_frames().await.is_err());
    }

    /// Each edit that finds the doc refusing edits must deregister it. With two waiters, an open
    /// would otherwise return it to each in turn, without end.
    #[tokio::test]
    async fn rest_edits_that_wait_on_a_doc_left_refusing_edits_reach_a_fresh_one() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        follow(&db, &pools, BOB).await;
        let doc = docs.open(&pools).await.unwrap();

        let writer = db.writer.begin().await.unwrap();
        let change = going_private(&docs, &doc, ADA).await;
        let edits = [(ADA, "low tide, ada"), (BOB, "low tide, ada and bob")];
        let editing = rest_edits(&docs, &doc, &edits).await;
        change.abort();
        assert!(change.await.unwrap_err().is_cancelled());
        drop(writer);

        for edit in editing {
            let seq = tokio::time::timeout(Duration::from_secs(5), edit).await;
            seq.expect("the edit ended").unwrap().unwrap();
        }
        let fresh = docs.open(&pools).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh, &doc));
        assert_eq!(body_text(&fresh).await, "low tide, ada and bob");
        assert_eq!(via(&db, &pools, BOB).await.as_deref(), Some("follow"));
    }

    #[tokio::test]
    async fn a_change_that_waits_on_a_change_runs_on_the_fresh_doc() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        follow(&db, &pools, BOB).await;
        let doc = docs.open(&pools).await.unwrap();

        let writer = db.writer.begin().await.unwrap();
        let first = going_private(&docs, &doc, ADA).await;
        let held = Arc::strong_count(&doc);
        let second = tokio::spawn({
            let (docs, pools) = (docs.clone(), pools.clone());
            async move {
                docs.set_readers(&pools, ADA, notes::State::Private, None)
                    .await
            }
        });
        // The second change has the old doc once the count grows, and waits on its lock.
        let opened = async {
            while Arc::strong_count(&doc) == held {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), opened)
            .await
            .expect("the second change opened the doc");
        drop(writer);

        assert!(first.await.unwrap().unwrap().unwrap().revoked);
        let second = second.await.unwrap().unwrap().unwrap();
        assert!(!second.revoked && second.was == notes::State::Private);
        assert_eq!(via(&db, &pools, BOB).await, None);
    }

    /// The write of a dropped request may have committed.
    #[tokio::test]
    async fn a_change_of_readers_dropped_in_its_write_leaves_the_doc_refusing_edits() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "low tide").await;
        let doc = docs.open(&pools).await.unwrap();
        let mut frames = doc.subscribe();
        let late = insert_text(&replica(&doc).await, 0, "late ");

        let writer = db.writer.begin().await.unwrap();
        let change = going_private(&docs, &doc, ADA).await;
        change.abort();
        assert!(change.await.unwrap_err().is_cancelled());
        drop(writer);

        let refused = docs.apply_update(&doc, &late, &Rights::owner(ADA)).await;
        assert!(
            matches!(refused, Err(DocsError::Diverged { .. })),
            "{refused:?}"
        );
        let here = yrs::sync::awareness::AwarenessUpdateEntry {
            clock: 1,
            json: "{}".into(),
        };
        let clients = HashMap::from([(ClientID::new(7), here)]);
        doc.apply_awareness(AwarenessUpdate { clients }).await;
        assert!(doc.awareness_frame().await.is_none());
        assert!(drain(&mut frames).is_empty());
        let fresh = docs.open(&pools).await.unwrap();
        assert!(!Arc::ptr_eq(&fresh, &doc));
        assert_eq!(drain(&mut frames), [Vec::<u8>::new()]);
    }

    #[tokio::test]
    async fn a_change_of_readers_tells_only_whom_it_must() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        let walk = page(&docs, BOB, "Walk", "to the [[Tidepools]]").await;
        let mut linker = docs.open_seeded(&walk).await.unwrap().subscribe();
        let doc = docs.open_seeded(&pools).await.unwrap();
        let mut frames = doc.subscribe();

        let cursor = mirror_cursor(&db).await;
        let same = docs
            .set_readers(&pools, ADA, notes::State::Private, None)
            .await;
        assert!(!same.unwrap().unwrap().revoked);
        assert_eq!(mirror_cursor(&db).await, cursor);
        assert!(answered(&mut linker).is_empty() && drain(&mut frames).is_empty());

        let public = docs
            .set_readers(&pools, ADA, notes::State::Public, None)
            .await;
        assert!(!public.unwrap().unwrap().note.private);
        assert_eq!(dst(&db, &walk, "Tidepools").await.as_ref(), Some(&pools));
        assert_eq!(answered(&mut linker), ["Tidepools"]);
        assert!(drain(&mut frames).is_empty());
        assert!(Arc::ptr_eq(&docs.open(&pools).await.unwrap(), &doc));
    }

    #[tokio::test]
    async fn a_draft_swapped_private_and_back_is_the_same_draft() {
        let (docs, db, _guard) = engine_db().await;
        let bobs = page(&docs, BOB, "Tidepools", "").await;
        let doc = docs.open_creatable(MINTED_A, ADA).await.unwrap();
        let ada = Rights::owner(ADA);
        docs.apply_update(&doc, &draft(Some("Tidepools"), "anemones"), &ada)
            .await
            .unwrap();
        let marker = doc_taken(&doc).await;
        assert_eq!(marker.as_ref().map(|taken| &taken.id), Some(&bobs));
        let before = notes::get(&db, ADA, MINTED_A).await.unwrap().unwrap();
        let rows = log_len(&db, MINTED_A).await;

        for state in [notes::State::Private, notes::State::Public] {
            let swapped = docs.set_readers(MINTED_A, ADA, state, None).await;
            assert_eq!(swapped.unwrap().unwrap().state, state);
        }
        let after = notes::get(&db, ADA, MINTED_A).await.unwrap().unwrap();
        assert_eq!(after, before);
        assert_eq!(doc_taken(&doc).await, marker);
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&bobs));
        assert_eq!(log_len(&db, MINTED_A).await, rows);

        let journal = page(&docs, ADA, "Journal", "").await;
        set(&db, ADA, &journal, notes::State::Private, &[]).await;
        page(&docs, BOB, "Journal", "").await;
        let client = replica(&doc).await;
        docs.apply_update(&doc, &set_title(&client, "journal"), &ada)
            .await
            .unwrap();
        let refused = docs
            .set_readers(MINTED_A, ADA, notes::State::Private, None)
            .await;
        assert!(matches!(
            refused,
            Err(DocsError::Notes(NotesError::DuplicateTitle { title })) if title == "journal"
        ));
        let kept = notes::get(&db, ADA, MINTED_A).await.unwrap().unwrap();
        assert!(!kept.private && !kept.titled);
    }

    #[tokio::test]
    async fn a_stale_marker_is_gone_before_anyone_is_let_in() {
        for deleted in [false, true] {
            let (docs, db, _guard) = engine_db().await;
            let journal = page(&docs, ADA, "Journal", "").await;
            set(&db, ADA, &journal, notes::State::Private, &[]).await;
            let doc = docs.open_creatable(MINTED_A, ADA).await.unwrap();
            let ada = Rights::owner(ADA);
            docs.apply_update(&doc, &draft(None, "more notes"), &ada)
                .await
                .unwrap();
            set(&db, ADA, MINTED_A, notes::State::Private, &[]).await;
            let client = replica(&doc).await;
            docs.apply_update(&doc, &set_title(&client, "journal"), &ada)
                .await
                .unwrap();
            assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&journal));
            let cursor = mirror_cursor(&db).await;
            let same = docs
                .set_readers(MINTED_A, ADA, notes::State::Private, None)
                .await;
            assert!(!same.unwrap().unwrap().revoked);
            let refused = docs
                .set_readers(MINTED_A, ADA, notes::State::Public, None)
                .await;
            assert!(matches!(
                refused,
                Err(DocsError::Notes(NotesError::DuplicateTitle { .. }))
            ));
            assert_eq!(mirror_cursor(&db).await, cursor, "nothing changed");
            if deleted {
                assert!(notes::delete(&db, ADA, &journal).await.unwrap());
            } else {
                let held = docs.open_seeded(&journal).await.unwrap();
                docs.update_doc(&held, &retitle("Log"), &ada).await.unwrap();
            }
            assert!(doc_taken(&doc).await.is_some(), "{deleted}");

            let people = Some(vec![BOB.to_owned()]);
            let shared = docs
                .set_readers(MINTED_A, ADA, notes::State::Shared, people)
                .await
                .unwrap()
                .unwrap();
            assert!(shared.note.titled && shared.note.shared, "{deleted}");
            let floor = access::first_seq(&db.readers, BOB, MINTED_A).await;
            let let_in = docs.state_at(MINTED_A, floor.unwrap().unwrap()).await;
            let let_in = doc_from(&let_in.unwrap());
            let meta = let_in.get_or_insert_map(META);
            assert_eq!(Taken::read(&meta, &let_in.transact()), None, "{deleted}");
        }
    }

    #[tokio::test]
    async fn rearbitrating_logs_a_row_only_when_the_marker_changes() {
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        let walk = page(&docs, BOB, "Walk", "to the [[Tidepools]]").await;
        let doc = docs.open_creatable(MINTED_A, CARA).await.unwrap();
        let cara = Rights::owner(CARA);
        docs.apply_update(&doc, &draft(Some("Tidepools"), "anemones"), &cara)
            .await
            .unwrap();
        let rows = log_len(&db, MINTED_A).await;
        let cursor = mirror_cursor(&db).await;

        docs.rearbitrate(MINTED_A).await.unwrap();
        assert_eq!(log_len(&db, MINTED_A).await, rows);
        assert_eq!(mirror_cursor(&db).await, cursor);
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&pools));
        assert!(doc_taken(&doc).await.is_some());

        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        let cursor = mirror_cursor(&db).await;
        let mut linker = docs.open_seeded(&walk).await.unwrap().subscribe();
        let mut frames = doc.subscribe();
        docs.rearbitrate(MINTED_A).await.unwrap();
        assert_ne!(mirror_cursor(&db).await, cursor);
        assert_eq!(log_len(&db, MINTED_A).await, rows + 1);
        assert_eq!(kinds(&drain(&mut frames)), ["update"]);
        let note = notes::get(&db, CARA, MINTED_A).await.unwrap().unwrap();
        assert_eq!((note.title.as_str(), note.titled), ("Tidepools", true));
        assert_eq!(taken_by(&db, MINTED_A).await, None);
        assert_eq!(doc_taken(&doc).await, None);
        assert_eq!(
            dst(&db, &walk, "Tidepools").await.as_deref(),
            Some(MINTED_A)
        );
        assert_eq!(answered(&mut linker), ["Tidepools"]);
    }

    #[tokio::test]
    async fn the_marker_pass_runs_once() {
        let (docs, db, _guard) = engine_db().await;
        let held = seeded_note(&docs, "Tidepools", "").await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        let owner = Rights::owner(OWNER);
        docs.apply_update(&doc, &draft(Some("Tidepools"), "anemones"), &owner)
            .await
            .unwrap();
        let forget = "UPDATE notes SET taken_by = NULL";
        sqlx::query(forget).execute(&db.writer).await.unwrap();

        let rebooted = Docs::new(db.clone());
        assert_eq!(rebooted.record_markers().await.unwrap(), Some(1));
        assert_eq!(taken_by(&db, MINTED_A).await.as_ref(), Some(&held));
        assert_eq!(taken_by(&db, &held).await, None);

        sqlx::query(forget).execute(&db.writer).await.unwrap();
        assert_eq!(rebooted.record_markers().await.unwrap(), None);
        assert_eq!(taken_by(&db, MINTED_A).await, None);
    }

    /// `set` writes the readers change without the re-arbitration that follows it, as a crash
    /// between the two leaves it.
    #[tokio::test]
    async fn the_sweep_clears_a_marker_that_names_a_private_note_to_another_user() {
        const MINTED_C: &str = "01k0cccccccccccccccccccccc";
        let (docs, db, _guard) = engine_db().await;
        let pools = page(&docs, ADA, "Tidepools", "").await;
        for (id, owner) in [(MINTED_A, CARA), (MINTED_B, CARA), (MINTED_C, ADA)] {
            let doc = docs.open_creatable(id, owner).await.unwrap();
            let blob = draft(Some("Tidepools"), "anemones");
            docs.apply_update(&doc, &blob, &Rights::owner(owner))
                .await
                .unwrap();
        }
        set(&db, CARA, MINTED_B, notes::State::Private, &[]).await;
        assert_eq!(docs.sweep_markers().await.unwrap(), 0);

        set(&db, ADA, &pools, notes::State::Private, &[]).await;
        set(&db, ADA, MINTED_C, notes::State::Private, &[]).await;
        let rebooted = Docs::new(db.clone());
        assert_eq!(rebooted.sweep_markers().await.unwrap(), 2);
        for id in [MINTED_A, MINTED_B] {
            assert_eq!(taken_by(&db, id).await, None, "{id}");
            let note = notes::get(&db, CARA, id).await.unwrap().unwrap();
            assert_eq!((note.title.as_str(), note.titled), ("Tidepools", true));
            let doc = rebooted.open(id).await.unwrap();
            assert_eq!(doc_taken(&doc).await, None, "{id}");
        }
        assert_eq!(taken_by(&db, MINTED_C).await.as_ref(), Some(&pools));
        assert_eq!(rebooted.sweep_markers().await.unwrap(), 0);
    }

    #[tokio::test]
    async fn the_marker_lookups_range_their_index() {
        let (_docs, db, _guard) = engine_db().await;
        let swept = plan(&db, &private_markers_sql()).await;
        assert!(
            swept[0] == "SEARCH n USING INDEX notes_taken_by (taken_by>?)"
                && !scans_a_table(&swept),
            "{swept:?}"
        );
        let named = plan(&db, MARKED_BY).await;
        assert!(
            named[0].contains("notes_taken_by (taken_by=?)") && !scans_a_table(&named),
            "{named:?}"
        );
        let own = plan(&db, MARKER_NOT_PUBLIC).await;
        assert!(!scans_a_table(&own), "{own:?}");
    }

    /// Sets the flag alone, as for a note that a device encrypted while the server had its doc
    /// open.
    async fn flag_encrypted(db: &Db, id: &str) {
        sqlx::query("UPDATE notes SET encrypted = 1 WHERE id = ?1")
            .bind(id)
            .execute(&db.writer)
            .await
            .unwrap();
    }

    async fn logged_note(db: &Db, id: &str) {
        use crate::encrypted::{Entry, Push, push};
        const KEY_ID: [u8; 8] = [0x11; 8];
        sqlx::query("INSERT OR IGNORE INTO key_people (user_id, log, key_id) VALUES (?1, 0, ?2)")
            .bind(OWNER)
            .bind(crate::keys::encode::hex(&KEY_ID))
            .execute(&db.writer)
            .await
            .unwrap();
        let mut value = vec![0x01];
        value.extend(KEY_ID);
        value.resize(48, 0);
        let first = Push {
            entry: Entry::Snapshot {
                through: UpdateSeq::NONE,
                head: value.clone(),
                blob: value,
            },
            create: true,
        };
        push(db, OWNER, id, &first).await.unwrap();
    }

    /// Everything that a writer of plaintext can change for the note.
    async fn plaintext_of(db: &Db, id: &str) -> (Vec<i64>, Option<(String, String, String, i64)>) {
        let mut counts = Vec::new();
        for (table, column) in [
            ("updates", "note_id"),
            ("snapshots", "note_id"),
            ("links", "src_id"),
            ("quarantined_updates", "note_id"),
            ("note_clients", "note_id"),
            ("edit_sessions", "note_id"),
            ("renames", "note_id"),
        ] {
            let sql = format!("SELECT count(*) FROM {table} WHERE {column} = ?1");
            let rows = sqlx::query_scalar(&sql).bind(id).fetch_one(&db.readers);
            counts.push(rows.await.unwrap());
        }
        let row =
            sqlx::query_as("SELECT title, body, updated_at, mirror_seq FROM notes WHERE id = ?1")
                .bind(id)
                .fetch_optional(&db.readers)
                .await
                .unwrap();
        (counts, row)
    }

    fn is_encrypted<T>(result: &Result<T, DocsError>) -> bool {
        matches!(result, Err(DocsError::Encrypted { .. }))
    }

    #[tokio::test]
    async fn no_open_loads_or_seeds_a_doc_for_an_encrypted_note() {
        let (docs, db, _guard) = engine_db().await;
        let seeded = seeded_note(&docs, "Seeded", "text").await;
        let placeholder = placeholder_note(&db, "Placeholder", "text").await.id;
        for id in [&seeded, &placeholder] {
            flag_encrypted(&db, id).await;
        }
        logged_note(&db, MINTED_A).await;

        for id in [&seeded, &placeholder, MINTED_A] {
            let before = plaintext_of(&db, id).await;
            assert!(is_encrypted(&docs.open(id).await), "{id}");
            assert!(is_encrypted(&docs.open_seeded(id).await), "{id}");
            assert!(is_encrypted(&docs.open_creatable(id, OWNER).await), "{id}");
            let stranger = docs.open_creatable(id, "other").await;
            assert!(matches!(stranger, Err(DocsError::NoSuchDoc { .. })), "{id}");
            assert_eq!(plaintext_of(&db, id).await, before, "{id}");
        }
        assert_eq!(docs.open_count().await, 0);
    }

    #[tokio::test]
    async fn each_writer_of_plaintext_writes_nothing_for_an_encrypted_note() {
        let (docs, db, _guard) = engine_db().await;
        let id = seeded_note(&docs, "Secret", "plain text").await;
        let unseeded = placeholder_note(&db, "Unseeded", "plain text").await;
        for id in [&id, &unseeded.id] {
            flag_encrypted(&db, id).await;
        }
        let before = plaintext_of(&db, &id).await;

        let blob = draft(None, "more plain text, see [[Target]]");
        let row = Row {
            blob: &blob,
            hand: OWNER,
            clients: Vec::new(),
        };
        let mirror = Mirror {
            title: "Retitled".to_owned(),
            given: Some("Retitled".to_owned()),
            body: "more plain text".to_owned(),
            tags: Some("[\"tag\"]".to_owned()),
            taken: None,
        };
        let writer = Writer::User(OWNER);
        let mut txn = db.writer.begin().await.unwrap();
        let appended = append(&mut txn, &id, &[row], UpdateSeq(0), writer, &HashMap::new()).await;
        assert!(is_encrypted(&appended));
        let mirrored = write_mirror(&mut txn, &id, &mirror, UpdateSeq(1), Origin::Edit, writer);
        assert!(is_encrypted(&mirrored.await));
        txn.commit().await.unwrap();

        let mut state = DocState::new(yrs::Doc::new(), UpdateSeq(0), 1);
        docs.write_snapshot(&id, &mut state).await;
        assert!(is_encrypted(&docs.quarantine(&id, &blob, "refused").await));
        assert_eq!(plaintext_of(&db, &id).await, before);
        assert_eq!(docs.quarantined_count().await.unwrap(), 0);

        let before = plaintext_of(&db, &unseeded.id).await;
        let seeded = docs.seed(&unseeded.id, "Unseeded", "plain text", &[]).await;
        assert!(is_encrypted(&seeded));
        assert_eq!(plaintext_of(&db, &unseeded.id).await, before);
    }

    #[tokio::test]
    async fn a_provisional_doc_makes_no_note_at_an_id_that_the_log_created() {
        let (docs, db, _guard) = engine_db().await;
        let doc = docs.open_creatable(MINTED_A, OWNER).await.unwrap();
        let mut frames = doc.subscribe();
        logged_note(&db, MINTED_A).await;
        let before = plaintext_of(&db, MINTED_A).await;

        assert!(is_encrypted(&docs.open_seeded(MINTED_A).await));
        assert!(is_encrypted(&docs.open_creatable(MINTED_A, OWNER).await));
        let stranger = docs.open_creatable(MINTED_A, "other").await;
        assert!(matches!(stranger, Err(DocsError::NoSuchDoc { .. })));
        assert_eq!(docs.open_count().await, 1);

        let typed = draft(Some("Ideas"), "content, see [[Target]]");
        let applied = docs.apply_update(&doc, &typed, &Rights::owner(OWNER)).await;
        assert!(is_encrypted(&applied));
        assert_eq!(plaintext_of(&db, MINTED_A).await, before);
        assert_eq!(before.0, [0; 7]);
        assert_eq!(frames.recv().await.unwrap(), Vec::<u8>::new());
        assert_eq!(docs.open_count().await, 0);
        assert!(is_encrypted(&docs.open_creatable(MINTED_A, OWNER).await));
        assert_eq!(list_len(&db).await, 1);
    }

    #[tokio::test]
    async fn a_commit_for_a_note_encrypted_under_it_writes_nothing_and_closes_its_sockets() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Target", "").await;
        let id = seeded_note(&docs, "Secret", "plain").await;
        let doc = docs.open(&id).await.unwrap();
        let client = replica(&doc).await;
        let mut frames = doc.subscribe();
        flag_encrypted(&db, &id).await;
        let before = plaintext_of(&db, &id).await;

        let typed = insert_text(&client, 5, " and [[Target]]");
        let applied = docs.apply_update(&doc, &typed, &Rights::owner(OWNER)).await;
        assert!(is_encrypted(&applied));
        assert_eq!(plaintext_of(&db, &id).await, before);
        assert!(link_rows(&db, &id).await.is_empty());
        assert_eq!(docs.quarantined_count().await.unwrap(), 0);
        // The empty frame closes each socket.
        assert_eq!(frames.recv().await.unwrap(), Vec::<u8>::new());
        assert!(frames.try_recv().is_err());
        assert_eq!(docs.open_count().await, 0);
        assert!(is_encrypted(&docs.open(&id).await));
    }

    #[tokio::test]
    async fn the_links_pass_writes_nothing_for_a_note_encrypted_after_it_read_the_ids() {
        let (docs, db, _guard) = engine_db().await;
        seeded_note(&docs, "Target", "").await;
        let late = placeholder_note(&db, "Late", "see [[Target]]").await;
        let plain = placeholder_note(&db, "Plain", "see [[Target]]").await;
        flag_encrypted(&db, &late.id).await;

        let written = backfill_note(&db, &late.id, false).await;
        assert!(is_encrypted(&written));
        assert!(link_rows(&db, &late.id).await.is_empty());

        let pass = backfill_links(&db).await.unwrap();
        assert_eq!((pass.scanned, pass.filled, pass.skipped), (2, 1, 0));
        assert!(link_rows(&db, &late.id).await.is_empty());
        assert_eq!(link_rows(&db, &plain.id).await.len(), 1);
    }

    #[tokio::test]
    async fn the_boot_passes_skip_an_encrypted_note() {
        let (docs, db, _guard) = engine_db().await;
        logged_note(&db, MINTED_A).await;
        let flagged = seeded_note(&docs, "Flagged", "Title\n---\nsee [[Plain]]").await;
        sqlx::query("UPDATE notes SET encrypted = 1, indexed_seq = NULL WHERE id = ?1")
            .bind(&flagged)
            .execute(&db.writer)
            .await
            .unwrap();
        sqlx::query("DELETE FROM links WHERE src_id = ?1")
            .bind(&flagged)
            .execute(&db.writer)
            .await
            .unwrap();
        let plain = placeholder_note(&db, "Plain", "Title\n---\n").await;
        let before = [
            plaintext_of(&db, MINTED_A).await,
            plaintext_of(&db, &flagged).await,
        ];

        let booted = Docs::new(db.clone());
        assert_eq!(booted.seed_missing().await.unwrap(), 1);
        let titles = booted.title_drafts().await.unwrap();
        assert!(titles.ran);
        assert_eq!(titles.skipped, 0);
        assert_eq!(repair_link_owners(&db).await.unwrap(), 0);
        assert_eq!(booted.reconcile().await.unwrap(), 0);
        assert_eq!(booted.record_markers().await.unwrap(), Some(0));
        assert_eq!(booted.sweep_markers().await.unwrap(), 0);
        let links = backfill_links(&db).await.unwrap();
        assert!(links.rebuilt);
        assert_eq!((links.scanned, links.skipped), (1, 0));
        assert_eq!(crate::rewrite::dry_run(&db).await.unwrap().scanned, 1);
        assert_eq!(crate::ingress::audit(&db).await.unwrap().docs, 1);

        let after = [
            plaintext_of(&db, MINTED_A).await,
            plaintext_of(&db, &flagged).await,
        ];
        assert_eq!(after, before);
        let (counts, row) = &after[0];
        assert_eq!(counts[..2], [0, 0]);
        let (title, body, ..) = row.as_ref().unwrap();
        assert_eq!((title.as_str(), body.as_str()), ("", ""));
        assert_eq!(log_len(&db, &plain.id).await, 1);
    }
}
