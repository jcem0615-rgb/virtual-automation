#!/bin/bash
# The people on the floors. Everything else each suite makes for itself.
set -e
. "$(dirname "$0")/env.sh"
cd "$REPO/backend"
psql -q -c "DELETE FROM sessions; DELETE FROM user_businesses; DELETE FROM users;" >/dev/null
# Two floors come from the seed; make sure they are there.
psql -tAqc "SELECT count(*) FROM businesses" | grep -q '^[1-9]' || \
  psql -q -f "$REPO/database/seed.sql" >/dev/null
mk() { node scripts/create-user.js "$@" >/dev/null 2>&1 || true; }
mk --email rhea@elecfix.ph   --name "Rhea Delgado" --password "$PW" --business BIZ_ELEC  --role owner
mk --email review@elecfix.ph --name "Reviewer"     --password "$PW" --business BIZ_ELEC  --role reviewer
mk --email jonas@itsol.ph    --name "Jonas Uy"     --password "$PW" --business BIZ_ITSOL --role owner
mk --email boss@virtualoffice.ph --name "Operator" --password "$PW" --platform-owner
echo "fixtures: $(psql -tAqc 'SELECT count(*) FROM users') accounts, $(psql -tAqc 'SELECT count(*) FROM businesses') floors"
