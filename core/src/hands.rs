//! A hand is the user who inserted under a Yjs client id of a note, recorded in `note_clients`.
//!
//! The commit that first logs an insert under a client id maps it, in the transaction that appends
//! the log row, and nothing remaps it. Deletes map nobody. A client id with no row is the note's
//! owner's.

use std::collections::{BTreeMap, HashMap};

use yrs::encoding::write::Write;
use yrs::sync::Message;
use yrs::updates::encoder::Encode;
use yrs::{ClientID, StateVector, TransactionMut, Update};

use crate::db::Db;
use crate::docs::MSG_HANDS;
use crate::notes::TIMESTAMP_NOW;

/// A `note_clients` row's user, and its `at` in Unix seconds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Hand {
    pub(crate) user: String,
    pub(crate) at: u64,
}

/// One JSON array, because sqlx takes microseconds per row and a note can have thousands.
pub(crate) const GUESTS: &str = "SELECT json_group_array(json_array(client_id, user_id, unixepoch(at))) \
     FROM note_clients WHERE note_id = ?1 AND user_id <> ?2";

pub(crate) fn mint(
    mut draw: impl FnMut() -> ClientID,
    taken: impl Fn(ClientID) -> bool,
) -> ClientID {
    loop {
        let id = draw();
        if !taken(id) {
            return id;
        }
    }
}

/// The client ids an update inserts under past what `held` has, deleted and collected items
/// included.
pub(crate) fn inserted(update: &Update, held: &StateVector) -> Vec<ClientID> {
    (update.insertions(true).iter())
        .filter(|(client, ranges)| {
            ranges
                .last()
                .is_some_and(|last| last.end > held.get(client))
        })
        .map(|(client, _)| *client)
        .collect()
}

pub(crate) fn advanced(txn: &TransactionMut) -> Vec<ClientID> {
    let before = txn.before_state();
    txn.after_state()
        .iter()
        .filter(|(client, clock)| before.get(client) < **clock)
        .map(|(client, _)| *client)
        .collect()
}

pub(crate) fn sql_id(client: ClientID) -> i64 {
    i64::try_from(client.get()).expect("client ids are below 2^53")
}

/// Map each of `clients` to `user` in the caller's write transaction, unless a row already maps
/// it. Returns each client with the row that maps it.
pub(crate) async fn record(
    conn: &mut sqlx::SqliteConnection,
    note_id: &str,
    clients: &[ClientID],
    user: &str,
) -> sqlx::Result<Vec<(ClientID, Hand)>> {
    let mut recorded = Vec::with_capacity(clients.len());
    for &client in clients {
        // A no-op update, not DO NOTHING, so RETURNING yields the existing row on conflict.
        let (named, at) = sqlx::query_as(&format!(
            "INSERT INTO note_clients (note_id, client_id, user_id, at) \
             VALUES (?1, ?2, ?3, {TIMESTAMP_NOW}) \
             ON CONFLICT (note_id, client_id) DO UPDATE SET user_id = user_id \
             RETURNING user_id, unixepoch(at)"
        ))
        .bind(note_id)
        .bind(sql_id(client))
        .bind(user)
        .fetch_one(&mut *conn)
        .await?;
        recorded.push((client, Hand { user: named, at }));
    }
    Ok(recorded)
}

pub(crate) async fn guests(
    db: &Db,
    note_id: &str,
    owner: &str,
) -> sqlx::Result<HashMap<ClientID, Hand>> {
    let rows: String = sqlx::query_scalar(GUESTS)
        .bind(note_id)
        .bind(owner)
        .fetch_one(&db.readers)
        .await?;
    let rows: Vec<(u64, String, u64)> =
        serde_json::from_str(&rows).expect("json_group_array builds the rows guests reads");
    Ok((rows.into_iter())
        .map(|(client, user, at)| (ClientID::new(client), Hand { user, at }))
        .collect())
}

pub(crate) fn frame<'a>(rows: impl IntoIterator<Item = (&'a ClientID, &'a Hand)>) -> Vec<u8> {
    let mut users: BTreeMap<&str, Vec<(u64, u64)>> = BTreeMap::new();
    for (client, hand) in rows {
        (users.entry(&hand.user).or_default()).push((client.get(), hand.at));
    }
    let mut payload = Vec::new();
    payload.write_var(users.len());
    for (user, mut clients) in users {
        clients.sort_unstable();
        payload.write_string(user);
        payload.write_var(clients.len());
        for (client, at) in clients {
            payload.write_var(client);
            payload.write_var(at);
        }
    }
    Message::Custom(MSG_HANDS, payload).encode_v1()
}

#[cfg(test)]
pub(crate) fn read(frame: &[u8]) -> Option<Vec<(ClientID, Hand)>> {
    use yrs::encoding::read::{Cursor, Read};
    use yrs::updates::decoder::Decode;

    let Ok(Message::Custom(MSG_HANDS, payload)) = Message::decode_v1(frame) else {
        return None;
    };
    let mut cursor = Cursor::new(&payload);
    let mut rows = Vec::new();
    for _ in 0..cursor.read_var::<usize>().ok()? {
        let user = cursor.read_string().ok()?.to_owned();
        for _ in 0..cursor.read_var::<usize>().ok()? {
            let client = ClientID::new(cursor.read_var().ok()?);
            let at = cursor.read_var().ok()?;
            let user = user.clone();
            rows.push((client, Hand { user, at }));
        }
    }
    Some(rows)
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use yrs::{ReadTxn, Text, Transact};

    use super::*;

    #[test]
    fn a_minted_id_is_new_to_the_doc() {
        let doc = yrs::Doc::with_client_id(7);
        let text = doc.get_or_insert_text("content");
        text.insert(&mut doc.transact_mut(), 0, "seen");
        let sv = doc.transact().state_vector();
        let mut draws = [ClientID::new(7), ClientID::new(8)].into_iter();
        let id = mint(|| draws.next().unwrap(), |id| sv.get(&id) > 0);
        assert_eq!(id, ClientID::new(8));
    }

    #[derive(serde::Deserialize)]
    struct Fixture {
        rows: Vec<FixtureRow>,
        frame: String,
    }

    #[derive(serde::Deserialize)]
    struct FixtureRow {
        client: u64,
        user: String,
        at: u64,
    }

    #[test]
    fn the_hands_frame_matches_the_shared_fixture() {
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../web/src/lib/notes/hands-frame.json"))
                .expect("the fixture parses");
        let rows: Vec<(ClientID, Hand)> = (fixture.rows.into_iter())
            .map(|row| {
                let hand = Hand {
                    user: row.user,
                    at: row.at,
                };
                (ClientID::new(row.client), hand)
            })
            .collect();
        let frame = frame(rows.iter().rev().map(|(client, hand)| (client, hand)));
        let mut hex = String::new();
        for byte in &frame {
            write!(hex, "{byte:02x}").unwrap();
        }
        assert_eq!(hex, fixture.frame);
        assert_eq!(read(&frame), Some(rows));
    }

    #[tokio::test]
    async fn the_guest_rows_are_a_primary_key_range() {
        let (db, _guard) = Db::connect_temp().await;
        crate::db::migrate(&db.writer).await.unwrap();
        let plan: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {GUESTS}"))
                .fetch_all(&db.readers)
                .await
                .unwrap();
        let plan: Vec<String> = plan.into_iter().map(|row| row.3).collect();
        assert_eq!(
            plan,
            ["SEARCH note_clients USING PRIMARY KEY (note_id=?)"],
            "{plan:?}"
        );
    }
}
