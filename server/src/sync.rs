//! `WS /sync/{note_id}`: one WebSocket per open doc, on the y-websocket wire protocol so the stock
//! Yjs provider connects unmodified. All doc mutation goes through [`Docs::apply_edit`], so every
//! edit is in the update log before any peer receives it.
//!
//! Only the server sends [`MSG_ANSWERED`], [`MSG_FOUND`] and [`MSG_HANDS`]. The stock provider logs
//! a type it has no handler for and continues.
//!
//! Every socket on a doc open in this process gets [`MSG_ANSWERED`] when a public note takes a
//! title that a link in the doc refers to. Its payload is the title as a var-length buffer of
//! UTF-8.
//!
//! [`MSG_FOUND`] goes to the socket that sent an edit whose new links grant its writer `link`
//! access, after the edit is applied. Its payload is a var-length buffer of UTF-8 JSON, the `GET
//! /api/titles` response for the granted notes.
//!
//! [`MSG_HANDS`] says who wrote under client ids of the doc. Its payload is a var-length buffer
//! with a varuint count of users and, for each user in ascending order, the user id as a var
//! string, a varuint count of client ids, and each id in ascending order as a varuint followed by
//! the Unix second its row was recorded, as a varuint. A connection to a note with guests opens
//! with one listing every id mapped to someone other than the owner, before the sync-step-1. Every
//! socket on a doc gets one before the first broadcast update under each id the server records, the
//! owner's included. The sync-step-2 reply skips the broadcast queue, so its text can arrive before
//! the frame with its id. A client attributes to the owner every client id that no frame attributes
//! to a guest.
//!
//! A client sends [`MSG_STORED`] with a var-length buffer, and the server sends that message back
//! unchanged on that socket when it reads it. The server handles frames in order and logs each edit
//! before it reads the next frame, so the echo means every earlier edit from that socket is stored.
//! The server closes the socket on a rejected edit, so no echo comes.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ashtwin_core::access::{self, Rights};
use ashtwin_core::docs::{Docs, DocsError, OpenDoc};
pub use ashtwin_core::docs::{MSG_ANSWERED, MSG_FOUND, MSG_HANDS, MSG_STORED};
use ashtwin_core::ids::NoteId;
use ashtwin_core::prefs::{self, Hue, UNOWNED_HEX};
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast;
use yrs::block::ClientID;
use yrs::sync::awareness::AwarenessUpdateEntry;
use yrs::sync::{AwarenessUpdate, Message, MessageReader, SyncMessage};
use yrs::updates::decoder::DecoderV1;
use yrs::updates::encoder::Encode;

use crate::{AppState, Me, api};

/// A connection silent for two full intervals is closed.
pub(crate) const PING_EVERY: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
pub(crate) struct SyncParams {
    /// Set when the client minted this id itself; the note appears once its doc has content. Views
    /// of an existing note never send it, so an unknown id stays a 404 there.
    create: Option<String>,
    /// With `create`, the note is private from its first commit. It doesn't change a note that has
    /// a row.
    private: Option<String>,
}

pub(crate) async fn ws(
    State(state): State<AppState>,
    me: Me,
    Path(note_id): Path<String>,
    Query(params): Query<SyncParams>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let creating = params.create.is_some();
    if creating && NoteId::parse(&note_id).is_none() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    // Existence is checked before the upgrade, so a bad id gets an HTTP 404.
    let opened = async {
        let doc = if creating {
            let private = params.private.is_some();
            state
                .docs
                .open_creatable_as(&note_id, &me.id, private)
                .await?
        } else {
            // Read before the open, so a stranger never loads a doc.
            if access::rights(&state.db, &me.id, &note_id).await?.is_none() {
                return Ok(None);
            }
            state.docs.open_seeded(&note_id).await?
        };
        // Subscribe before the rights are read. Otherwise a revoke that commits between the two
        // sends its empty frame before this socket listens, and the socket keeps rights it lost.
        let frames = doc.subscribe();
        let rights = if creating {
            Some(Rights::owner(&me.id))
        } else {
            access::rights(&state.db, &me.id, &note_id).await?
        };
        Ok::<_, DocsError>(rights.map(|rights| (doc, frames, rights)))
    };
    let (doc, frames, rights) = match opened.await {
        Ok(Some(opened)) => opened,
        Ok(None) | Err(DocsError::NoSuchDoc { .. }) => {
            return StatusCode::NOT_FOUND.into_response();
        }
        // An encrypted note syncs through its log, and only its owner gets this far.
        Err(DocsError::Encrypted { .. }) => return StatusCode::LOCKED.into_response(),
        Err(error) => {
            tracing::error!(%note_id, %error, "opening doc for sync failed");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let docs = state.docs.clone();
    let peer = Peer {
        state,
        me,
        rights,
        own: None,
        user: None,
        read: None,
    };
    upgrade.on_upgrade(move |socket| connection(docs, doc, frames, peer, socket))
}

/// The server overwrites whatever name or color the client claims, so nobody can draw as someone
/// else.
struct Peer {
    state: AppState,
    me: Me,
    /// Kept for the socket's life. A change that removes anyone's access closes every socket on
    /// the note.
    rights: Rights,
    /// The one awareness client id this socket may update, pinned by its first awareness update
    /// with a single client. Entries for any other id are dropped.
    own: Option<ClientID>,
    /// Only set by a successful read.
    user: Option<Value>,
    /// When the database was last read, and the color the client claimed then.
    read: Option<(Instant, Option<String>)>,
}

/// A stamp is read again at least this often.
const RESTAMP_EVERY: Duration = Duration::from_secs(60);
/// A stamp is read at most this often, whatever the client claims.
const RESTAMP_GAP: Duration = Duration::from_secs(1);

fn restamp_due(held: bool, new_claim: bool, since: Option<Duration>) -> bool {
    since.is_none_or(|age| age >= RESTAMP_EVERY || (age >= RESTAMP_GAP && (!held || new_claim)))
}

impl Peer {
    /// A client announces a new hue by claiming it, so a claim not yet checked makes the server
    /// read the database again.
    async fn user(&mut self, claimed: Option<&str>) -> Value {
        let new_claim = claimed.is_some_and(|c| {
            self.read
                .as_ref()
                .is_none_or(|(_, checked)| checked.as_deref() != Some(c))
        });
        let since = self.read.as_ref().map(|(at, _)| at.elapsed());
        if let Some(user) = &self.user
            && !restamp_due(true, new_claim, since)
        {
            return user.clone();
        }
        if self.user.is_none() && !restamp_due(false, new_claim, since) {
            return self.stamp(UNOWNED_HEX);
        }
        self.read = Some((Instant::now(), claimed.map(str::to_owned)));
        match prefs::get(&self.state.db, &self.me.id).await {
            Ok(prefs) => {
                let user = self.stamp(&prefs.hue.map_or_else(|| UNOWNED_HEX.to_owned(), Hue::hex));
                self.user = Some(user.clone());
                user
            }
            Err(error) => {
                tracing::warn!(%error, "reading the hue for presence failed");
                self.user.clone().unwrap_or_else(|| self.stamp(UNOWNED_HEX))
            }
        }
    }

    /// The `user` field as y-codemirror.next reads it, plus the user id.
    fn stamp(&self, color: &str) -> Value {
        json!({
            "id": self.me.id,
            "name": self.me.handle.as_deref().unwrap_or(""),
            "color": color,
            "colorLight": format!("{color}33"),
        })
    }
}

fn own_state(
    mut update: AwarenessUpdate,
    own: &mut Option<ClientID>,
) -> Option<(ClientID, u32, Value)> {
    if own.is_none() && update.clients.len() == 1 {
        *own = update.clients.keys().next().copied();
    }
    let id = (*own)?;
    let entry = update.clients.remove(&id)?;
    match serde_json::from_str::<Value>(&entry.json).ok()? {
        state @ (Value::Object(_) | Value::Null) => Some((id, entry.clock, state)),
        _ => None,
    }
}

async fn connection(
    docs: Arc<Docs>,
    doc: Arc<OpenDoc>,
    mut frames: broadcast::Receiver<Vec<u8>>,
    mut peer: Peer,
    socket: WebSocket,
) {
    let _guard = doc.attach();
    let (mut sink, mut stream) = socket.split();
    let Ok(start) = doc.start_frames().await else {
        return;
    };
    for frame in start {
        if sink.send(WsMessage::Binary(frame.into())).await.is_err() {
            return;
        }
    }

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick fires immediately otherwise.
    ping.reset();
    let mut alive = true;

    loop {
        tokio::select! {
            // Poll the doc's frames first, so a queued empty frame closes the socket before it
            // handles another frame from its client.
            biased;
            frame = frames.recv() => match frame {
                // An empty frame means the doc was discarded; the client reconnects onto a fresh
                // load of the log.
                Ok(frame) if frame.is_empty() => break,
                Ok(frame) => {
                    if sink.send(WsMessage::Binary(frame.into())).await.is_err() {
                        break;
                    }
                }
                // This connection missed fan-out frames; the client reconnects and runs a full sync
                // handshake.
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(note_id = %doc.note_id(), missed, "sync fan-out lagged; closing");
                    break;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(WsMessage::Binary(data))) => {
                    alive = true;
                    if handle_frame(&docs, &doc, &data, &mut peer, &mut sink)
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Some(Ok(WsMessage::Close(_)) | Err(_)) | None => break,
                // The ws layer sends pongs itself.
                Some(Ok(_)) => alive = true,
            },
            _ = ping.tick() => {
                if !alive {
                    tracing::debug!(note_id = %doc.note_id(), "reaping silent sync connection");
                    break;
                }
                alive = false;
                if sink.send(WsMessage::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            },
        }
    }

    // A clean disconnect sends its own null state; a dropped connection doesn't.
    let stale: Vec<ClientID> = peer.own.into_iter().collect();
    doc.remove_awareness(&stale).await;
}

/// On an error the caller must close the connection. A rejected update is quarantined, and the
/// client sends the edit again in the sync handshake on reconnect, so closing loses nothing.
async fn handle_frame(
    docs: &Arc<Docs>,
    doc: &Arc<OpenDoc>,
    data: &[u8],
    peer: &mut Peer,
    sink: &mut (impl SinkExt<WsMessage> + Unpin),
) -> Result<(), ()> {
    let mut decoder = DecoderV1::from(data);
    for message in MessageReader::new(&mut decoder) {
        let message = match message {
            Ok(message) => message,
            Err(error) => {
                tracing::warn!(note_id = %doc.note_id(), %error, "undecodable sync frame");
                return Err(());
            }
        };
        match message {
            Message::Sync(SyncMessage::SyncStep1(sv)) => {
                let reply = doc.sync_step2_for(&sv).await.map_err(|_| ())?;
                sink.send(WsMessage::Binary(reply.into()))
                    .await
                    .map_err(|_| ())?;
            }
            Message::Sync(SyncMessage::SyncStep2(update) | SyncMessage::Update(update)) => {
                let granted = match docs.apply_edit(doc, &update, &peer.rights).await {
                    Ok(applied) => applied.granted,
                    Err(error) => {
                        tracing::warn!(note_id = %doc.note_id(), %error, "sync update rejected");
                        return Err(());
                    }
                };
                // Only send on this socket; other peers on the doc may not be able to read these
                // titles.
                if !granted.is_empty()
                    && let Some(found) = api::granted_titles(&peer.state, &granted).await
                {
                    let frame = Message::Custom(MSG_FOUND, found).encode_v1();
                    sink.send(WsMessage::Binary(frame.into()))
                        .await
                        .map_err(|_| ())?;
                }
            }
            Message::Awareness(update) => {
                let Some((id, clock, mut state)) = own_state(update, &mut peer.own) else {
                    continue;
                };
                if let Value::Object(fields) = &mut state {
                    let claimed = fields
                        .get("user")
                        .and_then(|u| u.get("color"))
                        .and_then(Value::as_str);
                    let user = peer.user(claimed).await;
                    fields.insert("user".to_owned(), user);
                }
                let entry = AwarenessUpdateEntry {
                    clock,
                    json: state.to_string().into(),
                };
                let clients = HashMap::from([(id, entry)]);
                doc.apply_awareness(AwarenessUpdate { clients }).await;
            }
            Message::AwarenessQuery => {
                if let Some(reply) = doc.awareness_frame().await {
                    sink.send(WsMessage::Binary(reply.into()))
                        .await
                        .map_err(|_| ())?;
                }
            }
            Message::Custom(MSG_STORED, token) => {
                let echo = Message::Custom(MSG_STORED, token).encode_v1();
                sink.send(WsMessage::Binary(echo.into()))
                    .await
                    .map_err(|_| ())?;
            }
            // Access was checked at the upgrade, so the protocol's auth message is ignored.
            Message::Auth(_) | Message::Custom(..) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOON: Duration = Duration::from_millis(100);
    const LATER: Duration = Duration::from_secs(5);

    #[test]
    fn a_stamp_is_read_first_then_only_when_owed_and_never_twice_a_gap() {
        assert!(restamp_due(false, false, None));
        // a client that keeps claiming the color already checked reads nothing
        assert!(!restamp_due(true, false, Some(LATER)));
        // a new claim, or a failed read, reads again once the gap has passed
        assert!(!restamp_due(true, true, Some(SOON)));
        assert!(restamp_due(true, true, Some(LATER)));
        assert!(!restamp_due(false, false, Some(SOON)));
        assert!(restamp_due(false, false, Some(LATER)));
        assert!(restamp_due(true, false, Some(RESTAMP_EVERY)));
    }
}
