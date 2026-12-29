//! The store's two sequence spaces. Both are `i64` columns counting up from zero, so as bare
//! integers each is a plausible value of the other.

use serde::{Deserialize, Serialize};

/// A position in one note's append-only update log: `updates.seq`, `snapshots.last_seq`,
/// `notes.indexed_seq`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, sqlx::Type,
)]
#[sqlx(transparent)]
#[repr(transparent)]
pub struct UpdateSeq(pub i64);

impl UpdateSeq {
    /// Below every real seq, for a note with no log rows or a doc that has applied none of them.
    pub const NONE: Self = Self(-1);
}

/// A corpus-wide mirror stamp: `mirror_cursor.seq`, `notes.mirror_seq`, `tombstones.seq`,
/// `note_access.seq`. Every change to a note row takes the next one, and a client's `?since=` is
/// the one its copy is complete as of.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, sqlx::Type,
)]
#[sqlx(transparent)]
#[repr(transparent)]
pub struct MirrorSeq(pub i64);
