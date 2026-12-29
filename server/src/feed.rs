//! The server sends the mirror cursor, the `cursor` of `GET /api/notes`, when the socket opens and
//! again when it has advanced, at most once per `QUIET`. On each frame the client calls `GET
//! /api/notes?since=`.
//!
//! The one frame that isn't a cursor is the text `ask`: an ask of the socket's person changed or
//! ended. The client then calls `GET /api/keys/asks`.

use std::time::Duration;

use ashtwin_core::db::Db;
use ashtwin_core::notes;
use axum::extract::State;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::watch;

use crate::sync::PING_EVERY;
use crate::{AppState, Owner};

/// After a cursor frame, the socket sends nothing for this long.
const QUIET: Duration = Duration::from_secs(1);

const ASK: &str = "ask";

struct Asks {
    user: String,
    changed: broadcast::Receiver<String>,
    /// The person has an ask as the socket opens.
    open: bool,
}

pub(crate) async fn ws(
    State(state): State<AppState>,
    Owner(user): Owner,
    upgrade: WebSocketUpgrade,
) -> Response {
    // Subscribe before the opening read, or a write committed between the two goes unannounced.
    let moves = state.db.mirror_moves();
    let changed = state.asks.subscribe();
    let now = state.keys.as_ref().map(|keys| (keys.clock)());
    let open = now.is_some_and(|now| state.asks.has(now, &user));
    let asks = Asks {
        user,
        changed,
        open,
    };
    upgrade.on_upgrade(move |socket| follow(state.db, moves, asks, socket))
}

async fn follow(db: Db, mut moves: watch::Receiver<()>, mut asks: Asks, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick fires immediately otherwise.
    ping.reset();
    let mut alive = true;
    let mut sent = None;
    moves.mark_changed();
    if asks.open && sink.send(WsMessage::Text(ASK.into())).await.is_err() {
        return;
    }

    loop {
        tokio::select! {
            Ok(()) = moves.changed() => {
                let cursor = match notes::cursor(&db).await {
                    Ok(cursor) => cursor,
                    Err(error) => {
                        tracing::error!(%error, "reading the mirror cursor for the feed failed");
                        break;
                    }
                };
                if sent != Some(cursor) {
                    let frame = WsMessage::Text(cursor.0.to_string().into());
                    if sink.send(frame).await.is_err() {
                        break;
                    }
                    sent = Some(cursor);
                    tokio::time::sleep(QUIET).await;
                }
            },
            changed = asks.changed.recv() => {
                let mine = match changed {
                    Ok(user) => user == asks.user,
                    // The messages a lagged receiver dropped may include this user's.
                    Err(RecvError::Lagged(_)) => true,
                    Err(RecvError::Closed) => break,
                };
                if mine && sink.send(WsMessage::Text(ASK.into())).await.is_err() {
                    break;
                }
            },
            incoming = stream.next() => match incoming {
                Some(Ok(WsMessage::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => alive = true,
            },
            _ = ping.tick() => {
                if !alive {
                    break;
                }
                alive = false;
                if sink.send(WsMessage::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            },
        }
    }
}
