#!/usr/bin/env bash
# Live backend demo: lookup outcomes, an exactly-once payment, and the safety checks.
# Needs the API (4000), gateway (4100) and worker running; see README "Running the whole system".
# Run:  bash scripts/demo-backend.sh        (press Enter between steps)
set -u
API=${API:-http://localhost:4000}
GW=${GW:-http://localhost:4100}
ORIGIN=${WEB_ORIGIN:-http://localhost:5173}
JAR=$(mktemp)
trap 'rm -f "$JAR"' EXIT

step() { printf '\n\033[1;33m== %s\033[0m\n' "$1"; read -r -p "(Enter) " _ </dev/tty || true; }
show() { printf '\033[2m$ %s\033[0m\n' "$*"; }
get() {
  show "GET $1"
  local out code
  out=$(curl -s -b "$JAR" -c "$JAR" -w '\n%{http_code}' "$API$1")
  code=${out##*$'\n'}
  printf '%s\n' "${out%$'\n'*}" | jq -C . 2>/dev/null || printf '%s\n' "${out%$'\n'*}"
  echo "   -> HTTP $code"
}
csrf() { awk '$6=="pcs_csrf"{print $7}' "$JAR"; }
post() { # post PATH JSON [extra curl args...]
  local path=$1 body=$2; shift 2
  show "POST $path $body"
  curl -s -b "$JAR" -c "$JAR" -H "Content-Type: application/json" -H "Origin: $ORIGIN" \
    -H "X-CSRF-Token: $(csrf)" "$@" -d "$body" -w '\n   -> HTTP %{http_code}\n' "$API$path"
}

step "1. Health: API checks Postgres and Redis"
get /health

step "2. Lookup returns five distinct outcomes (F1, T2)"
get "/api/lookup?q=ABC1234&state=MO"      # found, with late fee breakdown
get "/api/lookup?q=A8C1234&state=MO"      # near_match: 8 typed for B
get "/api/lookup?q=XYZ789&state=IL"       # no_open_citations
get "/api/lookup?q=QQQ999&state=MO"       # unknown_identifier
get "/api/lookup?q=1HGCM82643A004352"     # invalid_format: bad VIN check digit (422)

step "3. Pay ticket T00012346 (\$25): card goes to the gateway, only a token reaches the API"
CITATION=5c0d7e1a-3b2f-4d6a-8e90-000000000002
AMOUNT=$(curl -s "$API/api/citations/$CITATION" | jq .citation.amountCents)
echo "amount due now: $AMOUNT cents"
show "POST $GW/v1/tokens (test card 4242...)"
TOKEN=$(curl -s -X POST "$GW/v1/tokens" -H "Content-Type: application/json" \
  -d '{"number":"4242424242424242","expMonth":12,"expYear":2030,"cvc":"123"}' | jq -r .token)
echo "token: $TOKEN"
KEY=$(cat /proc/sys/kernel/random/uuid)
BODY="{\"citationId\":\"$CITATION\",\"amountCents\":$AMOUNT,\"token\":\"$TOKEN\",\"payer\":{\"name\":\"Pat Resident\",\"email\":\"pat@example.com\",\"address\":{\"line1\":\"1200 Market St\",\"city\":\"St. Louis\",\"state\":\"MO\",\"postalCode\":\"63103\"}}}"
RES=$(post /api/payments "$BODY" -H "Idempotency-Key: $KEY"); echo "$RES"
PAYMENT=$(echo "$RES" | grep -o '"paymentId":"[^"]*"' | cut -d'"' -f4)
echo "payment id: $PAYMENT"

step "4. Poll status: the worker charges the gateway, then a receipt"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  STATE=$(curl -s "$API/api/payments/$PAYMENT" | jq -r .state)
  echo "state: $STATE"; [ "$STATE" = succeeded ] || [ "$STATE" = failed ] && break; sleep 1
done
get "/api/payments/$PAYMENT"

step "5. Retry with the same Idempotency-Key: same payment, no second charge (F2, T5)"
post /api/payments "$BODY" -H "Idempotency-Key: $KEY"
show "gateway ledger entries for this payment:"
curl -s -H "Authorization: Bearer ${GATEWAY_API_KEY:-dev-only-gateway-key}" "$GW/v1/ledger" \
  | jq "[.[] | select(.idempotencyKey==\"$PAYMENT\")] | length"

step "6. Same key, different body -> 422; new key for a paid ticket -> 409"
post /api/payments "${BODY/Pat Resident/Someone Else}" -H "Idempotency-Key: $KEY"
post /api/payments "$BODY" -H "Idempotency-Key: $(cat /proc/sys/kernel/random/uuid)"

step "7. Security: no CSRF token -> 403; staff route as guest -> 401; forged webhook -> 401"
show "POST /api/auth/sign-in without X-CSRF-Token"
curl -s -b "$JAR" -H "Content-Type: application/json" -d '{"email":"x@example.com","password":"x"}' \
  -w '\n   -> HTTP %{http_code}\n' "$API/api/auth/sign-in"
get "/api/staff/citations?ticketNo=T00012345"
show "POST /api/webhooks/gateway with a bad signature"
curl -s -H "Content-Type: application/json" -H "Gateway-Signature: t=1,v1=$(printf '0%.0s' {1..64})" \
  -d '{}' -w '\n   -> HTTP %{http_code}\n' "$API/api/webhooks/gateway"

step "8. Staff sign in and see the payment with its audit trail (F3)"
post /api/auth/sign-in '{"email":"staff@example.com","password":"staff-pass-1234"}'
get "/api/staff/citations?ticketNo=T00012346"

step "9. Rate limit: 10 lookups a minute per client, the 11th gets 429"
DEMO_IP="203.0.113.$((RANDOM % 250 + 1))"   # one fresh client for this run
for i in $(seq 1 11); do
  printf 'lookup %2d -> HTTP %s\n' "$i" \
    "$(curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: $DEMO_IP" "$API/api/lookup?q=QQQ999&state=MO")"
done
echo; echo "Done."
