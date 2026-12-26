#!/bin/bash
# Everything, in order. Each suite resets the data it needs itself.
. "$(dirname "$0")/env.sh"
cd "$TESTDIR"
./db.sh >/dev/null && ./fixtures.sh && ./serve.sh || exit 1
# The mocks run inside each suite that needs them, so nothing is shared.
SUITES="$@"
[ -z "$SUITES" ] && SUITES="gate.mjs owner.mjs ownership.mjs closing.mjs \
  workflow.mjs memory.mjs customers.mjs password.mjs handover.mjs \
  markets.mjs send.mjs \
  desk.mjs setup.mjs tls.mjs security.mjs retention.mjs pwa.mjs"
total_pass=0; total_fail=0; failed_suites=""
for s in $SUITES; do
  echo ""; echo "═══ $s ═══"
  out=$(timeout 300 node "$s" 2>&1); echo "$out"
  line=$(echo "$out" | grep -oE '[0-9]+ passed, [0-9]+ failed' | tail -1)
  p=$(echo "$line" | grep -oE '^[0-9]+'); f=$(echo "$line" | grep -oE '[0-9]+ failed' | grep -oE '[0-9]+')
  total_pass=$((total_pass + ${p:-0})); total_fail=$((total_fail + ${f:-0}))
  [ "${f:-1}" != "0" ] && failed_suites="$failed_suites $s"
done
echo ""; echo "════════════════════════════════════"
echo "TOTAL: $total_pass passed, $total_fail failed"
[ -n "$failed_suites" ] && echo "suites with failures:$failed_suites"
