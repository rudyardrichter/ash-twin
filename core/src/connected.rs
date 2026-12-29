//! Nothing here may return a private note, because the approval page says that a connected app
//! can't read them.

use crate::access;
use crate::db::Db;
use crate::notes::{self, HitRow, Note, NotesError, SearchHit};

pub async fn search(db: &Db, viewer: &str, query: &str) -> Result<Vec<SearchHit>, NotesError> {
    notes::search_in(db, access::visible_public, viewer, query).await
}

pub async fn get(db: &Db, viewer: &str, id: &str) -> Result<Option<Note>, NotesError> {
    let note = notes::get(db, viewer, id).await?;
    Ok(note.filter(|note| !note.private))
}

#[derive(Debug, Clone, Copy)]
pub struct Before<'a> {
    pub updated_at: &'a str,
    pub id: &'a str,
}

impl Before<'_> {
    /// Sorts after every timestamp.
    pub const START: Self = Self {
        updated_at: "~",
        id: "",
    };
}

fn recent_sql() -> String {
    let cols = "n.id, n.owner, n.title, n.tags, n.updated_at, substr(n.body, 1, 200) AS snippet";
    access::visible_public_rows(cols, 1, (2, 3), 4)
}

pub async fn recent(
    db: &Db,
    viewer: &str,
    before: Before<'_>,
    limit: u32,
) -> Result<Vec<SearchHit>, NotesError> {
    let rows: Vec<HitRow> = sqlx::query_as(&recent_sql())
        .bind(viewer)
        .bind(before.updated_at)
        .bind(before.id)
        .bind(limit)
        .fetch_all(&db.readers)
        .await?;
    rows.into_iter().map(SearchHit::try_from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::Via;
    use crate::db;
    use crate::notes::{NewNote, State};

    const ADA: &str = "ada";
    const BOB: &str = "bob";

    async fn write(db: &Db, owner: &str, title: &str, private: bool) -> Note {
        let new = NewNote {
            owner: owner.to_owned(),
            title: title.to_owned(),
            body: format!("walrus {title}"),
            tags: Vec::new(),
        };
        notes::create_as(db, new, private).await.unwrap()
    }

    async fn share(db: &Db, note: &Note, with: &str) {
        let mut txn = db.writer.begin().await.unwrap();
        access::grant(&mut txn, &note.id, with, Via::Follow, None)
            .await
            .unwrap();
        txn.commit().await.unwrap();
    }

    fn titles(hits: &[SearchHit]) -> Vec<&str> {
        let mut titles: Vec<&str> = hits.iter().map(|hit| hit.title.as_str()).collect();
        titles.sort_unstable();
        titles
    }

    #[tokio::test]
    async fn an_app_reads_what_its_person_reads_except_private_notes() {
        let (db, _guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let mine = write(&db, ADA, "Mine", false).await;
        let secret = write(&db, ADA, "My secret", true).await;
        let found = write(&db, BOB, "Found", false).await;
        let shown = write(&db, BOB, "Shown to Ada", true).await;
        let unseen = write(&db, BOB, "Unseen", false).await;
        share(&db, &found, ADA).await;
        let readers = Some(vec![ADA.to_owned()]);
        notes::set_readers(&db, BOB, &shown.id, State::Shared, readers, None)
            .await
            .unwrap();
        assert!(notes::get(&db, ADA, &shown.id).await.unwrap().is_some());

        for (note, readable) in [
            (&mine, true),
            (&found, true),
            (&secret, false),
            (&shown, false),
            (&unseen, false),
        ] {
            let got = get(&db, ADA, &note.id).await.unwrap();
            assert_eq!(got.is_some(), readable, "{}", note.title);
        }
        let hits = search(&db, ADA, "walrus").await.unwrap();
        assert_eq!(titles(&hits), ["Found", "Mine"]);
        let listed = recent(&db, ADA, Before::START, 10).await.unwrap();
        assert_eq!(titles(&listed), ["Found", "Mine"]);
    }

    #[tokio::test]
    async fn pages_of_recent_notes_cover_each_note_once() {
        let (db, _guard) = Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        for i in 0..5 {
            write(&db, ADA, &format!("Note {i}"), false).await;
        }
        sqlx::query("UPDATE notes SET updated_at = '2026-05-01T12:00:00.000Z'")
            .execute(&db.writer)
            .await
            .unwrap();
        let mut seen: Vec<SearchHit> = Vec::new();
        loop {
            let before = seen.last().map_or(Before::START, |hit| Before {
                updated_at: &hit.updated_at,
                id: &hit.id,
            });
            let page = recent(&db, ADA, before, 2).await.unwrap();
            if page.is_empty() {
                break;
            }
            seen.extend(page);
        }
        let want: Vec<String> = (0..5).map(|i| format!("Note {i}")).collect();
        assert_eq!(titles(&seen), want);

        for (updated_at, count) in [("2026-05-01", 0), ("2026-05-02", 5)] {
            let before = Before { updated_at, id: "" };
            let page = recent(&db, ADA, before, 10).await.unwrap();
            assert_eq!(page.len(), count, "{updated_at}");
        }
    }
}
