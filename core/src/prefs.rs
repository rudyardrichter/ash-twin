//! Per-user settings the server keeps, as opposed to the device prefs in the web client's
//! localStorage.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::notes::TIMESTAMP_NOW;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u16", into = "u16")]
pub struct Hue(u16);

/// `--electric` is between 227 and 230 and is reserved for live machinery, so no author may look
/// like it.
const MACHINERY: std::ops::RangeInclusive<u16> = 210..=250;

impl TryFrom<u16> for Hue {
    type Error = &'static str;

    fn try_from(deg: u16) -> Result<Self, Self::Error> {
        if deg >= 360 {
            Err("hue must be 0 to 359")
        } else if MACHINERY.contains(&deg) {
            Err("hues 210 to 250 are reserved")
        } else {
            Ok(Self(deg))
        }
    }
}

impl From<Hue> for u16 {
    fn from(hue: Hue) -> Self {
        hue.0
    }
}

/// The queries a user pinned to the nav, in order.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<String>")]
pub struct Pins(Vec<String>);

const MAX_PINS: usize = 24;
const MAX_PIN_CHARS: usize = 200;
/// The characters the web client's `normalize` trims. A query padded with a non-breaking space is a
/// different query there, so don't use `trim`.
const QUERY_SPACE: [char; 4] = ['\t', '\n', '\r', ' '];

impl TryFrom<Vec<String>> for Pins {
    type Error = String;

    fn try_from(pins: Vec<String>) -> Result<Self, Self::Error> {
        if pins.len() > MAX_PINS {
            return Err(format!("at most {MAX_PINS} pins"));
        }
        for (i, q) in pins.iter().enumerate() {
            if q.is_empty() || q.trim_matches(QUERY_SPACE) != q {
                return Err("a pin must be a trimmed, non-blank query".to_owned());
            }
            if q.chars().count() > MAX_PIN_CHARS {
                return Err(format!("a pin is at most {MAX_PIN_CHARS} characters"));
            }
            if pins.get(..i).is_some_and(|before| before.contains(q)) {
                return Err("a query is pinned once".to_owned());
            }
        }
        Ok(Self(pins))
    }
}

/// Must match `UNOWNED` in web/src/lib/nomai/paint.ts.
pub const UNOWNED_HEX: &str = "#5c6e55";

impl Hue {
    /// Must match `hueHex` in web/src/lib/app/color.svelte.ts.
    #[must_use]
    pub fn hex(self) -> String {
        const LIGHTNESS: f64 = 0.45;
        const CHROMA: f64 = 0.225;
        let channel = |n: f64| {
            let k = (n + f64::from(self.0) / 30.0) % 12.0;
            let level = LIGHTNESS - CHROMA * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0);
            #[expect(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "level is within 0 and 1"
            )]
            let byte = (255.0 * level).round() as u8;
            byte
        };
        format!(
            "#{:02x}{:02x}{:02x}",
            channel(0.0),
            channel(8.0),
            channel(4.0)
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UserPrefs {
    /// `None` before onboarding, or when the stored hue isn't a valid `Hue`.
    pub hue: Option<Hue>,
    pub toured: bool,
    pub pins: Pins,
}

pub async fn get(db: &Db, user_id: &str) -> Result<UserPrefs, sqlx::Error> {
    let row: Option<(u16, bool)> =
        sqlx::query_as("SELECT hue, toured_at IS NOT NULL FROM user_prefs WHERE user_id = ?1")
            .bind(user_id)
            .fetch_optional(&db.readers)
            .await?;
    let pins: Option<String> = sqlx::query_scalar("SELECT pins FROM user_pins WHERE user_id = ?1")
        .bind(user_id)
        .fetch_optional(&db.readers)
        .await?;
    // Only set writes the column, and always from a valid Pins.
    let pins = pins
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default();
    let (hue, toured) = row.map_or((None, false), |(hue, toured)| {
        (Hue::try_from(hue).ok(), toured)
    });
    Ok(UserPrefs { hue, toured, pins })
}

/// False when a row exists, so of two racing calls only one returns true.
pub async fn insert(db: &Db, user_id: &str, hue: Hue) -> Result<bool, sqlx::Error> {
    let written = sqlx::query(
        "INSERT INTO user_prefs (user_id, hue) VALUES (?1, ?2) ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(user_id)
    .bind(u16::from(hue))
    .execute(&db.writer)
    .await?
    .rows_affected();
    Ok(written > 0)
}

/// A hue or the tour flag requires a hue on record, from this call or an earlier one; otherwise
/// nothing is written and it returns false.
pub async fn set(
    db: &Db,
    user_id: &str,
    hue: Option<Hue>,
    toured: bool,
    pins: Option<&Pins>,
) -> Result<bool, sqlx::Error> {
    let mut tx = db.writer.begin().await?;
    if (pins.is_none() || hue.is_some() || toured)
        && !set_row(&mut tx, user_id, hue, toured).await?
    {
        return Ok(false);
    }
    if let Some(pins) = pins {
        let json = serde_json::to_string(&pins.0).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
        sqlx::query(
            "INSERT INTO user_pins (user_id, pins) VALUES (?1, ?2) \
             ON CONFLICT (user_id) DO UPDATE SET pins = excluded.pins",
        )
        .bind(user_id)
        .bind(json)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

async fn set_row(
    tx: &mut sqlx::SqliteConnection,
    user_id: &str,
    hue: Option<Hue>,
    toured: bool,
) -> Result<bool, sqlx::Error> {
    let toured_at = if toured { TIMESTAMP_NOW } else { "NULL" };
    let query = match hue {
        Some(_) => format!(
            "INSERT INTO user_prefs (user_id, hue, toured_at) VALUES (?1, ?2, {TIMESTAMP_NOW}) \
             ON CONFLICT (user_id) DO UPDATE SET hue = excluded.hue, \
             toured_at = coalesce(toured_at, {toured_at})"
        ),
        None => format!(
            "UPDATE user_prefs SET toured_at = coalesce(toured_at, {toured_at}) WHERE user_id = ?1"
        ),
    };
    let mut query = sqlx::query(&query).bind(user_id);
    if let Some(hue) = hue {
        query = query.bind(u16::from(hue));
    }
    let written = query.execute(tx).await?.rows_affected();
    Ok(written > 0)
}

pub async fn hues(db: &Db, ids: &[String]) -> Result<HashMap<String, Hue>, sqlx::Error> {
    let ids = serde_json::to_string(ids).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    let rows: Vec<(String, u16)> = sqlx::query_as(
        "SELECT user_id, hue FROM user_prefs WHERE user_id IN (SELECT value FROM json_each(?1))",
    )
    .bind(ids)
    .fetch_all(&db.readers)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, hue)| Some((id, Hue::try_from(hue).ok()?)))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_matches_the_web_clients_vector() {
        let vector: std::collections::BTreeMap<u16, String> =
            serde_json::from_str(include_str!("../../web/src/lib/app/hue-hex.json"))
                .expect("the vector parses");
        for (deg, hex) in vector {
            let hue = Hue::try_from(deg).expect("the vector only holds allowed hues");
            assert_eq!(hue.hex(), hex, "hue {deg}");
        }
    }
}
