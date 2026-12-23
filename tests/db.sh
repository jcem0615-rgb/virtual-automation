#!/bin/bash
# Stand up a Postgres nobody else is using, and put the schema on it.
set -e
. "$(dirname "$0")/env.sh"
PGD=/var/lib/postgresql/votest
if ! pg_isready -h 127.0.0.1 -p 5433 >/dev/null 2>&1; then
  rm -rf "$PGD"; mkdir -p "$PGD"; chown postgres:postgres "$PGD"
  su postgres -c "/usr/lib/postgresql/16/bin/initdb -D $PGD -U office --auth=trust" >/dev/null
  su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D $PGD -o '-p 5433 -c listen_addresses=127.0.0.1' -l /tmp/pg.log start" >/dev/null
  for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -p 5433 >/dev/null 2>&1 && break; sleep 1; done
  psql -d postgres -c "CREATE DATABASE virtual_office OWNER office" >/dev/null
  psql -d postgres -c "ALTER USER office PASSWORD 'office'" >/dev/null
fi
psql -q -v ON_ERROR_STOP=1 -f "$REPO/database/schema.sql" >/dev/null
echo "database ready"
