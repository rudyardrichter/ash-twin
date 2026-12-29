//! Each request that the server takes has its object in the log before the database has it.

use serde::Serialize;

use super::encode::{
    Add, AddKind, Kind, Passkey, Record, Version, b64u, is_hex, label, parts, recipient_id, sha256,
    unb64u,
};
use super::log::Object;
use super::rules::{self, Added, AnchorRef, Approval, Listed, Placed, RecordIn, VersionIn};
use super::{
    AddBody, Anchor, AnchorBody, ApprovalBody, AssertionBody, Caller, FirstBody, Keys, ListBody,
    NONCES, Refusal, Seen, Signed, Stored, Unavailable, VersionParts, WAITING_LIMIT, own_path,
    refuse, stored_version, unavailable, verify, waiting_path,
};

/// A device compares it with what it has verified, to catch a rollback.
#[derive(Debug, Serialize)]
pub struct Head {
    pub version: i64,
    pub version_hash: String,
    pub n: i64,
    pub record_hash: String,
}

/// `approval` and `proof` are as the request had them.
#[derive(Debug, Serialize)]
pub struct VersionOut {
    pub version: i64,
    pub bytes: String,
    pub sig: String,
    pub approval: Option<serde_json::Value>,
    pub proof: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct RecordOut {
    pub n: i64,
    pub bytes: String,
    pub sig: String,
}

/// `output` is the output id of a passkey's anchor, and `None` for the code's.
#[derive(Debug, Serialize)]
pub struct AnchorOut {
    pub recipient: String,
    pub bytes: String,
    pub output: Option<String>,
}

/// A wrap of the key `key` for the recipient `to`, or a link from the newer key `key` to the
/// older key `to`. `by` is the recipient that sent it.
#[derive(Debug, Serialize)]
pub struct PlacedOut {
    pub key: String,
    pub to: String,
    pub by: String,
    pub bytes: String,
}

#[derive(Debug, Serialize)]
pub struct NewestOut {
    pub to: String,
    pub sha256: String,
}

/// `why` is `signout` or `unused`.
#[derive(Debug, Serialize)]
pub struct Removal {
    pub recipient: String,
    pub why: &'static str,
}

/// `seen` is when the server last saw the device, in seconds, and `None` for a device that it
/// hasn't seen. `sessions` has the public id of each session that is bound to the device.
#[derive(Debug, Serialize)]
pub struct DeviceOut {
    pub recipient: String,
    pub seen: Option<i64>,
    pub sessions: Vec<String>,
}

/// The answer of `GET /api/keys`. Every byte value is base64url with no padding, the `bytes` of a
/// version and of a record among them. A person with no list gets `head` as `None` and every list
/// empty but `nonces` and `passkeys`.
#[derive(Debug, Default, Serialize)]
pub struct Answer {
    /// The server's clock, in seconds.
    pub time: i64,
    /// `NONCES` nonces for the caller's session, each good for one request within `NONCE_SECONDS`.
    pub nonces: Vec<String>,
    pub head: Option<Head>,
    /// The versions after `after`.
    pub versions: Vec<VersionOut>,
    /// The records after `keys_after`.
    pub records: Vec<RecordOut>,
    /// The anchor of the code, and of each passkey's recipient of the newest version that has one.
    /// An anchor missing from the store is left out.
    pub anchors: Vec<AnchorOut>,
    /// The wraps of every key for the code, for each passkey's recipient and for the device
    /// that the caller's session is bound to. Those of a key's record are among them, with the
    /// record's signer as `by`.
    pub wraps: Vec<PlacedOut>,
    /// One for each wrap of the newest key that the server has, for any recipient.
    pub newest: Vec<NewestOut>,
    pub links: Vec<PlacedOut>,
    /// Every passkey of the account, with its public key as SPKI. The server gives neither the
    /// anchor nor the wraps of a recipient whose passkey isn't among them.
    pub passkeys: Vec<Passkey>,
    /// The signed-out and unused devices, whose removal another device should sign.
    pub removals: Vec<Removal>,
    /// Each device of the newest version.
    pub devices: Vec<DeviceOut>,
    /// The recipient id that the caller's session is bound to.
    pub device: Option<String>,
}

#[derive(sqlx::FromRow)]
struct VersionRow {
    version: i64,
    bytes: Vec<u8>,
    sig: Vec<u8>,
    approval: Option<String>,
    proof: Option<String>,
}

#[derive(sqlx::FromRow)]
struct RecordRow {
    n: i64,
    bytes: Vec<u8>,
    sig: Vec<u8>,
}

/// `key_id` and `recipient` are the two ids of a place: for a link, the newer and the older
/// key.
#[derive(sqlx::FromRow)]
struct PlacedRow {
    key_id: String,
    recipient: String,
    sender: String,
    bytes: Vec<u8>,
}

#[derive(sqlx::FromRow)]
struct DeviceRow {
    recipient: String,
    since: i64,
    seen: Option<i64>,
    signed_out: bool,
}

struct Rows {
    /// The number of the newest log object that the database applied.
    number: i64,
    newest: Listed,
    head: Head,
    key_id: Option<String>,
    versions: Vec<VersionRow>,
    records: Vec<RecordRow>,
    anchored: Vec<String>,
    devices: Vec<DeviceRow>,
    bound: Vec<(String, String)>,
    wraps: Vec<PlacedRow>,
    links: Vec<PlacedRow>,
}

enum Versions {
    Newest,
    All,
}

struct Loaded {
    /// The number of the newest log object that the database applied.
    number: i64,
    state: rules::Server,
}

struct StoredAnchor {
    reference: AnchorRef,
    own: bool,
    anchor: Anchor,
}

/// Each anchor in a request costs two reads of the store, and no version adds more recipients than
/// a list has.
fn too_many_anchors(anchors: &[AnchorRef]) -> Result<(), Refusal> {
    if anchors.len() > rules::MAX_RECIPIENTS {
        return Err(Refusal::Invalid);
    }
    Ok(())
}

fn signed_by(ecdsa: Option<&str>, label: &str, bytes: &[u8], sig: &str) -> bool {
    let key = ecdsa.and_then(unb64u);
    key.zip(unb64u(sig))
        .is_some_and(|(key, sig)| verify::signed(&key, label, bytes, &sig))
}

fn placed_out(row: PlacedRow) -> PlacedOut {
    PlacedOut {
        key: row.key_id,
        to: row.recipient,
        by: row.sender,
        bytes: b64u(&row.bytes),
    }
}

impl Rows {
    /// `opens` is the recipients whose wraps the caller gets, `unused` the devices that
    /// [`rules::unused`] returns, and `bound` each bound session with its device.
    fn fill(
        self,
        answer: &mut Answer,
        opens: &[String],
        unused: &[String],
        bound: &[(String, String)],
    ) {
        let json = |text: Option<String>| text.and_then(|t| serde_json::from_str(&t).ok());
        let of_newest = |row: &&PlacedRow| Some(&row.key_id) == self.key_id.as_ref();
        answer.head = Some(self.head);
        answer.newest = (self.wraps.iter().filter(of_newest))
            .map(|row| NewestOut {
                to: row.recipient.clone(),
                sha256: b64u(&sha256(&row.bytes)),
            })
            .collect();
        let for_caller = |row: &PlacedRow| opens.contains(&row.recipient);
        answer.wraps = (self.wraps.into_iter().filter(for_caller))
            .map(placed_out)
            .collect();
        answer.links = self.links.into_iter().map(placed_out).collect();
        answer.versions = (self.versions.into_iter())
            .map(|row| VersionOut {
                version: row.version,
                bytes: b64u(&row.bytes),
                sig: b64u(&row.sig),
                approval: json(row.approval),
                proof: json(row.proof),
            })
            .collect();
        answer.records = (self.records.into_iter())
            .map(|row| RecordOut {
                n: row.n,
                bytes: b64u(&row.bytes),
                sig: b64u(&row.sig),
            })
            .collect();
        let waits = |device: &DeviceRow| match device {
            DeviceRow {
                signed_out: true, ..
            } => Some("signout"),
            device if unused.contains(&device.recipient) => Some("unused"),
            _ => None,
        };
        answer.removals = (self.devices.iter())
            .filter_map(|device| {
                Some(Removal {
                    recipient: device.recipient.clone(),
                    why: waits(device)?,
                })
            })
            .collect();
        let sessions_of = |recipient: &str| -> Vec<String> {
            let of_device = bound.iter().filter(|(_, id)| id == recipient);
            of_device.map(|(session, _)| session.clone()).collect()
        };
        answer.devices = (self.devices.into_iter())
            .map(|device| DeviceOut {
                sessions: sessions_of(&device.recipient),
                recipient: device.recipient,
                seen: device.seen,
            })
            .collect();
    }
}

impl Keys {
    /// What a request is checked against, in one snapshot of the database. The log number is part
    /// of it, and the request's object goes at that number plus one.
    async fn load(&self, user: &str, versions: Versions) -> Result<Loaded, Unavailable> {
        let failed = || unavailable("a read of the keys");
        let mut tx = self.db.readers.begin().await.map_err(failed())?;
        let number = super::log_number(&mut *tx, user).await;
        let number = number.map_err(failed())?;
        let versions: Vec<Vec<u8>> = match versions {
            Versions::All => sqlx::query_scalar(
                "SELECT bytes FROM key_versions WHERE user_id = ?1 ORDER BY version",
            )
            .bind(user)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed())?,
            Versions::Newest => {
                let newest = super::newest_version(&mut *tx, user).await;
                newest.map_err(failed())?.into_iter().collect()
            }
        };
        let records: Vec<(Vec<u8>, Vec<u8>)> =
            sqlx::query_as("SELECT bytes, sha256 FROM key_records WHERE user_id = ?1 ORDER BY n")
                .bind(user)
                .fetch_all(&mut *tx)
                .await
                .map_err(failed())?;
        let records = records.iter().map(|(bytes, hash)| {
            let record = Record::parse(bytes).ok_or_else(|| {
                tracing::error!(user, "key store: a stored record does not parse");
                Unavailable
            })?;
            let hash = b64u(hash);
            Ok(rules::StoredRecord { record, hash })
        });
        let state = rules::Server {
            user: user.to_owned(),
            now: self.now(),
            versions: versions
                .iter()
                .map(|b| stored_version(b))
                .collect::<Result<_, _>>()?,
            records: records.collect::<Result<_, Unavailable>>()?,
            ..rules::Server::default()
        };
        Ok(Loaded { number, state })
    }

    fn asserted(&self, body: &AssertionBody, hash: &[u8; 32], passkey: &Passkey) -> bool {
        let decoded = (
            unb64u(&body.authenticator_data),
            unb64u(&body.client_data),
            unb64u(&body.signature),
            unb64u(&passkey.key),
        );
        let (Some(authenticator_data), Some(client_data), Some(signature), Some(spki)) = decoded
        else {
            return false;
        };
        let assertion = verify::Assertion {
            authenticator_data,
            client_data,
            signature,
        };
        verify::approved(&assertion, &self.site, hash, passkey.alg, &spki)
    }

    /// An id that is both a credential id and a recipient id approves as a passkey only with an
    /// assertion, and as a recipient only with a signature.
    fn approval(
        &self,
        before: Option<&Version>,
        next: &Version,
        hash: &[u8; 32],
        body: &ApprovalBody,
        account: &[Passkey],
    ) -> Approval {
        match body {
            ApprovalBody::Assertion(by) => {
                let id = &by.assertion.id;
                let listed = before.unwrap_or(next).passkeys.iter().any(|p| &p.id == id);
                let key = account.iter().find(|p| &p.id == id);
                let verified = listed && key.is_some_and(|k| self.asserted(&by.assertion, hash, k));
                Approval {
                    by: id.clone(),
                    verified,
                }
            }
            ApprovalBody::Signature(by) => {
                let recipients = before.iter().flat_map(|b| &b.recipients);
                let key = recipients
                    .filter(|x| x.kind != Kind::Device)
                    .find(|x| x.id == by.by)
                    .map(|x| x.ecdsa.as_str());
                Approval {
                    by: by.by.clone(),
                    verified: signed_by(key, label::APPROVE, hash, &by.sig),
                }
            }
        }
    }

    fn version_in(
        &self,
        who: Caller<'_>,
        before: Option<&Listed>,
        parts: VersionParts<'_>,
        account: &[Passkey],
    ) -> VersionIn {
        let bytes = parts.version.as_bytes();
        let Some(listed) = Listed::of(bytes) else {
            return VersionIn {
                listed: None,
                signed: false,
                approval: None,
                proof: None,
                nonce: None,
            };
        };
        let hash = sha256(bytes);
        let next = &listed.version;
        let old = before.map(|b| &b.version);
        let signers = &old.unwrap_or(next).recipients;
        let signer = signers.iter().find(|x| x.id == next.by);
        let signer = signer.map(|x| x.ecdsa.as_str());
        let approves = |a| self.approval(old, next, &hash, a, account);
        VersionIn {
            signed: signed_by(signer, label::LIST, bytes, parts.sig),
            approval: parts.approval.map(approves),
            proof: parts.proof.map(|p| {
                let key = next.passkeys.iter().find(|k| k.id == p.id);
                Approval {
                    by: p.id.clone(),
                    verified: key.is_some_and(|k| self.asserted(p, &hash, k)),
                }
            }),
            nonce: self.nonce(&next.nonce, who.session),
            listed: Some(listed),
        }
    }

    fn record_in(&self, who: Caller<'_>, list: Option<&Listed>, signed: &Signed) -> RecordIn {
        let bytes = signed.bytes.as_bytes();
        let record = Record::parse(bytes);
        let mut recipients = list.iter().flat_map(|l| &l.version.recipients);
        let by = record.as_ref().map(|r| r.by.as_str());
        let signer = recipients.find(|x| Some(x.id.as_str()) == by);
        let signer = signer.map(|x| x.ecdsa.as_str());
        RecordIn {
            hash: b64u(&sha256(bytes)),
            signed: signed_by(signer, label::RECORD, bytes, &signed.sig),
            nonce: record
                .as_ref()
                .and_then(|r| self.nonce(&r.nonce, who.session)),
            record,
        }
    }

    async fn stored_anchors(
        &self,
        user: &str,
        named: &[AnchorRef],
    ) -> Result<Vec<StoredAnchor>, Unavailable> {
        let places = named.iter().flat_map(|a| {
            let own = (a, true, own_path(user, &a.recipient));
            [own, (a, false, waiting_path(user, &a.recipient))]
        });
        let places: Vec<_> = places.collect();
        let paths = places.iter().map(|(_, _, path)| path.clone()).collect();
        let found = self.get_each(paths).await?;
        let stored = places.into_iter().zip(found);
        Ok(stored
            .filter_map(|((named, own, path), bytes)| {
                let anchor = Self::anchor_of(&path, bytes)?;
                let reference = AnchorRef {
                    recipient: named.recipient.clone(),
                    sha256: b64u(&sha256(&unb64u(&anchor.bytes)?)),
                    output: anchor.output.clone(),
                };
                Some(StoredAnchor {
                    reference,
                    own,
                    anchor,
                })
            })
            .collect())
    }

    /// Before the log has a version, each anchor of the version is under its recipient's path.
    /// So a delete under `new/` can't remove the anchor of a recipient of the list.
    async fn copy_anchors(
        &self,
        user: &str,
        named: &[AnchorRef],
        stored: &[StoredAnchor],
    ) -> Result<(), Refusal> {
        for a in named {
            // The anchor under the recipient's path is first of the two.
            let Some(found) = stored.iter().find(|s| s.reference == *a) else {
                return Err(Refusal::Conflict { full: false });
            };
            if !found.own {
                let path = own_path(user, &a.recipient);
                self.store_anchor(&path, &found.anchor).await?;
            }
        }
        Ok(())
    }

    async fn version(
        &self,
        who: Caller<'_>,
        parts: VersionParts<'_>,
        object: &Object,
    ) -> Result<(), Refusal> {
        too_many_anchors(parts.anchors)?;
        let _lock = self.caught_up(who.user).await?;
        // `rules::list` requires every version.
        let versions = if parts.first {
            Versions::Newest
        } else {
            Versions::All
        };
        let Loaded { number, mut state } = self.load(who.user, versions).await?;
        state.passkeys = self.passkeys(who.user).await?;
        let before = state.versions.last().filter(|_| !parts.first);
        let version = self.version_in(who, before, parts, &state.passkeys);
        let listed = version.listed.as_ref();
        let record = parts.record.map(|r| self.record_in(who, listed, r));
        let anchors = rules::anchor_refs(parts.anchors);
        let named = anchors.as_deref().unwrap_or_default();
        let stored = self.stored_anchors(who.user, named).await?;
        state.anchors = stored.iter().map(|s| s.reference.clone()).collect();
        let nonce = listed.map(|l| l.version.nonce.clone());
        let status = if parts.first {
            let Some(record) = record else {
                return Err(Refusal::Invalid);
            };
            let request = rules::FirstRequest {
                version,
                anchors,
                record,
            };
            rules::first(&state, &request)
        } else {
            let request = rules::ListRequest {
                version,
                anchors,
                wraps: rules::wrap_refs(parts.wraps),
                record,
            };
            rules::list(&state, &request)
        };
        refuse(status)?;
        self.copy_anchors(who.user, parts.anchors, &stored).await?;
        self.write(who, number, object).await?;
        if let Some(nonce) = nonce {
            self.take(&nonce, who.session);
        }
        Ok(())
    }

    pub async fn first(&self, who: Caller<'_>, body: FirstBody) -> Result<(), Refusal> {
        let object = Object::First(body.clone());
        self.version(who, (&body).into(), &object).await
    }

    pub async fn list(&self, who: Caller<'_>, body: ListBody) -> Result<(), Refusal> {
        let object = Object::List(body.clone());
        self.version(who, (&body).into(), &object).await
    }

    pub async fn user(&self, who: Caller<'_>, body: Signed) -> Result<(), Refusal> {
        let _lock = self.caught_up(who.user).await?;
        let Loaded { number, state } = self.load(who.user, Versions::Newest).await?;
        let record = self.record_in(who, state.versions.last(), &body);
        let nonce = record.record.as_ref().map(|r| r.nonce.clone());
        refuse(rules::user(&state, &record))?;
        self.write(who, number, &Object::User(body)).await?;
        if let Some(nonce) = nonce {
            self.take(&nonce, who.session);
        }
        Ok(())
    }

    async fn placed(&self, user: &str, add: &Add) -> Result<Vec<Placed>, Unavailable> {
        let select = match add.kind {
            AddKind::Wrap => {
                "SELECT sender, bytes FROM key_wraps \
                 WHERE user_id = ?1 AND key_id = ?2 AND recipient = ?3 AND in_record = 0"
            }
            AddKind::Link => {
                "SELECT sender, bytes FROM key_links \
                 WHERE user_id = ?1 AND newer = ?2 AND older = ?3 AND in_record = 0"
            }
        };
        let rows: Vec<(String, Vec<u8>)> = sqlx::query_as(select)
            .bind(user)
            .bind(&add.key)
            .bind(&add.to)
            .fetch_all(&self.db.readers)
            .await
            .map_err(unavailable("a read of a place"))?;
        let placed = |(by, bytes): (String, Vec<u8>)| Placed {
            key: add.key.clone(),
            to: add.to.clone(),
            by,
            bytes: b64u(&bytes),
        };
        Ok(rows.into_iter().map(placed).collect())
    }

    pub async fn add(
        &self,
        who: Caller<'_>,
        kind: AddKind,
        path: (String, String),
        body: AddBody,
    ) -> Result<(), Refusal> {
        let _lock = self.caught_up(who.user).await?;
        let Loaded { number, mut state } = self.load(who.user, Versions::Newest).await?;
        let bytes = body.signed.as_bytes();
        let add = Add::parse(bytes);
        match &add {
            Some(add) if add.kind == AddKind::Wrap => {
                state.wraps = self.placed(who.user, add).await?;
            }
            Some(add) => state.links = self.placed(who.user, add).await?,
            None => {}
        }
        let devices = state.versions.last().map(|l| &l.version.recipients);
        let by = add.as_ref().map(|a| a.by.as_str());
        let signer = devices.and_then(|d| d.iter().find(|x| Some(x.id.as_str()) == by));
        let signer = signer.map(|x| x.ecdsa.as_str());
        let nonce = add.as_ref().map(|a| a.nonce.clone());
        let request = rules::AddRequest {
            signed: signed_by(signer, label::ADD, bytes, &body.sig),
            nonce: nonce.as_deref().and_then(|n| self.nonce(n, who.session)),
            add,
            path,
        };
        match rules::adds(&state, &request, kind) {
            Added::Has => return Ok(()),
            Added::Full => return Err(Refusal::Conflict { full: true }),
            Added::Status(status) => refuse(status)?,
        }
        let object = match kind {
            AddKind::Wrap => Object::Wrap(body),
            AddKind::Link => Object::Link(body),
        };
        self.write(who, number, &object).await?;
        if let Some(nonce) = nonce {
            self.take(&nonce, who.session);
        }
        Ok(())
    }

    async fn make_room(&self, user: &str) -> Result<(), Unavailable> {
        let mut waiting = self.under(format!("anchors/{user}/new")).await?.objects;
        waiting.sort_by_key(|object| object.last_modified);
        let excess = (waiting.len() + 1).saturating_sub(WAITING_LIMIT);
        for object in waiting.iter().take(excess) {
            self.delete(&object.location).await?;
        }
        Ok(())
    }

    /// The nonce is only checked when the request writes.
    pub async fn anchor(
        &self,
        who: Caller<'_>,
        recipient: &str,
        body: &AnchorBody,
    ) -> Result<(), Refusal> {
        let decoded = (
            unb64u(&body.bytes),
            unb64u(&body.x25519),
            unb64u(&body.ecdsa),
        );
        let (Some(bytes), Some(x25519), Some(ecdsa)) = decoded else {
            return Err(Refusal::Invalid);
        };
        let output = body.output.as_deref();
        let fits = x25519.len() == 32
            && ecdsa.len() == 65
            && !bytes.is_empty()
            && output.is_none_or(|o| is_hex(o, 8))
            && recipient_id(&x25519, &ecdsa) == recipient;
        if !fits {
            return Err(Refusal::Invalid);
        }
        let hash = sha256(&bytes);
        let message = parts(&[
            body.nonce.as_bytes(),
            output.unwrap_or_default().as_bytes(),
            &hash,
        ]);
        if !signed_by(Some(&body.ecdsa), label::ANCHOR, &message, &body.sig) {
            return Err(Refusal::Forbidden);
        }

        let _lock = self.caught_up(who.user).await?;
        let number = self.number(who.user).await?;
        let newest = self.newest(who.user).await?;
        let mut recipients = newest.iter().flat_map(|l| &l.version.recipients);
        let listed = recipients.find(|x| x.id == recipient);
        let wrong_kind = listed.is_some_and(|x| {
            x.kind == Kind::Device || (x.kind == Kind::Passkey) != output.is_some()
        });
        if wrong_kind {
            return Err(Refusal::Invalid);
        }
        let logged: Option<Vec<u8>> = sqlx::query_scalar(
            "SELECT sha256 FROM key_anchors WHERE user_id = ?1 AND recipient = ?2",
        )
        .bind(who.user)
        .bind(recipient)
        .fetch_optional(&self.db.readers)
        .await
        .map_err(unavailable("a read of an anchor"))?;
        if logged.as_ref().is_some_and(|h| h.as_slice() != hash) {
            return Err(Refusal::Conflict { full: false });
        }
        let anchor = Anchor {
            output: body.output.clone(),
            bytes: body.bytes.clone(),
        };
        let path = match listed {
            Some(_) => own_path(who.user, recipient),
            None => waiting_path(who.user, recipient),
        };
        // The log gets the hash of an anchor of the list also when the store had the bytes.
        let logs = listed.is_some() && logged.is_none();
        let there = self.anchor_at(&path).await?;
        match &there {
            Some(there) if *there != anchor => return Err(Refusal::Conflict { full: false }),
            Some(_) if !logs => return Ok(()),
            _ => {}
        }
        if !rules::fresh(self.now(), self.nonce(&body.nonce, who.session)) {
            return Err(Refusal::Invalid);
        }
        if there.is_none() {
            if listed.is_none() {
                self.make_room(who.user).await?;
            }
            self.store_anchor(&path, &anchor).await?;
        }
        if logs {
            let reference = AnchorRef {
                recipient: recipient.to_owned(),
                sha256: b64u(&hash),
                output: body.output.clone(),
            };
            let object = Object::Anchor(reference);
            self.write(who, number, &object).await?;
        }
        self.take(&body.nonce, who.session);
        Ok(())
    }

    async fn anchors(
        &self,
        user: &str,
        recipients: Vec<String>,
    ) -> Result<Vec<AnchorOut>, Unavailable> {
        let paths: Vec<_> = recipients.iter().map(|id| own_path(user, id)).collect();
        let found = self.get_each(paths.clone()).await?;
        let anchors = recipients.into_iter().zip(paths).zip(found);
        Ok(anchors
            .filter_map(|((recipient, path), bytes)| {
                let anchor = Self::anchor_of(&path, bytes)?;
                Some(AnchorOut {
                    recipient,
                    bytes: anchor.bytes,
                    output: anchor.output,
                })
            })
            .collect())
    }

    async fn rows(
        &self,
        user: &str,
        after: i64,
        keys_after: i64,
    ) -> Result<Option<Rows>, Unavailable> {
        let failed = || unavailable("a read of the keys");
        let mut tx = self.db.readers.begin().await.map_err(failed())?;
        let newest: Option<(i64, Vec<u8>, Vec<u8>)> = sqlx::query_as(
            "SELECT version, bytes, sha256 FROM key_versions \
             WHERE user_id = ?1 ORDER BY version DESC LIMIT 1",
        )
        .bind(user)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed())?;
        let Some((version, bytes, version_hash)) = newest else {
            return Ok(None);
        };
        let (n, record_hash): (i64, Vec<u8>) = sqlx::query_as(
            "SELECT n, sha256 FROM key_records WHERE user_id = ?1 ORDER BY n DESC LIMIT 1",
        )
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed())?;
        let (number, key_id): (i64, Option<String>) =
            sqlx::query_as("SELECT log, key_id FROM key_people WHERE user_id = ?1")
                .bind(user)
                .fetch_one(&mut *tx)
                .await
                .map_err(failed())?;
        let versions = sqlx::query_as(
            "SELECT version, bytes, sig, approval, proof FROM key_versions \
             WHERE user_id = ?1 AND version > ?2 ORDER BY version",
        )
        .bind(user)
        .bind(after)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed())?;
        let records = sqlx::query_as(
            "SELECT n, bytes, sig FROM key_records WHERE user_id = ?1 AND n > ?2 ORDER BY n",
        )
        .bind(user)
        .bind(keys_after)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed())?;
        let anchored = sqlx::query_scalar("SELECT recipient FROM key_anchors WHERE user_id = ?1")
            .bind(user)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed())?;
        let devices = sqlx::query_as(
            "SELECT recipient, since, seen, signed_out FROM key_devices WHERE user_id = ?1",
        )
        .bind(user)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed())?;
        let bound = super::bound(&mut *tx, user).await.map_err(failed())?;
        let wraps = sqlx::query_as(
            "SELECT key_id, recipient, sender, bytes FROM key_wraps WHERE user_id = ?1",
        )
        .bind(user)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed())?;
        let links = sqlx::query_as(
            "SELECT newer AS key_id, older AS recipient, sender, bytes FROM key_links \
             WHERE user_id = ?1",
        )
        .bind(user)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed())?;
        Ok(Some(Rows {
            number,
            newest: stored_version(&bytes)?,
            head: Head {
                version,
                version_hash: b64u(&version_hash),
                n,
                record_hash: b64u(&record_hash),
            },
            key_id,
            versions,
            records,
            anchored,
            devices,
            bound,
            wraps,
            links,
        }))
    }

    /// It ends the sessions of each unused device, and drops the binding of each session that the
    /// account ended.
    pub async fn read(
        &self,
        who: Caller<'_>,
        after: i64,
        keys_after: i64,
    ) -> Result<Answer, Refusal> {
        self.catch_up(who.user).await?;
        let now = self.now();
        let mut answer = Answer {
            time: now,
            nonces: (0..NONCES)
                .map(|_| verify::mint(&self.secret, now, who.session))
                .collect(),
            passkeys: self.passkeys(who.user).await?,
            ..Answer::default()
        };
        let changes = self.changes(who.user);
        let Some(mut rows) = self.rows(who.user, after, keys_after).await? else {
            return Ok(answer);
        };
        // This read updates memory with what another process wrote.
        let moved = {
            let seen = |device: &DeviceRow| Seen {
                since: device.since,
                seen: device.seen,
            };
            let devices = rows.devices.iter();
            let stored = Stored {
                changes,
                sessions: rows.bound.clone(),
                devices: devices.map(|d| (d.recipient.clone(), seen(d))).collect(),
            };
            let mut memory = self.memory();
            let person = memory.person(who.user);
            person.take(stored);
            for device in &mut rows.devices {
                device.seen = person.seen(&device.recipient, device.seen);
            }
            person.log < rows.number
        };
        let seen = |device: &DeviceRow| Some((device.recipient.clone(), device.seen?));
        let since = |device: &DeviceRow| (device.recipient.clone(), device.since);
        let state = rules::Server {
            now,
            versions: vec![rows.newest.clone()],
            seen: rows.devices.iter().filter_map(seen).collect(),
            since: rows.devices.iter().map(since).collect(),
            ..rules::Server::default()
        };
        let unused = rules::unused(&state);
        self.end_sessions(who.user, &unused).await?;
        let mut bound = std::mem::take(&mut rows.bound);
        bound.retain(|(_, recipient)| !unused.contains(recipient));
        let bound = self.live(who.user, bound).await?;

        // Memory's `log` is behind the database's after a restart or another process's apply, and a
        // version since then can have removed a passkey.
        if moved {
            let removed = super::removed_passkeys(&self.db.readers, who.user).await;
            let removed = removed.map_err(unavailable("a read of the removed passkeys"))?;
            let has = |id: &String| answer.passkeys.iter().any(|p| &p.id == id);
            let mut memory = self.memory();
            let person = memory.person(who.user);
            for credential in removed.into_iter().filter(has) {
                person.undeleted.entry(credential).or_default();
            }
            person.log = person.log.max(rows.number);
        }
        // The account keeps its last passkey, also one that a version removed.
        let undeleted: Vec<String> = {
            let memory = self.memory();
            let person = memory.people.get(who.user);
            person.map(|p| p.undeleted.keys().cloned().collect())
        }
        .unwrap_or_default();
        if !undeleted.is_empty() && answer.passkeys.len() > 1 {
            let _lock = self.caught_up(who.user).await?;
            let newest = self.newest(who.user).await?;
            let listed = |id: &String| {
                let mut passkeys = newest.iter().flat_map(|l| &l.version.passkeys);
                passkeys.any(|p| &p.id == id)
            };
            for credential in undeleted.iter().filter(|id| !listed(id)) {
                self.delete_passkey(who.user, credential).await;
            }
            answer.passkeys = self.passkeys(who.user).await?;
        }

        let newest = &rows.newest.version;
        let is_device = |id: &str| super::devices_of(newest).any(|d| d == id);
        let own = bound.iter().find(|(session, _)| session == who.session);
        answer.device = own.map(|(_, id)| id.clone()).filter(|id| is_device(id));

        let has_passkey =
            |id: Option<&str>| id.is_some_and(|id| answer.passkeys.iter().any(|p| p.id == id));
        let opens: Vec<String> = (newest.recipients.iter())
            .filter(|x| match x.kind {
                Kind::Code => true,
                Kind::Passkey => has_passkey(x.passkey.as_deref()),
                Kind::Device => Some(&x.id) == answer.device.as_ref(),
            })
            .map(|x| x.id.clone())
            .collect();
        let anchored = rows.anchored.iter();
        let wanted = anchored.filter(|id| opens.contains(id)).cloned();
        answer.anchors = self.anchors(who.user, wanted.collect()).await?;
        rows.fill(&mut answer, &opens, &unused, &bound);
        Ok(answer)
    }
}
