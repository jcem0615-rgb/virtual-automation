#!/bin/bash
# The backend under test, pointed at the mocks instead of the real platforms.
. "$(dirname "$0")/env.sh"
pkill -f "node server.js" >/dev/null 2>&1; sleep 0.5
cd "$REPO/backend"
export META_GRAPH_URL=$MOCKS SHOPEE_HOST=$MOCKS \
       TIKTOK_SHOP_HOST=$MOCKS TIKTOK_CONTENT_HOST=$MOCKS \
       MODEL_BASE_URL=$MOCKS EMAIL_API_URL=$MOCKS/email/send \
       EMAIL_API_KEY=k EMAIL_FROM=shop@example.ph
# No N8N_* webhooks are set on purpose: that is what makes dispatch fall
# through to the in-process senders, which is what these suites are testing.
setsid nohup node server.js > /tmp/vo.log 2>&1 </dev/null &
for i in $(seq 1 40); do
  curl -sf -o /dev/null --max-time 2 "$API/api/health" && { echo "backend up"; exit 0; }
  sleep 0.5
done
echo "backend FAILED to start"; tail -20 /tmp/vo.log; exit 1
