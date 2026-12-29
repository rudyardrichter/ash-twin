//! A replica WAL index behind the shadow's means the replica lacks committed writes.

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// A healthy replica trails the shadow index by at most one, while a segment uploads. Two behind
/// means uploads kept failing across checkpoints.
const STALE_INDEX_LAG: f64 = 2.0;

/// `expected` must list every database the server opens; litestream only reports the ones it
/// watches, so one missing from its config would otherwise pass.
pub async fn check(addr: SocketAddr, expected: &[String]) -> Result<String, String> {
    let metrics = tokio::time::timeout(Duration::from_secs(1), fetch_metrics(addr))
        .await
        .map_err(|_| format!("litestream metrics at {addr}: timed out"))?
        .map_err(|error| format!("litestream metrics at {addr}: {error}"))?;
    if let Some(db) = unwatched(&metrics, expected) {
        return Err(format!("litestream is not watching {db}"));
    }
    evaluate(&metrics)
}

fn unwatched<'a>(metrics: &str, expected: &'a [String]) -> Option<&'a str> {
    let watched: BTreeSet<&str> = samples(metrics, "litestream_shadow_wal_index")
        .map(|(db, _)| db)
        .collect();
    expected
        .iter()
        .map(String::as_str)
        .find(|db| !watched.contains(db))
}

fn evaluate(metrics: &str) -> Result<String, String> {
    let mut shadows = BTreeMap::new();
    for (db, value) in samples(metrics, "litestream_shadow_wal_index") {
        let max = shadows.entry(db).or_insert(value);
        *max = max.max(value);
    }
    let mut replicas = BTreeMap::new();
    for (db, value) in samples(metrics, "litestream_replica_wal_index") {
        let min = replicas.entry(db).or_insert(value);
        *min = min.min(value);
    }
    if shadows.is_empty() {
        return Err(
            "no litestream_shadow_wal_index gauge; is litestream watching the database?".into(),
        );
    }

    let mut caught_up = Vec::new();
    for (db, &shadow) in &shadows {
        let &replica = replicas.get(db).ok_or_else(|| {
            format!("no litestream_replica_wal_index gauge for {db}; is the replica configured?")
        })?;
        let lag = shadow - replica;
        if lag >= STALE_INDEX_LAG {
            return Err(format!(
                "replication stale for {db}: replica at wal index {replica}, shadow at {shadow}"
            ));
        }
        if -lag >= STALE_INDEX_LAG {
            // The shadow index restarts near zero when litestream resets the generation, and the
            // replica gauge shows the old generation until something ships.
            return Err(format!(
                "replication suspect for {db}: replica wal index {replica} is ahead of shadow {shadow} (generation reset not followed)"
            ));
        }
        caught_up.push((*db, replica, shadow));
    }
    Ok(match caught_up.as_slice() {
        [(_, replica, shadow)] => format!("ok (wal index {replica}/{shadow})"),
        all => {
            let each: Vec<String> = all
                .iter()
                .map(|(db, replica, shadow)| {
                    let name = db.rsplit('/').next().unwrap_or(db);
                    format!("{name} {replica}/{shadow}")
                })
                .collect();
            format!("ok (wal index {})", each.join(", "))
        }
    })
}

/// The `db` label is empty when a sample has none.
fn samples<'a>(metrics: &'a str, name: &'a str) -> impl Iterator<Item = (&'a str, f64)> + 'a {
    metrics.lines().filter_map(move |line| {
        let rest = line.strip_prefix(name)?;
        let (labels, value) = if let Some(labeled) = rest.strip_prefix('{') {
            // The exposition format doesn't escape '}' in label values, but a sample value can't
            // contain one.
            labeled.rsplit_once('}')?
        } else if rest.starts_with(' ') {
            ("", rest)
        } else {
            return None;
        };
        // NaN compares false both ways, so it would read as caught up.
        let value = value
            .split_whitespace()
            .next()?
            .parse()
            .ok()
            .filter(|v: &f64| v.is_finite())?;
        Some((db_label(labels), value))
    })
}

/// Escapes stay in the value, so a configured path with `"` or `\` doesn't match it.
fn db_label(labels: &str) -> &str {
    let mut rest = labels;
    while let Some((name, tail)) = rest.split_once("=\"") {
        let (value, after) = quoted(tail);
        if name == "db" {
            return value;
        }
        rest = after.strip_prefix(',').unwrap_or(after);
    }
    ""
}

/// `s` is a label value after its opening quote.
fn quoted(s: &str) -> (&str, &str) {
    let mut escaped = false;
    for (i, c) in s.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '"' => return (s.get(..i).unwrap_or(s), s.get(i + 1..).unwrap_or("")),
            _ => {}
        }
    }
    (s, "")
}

/// HTTP/1.0, so the body isn't chunked and the server closes the connection after it.
async fn fetch_metrics(addr: SocketAddr) -> std::io::Result<String> {
    let mut stream = TcpStream::connect(addr).await?;
    stream
        .write_all(b"GET /metrics HTTP/1.0\r\nHost: litestream\r\n\r\n")
        .await?;
    let mut response = String::new();
    stream.read_to_string(&mut response).await?;
    let (head, body) = response.split_once("\r\n\r\n").ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "malformed HTTP response")
    })?;
    let status = head.split_whitespace().nth(1).unwrap_or("");
    if status != "200" {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("HTTP {status}"),
        ));
    }
    Ok(body.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEALTHY: &str = "\
# HELP litestream_shadow_wal_index The current shadow WAL index
# TYPE litestream_shadow_wal_index gauge
litestream_shadow_wal_index{db=\"/var/lib/ashtwin/ashtwin.db\"} 5
litestream_shadow_wal_size{db=\"/var/lib/ashtwin/ashtwin.db\"} 4152
litestream_replica_wal_index{db=\"/var/lib/ashtwin/ashtwin.db\",name=\"gcs\"} 5
";

    #[test]
    fn caught_up_is_ok() {
        assert_eq!(evaluate(HEALTHY).unwrap(), "ok (wal index 5/5)");
    }

    #[test]
    fn one_index_behind_is_still_ok() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 6\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} 5\n";
        assert!(evaluate(metrics).is_ok());
    }

    #[test]
    fn two_indexes_behind_is_stale() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 7\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} 5\n";
        let error = evaluate(metrics).unwrap_err();
        assert!(error.contains("stale"), "{error}");
    }

    #[test]
    fn slowest_replica_counts() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 9\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} 9\n\
                       litestream_replica_wal_index{db=\"x\",name=\"b2\"} 3\n";
        assert!(evaluate(metrics).unwrap_err().contains("stale"));
    }

    #[test]
    fn replica_far_ahead_is_suspect() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 0\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} 57\n";
        assert!(evaluate(metrics).unwrap_err().contains("ahead"));
    }

    #[test]
    fn brace_in_label_value_still_parses() {
        let metrics = "litestream_shadow_wal_index{db=\"/weird}/ashtwin.db\"} 5\n\
                       litestream_replica_wal_index{db=\"/weird}/ashtwin.db\",name=\"gcs\"} 5\n";
        assert_eq!(evaluate(metrics).unwrap(), "ok (wal index 5/5)");
    }

    #[test]
    fn missing_gauges_are_errors() {
        assert!(evaluate("").is_err());
        assert!(evaluate("litestream_shadow_wal_index{db=\"x\"} 5\n").is_err());
    }

    #[test]
    fn scientific_notation_parses() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 1.5e+03\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} 1.5e+03\n";
        assert!(evaluate(metrics).is_ok());
    }

    #[test]
    fn sibling_metric_prefixes_do_not_match() {
        let values: Vec<_> = samples(HEALTHY, "litestream_shadow_wal_index").collect();
        assert_eq!(values, vec![("/var/lib/ashtwin/ashtwin.db", 5.0)]);
    }

    const TWO_DATABASES: &str = "\
litestream_shadow_wal_index{db=\"/var/lib/ashtwin/ashtwin.db\"} 40
litestream_shadow_wal_index{db=\"/var/lib/ashtwin/auth.db\"} 3
litestream_replica_wal_index{db=\"/var/lib/ashtwin/ashtwin.db\",name=\"gcs\"} 40
litestream_replica_wal_index{db=\"/var/lib/ashtwin/auth.db\",name=\"gcs\"} 3
";

    #[test]
    fn each_database_meets_only_its_own_replica() {
        assert_eq!(
            evaluate(TWO_DATABASES).unwrap(),
            "ok (wal index ashtwin.db 40/40, auth.db 3/3)"
        );
    }

    #[test]
    fn one_stale_database_is_named() {
        let metrics = "litestream_shadow_wal_index{db=\"/a/ashtwin.db\"} 40\n\
                       litestream_shadow_wal_index{db=\"/a/auth.db\"} 9\n\
                       litestream_replica_wal_index{db=\"/a/ashtwin.db\",name=\"gcs\"} 40\n\
                       litestream_replica_wal_index{db=\"/a/auth.db\",name=\"gcs\"} 3\n";
        let error = evaluate(metrics).unwrap_err();
        assert!(error.contains("stale for /a/auth.db"), "{error}");
    }

    #[test]
    fn a_database_without_a_replica_gauge_is_an_error() {
        let metrics = "litestream_shadow_wal_index{db=\"a\"} 5\n\
                       litestream_shadow_wal_index{db=\"b\"} 5\n\
                       litestream_replica_wal_index{db=\"a\",name=\"gcs\"} 5\n";
        assert!(evaluate(metrics).unwrap_err().contains("for b"));
    }

    #[test]
    fn a_database_litestream_does_not_watch_is_named() {
        let expected = [
            "/var/lib/ashtwin/ashtwin.db".to_string(),
            "/var/lib/ashtwin/auth.db".to_string(),
        ];
        assert_eq!(unwatched(TWO_DATABASES, &expected), None);
        assert_eq!(
            unwatched(HEALTHY, &expected),
            Some("/var/lib/ashtwin/auth.db")
        );
    }

    #[test]
    fn a_nan_gauge_is_no_gauge() {
        let metrics = "litestream_shadow_wal_index{db=\"x\"} 9\n\
                       litestream_replica_wal_index{db=\"x\",name=\"gcs\"} NaN\n";
        assert!(
            evaluate(metrics)
                .unwrap_err()
                .contains("no litestream_replica_wal_index")
        );
    }

    #[test]
    fn db_label_skips_other_labels_ending_in_db() {
        assert_eq!(db_label("xdb=\"no\",db=\"yes\""), "yes");
        assert_eq!(db_label("name=\"gcs\",db=\"a\\\"b\""), "a\\\"b");
        assert_eq!(db_label("name=\"gcs\""), "");
    }
}
