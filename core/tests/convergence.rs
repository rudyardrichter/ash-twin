#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]
#![allow(
    clippy::cast_possible_truncation,
    clippy::indexing_slicing,
    reason = "offsets into fixture-sized strings and the fixed-width client array"
)]

use std::sync::Arc;

use ashtwin_core::access::{self, Rights, Via};
use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{CONTENT, Docs, OpenDoc};
use ashtwin_core::notes::{self, NewNote, UpdateNote};
use proptest::prelude::*;
use yrs::updates::decoder::Decode;
use yrs::{GetString, ReadTxn, StateVector, Text, Transact, Update};

const OWNER: &str = "owner";
const CLIENTS: usize = 3;

#[derive(Debug, Clone)]
enum Op {
    Insert {
        client: usize,
        pos: usize,
        text: String,
    },
    Delete {
        client: usize,
        pos: usize,
        len: usize,
    },
}

fn ops() -> impl Strategy<Value = Vec<Op>> {
    let op = prop_oneof![
        (
            0..CLIENTS,
            0usize..10_000,
            // ASCII only; yrs text indices are byte offsets by default, and
            // `perform` doesn't check char boundaries.
            proptest::collection::vec(proptest::char::range('a', 'z'), 1..8)
        )
            .prop_map(|(client, pos, chars)| Op::Insert {
                client,
                pos,
                text: chars.into_iter().collect(),
            }),
        (0..CLIENTS, 0usize..10_000, 1usize..6).prop_map(|(client, pos, len)| Op::Delete {
            client,
            pos,
            len
        }),
    ];
    proptest::collection::vec(op, 1..40)
}

async fn engine_with_note(body: &str) -> (Arc<Docs>, Db, String, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let docs = Arc::new(Docs::new(db.clone()));
    let note = notes::create(
        &db,
        NewNote {
            owner: OWNER.to_owned(),
            title: "Convergence".into(),
            body: body.into(),
            tags: Vec::new(),
        },
    )
    .await
    .unwrap();
    docs.seed(&note.id, &note.title, &note.body, &note.tags)
        .await
        .unwrap();
    (docs, db, note.id, guard)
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
        if let yrs::sync::Message::Sync(
            yrs::sync::SyncMessage::SyncStep2(update) | yrs::sync::SyncMessage::Update(update),
        ) = message.unwrap()
        {
            client
                .transact_mut()
                .apply_update(Update::decode_v1(&update).unwrap())
                .unwrap();
        }
    }
}

fn perform(client: &yrs::Doc, op: &Op) -> Vec<u8> {
    let text = client.get_or_insert_text(CONTENT);
    let before = client.transact().state_vector();
    {
        let mut txn = client.transact_mut();
        let len = text.get_string(&txn).len();
        match op {
            Op::Insert {
                pos, text: chunk, ..
            } => {
                text.insert(&mut txn, (pos % (len + 1)) as u32, chunk);
            }
            Op::Delete { pos, len: del, .. } => {
                if len > 0 {
                    let start = pos % len;
                    let del = (*del).min(len - start);
                    text.remove_range(&mut txn, start as u32, del as u32);
                }
            }
        }
    }
    client.transact().encode_state_as_update_v1(&before)
}

fn text_of(doc: &yrs::Doc) -> String {
    let text = doc.get_or_insert_text(CONTENT);
    text.get_string(&doc.transact())
}

async fn engine_text(doc: &Arc<OpenDoc>) -> String {
    let synced = replica(doc).await;
    text_of(&synced)
}

async fn converge(ops: Vec<Op>) {
    let (docs, db, id, _guard) = engine_with_note("common ancestor ").await;
    let doc = docs.open(&id).await.unwrap();

    let mut clients = Vec::new();
    for _ in 0..CLIENTS {
        clients.push(replica(&doc).await);
    }
    let mut queues: Vec<Vec<Vec<u8>>> = vec![Vec::new(); CLIENTS];
    for op in &ops {
        let client = match op {
            Op::Insert { client, .. } | Op::Delete { client, .. } => *client,
        };
        queues[client].push(perform(&clients[client], op));
    }

    // Round-robin only keeps per-client order, as one WS per client does.
    let mut remaining: Vec<_> = queues.into_iter().map(Vec::into_iter).collect();
    let mut delivered = true;
    while delivered {
        delivered = false;
        for queue in &mut remaining {
            if let Some(update) = queue.next() {
                docs.apply_update(&doc, &update, &Rights::owner(OWNER))
                    .await
                    .unwrap();
                delivered = true;
            }
        }
    }

    let reference = engine_text(&doc).await;
    for client in &clients {
        let sv = client.transact().state_vector();
        let frame = doc.sync_step2_for(&sv).await.unwrap();
        apply_frame(client, &frame);
        assert_eq!(text_of(client), reference, "replica diverged from engine");
    }

    let reloaded = Docs::new(db.clone());
    let reloaded_doc = reloaded.open(&id).await.unwrap();
    assert_eq!(
        engine_text(&reloaded_doc).await,
        reference,
        "reload diverged from live engine"
    );

    let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
    assert_eq!(note.body, reference, "mirror diverged from doc");
}

proptest! {
    // Each case builds a real SQLite database; keep the count sane.
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn concurrent_ops_converge_identically(ops in ops()) {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(converge(ops));
    }
}

#[tokio::test]
async fn human_keystrokes_survive_interleaved_agent_edits() {
    let (docs, db, id, _guard) = engine_with_note("").await;
    let doc = docs.open(&id).await.unwrap();

    let human = replica(&doc).await;
    let agent = replica(&doc).await;
    let human_text = human.get_or_insert_text(CONTENT);
    let agent_text = agent.get_or_insert_text(CONTENT);

    let sentence = "the quick brown fox jumps over the lazy dog";
    let mut agent_edits = 0;
    for (i, ch) in sentence.chars().enumerate() {
        let before = human.transact().state_vector();
        {
            let mut txn = human.transact_mut();
            let end = human_text.get_string(&txn).len() as u32;
            human_text.insert(&mut txn, end, &ch.to_string());
        }
        let keystroke = human.transact().encode_state_as_update_v1(&before);
        docs.apply_update(&doc, &keystroke, &Rights::owner(OWNER))
            .await
            .unwrap();

        if i % 7 == 0 {
            let before = agent.transact().state_vector();
            {
                let mut txn = agent.transact_mut();
                agent_text.insert(&mut txn, 0, &format!("agent-edit-{agent_edits}\n"));
            }
            let edit = agent.transact().encode_state_as_update_v1(&before);
            docs.apply_update(&doc, &edit, &Rights::owner(OWNER))
                .await
                .unwrap();
            agent_edits += 1;
        }
    }

    let merged = engine_text(&doc).await;
    assert!(
        merged.contains(sentence),
        "human sentence mangled: {merged:?}"
    );
    for k in 0..agent_edits {
        assert!(
            merged.contains(&format!("agent-edit-{k}\n")),
            "agent edit {k} lost: {merged:?}"
        );
    }
    let note = notes::get(&db, OWNER, &id).await.unwrap().unwrap();
    assert_eq!(note.body, merged);
}

#[tokio::test]
async fn concurrent_edit_between_rewritten_links_survives() {
    let body = "[[Old]] keep this middle text [[Old]]";
    let (docs, db, src, _guard) = engine_with_note(body).await;
    let target = docs
        .create_note(NewNote {
            owner: OWNER.to_owned(),
            title: "Old".into(),
            body: String::new(),
            tags: Vec::new(),
        })
        .await
        .unwrap();
    let doc = docs.open(&src).await.unwrap();

    let client = replica(&doc).await;
    let text = client.get_or_insert_text(CONTENT);
    let at = body.find("middle").unwrap() + 2;
    let before = client.transact().state_vector();
    {
        let mut txn = client.transact_mut();
        text.insert(&mut txn, at as u32, "XX");
    }
    let typed = client.transact().encode_state_as_update_v1(&before);

    let retitle = UpdateNote {
        title: Some("New".into()),
        ..UpdateNote::default()
    };
    docs.update_note(&target.id, OWNER, &retitle).await.unwrap();
    ashtwin_core::renames::drain(&docs).await;
    assert_eq!(
        engine_text(&doc).await,
        "[[New]] keep this middle text [[New]]"
    );

    docs.apply_update(&doc, &typed, &Rights::owner(OWNER))
        .await
        .unwrap();

    let merged = "[[New]] keep this miXXddle text [[New]]";
    assert_eq!(engine_text(&doc).await, merged);
    assert_eq!(
        notes::get(&db, OWNER, &src).await.unwrap().unwrap().body,
        merged
    );
}

const KEPT_MIDDLE: &str = "first\nkeep this middle line\nlast";
const NEW_ENDS: &str = "FIRST\nkeep this middle line\nLAST";

#[tokio::test]
async fn concurrent_edit_inside_a_rest_write_survives() {
    let (docs, db, src, _guard) = engine_with_note(KEPT_MIDDLE).await;
    let doc = docs.open(&src).await.unwrap();

    let client = replica(&doc).await;
    let text = client.get_or_insert_text(CONTENT);
    let before = client.transact().state_vector();
    {
        let mut txn = client.transact_mut();
        let at = KEPT_MIDDLE.find("middle").unwrap() + 3;
        text.insert(&mut txn, at as u32, "X");
        let this = KEPT_MIDDLE.find("this ").unwrap();
        text.remove_range(&mut txn, this as u32, 5);
    }
    let typed = client.transact().encode_state_as_update_v1(&before);

    let changes = UpdateNote {
        body: Some(NEW_ENDS.into()),
        ..UpdateNote::default()
    };
    docs.update_note(&src, OWNER, &changes).await.unwrap();
    docs.apply_update(&doc, &typed, &Rights::owner(OWNER))
        .await
        .unwrap();

    let merged = "FIRST\nkeep midXdle line\nLAST";
    assert_eq!(engine_text(&doc).await, merged);
    assert_eq!(
        notes::get(&db, OWNER, &src).await.unwrap().unwrap().body,
        merged
    );
}

/// A discoverer's write is in their hand, so each char it wrote again would be logged as theirs.
#[tokio::test]
async fn a_discoverers_rest_write_logs_only_the_chars_it_changes() {
    let (docs, db, src, _guard) = engine_with_note(KEPT_MIDDLE).await;
    let doc = docs.open(&src).await.unwrap();
    let mut txn = db.writer.begin().await.unwrap();
    let found = access::grant(&mut txn, &src, "finder", Via::Follow, None).await;
    assert!(found.unwrap());
    txn.commit().await.unwrap();
    let changes = UpdateNote {
        body: Some(NEW_ENDS.into()),
        ..UpdateNote::default()
    };
    let seq = docs.update_note(&src, "finder", &changes).await.unwrap();
    assert_eq!(engine_text(&doc).await, NEW_ENDS);

    let row: Vec<u8> =
        sqlx::query_scalar("SELECT update_blob FROM updates WHERE note_id = ?1 AND seq = ?2")
            .bind(&src)
            .bind(seq.0)
            .fetch_one(&db.readers)
            .await
            .unwrap();
    for kept in ["keep", "this", "middle", "line"] {
        let logged = row.windows(kept.len()).any(|w| w == kept.as_bytes());
        assert!(!logged, "{kept:?} was written again");
    }
}
