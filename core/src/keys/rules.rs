//! Nothing here reads the database, the store or a clock, and nothing here verifies. These are
//! the rules of `web/src/lib/keys/rules.ts`, and `docs/keys.vectors.json` has the answer of both
//! for each request.

use std::collections::HashMap;

use super::encode::{
    Add, AddKind, Kind, Passkey, Recipient, Record, Version, WRAP_BYTES, Why, b64u, is_bytes,
    is_hex, low_order, recipient_id, sha256, twice, unb64u,
};

pub const MAX_RECIPIENTS: usize = 64;
pub const MAX_PASSKEYS: usize = 32;
pub const MAX_LABEL_BYTES: usize = 64;
/// Also how far a record's time may be from its nonce's.
pub const NONCE_SECONDS: i64 = 300;
pub const UNUSED_SECONDS: i64 = 90 * 24 * 60 * 60;
pub const PLACE_LIMIT: usize = 4;

/// `ids` and `low_order` are empty for a stored version, so a rule must not read them from one.
#[derive(Debug, Clone)]
pub struct Listed {
    pub version: Version,
    pub hash: String,
    pub ids: Vec<String>,
    pub low_order: Vec<bool>,
}

impl Listed {
    #[must_use]
    pub fn of(bytes: &[u8]) -> Option<Self> {
        let version = Version::parse(bytes)?;
        let keys: Vec<(Vec<u8>, Vec<u8>)> = version
            .recipients
            .iter()
            .map(|r| Some((unb64u(&r.x25519)?, unb64u(&r.ecdsa)?)))
            .collect::<Option<_>>()?;
        Some(Self {
            hash: b64u(&sha256(bytes)),
            ids: keys.iter().map(|(x, e)| recipient_id(x, e)).collect(),
            low_order: keys.iter().map(|(x, _)| low_order(x)).collect(),
            version,
        })
    }

    #[must_use]
    pub fn stored(bytes: &[u8]) -> Option<Self> {
        Some(Self {
            version: Version::parse(bytes)?,
            hash: b64u(&sha256(bytes)),
            ids: Vec::new(),
            low_order: Vec::new(),
        })
    }
}

/// `by` is a credential id for an assertion, and a recipient id for an anchor's key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Approval {
    pub by: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Invalid {
    User,
    Number,
    Prev,
    Signer,
    Signature,
    Id,
    Twice,
    LowOrder,
    Back,
    Code,
    Changed,
    Device,
    Label,
    Recipients,
    Passkeys,
    NoPasskey,
    Approval,
    Unapproved,
}

pub struct Candidate<'a> {
    pub user: &'a str,
    pub before: Option<&'a Listed>,
    pub gone: &'a [String],
    pub next: &'a Listed,
    pub signed: bool,
    pub approval: Option<&'a Approval>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Taken,
    Forbidden,
    Conflict,
    Refused,
}

#[derive(Debug, Clone)]
pub struct StoredRecord {
    pub record: Record,
    pub hash: String,
}

/// A wrap or a link that the server has outside a record: one that a device added, or a wrap
/// that came with a version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    pub key: String,
    pub to: String,
    pub by: String,
    pub bytes: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct AnchorRef {
    pub recipient: String,
    pub sha256: String,
    pub output: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct WrapRef {
    pub key: String,
    pub to: String,
    pub bytes: String,
}

/// A route only gives a rule the part that the rule reads: `versions` can be the newest alone
/// where no rule needs the ids that are gone, and `wraps` and `links` can be those of one place.
#[derive(Debug, Clone, Default)]
pub struct Server {
    pub user: String,
    pub now: i64,
    pub versions: Vec<Listed>,
    pub records: Vec<StoredRecord>,
    pub wraps: Vec<Placed>,
    pub links: Vec<Placed>,
    pub anchors: Vec<AnchorRef>,
    /// The passkeys of the account.
    pub passkeys: Vec<Passkey>,
    /// A device that the server hasn't seen has no entry.
    pub seen: HashMap<String, i64>,
    /// When the version that added each device was applied.
    pub since: HashMap<String, i64>,
}

/// `nonce` is the nonce's time, or `None` for a nonce that the server didn't mint for the caller's
/// session or that this process has taken.
#[derive(Debug, Clone)]
pub struct VersionIn {
    pub listed: Option<Listed>,
    pub signed: bool,
    pub approval: Option<Approval>,
    pub proof: Option<Approval>,
    pub nonce: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct RecordIn {
    pub record: Option<Record>,
    pub hash: String,
    pub signed: bool,
    pub nonce: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct FirstRequest {
    pub version: VersionIn,
    pub anchors: Option<Vec<AnchorRef>>,
    pub record: RecordIn,
}

#[derive(Debug, Clone)]
pub struct ListRequest {
    pub version: VersionIn,
    pub anchors: Option<Vec<AnchorRef>>,
    pub wraps: Option<Vec<WrapRef>>,
    pub record: Option<RecordIn>,
}

#[derive(Debug, Clone)]
pub struct AddRequest {
    pub add: Option<Add>,
    pub signed: bool,
    pub nonce: Option<i64>,
    pub path: (String, String),
}

#[must_use]
pub fn anchor_refs(anchors: &[AnchorRef]) -> Option<Vec<AnchorRef>> {
    let fits = |a: &AnchorRef| {
        is_hex(&a.recipient, 16)
            && is_bytes(&a.sha256, 32)
            && a.output.as_deref().is_none_or(|o| is_hex(o, 8))
    };
    anchors.iter().all(fits).then(|| anchors.to_vec())
}

#[must_use]
pub fn wrap_refs(wraps: &[WrapRef]) -> Option<Vec<WrapRef>> {
    let fits =
        |w: &WrapRef| is_hex(&w.key, 8) && is_hex(&w.to, 16) && is_bytes(&w.bytes, WRAP_BYTES);
    wraps.iter().all(fits).then(|| wraps.to_vec())
}

fn has(recipients: &[Recipient], id: &str) -> bool {
    recipients.iter().any(|x| x.id == id)
}

fn lists(passkeys: &[Passkey], id: &str) -> bool {
    passkeys.iter().any(|p| p.id == id)
}

#[must_use]
pub fn removes(before: &Version, next: &Version) -> bool {
    before
        .recipients
        .iter()
        .any(|x| !has(&next.recipients, &x.id))
        || before
            .passkeys
            .iter()
            .any(|p| !lists(&next.passkeys, &p.id))
}

#[must_use]
pub fn added<'a>(before: Option<&Version>, next: &'a Version) -> Vec<&'a Recipient> {
    next.recipients
        .iter()
        .filter(|x| !before.is_some_and(|b| has(&b.recipients, &x.id)))
        .collect()
}

#[must_use]
pub fn gone(versions: &[Listed]) -> Vec<String> {
    versions
        .windows(2)
        .flat_map(|pair| {
            let [earlier, later] = pair else {
                return Vec::new();
            };
            earlier
                .version
                .recipients
                .iter()
                .filter(|x| !has(&later.version.recipients, &x.id))
                .map(|x| x.id.clone())
                .collect()
        })
        .collect()
}

#[must_use]
pub fn needs_approval(before: Option<&Version>, next: &Version) -> bool {
    let Some(before) = before else {
        return true;
    };
    !added(Some(before), next).is_empty()
        || next
            .passkeys
            .iter()
            .any(|p| !lists(&before.passkeys, &p.id))
        || before
            .passkeys
            .iter()
            .any(|p| !lists(&next.passkeys, &p.id))
        || before
            .recipients
            .iter()
            .any(|x| x.kind != Kind::Device && !has(&next.recipients, &x.id))
}

#[must_use]
pub fn approves(before: Option<&Version>, next: &Version, by: &str) -> bool {
    let Some(before) = before else {
        return lists(&next.passkeys, by);
    };
    let listed =
        |credential: Option<&str>| credential.is_some_and(|id| lists(&before.passkeys, id));
    listed(Some(by))
        || before.recipients.iter().any(|x| {
            x.id == by
                && (x.kind == Kind::Code
                    || (x.kind == Kind::Passkey && listed(x.passkey.as_deref())))
        })
}

/// `Number` should stay first in the list, so that [`valid`] returns it for a version that isn't
/// the next.
#[must_use]
pub fn broken(c: &Candidate) -> Vec<Invalid> {
    let v = &c.next.version;
    let old = c.before.map(|b| &b.version);
    let signs = |x: &&Recipient| old.is_some() || x.kind == Kind::Device;
    let signers = old.map_or(&v.recipients, |o| &o.recipients);
    let repeated = twice(v.recipients.iter().map(|x| x.id.as_str()))
        || twice(v.recipients.iter().map(|x| x.x25519.as_str()))
        || twice(v.recipients.iter().map(|x| x.ecdsa.as_str()))
        || twice(v.passkeys.iter().map(|p| p.id.as_str()));
    let kept_as_it_was = old.is_none_or(|old| {
        let same = |x: &Recipient| {
            old.recipients
                .iter()
                .find(|y| y.id == x.id)
                .is_none_or(|was| was == x)
        };
        let same_passkey = |p: &Passkey| {
            old.passkeys
                .iter()
                .find(|q| q.id == p.id)
                .is_none_or(|was| was == p)
        };
        v.recipients.iter().all(same) && v.passkeys.iter().all(same_passkey)
    });
    let long_label = |x: &Recipient| x.label.as_ref().is_some_and(|l| l.len() > MAX_LABEL_BYTES);
    let approved = c
        .approval
        .is_some_and(|a| a.verified && approves(old, v, &a.by));
    let codes = v.recipients.iter().filter(|x| x.kind == Kind::Code).count();
    let each = [
        (
            Invalid::Number,
            v.version != old.map_or(1, |o| o.version + 1),
        ),
        (Invalid::User, v.user != c.user),
        (
            Invalid::Prev,
            v.prev.as_deref() != c.before.map(|b| b.hash.as_str()),
        ),
        (
            Invalid::Signer,
            !signers.iter().filter(signs).any(|x| x.id == v.by),
        ),
        (Invalid::Signature, !c.signed),
        (
            Invalid::Id,
            v.recipients.len() != c.next.ids.len()
                || v.recipients
                    .iter()
                    .zip(&c.next.ids)
                    .any(|(x, id)| &x.id != id),
        ),
        (Invalid::Twice, repeated),
        (Invalid::LowOrder, c.next.low_order.contains(&true)),
        (
            Invalid::Back,
            v.recipients.iter().any(|x| c.gone.contains(&x.id)),
        ),
        (Invalid::Code, codes != 1),
        (Invalid::Changed, !kept_as_it_was),
        (
            Invalid::Device,
            !v.recipients.iter().any(|x| x.kind == Kind::Device),
        ),
        (Invalid::Label, v.recipients.iter().any(long_label)),
        (Invalid::Recipients, v.recipients.len() > MAX_RECIPIENTS),
        (Invalid::Passkeys, v.passkeys.len() > MAX_PASSKEYS),
        (Invalid::NoPasskey, v.passkeys.is_empty()),
        (Invalid::Approval, c.approval.is_some() && !approved),
        (
            Invalid::Unapproved,
            c.approval.is_none() && needs_approval(old, v),
        ),
    ];
    each.into_iter()
        .filter_map(|(rule, is_broken)| is_broken.then_some(rule))
        .collect()
}

#[must_use]
pub fn valid(c: &Candidate) -> Option<Invalid> {
    broken(c).into_iter().next()
}

/// When a request breaks more than one rule, it gets the status of the first `Rank` here that it
/// hits, so a device with an old state gets a 409 and reads again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    NotNext,
    Forbidden,
    Conflict,
    Refused,
    Nothing,
}

struct Found(Rank);

impl Found {
    const fn new() -> Self {
        Self(Rank::Nothing)
    }

    fn hit(&mut self, rank: Rank, broken: bool) {
        if broken && rank < self.0 {
            self.0 = rank;
        }
    }

    const fn status(&self) -> Status {
        match self.0 {
            Rank::NotNext | Rank::Conflict => Status::Conflict,
            Rank::Forbidden => Status::Forbidden,
            Rank::Refused => Status::Refused,
            Rank::Nothing => Status::Taken,
        }
    }
}

#[must_use]
pub fn fresh(now: i64, nonce: Option<i64>) -> bool {
    nonce.is_some_and(|at| at <= now && now - at <= NONCE_SECONDS)
}

fn record_rules(f: &mut Found, s: &Server, input: &RecordIn, list: Option<&Listed>, alone: bool) {
    let Some(x) = &input.record else {
        return f.hit(Rank::Refused, true);
    };
    let newest = s.records.last();
    let recipients = list.map_or(&[][..], |l| &l.version.recipients);
    let signer = recipients.iter().find(|q| q.id == x.by);
    let count = i64::try_from(s.records.len()).unwrap_or(i64::MAX);
    f.hit(Rank::NotNext, x.n != count.saturating_add(1));
    f.hit(
        Rank::Forbidden,
        !input.signed || signer.is_none_or(|q| q.kind != Kind::Device),
    );
    f.hit(
        if alone { Rank::Conflict } else { Rank::Refused },
        list.map(|l| l.version.version) != Some(x.list),
    );
    f.hit(Rank::Refused, x.user != s.user);
    f.hit(
        Rank::Refused,
        list.map(|l| l.hash.as_str()) != Some(x.list_hash.as_str()),
    );
    f.hit(
        Rank::Refused,
        x.prev.as_deref() != newest.map(|o| o.hash.as_str()),
    );
    f.hit(Rank::Refused, (x.n == 1) != (x.why == Why::First));
    f.hit(
        Rank::Refused,
        (x.n == 1) != x.from.is_none() || x.from.is_none() != x.link.is_none(),
    );
    let known = |id: &str| s.records.iter().any(|o| o.record.key_id == id);
    f.hit(
        Rank::Refused,
        x.from.as_deref().is_some_and(|id| !known(id)),
    );
    f.hit(
        Rank::Refused,
        s.records
            .iter()
            .any(|o| o.record.key_id == x.key_id || o.record.check == x.check),
    );
    f.hit(Rank::Refused, !fresh(s.now, input.nonce));
    f.hit(
        Rank::Refused,
        input
            .nonce
            .is_some_and(|at| x.time.abs_diff(at) > NONCE_SECONDS.unsigned_abs() || x.time > s.now),
    );
    f.hit(
        Rank::Refused,
        x.wraps.len() != recipients.len()
            || x.wraps
                .iter()
                .zip(recipients)
                .any(|((id, _), q)| id != &q.id),
    );
}

fn anchor_rules(
    f: &mut Found,
    s: &Server,
    anchors: &[AnchorRef],
    before: Option<&Version>,
    next: &Version,
    by_device: bool,
) {
    let adds = added(before, next);
    let ask = before.is_some() && by_device && adds.iter().any(|x| x.kind == Kind::Device);
    for x in &adds {
        let needs = x.kind == Kind::Code || (x.kind == Kind::Passkey && !ask);
        f.hit(
            Rank::Refused,
            needs && !anchors.iter().any(|a| a.recipient == x.id),
        );
    }
    f.hit(
        Rank::Refused,
        twice(anchors.iter().map(|a| a.recipient.as_str())),
    );
    for a in anchors {
        let of = adds.iter().find(|x| x.id == a.recipient);
        f.hit(
            Rank::Refused,
            of.is_none_or(|x| {
                x.kind == Kind::Device || (x.kind == Kind::Passkey) != a.output.is_some()
            }),
        );
        let stored = s
            .anchors
            .iter()
            .find(|o| o.recipient == a.recipient && o.sha256 == a.sha256);
        f.hit(Rank::Conflict, stored.is_none());
        f.hit(Rank::Refused, stored.is_some_and(|o| o.output != a.output));
    }
}

/// The server doesn't take a proof into account, but refuses one that fails.
fn proof_rules(f: &mut Found, before: Option<&Version>, next: &Version, proof: Option<&Approval>) {
    let adds =
        |id: &str| lists(&next.passkeys, id) && !before.is_some_and(|b| lists(&b.passkeys, id));
    f.hit(
        Rank::Refused,
        proof.is_some_and(|p| !(p.verified && adds(&p.by))),
    );
}

fn passkey_rules(
    f: &mut Found,
    s: &Server,
    before: Option<&Version>,
    next: &Version,
    approval: Option<&Approval>,
) {
    let account = |p: &Passkey| s.passkeys.contains(p);
    for p in &next.passkeys {
        f.hit(
            Rank::Refused,
            !before.is_some_and(|b| lists(&b.passkeys, &p.id)) && !account(p),
        );
    }
    let Some(approval) = approval else {
        return;
    };
    let approver = before
        .unwrap_or(next)
        .passkeys
        .iter()
        .find(|p| p.id == approval.by);
    if let Some(approver) = approver {
        return f.hit(Rank::Refused, !account(approver));
    }
    let recipient = before.and_then(|b| b.recipients.iter().find(|x| x.id == approval.by));
    f.hit(
        Rank::Refused,
        recipient.is_some_and(|x| {
            x.kind == Kind::Passkey
                && !x
                    .passkey
                    .as_deref()
                    .is_some_and(|id| lists(&s.passkeys, id))
        }),
    );
}

#[must_use]
pub fn first(s: &Server, req: &FirstRequest) -> Status {
    if !s.versions.is_empty() {
        return Status::Conflict;
    }
    let (Some(listed), Some(record), Some(anchors)) =
        (&req.version.listed, &req.record.record, &req.anchors)
    else {
        return Status::Refused;
    };
    let mut f = Found::new();
    let approval = req.version.approval.as_ref();
    let why = valid(&Candidate {
        user: &s.user,
        before: None,
        gone: &[],
        next: listed,
        signed: req.version.signed,
        approval,
    });
    f.hit(
        if why == Some(Invalid::Number) {
            Rank::NotNext
        } else {
            Rank::Refused
        },
        why.is_some(),
    );
    f.hit(Rank::Refused, !fresh(s.now, req.version.nonce));
    f.hit(Rank::Refused, record.nonce != listed.version.nonce);
    f.hit(Rank::Refused, record.by != listed.version.by);
    record_rules(&mut f, s, &req.record, Some(listed), false);
    anchor_rules(&mut f, s, anchors, None, &listed.version, true);
    passkey_rules(&mut f, s, None, &listed.version, approval);
    proof_rules(&mut f, None, &listed.version, req.version.proof.as_ref());
    f.status()
}

fn wrap_rules(
    f: &mut Found,
    s: &Server,
    wraps: &[WrapRef],
    before: &Version,
    next: &Version,
    by_device: bool,
) {
    let adds = added(Some(before), next);
    let newest = s.records.last().map(|o| o.record.key_id.as_str());
    let places: Vec<String> = wraps
        .iter()
        .map(|w| format!("{} {}", w.key, w.to))
        .collect();
    f.hit(Rank::Refused, twice(places.iter().map(String::as_str)));
    for w in wraps {
        f.hit(Rank::Refused, !adds.iter().any(|x| x.id == w.to));
        f.hit(
            Rank::Refused,
            !s.records.iter().any(|o| o.record.key_id == w.key),
        );
        f.hit(Rank::Refused, by_device && Some(w.key.as_str()) != newest);
    }
    for x in &adds {
        let has = wraps
            .iter()
            .any(|w| w.to == x.id && (!by_device || Some(w.key.as_str()) == newest));
        f.hit(
            if by_device {
                Rank::Conflict
            } else {
                Rank::Refused
            },
            !has,
        );
    }
}

#[must_use]
pub fn list(s: &Server, req: &ListRequest) -> Status {
    let (Some(listed), Some(anchors), Some(wraps)) =
        (&req.version.listed, &req.anchors, &req.wraps)
    else {
        return Status::Refused;
    };
    if req.record.as_ref().is_some_and(|r| r.record.is_none()) {
        return Status::Refused;
    }
    let Some(before) = s.versions.last() else {
        return Status::Conflict;
    };
    let mut f = Found::new();
    let v = &listed.version;
    let approval = req.version.approval.as_ref();
    let why = valid(&Candidate {
        user: &s.user,
        before: Some(before),
        gone: &gone(&s.versions),
        next: listed,
        signed: req.version.signed,
        approval,
    });
    f.hit(
        if why == Some(Invalid::Number) {
            Rank::NotNext
        } else {
            Rank::Refused
        },
        why.is_some(),
    );
    f.hit(Rank::Refused, !fresh(s.now, req.version.nonce));
    let signer = before.version.recipients.iter().find(|x| x.id == v.by);
    let by_device = signer.is_some_and(|x| x.kind == Kind::Device);
    let removal = removes(&before.version, v);
    f.hit(Rank::Refused, removal != req.record.is_some());
    f.hit(Rank::Refused, removal && !by_device);
    if let Some(input) = &req.record
        && let Some(record) = &input.record
    {
        f.hit(
            Rank::Refused,
            record.nonce != v.nonce || record.by != v.by || record.why != Why::Removal,
        );
        f.hit(Rank::Refused, !wraps.is_empty());
        record_rules(&mut f, s, input, Some(listed), false);
    } else {
        wrap_rules(&mut f, s, wraps, &before.version, v, by_device);
    }
    anchor_rules(&mut f, s, anchors, Some(&before.version), v, by_device);
    passkey_rules(&mut f, s, Some(&before.version), v, approval);
    proof_rules(&mut f, Some(&before.version), v, req.version.proof.as_ref());
    f.status()
}

#[must_use]
pub fn user(s: &Server, req: &RecordIn) -> Status {
    let mut f = Found::new();
    f.hit(
        Rank::Refused,
        req.record.as_ref().is_some_and(|x| x.why == Why::Removal),
    );
    record_rules(&mut f, s, req, s.versions.last(), true);
    f.status()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Added {
    /// The server has those bytes at that place, and writes nothing.
    Has,
    Full,
    Status(Status),
}

/// The server returns 200 for bytes that it has, before any other rule.
#[must_use]
pub fn adds(s: &Server, req: &AddRequest, kind: AddKind) -> Added {
    let Some(x) = req.add.as_ref().filter(|x| x.kind == kind) else {
        return Added::Status(Status::Refused);
    };
    let fits = x.key == req.path.0 && x.to == req.path.1;
    let of = |id: &str| s.records.iter().map(|o| &o.record).find(|r| r.key_id == id);
    let all = if kind == AddKind::Wrap {
        &s.wraps
    } else {
        &s.links
    };
    let place: Vec<&Placed> = all
        .iter()
        .filter(|p| p.key == x.key && p.to == x.to)
        .collect();
    let key = of(&x.key);
    let in_record = match kind {
        AddKind::Wrap => {
            key.and_then(|r| r.wraps.iter().find(|(id, _)| id == &x.to).map(|(_, w)| w))
        }
        AddKind::Link => key
            .filter(|r| r.from.as_ref() == Some(&x.to))
            .and_then(|r| r.link.as_ref()),
    };
    if fits && (in_record == Some(&x.bytes) || place.iter().any(|p| p.bytes == x.bytes)) {
        return Added::Has;
    }
    let newest = s.versions.last().map(|l| &l.version);
    let signer = newest.and_then(|v| v.recipients.iter().find(|q| q.id == x.by));
    let mut f = Found::new();
    f.hit(
        Rank::Forbidden,
        !req.signed || signer.is_none_or(|q| q.kind != Kind::Device),
    );
    let full = place.iter().filter(|p| p.by == x.by).count() >= PLACE_LIMIT;
    f.hit(Rank::Conflict, full);
    f.hit(
        Rank::Refused,
        !fits || x.user != s.user || !fresh(s.now, req.nonce),
    );
    match kind {
        AddKind::Wrap => f.hit(
            Rank::Refused,
            key.is_none() || !newest.is_some_and(|v| has(&v.recipients, &x.to)),
        ),
        AddKind::Link => f.hit(
            Rank::Refused,
            key.zip(of(&x.to))
                .is_none_or(|(key, older)| older.n >= key.n || older.list > key.list),
        ),
    }
    if f.0 == Rank::Conflict {
        Added::Full
    } else {
        Added::Status(f.status())
    }
}

/// `others` must only have a time for a device that the server has seen; one that it never saw must
/// not make the device that it saw last unused.
#[must_use]
pub fn is_unused(now: i64, at: i64, others: impl IntoIterator<Item = i64>) -> bool {
    now - at >= UNUSED_SECONDS && others.into_iter().any(|other| other > at)
}

#[must_use]
pub fn unused(s: &Server) -> Vec<String> {
    let Some(newest) = s.versions.last() else {
        return Vec::new();
    };
    let at = |x: &Recipient| {
        let at = s.seen.get(&x.id).or_else(|| s.since.get(&x.id));
        at.copied().unwrap_or(0)
    };
    let recipients = newest.version.recipients.iter();
    let devices: Vec<&Recipient> = recipients.filter(|x| x.kind == Kind::Device).collect();
    let seen = || devices.iter().filter_map(|x| s.seen.get(&x.id).copied());
    let unused = devices.iter().filter(|x| is_unused(s.now, at(x), seen()));
    unused.map(|x| x.id.clone()).collect()
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use std::collections::HashSet;

    use super::*;
    use crate::keys::encode::hex;

    #[derive(Deserialize)]
    struct File {
        encoding: Vec<Encoding>,
        versions: Vec<VersionVector>,
        requests: Vec<RequestVector>,
    }

    #[derive(Deserialize)]
    struct Encoding {
        why: String,
        of: String,
        text: String,
        encodes: Option<String>,
    }

    #[derive(Deserialize)]
    struct By {
        by: String,
    }

    #[derive(Deserialize)]
    struct VersionVector {
        why: String,
        user: String,
        before: Vec<String>,
        version: String,
        sig: String,
        approval: Option<By>,
        answer: u16,
    }

    #[derive(Deserialize)]
    struct State {
        user: String,
        now: i64,
        versions: Vec<String>,
        records: Vec<String>,
        wraps: Vec<PlacedJson>,
        links: Vec<PlacedJson>,
        anchors: Vec<AnchorRef>,
        passkeys: Vec<Passkey>,
        seen: HashMap<String, i64>,
    }

    #[derive(Deserialize)]
    struct PlacedJson {
        key: String,
        to: String,
        by: String,
        bytes: String,
    }

    #[derive(Deserialize)]
    struct SignedJson {
        bytes: String,
        sig: String,
    }

    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "lowercase")]
    enum Request {
        First {
            body: FirstJson,
        },
        List {
            body: ListJson,
        },
        User {
            body: SignedJson,
        },
        Wrap {
            path: (String, String),
            body: AddJson,
        },
        Link {
            path: (String, String),
            body: AddJson,
        },
    }

    #[derive(Deserialize)]
    struct FirstJson {
        version: String,
        sig: String,
        approval: Option<By>,
        anchors: Vec<AnchorRef>,
        record: SignedJson,
    }

    #[derive(Deserialize)]
    struct ListJson {
        version: String,
        sig: String,
        approval: Option<By>,
        proof: Option<By>,
        anchors: Vec<AnchorRef>,
        wraps: Vec<WrapRef>,
        record: Option<SignedJson>,
    }

    #[derive(Deserialize)]
    struct AddJson {
        signed: String,
        sig: String,
    }

    #[derive(Deserialize)]
    struct RequestVector {
        why: Option<String>,
        state: State,
        request: Request,
        answer: u16,
    }

    fn code(status: Status) -> u16 {
        match status {
            Status::Taken => 200,
            Status::Forbidden => 403,
            Status::Conflict => 409,
            Status::Refused => 422,
        }
    }

    fn status(added: Added) -> Status {
        match added {
            Added::Has => Status::Taken,
            Added::Full => Status::Conflict,
            Added::Status(status) => status,
        }
    }

    fn file() -> File {
        serde_json::from_str(include_str!("../../../docs/keys.vectors.json")).unwrap()
    }

    // These stand-ins for what requires a key follow the `about` of `docs/keys.vectors.json`.

    fn signature(by: &str) -> String {
        b64u(format!("signed by {by}").as_bytes())
    }

    fn nonce_time(nonce: &str) -> Option<i64> {
        let digits = nonce.strip_prefix("good@")?;
        let plain = digits == "0" || !digits.starts_with('0');
        let all_digits = !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit());
        (plain && all_digits).then(|| digits.parse().ok())?
    }

    fn approval(by: Option<&By>) -> Option<Approval> {
        by.map(|a| Approval {
            by: a.by.clone(),
            verified: true,
        })
    }

    fn hash_of(text: &str) -> String {
        b64u(&sha256(text.as_bytes()))
    }

    fn version_in(version: &str, sig: &str, by: Option<&By>, proof: Option<&By>) -> VersionIn {
        let listed = Listed::of(version.as_bytes());
        let signs = |l: &Listed| sig == signature(&l.version.by);
        VersionIn {
            signed: listed.as_ref().is_some_and(signs),
            approval: approval(by),
            proof: approval(proof),
            nonce: listed.as_ref().and_then(|l| nonce_time(&l.version.nonce)),
            listed,
        }
    }

    fn record_in(signed: &SignedJson) -> RecordIn {
        let record = Record::parse(signed.bytes.as_bytes());
        let signs = |r: &Record| signed.sig == signature(&r.by);
        RecordIn {
            hash: hash_of(&signed.bytes),
            signed: record.as_ref().is_some_and(signs),
            nonce: record.as_ref().and_then(|r| nonce_time(&r.nonce)),
            record,
        }
    }

    fn add_request(body: &AddJson, path: &(String, String)) -> AddRequest {
        let add = Add::parse(body.signed.as_bytes());
        AddRequest {
            signed: add.as_ref().is_some_and(|a| body.sig == signature(&a.by)),
            nonce: add.as_ref().and_then(|a| nonce_time(&a.nonce)),
            add,
            path: path.clone(),
        }
    }

    fn server(state: &State) -> Server {
        let placed = |p: &PlacedJson| Placed {
            key: p.key.clone(),
            to: p.to.clone(),
            by: p.by.clone(),
            bytes: p.bytes.clone(),
        };
        let listed = |v: &String| Listed::of(v.as_bytes()).unwrap();
        let stored = |r: &String| StoredRecord {
            record: Record::parse(r.as_bytes()).unwrap(),
            hash: hash_of(r),
        };
        Server {
            user: state.user.clone(),
            now: state.now,
            versions: state.versions.iter().map(listed).collect(),
            records: state.records.iter().map(stored).collect(),
            wraps: state.wraps.iter().map(placed).collect(),
            links: state.links.iter().map(placed).collect(),
            anchors: state.anchors.clone(),
            passkeys: state.passkeys.clone(),
            seen: state.seen.clone(),
            since: HashMap::new(),
        }
    }

    fn answer(state: &State, request: &Request) -> u16 {
        let s = server(state);
        let status = match request {
            Request::First { body } => {
                let approval = body.approval.as_ref();
                let request = FirstRequest {
                    version: version_in(&body.version, &body.sig, approval, None),
                    anchors: anchor_refs(&body.anchors),
                    record: record_in(&body.record),
                };
                first(&s, &request)
            }
            Request::List { body } => {
                let (approval, proof) = (body.approval.as_ref(), body.proof.as_ref());
                let request = ListRequest {
                    version: version_in(&body.version, &body.sig, approval, proof),
                    anchors: anchor_refs(&body.anchors),
                    wraps: wrap_refs(&body.wraps),
                    record: body.record.as_ref().map(record_in),
                };
                list(&s, &request)
            }
            Request::User { body } => user(&s, &record_in(body)),
            Request::Wrap { path, body } => {
                status(adds(&s, &add_request(body, path), AddKind::Wrap))
            }
            Request::Link { path, body } => {
                status(adds(&s, &add_request(body, path), AddKind::Link))
            }
        };
        code(status)
    }

    #[test]
    fn every_encoding_vector_gets_its_answer() {
        let encoding = file().encoding;
        assert!(encoding.len() >= 30);
        for v in encoding {
            let parses = match v.of.as_str() {
                "base64url" => {
                    let bytes = unb64u(&v.text);
                    assert_eq!(bytes.as_deref().map(hex), v.encodes, "{}", v.why);
                    if let Some(bytes) = bytes {
                        assert_eq!(b64u(&bytes), v.text);
                    }
                    continue;
                }
                "version" => Version::parse(v.text.as_bytes()).is_some(),
                "record" => Record::parse(v.text.as_bytes()).is_some(),
                "add" => Add::parse(v.text.as_bytes()).is_some(),
                other => panic!("an encoding vector of {other}"),
            };
            assert_eq!(parses, v.encodes.is_some(), "{}: {}", v.of, v.why);
            if let Some(encodes) = v.encodes {
                assert_eq!(encodes, v.text);
            }
        }
    }

    fn rule(name: &str) -> Option<Invalid> {
        Some(match name {
            "valid" => return None,
            "user" => Invalid::User,
            "number" => Invalid::Number,
            "prev" => Invalid::Prev,
            "signer" => Invalid::Signer,
            "signature" => Invalid::Signature,
            "id" => Invalid::Id,
            "twice" => Invalid::Twice,
            "low order" => Invalid::LowOrder,
            "back" => Invalid::Back,
            "code" => Invalid::Code,
            "changed" => Invalid::Changed,
            "device" => Invalid::Device,
            "label" => Invalid::Label,
            "recipients" => Invalid::Recipients,
            "passkeys" => Invalid::Passkeys,
            "no passkey" => Invalid::NoPasskey,
            "approval" => Invalid::Approval,
            "unapproved" => Invalid::Unapproved,
            other => panic!("a version vector for the rule {other}"),
        })
    }

    #[test]
    fn every_version_vector_gets_its_answer() {
        let versions = file().versions;
        let mut rules_seen = HashSet::new();
        for v in &versions {
            let listed = |b: &String| Listed::of(b.as_bytes()).unwrap();
            let before: Vec<Listed> = v.before.iter().map(listed).collect();
            let next = Listed::of(v.version.as_bytes()).unwrap();
            let approval = approval(v.approval.as_ref());
            let candidate = Candidate {
                user: &v.user,
                before: before.last(),
                gone: &gone(&before),
                signed: v.sig == signature(&next.version.by),
                next: &next,
                approval: approval.as_ref(),
            };
            let name = v.why.split(':').next().unwrap();
            let expected: Vec<Invalid> = rule(name).into_iter().collect();
            assert_eq!(broken(&candidate), expected, "{}", v.why);
            let answer = match valid(&candidate) {
                None => 200,
                Some(Invalid::Number) => 409,
                Some(_) => 422,
            };
            assert_eq!(answer, v.answer, "{}", v.why);
            rules_seen.insert(name);
        }
        assert_eq!(rules_seen.len(), 19);
    }

    #[test]
    fn every_request_vector_gets_its_answer() {
        let requests = file().requests;
        assert!(requests.len() >= 518);
        let mut answers = HashSet::new();
        for v in &requests {
            let got = answer(&v.state, &v.request);
            let kind = match &v.request {
                Request::First { .. } => "first",
                Request::List { .. } => "list",
                Request::User { .. } => "user",
                Request::Wrap { .. } => "wrap",
                Request::Link { .. } => "link",
            };
            let why = v.why.as_deref().unwrap_or("from the search");
            assert_eq!(got, v.answer, "{kind}: {why}");
            answers.insert((kind, got));
        }
        for kind in ["first", "list", "user", "wrap", "link"] {
            for status in [200, 403, 409, 422] {
                assert!(answers.contains(&(kind, status)), "{kind} {status}");
            }
        }
    }

    fn device(id: &str) -> Recipient {
        Recipient {
            id: id.to_owned(),
            kind: Kind::Device,
            x25519: String::new(),
            ecdsa: String::new(),
            label: Some(String::new()),
            passkey: None,
        }
    }

    const DAY: i64 = 24 * 60 * 60;

    fn three_devices() -> Listed {
        let version = Version {
            user: "u".into(),
            version: 1,
            prev: None,
            nonce: String::new(),
            by: "a".into(),
            passkeys: Vec::new(),
            recipients: vec![device("a"), device("b"), device("c")],
        };
        Listed {
            version,
            hash: String::new(),
            ids: Vec::new(),
            low_order: Vec::new(),
        }
    }

    fn times(of: &[(&str, i64)]) -> HashMap<String, i64> {
        of.iter().map(|(id, at)| ((*id).to_owned(), *at)).collect()
    }

    #[test]
    fn a_device_is_unused_after_90_days_when_another_was_seen_since() {
        let at = |seen: [(&str, i64); 3], now: i64| {
            unused(&Server {
                now,
                versions: vec![three_devices()],
                seen: times(&seen),
                ..Server::default()
            })
        };
        let none: [&str; 0] = [];
        assert_eq!(at([("a", 0), ("b", DAY), ("c", DAY)], 90 * DAY), ["a"]);
        assert_eq!(at([("a", 0), ("b", DAY), ("c", DAY)], 90 * DAY - 1), none);
        assert_eq!(at([("a", 0), ("b", 0), ("c", 0)], 400 * DAY), none);
        assert_eq!(
            at([("a", 0), ("b", DAY), ("c", 2 * DAY)], 400 * DAY),
            ["a", "b"]
        );
    }

    #[test]
    fn a_device_that_was_never_seen_makes_no_other_device_unused() {
        let at = |seen: &[(&str, i64)], now: i64| {
            unused(&Server {
                now,
                versions: vec![three_devices()],
                seen: times(seen),
                since: times(&[("a", 0), ("b", DAY), ("c", DAY)]),
                ..Server::default()
            })
        };
        let none: [&str; 0] = [];
        assert_eq!(at(&[("a", 0)], 400 * DAY), none);
        assert_eq!(at(&[("a", 2 * DAY)], 91 * DAY - 1), none);
        assert_eq!(at(&[("a", 2 * DAY)], 91 * DAY), ["b", "c"]);
        assert_eq!(at(&[("a", 0), ("b", 2 * DAY)], 91 * DAY), ["a", "c"]);
    }
}
