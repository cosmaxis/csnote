#!/usr/bin/env bash
set -euo pipefail

# Allow ~/.bashrc exports to apply in non-interactive bash invocations.
if [ -f "$HOME/.bashrc" ]; then
  sed -i -E \
    -e '/case \$- in/,/esac/d' \
    -e '/^[[:space:]]*(\[\[?[[:space:]]*-z[[:space:]]*"?\$(\{PS1[^}]*\}|PS1)"?[[:space:]]*\]\]?|\[\[[[:space:]]*\$-[[:space:]]*!=[[:space:]]*\*i\*[[:space:]]*\]\])[[:space:]]*&&[[:space:]]*return([[:space:]]+[0-9]+)?[[:space:]]*;?[[:space:]]*$/d' \
    "$HOME/.bashrc" 2>/dev/null || true
fi

persist_path_in_bashrc() {
  local line="export PATH=\"$1:\$PATH\""
  touch "$HOME/.bashrc"
  if [ "$(head -n 1 "$HOME/.bashrc" 2>/dev/null || true)" != "$line" ]; then
    local tmp
    tmp="$(mktemp)"
    {
      printf '%s\n' "$line"
      grep -vxF "$line" "$HOME/.bashrc" || true
    } > "$tmp"
    cat "$tmp" > "$HOME/.bashrc"
    rm -f "$tmp"
  fi
}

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
  if ! nvm use 24 >/dev/null 2>&1 || ! node_meets_requirement; then
    nvm install 24
    nvm use 24 >/dev/null
  fi
  nvm alias default 24 >/dev/null
  set -u

  if ! ([ "$NVM_DIR" = "/opt/nvm" ] && [ -x /opt/nvm/current/bin/node ] && echo ":$PATH:" | grep -q ":/opt/nvm/current/bin:"); then
    NODE_BIN="$(dirname "$(command -v node)")"
    persist_path_in_bashrc "$NODE_BIN"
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
if [ -z "$PG_BIN" ] && command -v apt-get >/dev/null 2>&1; then
  if [ "$(id -u)" -eq 0 ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends postgresql
    PG_BIN="$(find_pg_bin || true)"
  elif command -v sudo >/dev/null 2>&1 && sudo -n apt-get --version >/dev/null 2>&1; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends postgresql
    PG_BIN="$(find_pg_bin || true)"
  fi
fi

PG_OS_USER=""
if [ -n "$PG_BIN" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    for candidate in postgres nobody; do
      if id -u "$candidate" >/dev/null 2>&1; then
        PG_OS_USER="$candidate"
        break
      fi
    done
    if [ -z "$PG_OS_USER" ]; then
      echo "WARN: skipping local PostgreSQL setup (no non-root OS user available)." >&2
      PG_BIN=""
    else
      PG_BASE_DIR="/var/lib/postgresql"
      [ -d "$PG_BASE_DIR" ] || PG_BASE_DIR="/tmp"
      PGDATA="$PG_BASE_DIR/csnote-pgdata"
      PGLOG="$PG_BASE_DIR/csnote-pg.log"
      mkdir -p "$PGDATA"
      touch "$PGLOG"
      chown -R "$PG_OS_USER:$(id -gn "$PG_OS_USER")" "$PGDATA" "$PGLOG"
      chmod 700 "$PGDATA"
    fi
  else
    PGDATA="$HOME/.local/share/csnote-pgdata"
    PGLOG="$HOME/.local/share/csnote-pg.log"
    mkdir -p "$HOME/.local/share"
  fi
fi

run_as_pg_user() {
  if [ -n "$PG_OS_USER" ]; then
    if command -v runuser >/dev/null 2>&1; then
      (cd /tmp && runuser -u "$PG_OS_USER" -- "$@")
    else
      local cmd=""
      printf -v cmd '%q ' "$@"
      (cd /tmp && su -s /bin/sh "$PG_OS_USER" -c "$cmd")
    fi
  else
    "$@"
  fi
}

if [ -n "$PG_BIN" ]; then
  if [ ! -f "$PGDATA/PG_VERSION" ]; then
    run_as_pg_user "$PG_BIN/initdb" -D "$PGDATA" -U csnote --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null
    cat >> "$PGDATA/postgresql.conf" <<'EOF'
listen_addresses = '127.0.0.1'
port = 5432
unix_socket_directories = '/tmp'
EOF
  fi

  if ! run_as_pg_user "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    if ! "$PG_BIN/pg_isready" -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
      run_as_pg_user "$PG_BIN/pg_ctl" -D "$PGDATA" -l "$PGLOG" start >/dev/null
    fi
  fi

  if run_as_pg_user "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    "$PG_BIN/psql" -h 127.0.0.1 -p 5432 -U csnote -d postgres -c "ALTER USER csnote WITH PASSWORD 'csnote';" >/dev/null
    "$PG_BIN/psql" -h 127.0.0.1 -p 5432 -U csnote -d postgres -tc "SELECT 1 FROM pg_database WHERE datname = 'csnote_test'" \
      | grep -q 1 || "$PG_BIN/createdb" -h 127.0.0.1 -p 5432 -U csnote -O csnote csnote_test
  fi
fi
