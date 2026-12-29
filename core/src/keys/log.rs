//! To take a request the server checks it against the database, writes its object at the number
//! that the check read plus one, with a write that fails when the path exists, and applies it in a
//! transaction that first checks that number. A person is behind after a start, and after a write
//! or a transaction that failed or whose result is unknown. The server catches a person up before
//! it serves a request for their keys.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;

use super::encode::{Add, AddKind, Kind, Record, Version, sha256, unb64u};
use super::rules::{self, AnchorRef, Listed};
use super::{
    AddBody, Caller, Created, Faults, FirstBody, Keys, ListBody, Refusal, Seen, Signed,
    Unavailable, VersionParts, log_number, log_path, newest_version, own_path, stored_version,
    unavailable, waiting_path,
};

const LIST_AGAIN_AFTER: i64 = 5;

/// The log must not have an anchor's bytes; the server can only delete under `anchors/`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "route", content = "body", rename_all = "lowercase")]
pub(super) enum Object {
    First(FirstBody),
    List(ListBody),
    User(Signed),
    Wrap(AddBody),
    Link(AddBody),
    Anchor(AnchorRef),
    Marker(()),
}

#[derive(Debug, Default)]
pub(super) struct Effects {
    /// The recipients that a version removed.
    removed: Vec<String>,
    /// The credential ids that a version removed from `passkeys`.
    passkeys: Vec<String>,
    /// The recipients whose anchor came with a version.
    anchored: Vec<String>,
    devices: Vec<String>,
    key_id: Option<String>,
}

pub(super) enum NotApplied {
    Moved,
    DoesNotApply,
    Database(sqlx::Error),
}

impl From<sqlx::Error> for NotApplied {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

async fn apply_changes(
    tx: &mut SqliteConnection,
    user: &str,
    now: i64,
    old: Option<&Version>,
    next: &Version,
    effects: &mut Effects,
) -> Result<(), sqlx::Error> {
    let was = |id: &str| old.is_some_and(|b| b.recipients.iter().any(|x| x.id == id));
    let listed = |id: &str| old.is_some_and(|b| b.passkeys.iter().any(|p| p.id == id));
    for gone in old.iter().flat_map(|b| &b.recipients) {
        if next.recipients.iter().any(|x| x.id == gone.id) {
            continue;
        }
        for table in ["key_devices", "key_anchors"] {
            sqlx::query(&format!(
                "DELETE FROM {table} WHERE user_id = ?1 AND recipient = ?2"
            ))
            .bind(user)
            .bind(&gone.id)
            .execute(&mut *tx)
            .await?;
        }
        effects.removed.push(gone.id.clone());
    }
    for device in next.recipients.iter().filter(|x| x.kind == Kind::Device) {
        if was(&device.id) {
            continue;
        }
        sqlx::query("INSERT INTO key_devices (user_id, recipient, since) VALUES (?1, ?2, ?3)")
            .bind(user)
            .bind(&device.id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        effects.devices.push(device.id.clone());
    }
    for gone in old.iter().flat_map(|b| &b.passkeys) {
        if next.passkeys.iter().any(|p| p.id == gone.id) {
            continue;
        }
        sqlx::query(
            "INSERT OR IGNORE INTO key_removed_passkeys (user_id, credential) VALUES (?1, ?2)",
        )
        .bind(user)
        .bind(&gone.id)
        .execute(&mut *tx)
        .await?;
        effects.passkeys.push(gone.id.clone());
    }
    for passkey in next.passkeys.iter().filter(|p| !listed(&p.id)) {
        sqlx::query("DELETE FROM key_removed_passkeys WHERE user_id = ?1 AND credential = ?2")
            .bind(user)
            .bind(&passkey.id)
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}

async fn apply_version(
    tx: &mut SqliteConnection,
    user: &str,
    now: i64,
    parts: VersionParts<'_>,
    effects: &mut Effects,
) -> Result<(), NotApplied> {
    let bytes = parts.version.as_bytes();
    let next = Version::parse(bytes).ok_or(NotApplied::DoesNotApply)?;
    let sig = unb64u(parts.sig).ok_or(NotApplied::DoesNotApply)?;
    let before = match newest_version(&mut *tx, user).await? {
        Some(bytes) => Some(Version::parse(&bytes).ok_or(NotApplied::DoesNotApply)?),
        None => None,
    };
    let is_next = next.version == before.as_ref().map_or(1, |b| b.version + 1);
    if !is_next || parts.first != before.is_none() {
        return Err(NotApplied::DoesNotApply);
    }
    let json = |value: Option<String>| value.ok_or(NotApplied::DoesNotApply);
    let approval = parts.approval.map(|a| json(serde_json::to_string(a).ok()));
    let proof = parts.proof.map(|p| json(serde_json::to_string(p).ok()));
    sqlx::query(
        "INSERT INTO key_versions (user_id, version, bytes, sha256, sig, approval, proof) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
    .bind(user)
    .bind(next.version)
    .bind(bytes)
    .bind(&sha256(bytes)[..])
    .bind(sig)
    .bind(approval.transpose()?)
    .bind(proof.transpose()?)
    .execute(&mut *tx)
    .await?;
    apply_changes(tx, user, now, before.as_ref(), &next, effects).await?;
    for anchor in parts.anchors {
        apply_anchor(tx, user, anchor).await?;
        effects.anchored.push(anchor.recipient.clone());
    }
    for wrap in parts.wraps {
        let bytes = unb64u(&wrap.bytes).ok_or(NotApplied::DoesNotApply)?;
        let at = (wrap.key.as_str(), wrap.to.as_str());
        place(tx, user, AddKind::Wrap, at, &bytes, &next.by, false).await?;
    }
    if let Some(record) = parts.record {
        apply_record(tx, user, record, effects).await?;
    }
    Ok(())
}

async fn apply_record(
    tx: &mut SqliteConnection,
    user: &str,
    signed: &Signed,
    effects: &mut Effects,
) -> Result<(), NotApplied> {
    let bytes = signed.bytes.as_bytes();
    let record = Record::parse(bytes).ok_or(NotApplied::DoesNotApply)?;
    let sig = unb64u(&signed.sig).ok_or(NotApplied::DoesNotApply)?;
    let newest: Option<i64> =
        sqlx::query_scalar("SELECT max(n) FROM key_records WHERE user_id = ?1")
            .bind(user)
            .fetch_one(&mut *tx)
            .await?;
    if record.n != newest.unwrap_or(0) + 1 {
        return Err(NotApplied::DoesNotApply);
    }
    sqlx::query(
        "INSERT INTO key_records (user_id, n, bytes, sha256, sig) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(user)
    .bind(record.n)
    .bind(bytes)
    .bind(&sha256(bytes)[..])
    .bind(sig)
    .execute(&mut *tx)
    .await?;
    for (recipient, wrap) in &record.wraps {
        let bytes = unb64u(wrap).ok_or(NotApplied::DoesNotApply)?;
        let at = (record.key_id.as_str(), recipient.as_str());
        place(tx, user, AddKind::Wrap, at, &bytes, &record.by, true).await?;
    }
    if let (Some(from), Some(link)) = (&record.from, &record.link) {
        let bytes = unb64u(link).ok_or(NotApplied::DoesNotApply)?;
        let at = (record.key_id.as_str(), from.as_str());
        place(tx, user, AddKind::Link, at, &bytes, &record.by, true).await?;
    }
    effects.key_id = Some(record.key_id);
    Ok(())
}

async fn place(
    tx: &mut SqliteConnection,
    user: &str,
    kind: AddKind,
    (key, to): (&str, &str),
    bytes: &[u8],
    sender: &str,
    in_record: bool,
) -> Result<(), sqlx::Error> {
    let insert = match kind {
        AddKind::Wrap => {
            "INSERT OR IGNORE INTO key_wraps \
             (user_id, key_id, recipient, bytes, sender, in_record) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
        }
        AddKind::Link => {
            "INSERT OR IGNORE INTO key_links (user_id, newer, older, bytes, sender, in_record) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
        }
    };
    sqlx::query(insert)
        .bind(user)
        .bind(key)
        .bind(to)
        .bind(bytes)
        .bind(sender)
        .bind(in_record)
        .execute(tx)
        .await?;
    Ok(())
}

async fn apply_add(
    tx: &mut SqliteConnection,
    user: &str,
    kind: AddKind,
    body: &AddBody,
) -> Result<(), NotApplied> {
    let add = Add::parse(body.signed.as_bytes()).filter(|add| add.kind == kind);
    let add = add.ok_or(NotApplied::DoesNotApply)?;
    let bytes = unb64u(&add.bytes).ok_or(NotApplied::DoesNotApply)?;
    place(tx, user, kind, (&add.key, &add.to), &bytes, &add.by, false).await?;
    Ok(())
}

async fn apply_anchor(
    tx: &mut SqliteConnection,
    user: &str,
    anchor: &AnchorRef,
) -> Result<(), NotApplied> {
    let hash = unb64u(&anchor.sha256).ok_or(NotApplied::DoesNotApply)?;
    sqlx::query(
        "INSERT OR REPLACE INTO key_anchors (user_id, recipient, sha256, output) \
         VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(user)
    .bind(&anchor.recipient)
    .bind(hash)
    .bind(&anchor.output)
    .execute(tx)
    .await?;
    Ok(())
}

struct Listing {
    own: HashSet<String>,
    waiting: HashSet<String>,
    log: HashSet<String>,
}

impl Keys {
    pub(super) async fn caught_up(
        &self,
        user: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, Unavailable> {
        self.listed().await?;
        let lock = self.lock(user).await;
        if self.memory().is_behind(user) {
            self.catch_up_locked(user).await?;
        }
        Ok(lock)
    }

    /// Applies each object of the person's log that the database doesn't have, and then a marker.
    /// On an error the person stays behind, and a route returns 503 and writes nothing.
    pub async fn catch_up(&self, user: &str) -> Result<(), Unavailable> {
        if !self.memory().is_behind(user) {
            return Ok(());
        }
        self.caught_up(user).await.map(drop)
    }

    /// This lists the store and not only the database; a database restored to before a person's
    /// version 1 has no row for that person, and the store still has their log.
    async fn listed(&self) -> Result<(), Unavailable> {
        if self.memory().behind.is_some() {
            return Ok(());
        }
        let mut failed_at = self.listing.lock().await;
        if self.memory().behind.is_some() {
            return Ok(());
        }
        let now = self.now();
        if failed_at.is_some_and(|at| now - at < LIST_AGAIN_AFTER) {
            return Err(Unavailable);
        }
        let Ok(behind) = self.people_with_a_log().await else {
            *failed_at = Some(now);
            return Err(Unavailable);
        };
        self.memory().behind = Some(behind);
        Ok(())
    }

    async fn people_with_a_log(&self) -> Result<HashSet<String>, Unavailable> {
        let logs = self.under("log".to_owned()).await?;
        let prefixes = logs.common_prefixes.iter();
        let mut people: HashSet<String> = prefixes
            .filter_map(|prefix| prefix.filename().map(str::to_owned))
            .collect();
        let rows: Vec<String> = sqlx::query_scalar("SELECT user_id FROM key_people")
            .fetch_all(&self.db.readers)
            .await
            .map_err(unavailable("a read of the people"))?;
        people.extend(rows);
        Ok(people)
    }

    pub async fn start(&self) -> Result<Vec<String>, Unavailable> {
        self.listed().await?;
        let memory = self.memory();
        Ok(memory.behind.iter().flatten().cloned().collect())
    }

    pub async fn has_account(&self, user: &str) -> Result<bool, Unavailable> {
        let passkeys = self.account.passkeys(user).await;
        Ok(passkeys.map_err(unavailable("the account"))?.is_some())
    }

    pub(super) async fn number(&self, user: &str) -> Result<i64, Unavailable> {
        let number = log_number(&self.db.readers, user).await;
        number.map_err(unavailable("a read of the log number"))
    }

    /// It doesn't verify a signature or run a rule of [`rules`]; the log only has objects that
    /// passed once.
    pub(super) async fn apply(
        &self,
        user: &str,
        number: i64,
        object: &Object,
    ) -> Result<Effects, NotApplied> {
        #[cfg(any(test, feature = "test-util"))]
        if self
            .fail_transaction
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(NotApplied::Database(sqlx::Error::PoolClosed));
        }
        let now = self.now();
        let mut effects = Effects::default();
        let mut tx = self.db.writer.begin().await?;
        if log_number(&mut *tx, user).await? != number {
            return Err(NotApplied::Moved);
        }
        match object {
            Object::First(body) => {
                apply_version(&mut tx, user, now, body.into(), &mut effects).await?;
            }
            Object::List(body) => {
                apply_version(&mut tx, user, now, body.into(), &mut effects).await?;
            }
            Object::User(signed) => apply_record(&mut tx, user, signed, &mut effects).await?,
            Object::Wrap(body) => apply_add(&mut tx, user, AddKind::Wrap, body).await?,
            Object::Link(body) => apply_add(&mut tx, user, AddKind::Link, body).await?,
            Object::Anchor(anchor) => apply_anchor(&mut tx, user, anchor).await?,
            Object::Marker(()) => {}
        }
        sqlx::query(
            "INSERT INTO key_people (user_id, log, key_id) VALUES (?1, ?2, ?3) \
             ON CONFLICT (user_id) DO UPDATE \
             SET log = excluded.log, key_id = coalesce(excluded.key_id, key_id)",
        )
        .bind(user)
        .bind(number + 1)
        .bind(&effects.key_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        let mut memory = self.memory();
        let person = memory.person(user);
        // When they differ, memory's `log` is behind, after a restart or another process's apply.
        if person.log == number {
            person.log = number + 1;
        }
        for recipient in &effects.removed {
            person.devices.remove(recipient);
        }
        for recipient in &effects.devices {
            let seen = Seen {
                since: now,
                seen: None,
            };
            person.devices.insert(recipient.clone(), seen);
        }
        let changed = effects.removed.len() + effects.devices.len();
        person.changes += u64::from(changed > 0);
        Ok(effects)
    }

    pub(super) async fn write(
        &self,
        who: Caller<'_>,
        number: i64,
        object: &Object,
    ) -> Result<(), Refusal> {
        let user = who.user;
        let bytes = serde_json::to_vec(object).map_err(unavailable("an object's JSON"))?;
        // The server drops this request at any await below when the client disconnects, so mark the
        // person behind before the first await.
        self.memory().fall_behind(user);
        match self.create(&log_path(user, number + 1), bytes).await {
            Created::Done => {}
            Created::Exists => {
                self.catch_up_locked(user).await?;
                return Err(Refusal::Conflict { full: false });
            }
            Created::Unknown => return Err(Refusal::Unavailable),
        }
        match self.apply(user, number, object).await {
            Ok(effects) => {
                // Before `after`, so the person's other requests don't wait for it. A request that
                // is dropped there leaves each passkey for the next read of the keys.
                {
                    let mut memory = self.memory();
                    memory.catch_up(user);
                    let undeleted = &mut memory.person(user).undeleted;
                    let sender = Some(who.session.to_owned());
                    undeleted.extend(
                        effects
                            .passkeys
                            .iter()
                            .map(|id| (id.clone(), sender.clone())),
                    );
                }
                self.after(user, &effects).await;
                Ok(())
            }
            Err(NotApplied::Moved) => {
                self.catch_up_locked(user).await?;
                Err(Refusal::Conflict { full: false })
            }
            Err(NotApplied::DoesNotApply) => {
                tracing::error!(user, number, "key store: a checked request did not apply");
                Err(Refusal::Unavailable)
            }
            Err(NotApplied::Database(error)) => {
                tracing::error!(%error, user, "key store: a transaction failed");
                Err(Refusal::Unavailable)
            }
        }
    }

    /// The account is in another database, so each step here can fail after the apply has
    /// committed. A catch-up does each of them again.
    async fn after(&self, user: &str, effects: &Effects) {
        if self.end_sessions(user, &effects.removed).await.is_err() {
            tracing::warn!(
                user,
                "key store: a removed device's session is not ended yet"
            );
        }
        for credential in &effects.passkeys {
            self.delete_passkey(user, credential).await;
        }
        for recipient in &effects.removed {
            let _ = self.delete(&own_path(user, recipient)).await;
        }
        for recipient in &effects.anchored {
            let _ = self.delete(&waiting_path(user, recipient)).await;
        }
    }

    /// The account keeps a person's last passkey, so this delete fails for as long as the account
    /// has no other one. A catch-up retries it. It ends the passkey's sessions, but never the one
    /// that sent the removal.
    pub(super) async fn delete_passkey(&self, user: &str, credential: &str) {
        let sender = {
            let mut memory = self.memory();
            let undeleted = &mut memory.person(user).undeleted;
            undeleted.entry(credential.to_owned()).or_default().clone()
        };
        let deleted = self
            .account
            .delete_passkey(user, credential, sender.as_deref())
            .await;
        let mut memory = self.memory();
        let undeleted = &mut memory.person(user).undeleted;
        match deleted {
            Ok(()) => {
                undeleted.remove(credential);
            }
            Err(error) => {
                tracing::warn!(%error, user, "key store: a removed passkey is still in the account");
            }
        }
    }

    /// Call with the person's lock.
    pub(super) async fn catch_up_locked(&self, user: &str) -> Result<(), Unavailable> {
        loop {
            let number = self.number(user).await?;
            let path = log_path(user, number + 1);
            let read = self.get(&path).await?;
            let ours = read.is_none();
            let object = if let Some(bytes) = read {
                serde_json::from_slice(&bytes).ok()
            } else {
                let marker = Object::Marker(());
                let bytes = serde_json::to_vec(&marker);
                let bytes = bytes.map_err(unavailable("a marker's JSON"))?;
                match self.create(&path, bytes).await {
                    // The marker now has this number, so a write that was sent before and arrives
                    // late finds the path taken.
                    Created::Done => Some(marker),
                    Created::Exists => continue,
                    Created::Unknown => return Err(Unavailable),
                }
            };
            let applied = match &object {
                Some(object) => self.apply(user, number, object).await,
                None => Err(NotApplied::DoesNotApply),
            };
            match applied {
                Ok(_) if ours => break,
                Ok(_) | Err(NotApplied::Moved) => {}
                Err(NotApplied::DoesNotApply) => {
                    tracing::error!(user, %path, "key store fault: a log object does not apply");
                    self.memory().person(user).faults.apply = true;
                    return Err(Unavailable);
                }
                Err(NotApplied::Database(error)) => {
                    return Err(unavailable("a transaction of a catch-up")(error));
                }
            }
        }
        {
            let mut memory = self.memory();
            memory.catch_up(user);
            memory.person(user).faults.apply = false;
        }
        if let Ok((anchor, log)) = self.inspect(user, true).await {
            self.found(user, anchor, log);
        } else {
            tracing::warn!(user, "key store: a catch-up could not look at the store");
        }
        Ok(())
    }

    fn found(&self, user: &str, anchor: bool, log: bool) {
        let mut memory = self.memory();
        let faults = &mut memory.person(user).faults;
        faults.anchor = anchor;
        faults.log = log;
    }

    async fn listing(&self, user: &str) -> Result<Listing, Unavailable> {
        let names = |listed: object_store::ListResult| -> HashSet<String> {
            let names = listed.objects.iter().filter_map(|o| o.location.filename());
            names.map(str::to_owned).collect()
        };
        let (own, waiting, log) = tokio::join!(
            self.under(format!("anchors/{user}")),
            self.under(format!("anchors/{user}/new")),
            self.under(format!("log/{user}")),
        );
        Ok(Listing {
            own: names(own?),
            waiting: names(waiting?),
            log: names(log?),
        })
    }

    /// Call with the person's lock. Returns whether the store lacks an anchor that the list
    /// requires, and whether it lacks a log object at a number up to the database's. It deletes
    /// each anchor, under either path, whose recipient a version removed. With `repair` it also
    /// redoes what `after` does.
    async fn inspect(&self, user: &str, repair: bool) -> Result<(bool, bool), Unavailable> {
        let versions: Vec<Vec<u8>> = sqlx::query_scalar(
            "SELECT bytes FROM key_versions WHERE user_id = ?1 ORDER BY version",
        )
        .bind(user)
        .fetch_all(&self.db.readers)
        .await
        .map_err(unavailable("a read of the list"))?;
        let versions: Vec<Listed> = versions
            .iter()
            .map(|bytes| stored_version(bytes))
            .collect::<Result<_, _>>()?;
        let anchored: Vec<String> =
            sqlx::query_scalar("SELECT recipient FROM key_anchors WHERE user_id = ?1")
                .bind(user)
                .fetch_all(&self.db.readers)
                .await
                .map_err(unavailable("a read of the anchors"))?;
        let number = self.number(user).await?;
        let gone = rules::gone(&versions);
        let newest = versions.last().map(|l| &l.version);
        let in_list = |id: &str| newest.is_some_and(|v| v.recipients.iter().any(|x| x.id == id));

        if repair {
            self.account_again(user, newest).await;
        }
        let listing = self.listing(user).await?;
        for recipient in gone.iter().filter(|id| listing.own.contains(*id)) {
            self.delete(&own_path(user, recipient)).await?;
        }
        for recipient in gone.iter().filter(|id| listing.waiting.contains(*id)) {
            self.delete(&waiting_path(user, recipient)).await?;
        }
        let lacks_anchor = |id: &&String| in_list(id) && !listing.own.contains(*id);
        let anchor_fault = anchored.iter().find(lacks_anchor);
        if let Some(recipient) = anchor_fault {
            tracing::error!(
                user,
                recipient,
                "key store fault: the store lacks an anchor"
            );
        }
        let log_fault = (1..=number).find(|n| !listing.log.contains(&n.to_string()));
        if let Some(number) = log_fault {
            tracing::error!(
                user,
                number,
                "key store fault: the store lacks a log object"
            );
        }
        if repair {
            let copied = listing.waiting.iter();
            for recipient in copied.filter(|id| in_list(id) && listing.own.contains(*id)) {
                self.delete(&waiting_path(user, recipient)).await?;
            }
        }
        Ok((anchor_fault.is_some(), log_fault.is_some()))
    }

    async fn account_again(&self, user: &str, newest: Option<&Version>) {
        let devices: Vec<&str> = newest
            .map(|v| super::devices_of(v).collect())
            .unwrap_or_default();
        let bound = super::bound(&self.db.readers, user).await;
        for (session, recipient) in bound.unwrap_or_default() {
            if !devices.contains(&recipient.as_str())
                && self.end_session(user, &session).await.is_err()
            {
                tracing::warn!(
                    user,
                    "key store: a removed device's session is not ended yet"
                );
            }
        }
        let removed = super::removed_passkeys(&self.db.readers, user).await;
        let removed = removed.unwrap_or_default();
        let listed = |id: &String| newest.is_some_and(|v| v.passkeys.iter().any(|p| &p.id == id));
        if removed.iter().all(listed) {
            return;
        }
        let gone = removed.into_iter().filter(|id| !listed(id));
        let Ok(account) = self.passkeys(user).await else {
            // The next read of the keys deletes them.
            let mut memory = self.memory();
            let undeleted = &mut memory.person(user).undeleted;
            for credential in gone {
                undeleted.entry(credential).or_default();
            }
            return;
        };
        for credential in gone {
            if account.iter().any(|p| p.id == credential) {
                self.delete_passkey(user, &credential).await;
            }
        }
    }

    /// It doesn't read any object, so it neither finds nor clears the fault of an object that
    /// doesn't apply. For a person without an account it deletes none of their anchors; the
    /// account's database can be the wrong one, and the store has the only copy of an anchor.
    pub async fn look(&self) {
        let people: Result<Vec<(String, bool)>, _> =
            sqlx::query_as("SELECT user_id, key_id IS NOT NULL FROM key_people")
                .fetch_all(&self.db.readers)
                .await;
        let mut people = match people {
            Ok(people) => people,
            Err(error) => {
                return tracing::error!(%error, "key store: the look couldn't read the people");
            }
        };
        // A person whose log doesn't apply can lack a row in key_people.
        let faulted: Vec<String> = {
            let memory = self.memory();
            let faulted = memory.people.iter().filter(|(_, p)| p.faults.any());
            faulted.map(|(user, _)| user.clone()).collect()
        };
        for user in faulted {
            if !people.iter().any(|(known, _)| known == &user) {
                people.push((user, false));
            }
        }
        for (user, has_list) in people {
            let Ok(has_account) = self.has_account(&user).await else {
                continue;
            };
            let _lock = self.lock(&user).await;
            if !has_account {
                if let Some(person) = self.memory().people.get_mut(&user) {
                    person.faults = Faults::default();
                }
                continue;
            }
            if !has_list {
                continue;
            }
            if let Ok((anchor, log)) = self.inspect(&user, false).await {
                self.found(&user, anchor, log);
            } else {
                tracing::warn!(user, "key store: the look did not finish");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_marker_has_a_route_and_a_null_body() {
        let text = serde_json::to_string(&Object::Marker(())).unwrap();
        assert_eq!(text, r#"{"route":"marker","body":null}"#);
        let read: Object = serde_json::from_str(&text).unwrap();
        assert!(matches!(read, Object::Marker(())));
        assert!(serde_json::from_str::<Object>(r#"{"body":null}"#).is_err());
        assert!(serde_json::from_str::<Object>(r#"{"route":"ask","body":null}"#).is_err());
    }
}
