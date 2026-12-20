//! QUIC transport (cargo feature `quic`).
//!
//! Each bidirectional stream is an independent sync session carrying the exact same JSON
//! protocol as `/ws/sync`, framed as a 4-byte big-endian length prefix followed by UTF-8
//! JSON. Two deliberate differences from the WebSocket transport:
//!
//! - QUIC streams have no ping/pong frames, so heartbeat liveness is judged purely on
//!   inbound frames (clients of the Lattis app send an app-level `{"type":"ping"}` every
//!   25s, and `pong` replies still flow back as normal frames).
//! - Close codes cannot ride a stream FIN, so a graceful close is delivered as a terminal
//!   control frame `{"type":"sync:closing","code":N,"reason":"..."}` before `finish()`.
//!   An abrupt terminate resets the stream.

use std::net::SocketAddr;
use std::path::Path;

use quinn::{Endpoint, RecvStream, SendStream, ServerConfig};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

use crate::hub::{Hub, run_session};
use crate::protocol::MAX_CLIENT_MESSAGE_BYTES;
use crate::transport::{InboundFrame, TransportReader, TransportWriter, TransportWriteError};

/// Hard ceiling on a single inbound QUIC frame, above the protocol cap so the session
/// layer still gets to answer oversized client frames with close code 1009.
const MAX_QUIC_FRAME_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct QuicServerConfig {
    pub listen: SocketAddr,
    /// PEM certificate/key pair. When absent a self-signed certificate is generated —
    /// development only; production QUIC endpoints need a real certificate because
    /// Cloudflare does not proxy QUIC upstreams.
    pub cert_pem_path: Option<String>,
    pub key_pem_path: Option<String>,
}

impl QuicServerConfig {
    pub fn from_env() -> Option<Self> {
        let listen = std::env::var("LATTIS_SYNC_QUIC_LISTEN").ok()?;
        let listen = listen.trim().parse::<SocketAddr>().ok()?;
        Some(Self {
            listen,
            cert_pem_path: std::env::var("LATTIS_SYNC_QUIC_CERT_PEM").ok(),
            key_pem_path: std::env::var("LATTIS_SYNC_QUIC_KEY_PEM").ok(),
        })
    }
}

fn load_or_generate_cert(
    cfg: &QuicServerConfig,
) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>), Box<dyn std::error::Error>> {
    match (&cfg.cert_pem_path, &cfg.key_pem_path) {
        (Some(cert_path), Some(key_path)) => {
            let mut cert_pem = std::io::BufReader::new(std::fs::File::open(Path::new(cert_path))?);
            let mut key_pem = std::io::BufReader::new(std::fs::File::open(Path::new(key_path))?);
            let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_pem)
                .collect::<Result<_, _>>()?;
            if certs.is_empty() {
                return Err("certificate PEM file contained no certificates".into());
            }
            let mut keys = rustls_pemfile::pkcs8_private_keys(&mut key_pem);
            let key_der = keys
                .next()
                .ok_or("no PKCS#8 private key PEM block found")??;
            Ok((certs, PrivateKeyDer::Pkcs8(key_der)))
        }
        _ => {
            tracing::warn!("QUIC endpoint using a generated self-signed certificate; development only");
            let rcgen::CertifiedKey { cert, signing_key } =
                rcgen::generate_simple_self_signed(vec!["localhost".to_string()])?;
            let cert_der = cert.der().clone();
            let key_der = PrivatePkcs8KeyDer::from(signing_key.serialize_der());
            Ok((vec![cert_der], PrivateKeyDer::Pkcs8(key_der)))
        }
    }
}

pub async fn run_quic_endpoint(
    hub: Hub,
    cfg: QuicServerConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    // Ensure a process-wide rustls crypto provider is installed for quinn.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (certs, key) = load_or_generate_cert(&cfg)?;
    let server_config = ServerConfig::with_single_cert(certs, key)?;
    let endpoint = Endpoint::server(server_config, cfg.listen)?;
    tracing::info!(listen = %cfg.listen, "QUIC sync endpoint listening");
    loop {
        let Some(incoming) = endpoint.accept().await else {
            break;
        };
        let hub = hub.clone();
        tokio::spawn(async move {
            let connection = match incoming.await {
                Ok(connection) => connection,
                Err(err) => {
                    tracing::debug!(error = %err, "QUIC handshake failed");
                    return;
                }
            };
            loop {
                match connection.accept_bi().await {
                    Ok((send, recv)) => {
                        let hub = hub.clone();
                        tokio::spawn(async move {
                            // Unauthenticated streams are bounded like the HTTP upgrade path:
                            // refuse when the pending cap is reached (there is no 503 to send,
                            // so the stream is simply dropped).
                            let Some(permit) = hub.try_reserve_pending() else {
                                return;
                            };
                            run_session(
                                hub,
                                QuicReader::new(recv),
                                QuicWriter { inner: send },
                                permit,
                            )
                            .await;
                        });
                    }
                    Err(_) => break,
                }
            }
        });
    }
    Ok(())
}

/// Frame-parsing state that survives cancelled reads. `next_inbound` is polled inside
/// `tokio::select!`, where losing branches are dropped mid-poll: with a naive read_exact
/// chain, bytes already consumed from the stream would be lost and framing corrupted
/// permanently. All progress therefore lives in the reader itself, so a cancelled poll
/// simply resumes where it stopped.
enum FrameParse {
    Length { buf: [u8; 4], filled: usize },
    Payload { buf: Vec<u8>, filled: usize },
}

pub struct QuicReader {
    inner: RecvStream,
    parse: Option<FrameParse>,
}

impl QuicReader {
    pub fn new(inner: RecvStream) -> Self {
        Self { inner, parse: None }
    }
}

impl TransportReader for QuicReader {
    fn next_inbound(&mut self) -> impl std::future::Future<Output = Option<InboundFrame>> + Send {
        async move {
            loop {
                let parse = self.parse.get_or_insert(FrameParse::Length {
                    buf: [0u8; 4],
                    filled: 0,
                });
                match parse {
                    FrameParse::Length { buf, filled } => {
                        while *filled < 4 {
                            match self.inner.read(&mut buf[*filled..]).await {
                                Ok(Some(0)) | Ok(None) => return None, // peer finished the stream
                                Ok(Some(n)) => *filled += n,
                                Err(_) => return None,
                            }
                        }
                        let len = u32::from_be_bytes(*buf) as usize;
                        if len > MAX_QUIC_FRAME_BYTES {
                            return None; // hostile or corrupt framing; the session ends here
                        }
                        self.parse = Some(FrameParse::Payload {
                            buf: vec![0u8; len],
                            filled: 0,
                        });
                    }
                    FrameParse::Payload { buf, filled } => {
                        while *filled < buf.len() {
                            match self.inner.read(&mut buf[*filled..]).await {
                                Ok(Some(0)) | Ok(None) => return None,
                                Ok(Some(n)) => *filled += n,
                                Err(_) => return None,
                            }
                        }
                        let owned = std::mem::take(buf);
                        self.parse = None;
                        return match String::from_utf8(owned) {
                            Ok(text) => Some(InboundFrame::Text(text)),
                            Err(_) => Some(InboundFrame::Binary),
                        };
                    }
                }
            }
        }
    }
}

pub struct QuicWriter {
    inner: SendStream,
}

impl TransportWriter for QuicWriter {
    async fn send_text(&mut self, text: &str) -> Result<(), TransportWriteError> {
        let bytes = text.as_bytes();
        let len_prefix = (bytes.len() as u32).to_be_bytes();
        if self.inner.write_all(&len_prefix).await.is_err() {
            return Err(TransportWriteError);
        }
        if self.inner.write_all(bytes).await.is_err() {
            return Err(TransportWriteError);
        }
        Ok(())
    }

    async fn send_ping(&mut self) -> Result<(), TransportWriteError> {
        // No protocol ping on QUIC streams; nothing to write.
        Ok(())
    }

    async fn close_graceful(&mut self, code: u16, reason: &str) {
        let reason_json = serde_json::to_string(reason).unwrap_or_default();
        let control = format!(r#"{{"type":"sync:closing","code":{code},"reason":{reason_json}}}"#);
        let _ = self.send_text(&control).await;
        let _ = self.inner.finish();
    }

    async fn terminate(&mut self) {
        let _ = self.inner.reset(quinn::VarInt::from_u32(0));
    }
}

// Reference the protocol cap so the constant isn't dead code in feature-gated builds.
const _: usize = MAX_CLIENT_MESSAGE_BYTES;
