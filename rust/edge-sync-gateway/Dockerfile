# syntax=docker/dockerfile:1

# ---------- build ----------
FROM rust:1.94-bookworm AS build
WORKDIR /crate

# Cache the dependency build: manifests first, a stub lib/bin, fetch + build deps,
# then swap in the real sources.
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && \
    echo 'pub fn stub() {}' > src/lib.rs && \
    echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked 2>/dev/null || true

COPY src ./src
# Touch so cargo rebuilds the crate itself even if the mtimes look unchanged.
RUN touch src/lib.rs src/main.rs && cargo build --release --locked

# ---------- runtime ----------
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home /nonexistent lattis

COPY --from=build /crate/target/release/lattis-sync-gateway /usr/local/bin/lattis-sync-gateway

USER lattis
EXPOSE 8787

# All configuration is environment-driven; see README.md / DEPLOYMENT.md.
ENV LATTIS_SYNC_LISTEN=0.0.0.0:8787

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s \
    CMD ["/usr/local/bin/lattis-sync-gateway", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/lattis-sync-gateway"]
