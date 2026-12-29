use std::fmt;

use serde_json::{Map, Value};

use crate::db::Db;
use crate::notes::TIMESTAMP_NOW;

pub struct NewReport<'a> {
    pub user_id: &'a str,
    pub handle: Option<&'a str>,
    pub server_commit: &'a str,
    pub message: &'a str,
    pub details: &'a Map<String, Value>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct Report {
    pub id: i64,
    pub created_at: String,
    pub user_id: String,
    pub handle: Option<String>,
    pub server_commit: String,
    pub message: String,
    pub details: String,
}

pub async fn insert(db: &Db, report: &NewReport<'_>) -> sqlx::Result<i64> {
    sqlx::query_scalar(&format!(
        "INSERT INTO bug_reports (created_at, user_id, handle, server_commit, message, details) \
         VALUES ({TIMESTAMP_NOW}, ?1, ?2, ?3, ?4, ?5) RETURNING id"
    ))
    .bind(report.user_id)
    .bind(report.handle)
    .bind(report.server_commit)
    .bind(report.message)
    .bind(serde_json::to_string(report.details).expect("a JSON map serializes"))
    .fetch_one(&db.writer)
    .await
}

pub async fn latest(db: &Db, limit: u32) -> sqlx::Result<Vec<Report>> {
    sqlx::query_as(
        "SELECT * FROM (SELECT * FROM bug_reports ORDER BY id DESC LIMIT ?1) ORDER BY id",
    )
    .bind(limit)
    .fetch_all(&db.readers)
    .await
}

/// Without the filter, a report could send an escape sequence to the terminal.
impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let who = self.handle.as_deref().unwrap_or(&self.user_id);
        let details = serde_json::from_str::<Value>(&self.details)
            .and_then(|details| serde_json::to_string_pretty(&details))
            .unwrap_or_else(|_| self.details.clone());
        let text = format!(
            "#{} {} @{who} server {}\n\n{}\n\n{details}\n",
            self.id, self.created_at, self.server_commit, self.message
        );
        let shown = |c: &char| *c == '\n' || !c.is_control();
        f.write_str(&text.chars().filter(shown).collect::<String>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_printed_report_has_no_escape_sequence() {
        let report = Report {
            id: 1,
            created_at: "2026-01-01T12:00:00.000Z".to_owned(),
            user_id: "local".to_owned(),
            handle: Some("ada".to_owned()),
            server_commit: "abc".to_owned(),
            message: "one\u{1b}[2J\ntwo\u{9b}2J".to_owned(),
            details: r#"{"spot":"\u009b2J"}"#.to_owned(),
        };
        assert_eq!(
            report.to_string(),
            "#1 2026-01-01T12:00:00.000Z @ada server abc\n\none[2J\ntwo2J\n\n{\n  \"spot\": \"2J\"\n}\n"
        );
    }
}
