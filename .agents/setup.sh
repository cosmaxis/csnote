#!/usr/bin/env bash
set -euo pipefail

# Allow ~/.bashrc exports to apply in non-interactive bash invocations.
if [ -f "$HOME/.bashrc" ]; then
  sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
fi

# Ensure Node.js >= 24.12.0 via nvm when available.
node_meets_requirement() {
  command -v node >/dev/null 2>&1 && node -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 24 || (maj === 24 && min >= 12) ? 0 : 1);
  '
}

NVM_SH=""
for candidate in "${NVM_DIR:-}" "/opt/nvm" "$HOME/.nvm"; do
  if [ -n "$candidate" ] && [ -s "$candidate/nvm.sh" ]; then
    export NVM_DIR="$candidate"
    NVM_SH="$candidate/nvm.sh"
    break
  fi
done

if ! node_meets_requirement && [ -n "$NVM_SH" ]; then
  set +u
  export NVM_SYMLINK_CURRENT=true
  # shellcheck disable=SC1090
  source "$NVM_SH"
  if ! nvm use 24 >/dev/null 2>&1; then
    nvm install 24
    nvm use 24 >/dev/null
  fi
  nvm alias default 24 >/dev/null
  set -u

  if [ -f "$HOME/.bashrc" ]; then
    if ! ([ "$NVM_DIR" = "/opt/nvm" ] && [ -x /opt/nvm/current/bin/node ] && echo ":$PATH:" | grep -q ":/opt/nvm/current/bin:"); then
      NODE_BIN="$(dirname "$(command -v node)")"
      LINE="export PATH=\"$NODE_BIN:\$PATH\""
      grep -qxF "$LINE" "$HOME/.bashrc" || echo "$LINE" >> "$HOME/.bashrc"
    fi
  fi
fi

if ! node_meets_requirement; then
  echo "ERROR: Node.js >= 24.12.0 is required (found: $(node -v 2>/dev/null || echo 'none'))." >&2
  exit 1
fi

# Install project dependencies reproducibly.
npm ci

# Ensure local PostgreSQL is available for integration tests
# (CSNOTE_TEST_POSTGRES=1 DATABASE_URL=postgresql://csnote:csnote@127.0.0.1:5432/csnote_test npm test).
find_pg_bin() {
  local latest=""
  latest="$(ls /usr/lib/postgresql/*/bin/initdb 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$latest" ]; then
    dirname "$latest"
    return 0
  fi
  if command -v initdb >/dev/null 2>&1; then
    dirname "$(command -v initdb)"
    return 0
  fi
  return 1
}

PG_BIN="$(find_pg_bin || true)"
if [ -z "$PG_BIN" ] && command -v apt-get >/dev/null 2>&1 && sudo -n apt-get --version >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends postgresql
  PG_BIN="$(find_pg_bin || true)"
fi

if [ -n "$PG_BIN" ]; then
  PGDATA="$HOME/.local/share/csnote-pgdata"
  PGLOG="$HOME/.local/share/csnote-pg.log"
  mkdir -p "$HOME/.local/share"

  if [ ! -f "$PGDATA/PG_VERSION" ]; then
    "$PG_BIN/initdb" -D "$PGDATA" -U csnote --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null
    cat >> "$PGDATA/postgresql.conf" <<'EOF'
listen_addresses = '127.0.0.1'
port = 5432
unix_socket_directories = '/tmp'
EOF
  fi

  if ! "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    if ! "$PG_BIN/pg_isready" -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
      "$PG_BIN/pg_ctl" -D "$PGDATA" -l "$PGLOG" start >/dev/null
    fi
  fi

  if "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    "$PG_BIN/psql" -h 127.0.0.1 -p 5432 -U csnote -d postgres -c "ALTER USER csnote WITH PASSWORD 'csnote';" >/dev/null
    "$PG_BIN/psql" -h 127.0.0.1 -p 5432 -U csnote -d postgres -tc "SELECT 1 FROM pg_database WHERE datname = 'csnote_test'" \
      | grep -q 1 || "$PG_BIN/createdb" -h 127.0.0.1 -p 5432 -U csnote -O csnote csnote_test
  fi
fi
