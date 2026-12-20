//! Binary entrypoint: wires config, verifier, bus, hub, and the HTTP/WebSocket listeners,
//! with SIGTERM/SIGINT graceful shutdown (close code 1001, mirroring the TypeScript hub).

use std::process::exit;
use std::sync::Arc;

use lattis_sync_gateway::bus::{SyncBus, postgres::PgBus};
#[cfg(feature = "redis-bus")]
use lattis_sync_gateway::bus::redis::RedisBus;
use lattis_sync_gateway::config::{BusKind, GatewayConfig};
use lattis_sync_gateway::firebase::FirebaseVerifier;
use lattis_sync_gateway::hub::Hub;
use lattis_sync_gateway::metrics::Metrics;
use lattis_sync_gateway::server::{AppState, build_internal_router, build_router};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // Container healthcheck mode: GET /healthz on the loopback interface and exit with
    // the outcome, so slim runtime images need no curl/wget.
    if std::env::args().any(|arg| arg == "--healthcheck") {
        let listen = std::env::var("LATTIS_SYNC_LISTEN").unwrap_or_else(|_| "0.0.0.0:8787".to_string());
        let port = listen.rsplit(':').next().unwrap_or("8787");
        let url = format!("http://127.0.0.1:{port}/healthz");
        let healthy = reqwest::get(&url)
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false);
        exit(if healthy { 0 } else { 1 });
    }

    let config = match GatewayConfig::from_env() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("configuration error: {err}");
            exit(2);
        }
    };

    let verifier = match FirebaseVerifier::new(&config.firebase_project_id, &config.jwks_url) {
        Ok(verifier) => verifier,
        Err(_) => {
            eprintln!("failed to initialize the Firebase token verifier");
            exit(2);
        }
    };

    let metrics = Metrics::new();

    let bus: Option<Arc<dyn SyncBus>> = match config.bus {
        // In-memory bus exists for tests and single-process multi-replica setups; for a
        // standalone replica there is nothing to relay to.
        BusKind::Memory => None,
        BusKind::Postgres => {
            let database_url = config.database_url.clone().expect("validated in config");
            match PgBus::connect(&database_url, &config.instance_id, config.bus_outbox_retention).await {
                Ok(pg) => Some(Arc::new(pg)),
                Err(err) => {
                    eprintln!("failed to connect the postgres fan-out bus: {err}");
                    exit(2);
                }
            }
        }
        BusKind::Redis => {
            #[cfg(feature = "redis-bus")]
            {
                let redis_url = config.redis_url.clone().expect("validated in config");
                match RedisBus::new(&redis_url) {
                    Ok(redis) => Some(Arc::new(redis)),
                    Err(err) => {
                        eprintln!("failed to initialize the redis fan-out bus: {err}");
                        exit(2);
                    }
                }
            }
            #[cfg(not(feature = "redis-bus"))]
            {
                eprintln!("bus kind redis requires the `redis-bus` cargo feature");
                exit(2);
            }
        }
    };

    let hub = Hub::new(
        config.hub.clone(),
        verifier,
        bus,
        metrics,
        config.instance_id.clone(),
    );
    let relay_task = hub.spawn_bus_relay();

    let state = AppState {
        hub: hub.clone(),
        ingest_secret: config
            .ingest_secret
            .as_ref()
            .map(|secret| Arc::from(secret.as_bytes())),
        max_ingest_body_bytes: config.max_ingest_body_bytes,
    };

    let listener = match tokio::net::TcpListener::bind(&config.listen).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("failed to bind {}: {err}", config.listen);
            exit(2);
        }
    };
    tracing::info!(
        listen = %config.listen,
        instance = %config.instance_id,
        bus = hub.bus_kind(),
        "lattis sync gateway listening"
    );

    if let Some(metrics_listen) = &config.metrics_listen {
        match tokio::net::TcpListener::bind(metrics_listen).await {
            Ok(metrics_listener) => {
                let metrics_state = state.clone();
                tracing::info!(listen = %metrics_listen, "metrics/health listener listening");
                tokio::spawn(async move {
                    if let Err(err) = axum::serve(metrics_listener, build_internal_router(metrics_state)).await {
                        tracing::error!(error = %err, "metrics listener failed");
                    }
                });
            }
            Err(err) => {
                eprintln!("failed to bind metrics listener {metrics_listen}: {err}");
                exit(2);
            }
        }
    }

    #[cfg(feature = "quic")]
    if let Some(quic_config) = lattis_sync_gateway::quic::QuicServerConfig::from_env() {
        let quic_hub = hub.clone();
        tokio::spawn(async move {
            if let Err(err) = lattis_sync_gateway::quic::run_quic_endpoint(quic_hub, quic_config).await {
                tracing::error!(error = %err, "quic endpoint failed");
            }
        });
    }

    // Graceful shutdown mirrors server.ts: close every session with 1001, stop accepting,
    // then exit. Sessions not yet authenticated get the same treatment.
    let shutdown_hub = hub.clone();
    let shutdown_signal = async move {
        let ctrl_c = tokio::signal::ctrl_c();
        #[cfg(unix)]
        let mut sigterm = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(stream) => Some(stream),
            Err(_) => None,
        };
        #[cfg(not(unix))]
        let sigterm: Option<()> = None;

        tokio::select! {
            _ = ctrl_c => {}
            _ = async {
                #[cfg(unix)]
                if let Some(stream) = sigterm.as_mut() {
                    stream.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
                #[cfg(not(unix))]
                {
                    let _ = sigterm;
                    std::future::pending::<()>().await;
                }
            } => {}
        }
        tracing::info!("shutting down lattis sync gateway cleanly");
        shutdown_hub.shutdown();
    };

    if let Err(err) = axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown_signal)
        .await
    {
        tracing::error!(error = %err, "main listener failed");
        exit(1);
    }

    if let Some(relay) = relay_task {
        relay.abort();
    }
}
