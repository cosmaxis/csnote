//! Environment-driven configuration for the gateway binary.

use std::time::Duration;

/// Tunables mirroring `RealtimeSyncHubOptions` in `src/lib/realtimeHub.ts`.
/// The defaults are identical to the TypeScript hub.
#[derive(Debug, Clone)]
pub struct HubConfig {
    /// How long an unauthenticated socket may stay open before close code 4001.
    pub auth_timeout: Duration,
    /// Heartbeat sweep interval: one silent sweep costs the connection its liveness budget.
    pub heartbeat_interval: Duration,
    /// Per-account simultaneous connection cap (close code 4008 beyond it).
    pub max_connections_per_user: usize,
    /// Bound on unauthenticated sockets; upgrades beyond it are refused with HTTP 503.
    pub max_pending_connections: usize,
    /// A stalled consumer buffering more than this many unsent bytes is terminated;
    /// it resyncs on reconnect (mirrors `maxBufferedBytes`).
    pub max_buffered_bytes: usize,
}

impl Default for HubConfig {
    fn default() -> Self {
        Self {
            auth_timeout: Duration::from_millis(8_000),
            heartbeat_interval: Duration::from_millis(30_000),
            max_connections_per_user: 20,
            max_pending_connections: 500,
            max_buffered_bytes: 4 * 1024 * 1024,
        }
    }
}

/// Cross-replica fan-out bus selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BusKind {
    /// Single-replica mode or tests; no cross-process relay.
    Memory,
    /// PostgreSQL LISTEN/NOTIFY with an outbox table (preferred; the project standardizes on PG).
    Postgres,
    /// Redis pub/sub (requires the `redis-bus` cargo feature).
    Redis,
}

#[derive(Debug, Clone)]
pub struct GatewayConfig {
    /// `<host>:<port>` for the public HTTP/WebSocket listener. Default `0.0.0.0:8787`.
    pub listen: String,
    /// Firebase project id: the expected `aud` and the tail of the expected `iss`.
    pub firebase_project_id: String,
    /// JWKS endpoint for Google securetoken keys. Override only for tests.
    pub jwks_url: String,
    /// Shared secret protecting `POST /internal/broadcast`. The endpoint answers 403 for
    /// everyone when unset.
    pub ingest_secret: Option<String>,
    pub bus: BusKind,
    /// PostgreSQL URL for `BusKind::Postgres` (`DATABASE_URL` or `LATTIS_SYNC_DATABASE_URL`).
    pub database_url: Option<String>,
    /// Redis URL for `BusKind::Redis`.
    pub redis_url: Option<String>,
    /// Stable identity of this replica, embedded in bus messages so a replica never
    /// re-delivers its own events. Random per boot when unset.
    pub instance_id: String,
    /// Optional dedicated listener for `/metrics` + `/healthz` (e.g. `127.0.0.1:9091`).
    /// When unset they are served on the main listener.
    pub metrics_listen: Option<String>,
    /// POST body cap for the ingest endpoint. Default 4 MiB (sealed PQ envelopes are large).
    pub max_ingest_body_bytes: usize,
    /// Retention for rows in the PostgreSQL fan-out outbox table.
    pub bus_outbox_retention: Duration,
    pub hub: HubConfig,
}

pub const DEFAULT_JWKS_URL: &str =
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

#[derive(Debug)]
pub enum ConfigError {
    Missing(&'static str),
    Invalid(&'static str, String),
    BusMisconfigured(BusKind, &'static str),
    RedisUnavailable,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConfigError::Missing(name) => write!(f, "missing required environment variable {name}"),
            ConfigError::Invalid(name, value) => {
                write!(f, "environment variable {name} has an invalid value: {value}")
            }
            ConfigError::BusMisconfigured(kind, name) => {
                write!(f, "bus kind {kind:?} requires {name} to be set")
            }
            ConfigError::RedisUnavailable => {
                write!(f, "bus kind redis requires the `redis-bus` cargo feature to be compiled in")
            }
        }
    }
}

impl std::error::Error for ConfigError {}

impl GatewayConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        let firebase_project_id = required_env("LATTIS_SYNC_FIREBASE_PROJECT_ID")?;
        let listen = std::env::var("LATTIS_SYNC_LISTEN").unwrap_or_else(|_| "0.0.0.0:8787".to_string());
        let jwks_url = std::env::var("LATTIS_SYNC_JWKS_URL").unwrap_or_else(|_| DEFAULT_JWKS_URL.to_string());
        let ingest_secret = std::env::var("LATTIS_SYNC_INGEST_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let bus = match std::env::var("LATTIS_SYNC_BUS").as_deref().unwrap_or("memory") {
            "memory" => BusKind::Memory,
            "postgres" => BusKind::Postgres,
            "redis" => {
                if cfg!(feature = "redis-bus") {
                    BusKind::Redis
                } else {
                    return Err(ConfigError::RedisUnavailable);
                }
            }
            other => return Err(ConfigError::Invalid("LATTIS_SYNC_BUS", other.to_string())),
        };
        let database_url = std::env::var("LATTIS_SYNC_DATABASE_URL")
            .ok()
            .or_else(|| std::env::var("DATABASE_URL").ok());
        if bus == BusKind::Postgres && database_url.is_none() {
            return Err(ConfigError::BusMisconfigured(bus, "LATTIS_SYNC_DATABASE_URL"));
        }
        let redis_url = std::env::var("LATTIS_SYNC_REDIS_URL").ok();
        if bus == BusKind::Redis && redis_url.is_none() {
            return Err(ConfigError::BusMisconfigured(bus, "LATTIS_SYNC_REDIS_URL"));
        }
        let instance_id = std::env::var("LATTIS_SYNC_INSTANCE_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                use rand::Rng;
                let suffix: String = rand::rng()
                    .sample_iter(&rand::distr::Alphanumeric)
                    .take(12)
                    .map(char::from)
                    .collect::<String>()
                    .to_lowercase();
                format!("instance_{suffix}")
            });
        let metrics_listen = std::env::var("LATTIS_SYNC_METRICS_LISTEN").ok().filter(|s| !s.trim().is_empty());

        let hub = HubConfig {
            auth_timeout: Duration::from_millis(env_u64("LATTIS_SYNC_AUTH_TIMEOUT_MS", 8_000)?),
            heartbeat_interval: Duration::from_millis(env_u64("LATTIS_SYNC_HEARTBEAT_INTERVAL_MS", 30_000)?),
            max_connections_per_user: env_usize("LATTIS_SYNC_MAX_CONNECTIONS_PER_USER", 20)?,
            max_pending_connections: env_usize("LATTIS_SYNC_MAX_PENDING_CONNECTIONS", 500)?,
            max_buffered_bytes: env_usize("LATTIS_SYNC_MAX_BUFFERED_BYTES", 4 * 1024 * 1024)?,
        };

        Ok(Self {
            listen,
            firebase_project_id,
            jwks_url,
            ingest_secret,
            bus,
            database_url,
            redis_url,
            instance_id,
            metrics_listen,
            max_ingest_body_bytes: env_usize("LATTIS_SYNC_MAX_INGEST_BODY_BYTES", 4 * 1024 * 1024)?,
            bus_outbox_retention: Duration::from_secs(env_u64("LATTIS_SYNC_BUS_OUTBOX_RETENTION_SECS", 120)?),
            hub,
        })
    }
}

fn required_env(name: &'static str) -> Result<String, ConfigError> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or(ConfigError::Missing(name))
}

fn env_u64(name: &'static str, default: u64) -> Result<u64, ConfigError> {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<u64>()
            .map_err(|_| ConfigError::Invalid(name, raw)),
        Err(_) => Ok(default),
    }
}

fn env_usize(name: &'static str, default: usize) -> Result<usize, ConfigError> {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<usize>()
            .map_err(|_| ConfigError::Invalid(name, raw)),
        Err(_) => Ok(default),
    }
}
