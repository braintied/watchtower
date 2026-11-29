#!/usr/bin/env bash
# Apply migrations/*.sql in order, once each, tracked in
# watchtower.schema_migrations. Safe to run on every start.
#
#   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres scripts/migrate.sh
#
# Compose runs this as the `migrate` service before the server starts.
# A database created by Watchtower 8.x (001 applied by initdb, no
# tracking table) is detected and 001 is recorded, not re-run.
set -euo pipefail

DIR="${MIGRATIONS_DIR:-$(cd "$(dirname "$0")/.." && pwd)/migrations}"
export PGOPTIONS="${PGOPTIONS:--c client_min_messages=warning}"
PSQL=(psql -X -q -v ON_ERROR_STOP=1)
[ -n "${DATABASE_URL:-}" ] && PSQL+=("$DATABASE_URL")

"${PSQL[@]}" <<'SQL'
CREATE SCHEMA IF NOT EXISTS watchtower;
CREATE TABLE IF NOT EXISTS watchtower.schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO watchtower.schema_migrations (name)
SELECT '001_init.sql'
 WHERE to_regclass('watchtower.coding_sessions') IS NOT NULL
ON CONFLICT DO NOTHING;
SQL

applied=0
for f in "$DIR"/*.sql; do
  name=$(basename "$f")
  done_already=$("${PSQL[@]}" -tA -c "SELECT 1 FROM watchtower.schema_migrations WHERE name = '$name'")
  if [ "$done_already" = "1" ]; then
    continue
  fi
  echo "watchtower migrate: applying $name"
  { cat "$f"; printf "\nINSERT INTO watchtower.schema_migrations (name) VALUES ('%s');\n" "$name"; } \
    | "${PSQL[@]}" --single-transaction -f -
  applied=$((applied + 1))
done
"${PSQL[@]}" -c "NOTIFY pgrst, 'reload schema';" >/dev/null
echo "watchtower migrate: $applied applied, schema current"
