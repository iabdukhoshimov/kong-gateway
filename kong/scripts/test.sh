#!/usr/bin/env bash
# Quick smoke-test of all Kong routes
set -euo pipefail

KONG="http://localhost:8000"
API_KEY="admin-secret-key-12345"
JWT_KEY="service-account-jwt-key"
JWT_SECRET="service-account-jwt-secret-super-long-32chars"

RED='\033[0;31m'; GREEN='\033[0;32m'; CYAN='\033[0;36m'; NC='\033[0m'

ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
fail() { echo -e "${RED}[FAIL]${NC} $1"; }
info() { echo -e "${CYAN}==>${NC} $1"; }

# ── JWT generation (requires python3 or openssl) ─────────────────────────────
generate_jwt() {
  HEADER=$(printf '{"alg":"HS256","typ":"JWT"}' | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  NOW=$(date +%s)
  EXP=$((NOW + 3600))
  PAYLOAD=$(printf '{"iss":"%s","exp":%d,"iat":%d}' "$JWT_KEY" "$EXP" "$NOW" \
    | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  SIGNING_INPUT="${HEADER}.${PAYLOAD}"
  SIG=$(printf '%s' "$SIGNING_INPUT" \
    | openssl dgst -binary -sha256 -hmac "$JWT_SECRET" \
    | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  echo "${SIGNING_INPUT}.${SIG}"
}

JWT=$(generate_jwt)

# ── Tests ────────────────────────────────────────────────────────────────────

info "1. Health check (public)"
STATUS=$(curl -so /dev/null -w "%{http_code}" "${KONG}/v1/health")
[ "$STATUS" = "200" ] && ok "GET /v1/health → $STATUS" || fail "GET /v1/health → $STATUS"

info "2. Users — no auth (expect 401)"
STATUS=$(curl -so /dev/null -w "%{http_code}" "${KONG}/v1/users")
[ "$STATUS" = "401" ] && ok "GET /v1/users (no key) → $STATUS" || fail "GET /v1/users (no key) → $STATUS"

info "3. Users — valid API key"
STATUS=$(curl -so /dev/null -w "%{http_code}" "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}")
[ "$STATUS" = "200" ] && ok "GET /v1/users → $STATUS" || fail "GET /v1/users → $STATUS"

info "4. Create user via Kong"
BODY='{"name":"Dave","email":"dave@example.com","role":"user"}'
RESP=$(curl -s -w "\n%{http_code}" -X POST "${KONG}/v1/users" \
  -H "X-API-Key: ${API_KEY}" -H "Content-Type: application/json" -d "$BODY")
STATUS=$(echo "$RESP" | tail -1)
[ "$STATUS" = "200" ] && ok "POST /v1/users → $STATUS" || fail "POST /v1/users → $STATUS"

info "5. Products — no JWT (expect 401)"
STATUS=$(curl -so /dev/null -w "%{http_code}" "${KONG}/v1/products")
[ "$STATUS" = "401" ] && ok "GET /v1/products (no JWT) → $STATUS" || fail "GET /v1/products (no JWT) → $STATUS"

info "6. Products — valid JWT"
STATUS=$(curl -so /dev/null -w "%{http_code}" "${KONG}/v1/products" \
  -H "Authorization: Bearer ${JWT}")
[ "$STATUS" = "200" ] && ok "GET /v1/products → $STATUS" || fail "GET /v1/products → $STATUS"

info "7. Create product via Kong"
BODY='{"name":"Monitor","description":"4K display","price":699.99,"stock":25,"category":"electronics"}'
RESP=$(curl -s -w "\n%{http_code}" -X POST "${KONG}/v1/products" \
  -H "Authorization: Bearer ${JWT}" -H "Content-Type: application/json" -d "$BODY")
STATUS=$(echo "$RESP" | tail -1)
[ "$STATUS" = "200" ] && ok "POST /v1/products → $STATUS" || fail "POST /v1/products → $STATUS"

info "8. Rate-limit headers present"
HEADERS=$(curl -sI "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}")
echo "$HEADERS" | grep -i "X-RateLimit" && ok "Rate-limit headers visible" || fail "Rate-limit headers missing"

info "9. Correlation-ID header present"
HEADERS=$(curl -sI "${KONG}/v1/health")
echo "$HEADERS" | grep -i "X-Request-ID" && ok "X-Request-ID present" || fail "X-Request-ID missing"

info "10. Response transformer headers present"
HEADERS=$(curl -sI "${KONG}/v1/health")
echo "$HEADERS" | grep -i "X-Powered-By" && ok "X-Powered-By: Kong present" || fail "X-Powered-By missing"

info "11. Proxy cache — second GET should return cache hit"
curl -so /dev/null "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}"
HEADERS=$(curl -sI "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}")
echo "$HEADERS" | grep -i "X-Cache-Status" && ok "Cache header present" || fail "Cache header missing (may be miss on first run)"

echo ""
echo "All tests complete."
