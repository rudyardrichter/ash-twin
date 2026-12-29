#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use std::sync::Arc;

use ashtwin_core::access::{self, Via};
use ashtwin_core::db::{self, Db};
use ashtwin_core::docs::{CONTENT, Docs, NoteState, STATES_REBUILDS, States};
use ashtwin_core::notes::{self, NewNote, UpdateNote};
use ashtwin_core::seq::UpdateSeq;
use yrs::updates::decoder::Decode;
use yrs::{GetString, Transact, Update};

const ADA: &str = "ada";
const BOB: &str = "bob";
const BUDGET: usize = 2 << 20;

async fn engine(snapshot_every: u32) -> (Arc<Docs>, Db, tempfile::TempDir) {
    let (db, guard) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let docs = Arc::new(Docs::with_snapshot_every(db.clone(), snapshot_every));
    (docs, db, guard)
}

async fn create(docs: &Docs, owner: &str, title: &str) -> String {
    let new = NewNote {
        owner: owner.to_owned(),
        title: title.to_owned(),
        body: "start".to_owned(),
        tags: Vec::new(),
    };
    docs.create_note(new).await.unwrap().id
}

async fn type_rows(docs: &Docs, db: &Db, id: &str, rows: usize) {
    let mut body = body(db, id).await;
    for _ in 0..rows {
        body.push('x');
        let changes = UpdateNote {
            body: Some(body.clone()),
            ..UpdateNote::default()
        };
        docs.update_note(id, ADA, &changes).await.unwrap();
    }
}

async fn body(db: &Db, id: &str) -> String {
    sqlx::query_scalar("SELECT body FROM notes WHERE id = ?1")
        .bind(id)
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

async fn grant(db: &Db, id: &str, user: &str) {
    let mut txn = db.writer.begin().await.unwrap();
    assert!(
        access::grant(&mut txn, id, user, Via::Follow, None)
            .await
            .unwrap()
    );
    txn.commit().await.unwrap();
}

fn text(updates: &[Vec<u8>]) -> String {
    let doc = yrs::Doc::new();
    let content = doc.get_or_insert_text(CONTENT);
    {
        let mut txn = doc.transact_mut();
        for update in updates {
            txn.apply_update(Update::decode_v1(update).unwrap())
                .unwrap();
        }
    }
    content.get_string(&doc.transact())
}

async fn snapshot(db: &Db, id: &str) -> (Vec<u8>, UpdateSeq) {
    sqlx::query_as("SELECT state_blob, last_seq FROM snapshots WHERE note_id = ?1")
        .bind(id)
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

async fn rows_after(db: &Db, id: &str, after: UpdateSeq) -> Vec<Vec<u8>> {
    sqlx::query_scalar(
        "SELECT update_blob FROM updates WHERE note_id = ?1 AND seq > ?2 ORDER BY seq",
    )
    .bind(id)
    .bind(after)
    .fetch_all(&db.readers)
    .await
    .unwrap()
}

async fn latest(db: &Db, id: &str) -> UpdateSeq {
    sqlx::query_scalar("SELECT MAX(seq) FROM updates WHERE note_id = ?1")
        .bind(id)
        .fetch_one(&db.readers)
        .await
        .unwrap()
}

async fn ask(docs: &Docs, viewer: &str, notes: &[(&str, UpdateSeq)], budget: usize) -> States {
    let notes: Vec<(String, UpdateSeq)> = (notes.iter())
        .map(|(id, after)| ((*id).to_owned(), *after))
        .collect();
    docs.states(viewer, &notes, budget).await.unwrap()
}

fn only(states: &States) -> &NoteState {
    assert!(
        states.gone.is_empty() && states.rest.is_empty(),
        "{states:?}"
    );
    assert_eq!(states.states.len(), 1, "{states:?}");
    &states.states[0]
}

#[tokio::test]
async fn an_owners_first_fetch_is_the_stored_snapshot_and_rows() {
    let (docs, db, _guard) = engine(100).await;
    let id = create(&docs, ADA, "Long").await;
    type_rows(&docs, &db, &id, 250).await;
    let (blob, last) = snapshot(&db, &id).await;

    let got = ask(&docs, ADA, &[(&id, UpdateSeq::NONE)], BUDGET).await;
    let note = only(&got);
    let mut stored = vec![blob];
    stored.extend(rows_after(&db, &id, last).await);
    assert!(stored.len() > 1);
    assert_eq!(note.updates, stored);
    assert_eq!(note.seq, latest(&db, &id).await);
    assert_eq!(text(&note.updates), body(&db, &id).await);
}

#[tokio::test]
async fn an_owner_gets_only_the_rows_after_their_seq() {
    let (docs, db, _guard) = engine(1).await;
    let id = create(&docs, ADA, "Short").await;
    type_rows(&docs, &db, &id, 5).await;
    let head = latest(&db, &id).await;
    assert_eq!(snapshot(&db, &id).await.1, head);

    let current = ask(&docs, ADA, &[(&id, head)], BUDGET).await;
    assert!(current.states.is_empty() && current.gone.is_empty() && current.rest.is_empty());

    let back = UpdateSeq(head.0 - 2);
    let got = ask(&docs, ADA, &[(&id, back)], BUDGET).await;
    let note = only(&got);
    assert_eq!(note.updates, rows_after(&db, &id, back).await);
    assert_eq!(note.updates.len(), 2);
    assert_eq!(note.seq, head);
}

#[tokio::test]
async fn a_note_with_no_doc_yet_is_left_out() {
    let (docs, db, _guard) = engine(1).await;
    let placeholder = notes::create(
        &db,
        NewNote {
            owner: ADA.to_owned(),
            title: "Placeholder".to_owned(),
            body: "no log yet".to_owned(),
            tags: Vec::new(),
        },
    )
    .await
    .unwrap()
    .id;
    let got = ask(&docs, ADA, &[(&placeholder, UpdateSeq::NONE)], BUDGET).await;
    assert!(got.states.is_empty() && got.gone.is_empty() && got.rest.is_empty());
}

#[tokio::test]
async fn a_viewer_let_in_before_the_snapshot_gets_it_and_the_rows_after() {
    let (docs, db, _guard) = engine(100).await;
    let id = create(&docs, ADA, "Shared").await;
    grant(&db, &id, BOB).await;
    type_rows(&docs, &db, &id, 250).await;
    let (blob, last) = snapshot(&db, &id).await;

    let got = ask(&docs, BOB, &[(&id, UpdateSeq::NONE)], BUDGET).await;
    let note = only(&got);
    assert_eq!(note.updates[0], blob);
    assert_eq!(note.updates[1..], rows_after(&db, &id, last).await[..]);
    assert_eq!(note.seq, latest(&db, &id).await);
}

#[tokio::test]
async fn a_snapshot_a_viewer_gets_holds_no_text_deleted_before_their_access() {
    let (docs, db, _guard) = engine(1).await;
    let id = create(&docs, ADA, "Diary").await;
    for body in ["start secret", "start"] {
        let changes = UpdateNote {
            body: Some(body.to_owned()),
            ..UpdateNote::default()
        };
        docs.update_note(&id, ADA, &changes).await.unwrap();
    }
    grant(&db, &id, BOB).await;
    let (blob, last) = snapshot(&db, &id).await;
    assert_eq!(last, latest(&db, &id).await);

    let got = ask(&docs, BOB, &[(&id, UpdateSeq::NONE)], BUDGET).await;
    let note = only(&got);
    assert_eq!(note.updates, [blob]);
    assert!(!note.updates[0].windows(6).any(|w| w == b"secret"));
    assert_eq!(text(&note.updates), "start");
}

#[tokio::test]
async fn a_viewer_let_in_after_the_snapshot_gets_one_rebuilt_update() {
    let (docs, db, _guard) = engine(100).await;
    let id = create(&docs, ADA, "Shared later").await;
    type_rows(&docs, &db, &id, 150).await;
    let (_, last) = snapshot(&db, &id).await;
    grant(&db, &id, BOB).await;
    type_rows(&docs, &db, &id, 10).await;
    assert_eq!(snapshot(&db, &id).await.1, last);

    let got = ask(&docs, BOB, &[(&id, UpdateSeq::NONE)], BUDGET).await;
    let note = only(&got);
    assert_eq!(note.updates.len(), 1);
    assert_eq!(note.seq, latest(&db, &id).await);
    assert_eq!(text(&note.updates), body(&db, &id).await);
}

#[tokio::test]
async fn a_snapshot_that_does_not_decode_falls_through_to_a_rebuild() {
    let (docs, db, _guard) = engine(100).await;
    let id = create(&docs, ADA, "Broken").await;
    type_rows(&docs, &db, &id, 210).await;
    sqlx::query("UPDATE snapshots SET state_blob = x'ffffff' WHERE note_id = ?1")
        .bind(&id)
        .execute(&db.writer)
        .await
        .unwrap();

    let got = ask(&docs, ADA, &[(&id, UpdateSeq::NONE)], BUDGET).await;
    let note = only(&got);
    assert_eq!(note.updates.len(), 1);
    assert_eq!(note.seq, latest(&db, &id).await);
    assert_eq!(text(&note.updates), body(&db, &id).await);
}

#[tokio::test]
async fn the_budget_leaves_the_rest_for_the_next_request() {
    let (docs, _db, _guard) = engine(u32::MAX).await;
    let unseen = create(&docs, BOB, "Bob's").await;
    let mut mine = Vec::new();
    for title in ["One", "Two", "Three"] {
        mine.push(create(&docs, ADA, title).await);
    }
    let asked: Vec<(&str, UpdateSeq)> = std::iter::once(unseen.as_str())
        .chain(mine.iter().map(String::as_str))
        .map(|id| (id, UpdateSeq::NONE))
        .collect();

    let got = ask(&docs, ADA, &asked, 1).await;
    assert_eq!(got.gone, [unseen]);
    assert_eq!(got.states.len(), 1);
    assert_eq!(got.states[0].id, mine[0]);
    assert_eq!(got.rest, mine[1..]);
}

#[tokio::test]
async fn one_request_rebuilds_at_most_sixteen_notes() {
    let (docs, db, _guard) = engine(u32::MAX).await;
    let mut shared = Vec::new();
    for i in 0..=STATES_REBUILDS {
        shared.push(create(&docs, ADA, &format!("Shared {i}")).await);
    }
    for id in &shared {
        grant(&db, id, BOB).await;
    }
    let asked: Vec<(&str, UpdateSeq)> = (shared.iter())
        .map(|id| (id.as_str(), UpdateSeq::NONE))
        .collect();

    let got = ask(&docs, BOB, &asked, BUDGET).await;
    assert_eq!(got.states.len(), STATES_REBUILDS);
    assert!(got.states.iter().all(|note| note.updates.len() == 1));
    assert_eq!(got.rest, shared[STATES_REBUILDS..]);
    assert!(got.gone.is_empty());
}
