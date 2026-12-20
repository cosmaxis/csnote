//! Transport abstraction for sync sessions. The same session state machine runs over
//! WebSockets (axum) and, behind the `quic` cargo feature, QUIC streams — which is how
//! protocol parity between the two is guaranteed.

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};

/// One inbound frame, reduced to what the session state machine cares about.
#[derive(Debug)]
pub enum InboundFrame {
    Text(String),
    /// Binary frames are ignored by the protocol but still prove liveness.
    Binary,
    /// Protocol ping/pong activity: proves liveness, carries no payload.
    Heartbeat,
}

/// Error type for failed writes; any write failure ends the session.
#[derive(Debug)]
pub struct TransportWriteError;

// Session transports are static-dispatch only. The futures are explicitly Send because
// the writer half is driven in its own task, so the bounds are part of the contract
// rather than checked incidentally at spawn sites.
pub trait TransportReader: Send {
    /// Next inbound frame; `None` means the peer is gone (clean close, protocol error,
    /// or dead socket — the session treats them identically, mirroring
    /// `ws.on('error', () => ws.terminate())` in the TypeScript hub).
    fn next_inbound(&mut self) -> impl std::future::Future<Output = Option<InboundFrame>> + Send;
}

pub trait TransportWriter: Send {
    fn send_text(&mut self, text: &str) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send;
    fn send_ping(&mut self) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send;
    /// Write a protocol close frame and flush; does not wait for the peer's echo.
    fn close_graceful(&mut self, code: u16, reason: &str) -> impl std::future::Future<Output = ()> + Send;
    /// Abrupt teardown without a close handshake (mirrors `ws.terminate()`).
    fn terminate(&mut self) -> impl std::future::Future<Output = ()> + Send;
}

/// Split halves of an axum-upgraded WebSocket.
pub fn split_websocket(socket: WebSocket) -> (WsReader, WsWriter) {
    let (sink, stream) = socket.split();
    (WsReader { inner: stream }, WsWriter { inner: sink })
}

pub struct WsReader {
    inner: SplitStream<WebSocket>,
}

impl TransportReader for WsReader {
    async fn next_inbound(&mut self) -> Option<InboundFrame> {
        loop {
            match self.inner.next().await {
                None => return None,
                // Protocol violation (or any transport error): mirror the TypeScript hub,
                // which terminates the socket on error.
                Some(Err(_)) => return None,
                Some(Ok(message)) => match message {
                    Message::Text(text) => return Some(InboundFrame::Text(text.to_string())),
                    Message::Binary(_) => return Some(InboundFrame::Binary),
                    Message::Ping(_) | Message::Pong(_) => return Some(InboundFrame::Heartbeat),
                    Message::Close(_) => return None,
                },
            }
        }
    }
}

pub struct WsWriter {
    inner: SplitSink<WebSocket, Message>,
}

impl TransportWriter for WsWriter {
    async fn send_text(&mut self, text: &str) -> Result<(), TransportWriteError> {
        self.inner
            .send(Message::Text(text.into()))
            .await
            .map_err(|_| TransportWriteError)
    }

    async fn send_ping(&mut self) -> Result<(), TransportWriteError> {
        self.inner
            .send(Message::Ping(Vec::new().into()))
            .await
            .map_err(|_| TransportWriteError)
    }

    async fn close_graceful(&mut self, code: u16, reason: &str) {
        let _ = self
            .inner
            .send(Message::Close(Some(CloseFrame {
                code,
                reason: reason.into(),
            })))
            .await;
    }

    async fn terminate(&mut self) {
        // Dropping both split halves closes the underlying socket without a close
        // handshake, which is exactly what `ws.terminate()` does.
    }
}
