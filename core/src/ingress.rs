//! A client update may only insert strings, deletions and `Any` values. yrs decodes structs Yjs 13
//! can't, and a browser then fails on the update, its log row and the note's state. A non-string
//! item in `content` shifts every text offset after it.

use yrs::block::{
    BLOCK_GC_REF_NUMBER as GC, BLOCK_ITEM_ANY_REF_NUMBER as ANY,
    BLOCK_ITEM_DELETED_REF_NUMBER as DELETED, BLOCK_ITEM_STRING_REF_NUMBER as STRING,
    BLOCK_SKIP_REF_NUMBER as SKIP, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::{self, Cursor, Read};
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::{GetString, ReadTxn, Text, Transact, Update};

use crate::db::Db;
use crate::docs::CONTENT;

/// Yjs reads the content ref from 5 bits of the info byte, and yrs from 4.
const CONTENT_REF: u8 = 0x1f;
/// lib0 throws on an integer past this.
const SAFE: u64 = (1 << 53) - 1;
/// Each level is a recursive call in both decoders.
const DEPTH: u8 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Inserts {
    Text,
    /// An item encoded with an origin omits its parent, so the item may be in `content`.
    Any,
}

/// Run it before yrs decodes the update; yrs allocates an `Any` array at the length in the update.
pub(crate) fn screen(blob: &[u8]) -> Result<Inserts, String> {
    walk(&mut DecoderV1::new(Cursor::new(blob))).map_err(|walk| match walk {
        Walk::Refused(what) => format!("the update holds {what}"),
        Walk::Read(error) => format!("the update does not read as Yjs reads it: {error}"),
    })
}

enum Walk {
    Refused(String),
    Read(read::Error),
}

impl From<read::Error> for Walk {
    fn from(error: read::Error) -> Self {
        Self::Read(error)
    }
}

fn walk(decoder: &mut DecoderV1<'_>) -> Result<Inserts, Walk> {
    let mut inserts = Inserts::Text;
    for _ in 0..decoder.read_var::<u32>()? {
        let structs: u32 = decoder.read_var()?;
        client(decoder)?;
        decoder.read_var::<u32>()?;
        for _ in 0..structs {
            let info = decoder.read_info()?;
            if info == GC {
                decoder.read_len()?;
                continue;
            }
            if info == SKIP {
                decoder.read_var::<u32>()?;
                continue;
            }
            if info & HAS_ORIGIN != 0 {
                id(decoder)?;
            }
            if info & HAS_RIGHT_ORIGIN != 0 {
                id(decoder)?;
            }
            if info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0 {
                if decoder.read_parent_info()? {
                    decoder.read_string()?;
                } else {
                    id(decoder)?;
                }
                if info & HAS_PARENT_SUB != 0 {
                    decoder.read_string()?;
                }
            }
            match info & CONTENT_REF {
                DELETED => {
                    decoder.read_len()?;
                }
                STRING => {
                    decoder.read_string()?;
                }
                ANY => {
                    inserts = Inserts::Any;
                    for _ in 0..decoder.read_len()? {
                        any(decoder, DEPTH)?;
                    }
                }
                content => return Err(Walk::Refused(format!("content ref {content}"))),
            }
        }
    }
    for _ in 0..decoder.read_var::<u32>()? {
        decoder.reset_ds_cur_val();
        client(decoder)?;
        for _ in 0..decoder.read_var::<u32>()? {
            decoder.read_ds_clock()?;
            decoder.read_ds_len()?;
        }
    }
    Ok(inserts)
}

fn client(decoder: &mut DecoderV1<'_>) -> Result<(), Walk> {
    let client: u64 = decoder.read_var()?;
    if client > SAFE {
        return Err(Walk::Refused(format!("client id {client}")));
    }
    Ok(())
}

fn id(decoder: &mut DecoderV1<'_>) -> Result<(), Walk> {
    client(decoder)?;
    decoder.read_var::<u32>()?;
    Ok(())
}

fn any(decoder: &mut DecoderV1<'_>, depth: u8) -> Result<(), Walk> {
    let nested = |what| Walk::Refused(format!("an {what} nested past {DEPTH}"));
    match decoder.read_u8()? {
        // undefined, null, false, true
        127 | 126 | 121 | 120 => {}
        125 => {
            let number: i64 = decoder.read_var()?;
            if number.unsigned_abs() > SAFE {
                return Err(Walk::Refused(format!("the integer {number}")));
            }
        }
        124 => {
            decoder.read_f32()?;
        }
        123 => {
            decoder.read_f64()?;
        }
        122 => {
            decoder.read_i64()?;
        }
        119 => {
            decoder.read_string()?;
        }
        118 => {
            let depth = depth.checked_sub(1).ok_or_else(|| nested("object"))?;
            for _ in 0..decoder.read_var::<u32>()? {
                decoder.read_string()?;
                any(decoder, depth)?;
            }
        }
        117 => {
            let depth = depth.checked_sub(1).ok_or_else(|| nested("array"))?;
            for _ in 0..decoder.read_var::<u32>()? {
                any(decoder, depth)?;
            }
        }
        116 => {
            decoder.read_buf()?;
        }
        tag => return Err(Walk::Refused(format!("Any tag {tag}"))),
    }
    Ok(())
}

/// Counts the text positions of non-string items.
pub(crate) fn gap<T: ReadTxn>(txn: &T) -> u32 {
    txn.get_text(CONTENT).map_or(0, |text| {
        let bytes = u32::try_from(text.get_string(txn).len()).unwrap_or(u32::MAX);
        text.len(txn).saturating_sub(bytes)
    })
}

/// Counts alone, so a run over every note doesn't show any text.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Audit {
    pub rows: u64,
    pub refused_rows: u64,
    pub snapshots: u64,
    pub refused_snapshots: u64,
    pub docs: u64,
    pub gapped_docs: u64,
    pub unbuilt_docs: u64,
}

/// Only reads, so it's safe while the server runs.
pub async fn audit(db: &Db) -> Result<Audit, sqlx::Error> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT u.note_id FROM updates u JOIN notes n ON n.id = u.note_id \
         WHERE n.encrypted = 0",
    )
    .fetch_all(&db.readers)
    .await?;
    let mut audit = Audit::default();
    for id in ids {
        let rows: Vec<Vec<u8>> =
            sqlx::query_scalar("SELECT update_blob FROM updates WHERE note_id = ?1 ORDER BY seq")
                .bind(&id)
                .fetch_all(&db.readers)
                .await?;
        let snapshot: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT state_blob FROM snapshots WHERE note_id = ?1")
                .bind(&id)
                .fetch_optional(&db.readers)
                .await?;
        if let Some(blob) = snapshot {
            audit.snapshots += 1;
            audit.refused_snapshots += u64::from(screen(&blob).is_err());
        }
        let doc = yrs::Doc::new();
        let mut built = true;
        {
            let mut txn = doc.transact_mut();
            for blob in &rows {
                audit.rows += 1;
                audit.refused_rows += u64::from(screen(blob).is_err());
                let applied = Update::decode_v1(blob).map(|update| txn.apply_update(update));
                built &= matches!(applied, Ok(Ok(())));
            }
        }
        audit.docs += 1;
        if !built {
            audit.unbuilt_docs += 1;
        } else if gap(&doc.transact()) > 0 {
            audit.gapped_docs += 1;
        }
    }
    Ok(audit)
}

#[cfg(test)]
pub(crate) fn item_after(
    origin: yrs::ID,
    info: u8,
    content: impl FnOnce(&mut yrs::updates::encoder::EncoderV1),
) -> Vec<u8> {
    item_at(0, origin, info, content)
}

#[cfg(test)]
pub(crate) fn item_at(
    clock: u32,
    origin: yrs::ID,
    info: u8,
    content: impl FnOnce(&mut yrs::updates::encoder::EncoderV1),
) -> Vec<u8> {
    use yrs::encoding::write::Write;
    use yrs::updates::encoder::{Encoder, EncoderV1};
    let mut encoder = EncoderV1::new();
    encoder.write_var(1_u32);
    encoder.write_var(1_u32);
    encoder.write_client(yrs::block::ClientID::new(7));
    encoder.write_var(clock);
    encoder.write_info(HAS_ORIGIN | info);
    encoder.write_left_id(&origin);
    content(&mut encoder);
    encoder.write_var(0_u32);
    encoder.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docs::Docs;
    use crate::notes::NewNote;
    use crate::seq::UpdateSeq;
    use yrs::encoding::write::Write;
    use yrs::updates::encoder::{Encode, Encoder, EncoderV1};
    use yrs::{Any, Array, ArrayPrelim, Assoc, IndexedSequence, Map, MapPrelim, StateVector};

    fn diff(doc: &yrs::Doc, edit: impl FnOnce(&mut yrs::TransactionMut)) -> Vec<u8> {
        let before = doc.transact().state_vector();
        edit(&mut doc.transact_mut());
        doc.transact().encode_state_as_update_v1(&before)
    }

    fn encoded(write: impl FnOnce(&mut EncoderV1)) -> Vec<u8> {
        let mut encoder = EncoderV1::new();
        write(&mut encoder);
        encoder.to_vec()
    }

    fn char_at(doc: &yrs::Doc, index: u32) -> yrs::ID {
        let text = doc.get_or_insert_text(CONTENT);
        let txn = doc.transact();
        *text
            .sticky_index(&txn, index, Assoc::After)
            .unwrap()
            .id()
            .unwrap()
    }

    fn ab() -> yrs::Doc {
        let doc = yrs::Doc::new();
        let text = doc.get_or_insert_text(CONTENT);
        diff(&doc, |txn| text.insert(txn, 0, "ab"));
        doc
    }

    #[test]
    fn what_the_app_writes_passes() {
        let doc = yrs::Doc::new();
        let text = doc.get_or_insert_text(CONTENT);
        let meta = doc.get_or_insert_map("meta");
        let typed = diff(&doc, |txn| text.insert(txn, 0, "hello wörld"));
        let deleted = diff(&doc, |txn| text.remove_range(txn, 0, 6));
        let titled = diff(&doc, |txn| {
            meta.insert(txn, "title", "Hello");
            meta.insert(txn, "tags", Any::from(vec![Any::from("botc")]));
            meta.insert(txn, "typing", 1_789_000_000_000.0);
        });
        let retitled = diff(&doc, |txn| {
            meta.insert(txn, "title", "World");
        });
        assert_eq!(screen(&typed), Ok(Inserts::Text));
        assert_eq!(screen(&deleted), Ok(Inserts::Text));
        assert_eq!(screen(&titled), Ok(Inserts::Any));
        assert_eq!(screen(&retitled), Ok(Inserts::Any));

        let state = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        assert_eq!(screen(&state), Ok(Inserts::Any));
        let merged = Update::merge_updates(vec![
            Update::decode_v1(&typed).unwrap(),
            Update::decode_v1(&retitled).unwrap(),
        ]);
        assert!(format!("{merged:?}").contains("Skip"), "{merged:?}");
        assert_eq!(screen(&merged.encode_v1()), Ok(Inserts::Any));
    }

    #[test]
    fn a_gc_struct_passes() {
        let gc = encoded(|e| {
            e.write_var(1_u32);
            e.write_var(1_u32);
            e.write_var(7_u64);
            e.write_var(0_u32);
            e.write_info(GC);
            e.write_len(3);
            e.write_var(0_u32);
        });
        assert!(Update::decode_v1(&gc).is_ok());
        assert_eq!(screen(&gc), Ok(Inserts::Text));
    }

    #[test]
    fn a_content_ref_is_read_with_five_bits() {
        let doc = ab();
        let string = |info| item_after(char_at(&doc, 0), info, |e| e.write_string("hi"));
        for info in [STRING, 0x10 | STRING] {
            assert!(Update::decode_v1(&string(info)).is_ok(), "{info:#x}");
        }
        assert_eq!(screen(&string(STRING)), Ok(Inserts::Text));
        assert_eq!(
            screen(&string(0x10 | STRING)),
            Err("the update holds content ref 20".to_owned())
        );
    }

    #[test]
    fn a_move_a_nested_type_and_an_embed_are_refused() {
        let doc = yrs::Doc::new();
        let list = doc.get_or_insert_array("list");
        let text = doc.get_or_insert_text(CONTENT);
        diff(&doc, |txn| {
            list.insert_range(txn, 0, [1, 2, 3]);
        });
        let moved = diff(&doc, |txn| list.move_to(txn, 0, 3));
        let nested = diff(&doc, |txn| {
            list.insert(txn, 0, MapPrelim::default());
        });
        let array = diff(&doc, |txn| {
            list.insert(txn, 0, ArrayPrelim::default());
        });
        let embed = diff(&doc, |txn| {
            text.insert(txn, 0, "ab");
            text.insert_embed(txn, 1, Any::from("x"));
        });
        for (name, blob, content) in [
            ("move", moved, 11),
            ("nested map", nested, 7),
            ("nested array", array, 7),
            ("embed", embed, 5),
        ] {
            assert!(Update::decode_v1(&blob).is_ok(), "{name}");
            assert_eq!(
                screen(&blob),
                Err(format!("the update holds content ref {content}")),
                "{name}"
            );
        }
    }

    #[test]
    fn what_lib0_cannot_read_is_refused() {
        let past = SAFE + 1;
        let deletes_past = encoded(|e| {
            e.write_var(0_u32);
            e.write_var(1_u32);
            e.write_var(past);
            e.write_var(1_u32);
            e.write_var(0_u32);
            e.write_var(1_u32);
        });
        assert_eq!(
            screen(&deletes_past),
            Err(format!("the update holds client id {past}"))
        );

        let doc = ab();
        let any = |write: &dyn Fn(&mut EncoderV1)| {
            item_after(char_at(&doc, 0), ANY, |e| {
                e.write_len(1);
                write(e);
            })
        };
        let integer = |n: i64| {
            any(&|e| {
                e.write_u8(125);
                e.write_var(n);
            })
        };
        let safe = i64::try_from(SAFE).unwrap();
        assert_eq!(screen(&integer(-safe)), Ok(Inserts::Any));
        assert_eq!(
            screen(&integer(safe + 1)),
            Err(format!("the update holds the integer {}", safe + 1))
        );
        let nested = |levels| {
            any(&|e| {
                for _ in 0..levels {
                    e.write_u8(117);
                    e.write_var(1_u32);
                }
                e.write_u8(126);
            })
        };
        assert_eq!(screen(&nested(DEPTH)), Ok(Inserts::Any));
        assert_eq!(
            screen(&nested(DEPTH + 1)),
            Err(format!("the update holds an array nested past {DEPTH}"))
        );
    }

    #[test]
    fn gap_counts_what_text_positions_count_and_the_body_lacks() {
        let doc = yrs::Doc::new();
        let text = doc.get_or_insert_text(CONTENT);
        diff(&doc, |txn| text.insert(txn, 0, "héllo"));
        assert_eq!(gap(&doc.transact()), 0);
        let any = item_after(char_at(&doc, 0), ANY, |e| {
            e.write_len(1);
            e.write_any(&Any::from("x"));
        });
        doc.transact_mut()
            .apply_update(Update::decode_v1(&any).unwrap())
            .unwrap();
        assert_eq!(text.get_string(&doc.transact()), "héllo");
        assert_eq!(gap(&doc.transact()), 1);
    }

    #[tokio::test]
    async fn the_audit_counts_refused_rows_and_gapped_and_unbuilt_docs() {
        let (db, _guard) = Db::connect_temp().await;
        crate::db::migrate(&db.writer).await.unwrap();
        let docs = Docs::new(db.clone());
        let mut ids = Vec::new();
        for title in ["Clean", "Gapped", "Moved", "Broken"] {
            let new = NewNote {
                owner: "ada".to_owned(),
                title: title.to_owned(),
                body: "ab".to_owned(),
                tags: Vec::new(),
            };
            ids.push(docs.create_note(new).await.unwrap().id);
        }
        let replica = yrs::Doc::new();
        let state = docs.state_at(&ids[1], UpdateSeq(i64::MAX)).await.unwrap();
        replica
            .transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        let any = item_after(char_at(&replica, 0), ANY, |e| {
            e.write_len(1);
            e.write_any(&Any::from("x"));
        });
        let list = replica.get_or_insert_array("list");
        let moved = diff(&replica, |txn| {
            list.insert_range(txn, 0, [1, 2]);
            list.move_to(txn, 0, 2);
        });
        for (id, blob) in [(&ids[1], any), (&ids[2], moved), (&ids[3], vec![0xff])] {
            sqlx::query(
                "INSERT INTO updates (note_id, seq, update_blob, ts) \
                 VALUES (?1, (SELECT MAX(seq) + 1 FROM updates WHERE note_id = ?1), ?2, '')",
            )
            .bind(id)
            .bind(blob)
            .execute(&db.writer)
            .await
            .unwrap();
        }

        let found = audit(&db).await.unwrap();
        assert_eq!(
            found,
            Audit {
                rows: 7,
                refused_rows: 2,
                snapshots: 0,
                refused_snapshots: 0,
                docs: 4,
                gapped_docs: 1,
                unbuilt_docs: 1,
            }
        );
    }
}
