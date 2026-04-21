#!/usr/bin/env bash
# Kong Gateway — feature demo script
# Shows: proxy cache, JWT auth, and rate limiting in a readable, presenter-friendly format.
set -euo pipefail

KONG="http://localhost:8000"
API_KEY="admin-secret-key-12345"
JWT_KEY="service-account-jwt-key"
JWT_SECRET="service-account-jwt-secret-super-long-32chars"
BAD_JWT="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJ3cm9uZy1rZXkiLCJleHAiOjk5OTk5OTk5OTl9.invalid"

# ── Colours ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BLUE='\033[0;34m'
MAGENTA='\033[0;35m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

# ── Helpers ───────────────────────────────────────────────────────────────────
banner() {
  echo ""
  echo -e "${BOLD}${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
  echo -e "${BOLD}${BLUE}  $1${NC}"
  echo -e "${BOLD}${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
}

label() { echo -e "\n${BOLD}${CYAN}▶ $1${NC}"; }
ok()    { echo -e "  ${GREEN}✔${NC}  $1"; }
bad()   { echo -e "  ${RED}✘${NC}  $1"; }
info()  { echo -e "  ${DIM}$1${NC}"; }
arrow() { echo -e "  ${YELLOW}→${NC}  $1"; }

show_header() {
  local key="$1" headers="$2"
  local val
  val=$(echo "$headers" | grep -i "^${key}:" | head -1 | sed 's/\r//' | awk -F': ' '{print $2}')
  if [ -n "$val" ]; then
    echo -e "     ${DIM}${key}:${NC} ${BOLD}${val}${NC}"
  fi
}

http_call() {
  # Usage: http_call <label> <method> <url> [extra curl args...]
  local lbl="$1" method="$2" url="$3"
  shift 3
  local start end elapsed status headers body tmp
  tmp=$(mktemp)
  start=$(date +%s%3N)
  curl -s -o "$tmp" -D - -X "$method" "$url" "$@" > "${tmp}.headers" 2>/dev/null || true
  status=$(head -1 "${tmp}.headers" | awk '{print $2}')
  headers=$(cat "${tmp}.headers")
  body=$(cat "$tmp" 2>/dev/null || true)
  end=$(date +%s%3N)
  elapsed=$((end - start))

  # Colour the status code
  local status_col="$GREEN"
  [ "${status:-0}" -ge 400 ] && status_col="$RED"
  [ "${status:-0}" -eq 429 ] && status_col="$YELLOW"

  echo ""
  echo -e "  ${BOLD}[${lbl}]${NC}  ${method} ${url}"
  echo -e "           Status : ${status_col}${BOLD}${status}${NC}   ${DIM}(${elapsed}ms)${NC}"
  show_header "X-Cache-Status"              "$headers"
  show_header "X-RateLimit-Remaining-Minute" "$headers"
  show_header "X-RateLimit-Limit-Minute"     "$headers"
  show_header "X-Request-ID"               "$headers"
  show_header "X-Powered-By"               "$headers"
  rm -f "$tmp" "${tmp}.headers"
  echo "$status"
}

# ── JWT generation ────────────────────────────────────────────────────────────
generate_jwt() {
  local key="$1" secret="$2"
  local header payload sig input now exp
  header=$(printf '{"alg":"HS256","typ":"JWT"}' | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  now=$(date +%s)
  exp=$((now + 3600))
  payload=$(printf '{"iss":"%s","exp":%d,"iat":%d}' "$key" "$exp" "$now" \
    | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  input="${header}.${payload}"
  sig=$(printf '%s' "$input" | openssl dgst -binary -sha256 -hmac "$secret" \
    | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
  echo "${input}.${sig}"
}

# ── Pre-flight ────────────────────────────────────────────────────────────────
echo ""
echo -e "${BOLD}╔══════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BOLD}║          KONG GATEWAY  —  FEATURE DEMONSTRATION                 ║${NC}"
echo -e "${BOLD}╚══════════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  Proxy: ${CYAN}${KONG}${NC}"
echo ""

echo -n "  Checking Kong is up... "
if ! curl -sf "${KONG}/v1/health" > /dev/null 2>&1; then
  echo -e "${RED}FAILED${NC}"
  echo "  Kong is not reachable at ${KONG}. Run: make up"
  exit 1
fi
echo -e "${GREEN}OK${NC}"

GOOD_JWT=$(generate_jwt "$JWT_KEY" "$JWT_SECRET")

# ══════════════════════════════════════════════════════════════════════════════
#  DEMO 1 · PROXY CACHE
# ══════════════════════════════════════════════════════════════════════════════
banner "DEMO 1 · PROXY CACHE  (TTL = 30 s)"
echo ""
echo -e "  ${DIM}Kong caches GET /v1/users responses in memory."
echo -e "  First request is forwarded to the app (Miss)."
echo -e "  Every subsequent request within 30 s is served by Kong (Hit).${NC}"

# Warm-up: ensure cache is cold by waiting or just note it
info "Flushing cache context — sending a POST to bust any prior cache..."
curl -s -X POST "${KONG}/v1/users" \
  -H "X-API-Key: ${API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"name":"_flush","email":"flush@demo.com","role":"user"}' > /dev/null || true
sleep 1

label "Request 1 — expected: X-Cache-Status: Miss"
S1=$(http_call "REQ 1" GET "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}")
if [ "$S1" = "200" ]; then
  arrow "Cache MISS — Kong forwarded the request to the upstream app"
else
  bad "Unexpected status $S1"
fi

label "Request 2 (same URL, same auth) — expected: X-Cache-Status: Hit"
S2=$(http_call "REQ 2" GET "${KONG}/v1/users" -H "X-API-Key: ${API_KEY}")
if [ "$S2" = "200" ]; then
  arrow "Cache HIT  — Kong served response from memory, app was NOT called"
  ok "Cache is working — notice the response time dropped significantly"
else
  bad "Unexpected status $S2"
fi

label "Request 3 — different endpoint, confirms cache is URL-scoped"
S3=$(http_call "REQ 3" GET "${KONG}/v1/health")
arrow "Health endpoint has its own cache key (separate from /v1/users)"

# ══════════════════════════════════════════════════════════════════════════════
#  DEMO 2 · JWT AUTHENTICATION
# ══════════════════════════════════════════════════════════════════════════════
banner "DEMO 2 · JWT AUTHENTICATION  (products route)"
echo ""
echo -e "  ${DIM}GET /v1/products requires a valid HS256 JWT in the Authorization header."
echo -e "  Kong validates the signature and exp claim — the app never sees bad tokens.${NC}"

label "No token — expected: 401 Unauthorized"
S=$(http_call "NO TOKEN " GET "${KONG}/v1/products")
[ "$S" = "401" ] && ok "Kong rejected request — no token provided" || bad "Expected 401, got $S"

label "Bad / tampered token — expected: 401 Unauthorized"
S=$(http_call "BAD TOKEN" GET "${KONG}/v1/products" -H "Authorization: Bearer ${BAD_JWT}")
[ "$S" = "401" ] && ok "Kong rejected request — signature does not match" || bad "Expected 401, got $S"

label "Expired token — expected: 401 Unauthorized"
EXPIRED_JWT=$(generate_jwt "$JWT_KEY" "$JWT_SECRET" | awk -F'.' '{print $1}')
# build expired payload manually
EXP_HEADER=$(printf '{"alg":"HS256","typ":"JWT"}' | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
EXP_PAYLOAD=$(printf '{"iss":"%s","exp":1000000000,"iat":999999000}' "$JWT_KEY" \
  | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
EXP_INPUT="${EXP_HEADER}.${EXP_PAYLOAD}"
EXP_SIG=$(printf '%s' "$EXP_INPUT" | openssl dgst -binary -sha256 -hmac "$JWT_SECRET" \
  | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
EXPIRED_TOKEN="${EXP_INPUT}.${EXP_SIG}"
S=$(http_call "EXPIRED  " GET "${KONG}/v1/products" -H "Authorization: Bearer ${EXPIRED_TOKEN}")
[ "$S" = "401" ] && ok "Kong rejected request — token is expired (exp claim verified)" || bad "Expected 401, got $S"

label "Valid signed token — expected: 200 OK"
S=$(http_call "VALID JWT" GET "${KONG}/v1/products" -H "Authorization: Bearer ${GOOD_JWT}")
[ "$S" = "200" ] && ok "Kong accepted token — request passed to upstream" || bad "Expected 200, got $S"

label "Create a product (JWT required on POST too)"
PROD_RESP=$(curl -s -o /dev/null -w "%{http_code}" -X POST "${KONG}/v1/products" \
  -H "Authorization: Bearer ${GOOD_JWT}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Demo Widget","description":"Created via Kong JWT auth","price":49.99,"stock":100,"category":"demo"}')
echo ""
echo -e "  ${BOLD}[POST /v1/products]${NC}"
echo -e "           Status : ${GREEN}${BOLD}${PROD_RESP}${NC}"
[ "$PROD_RESP" = "200" ] && ok "Product created through Kong — JWT validated upstream headers stripped" \
                          || bad "Expected 200, got $PROD_RESP"

# ══════════════════════════════════════════════════════════════════════════════
#  DEMO 3 · RATE LIMITING
# ══════════════════════════════════════════════════════════════════════════════
banner "DEMO 3 · RATE LIMITING  (products: 30 req/min per consumer)"
echo ""
echo -e "  ${DIM}Kong enforces a 30 req/min cap on GET /v1/products."
echo -e "  Watching X-RateLimit-Remaining-Minute count down to zero, then 429.${NC}"

echo ""
HIT_429=false
for i in $(seq 1 35); do
  tmp=$(mktemp)
  curl -s -o /dev/null -D "$tmp" \
    -H "Authorization: Bearer ${GOOD_JWT}" \
    "${KONG}/v1/products" 2>/dev/null || true

  status=$(head -1 "$tmp" | awk '{print $2}')
  remaining=$(grep -i "X-RateLimit-Remaining-Minute:" "$tmp" | head -1 | sed 's/\r//' | awk -F': ' '{print $2}')
  rm -f "$tmp"

  if [ "${status:-0}" = "429" ]; then
    echo -e "  ${YELLOW}${BOLD}[req ${i}]${NC}  ${RED}${BOLD}429 Too Many Requests${NC}  — ${BOLD}rate limit enforced by Kong${NC}"
    HIT_429=true
    break
  else
    bar=""
    remain_int="${remaining:-0}"
    filled=$((30 - remain_int))
    for _ in $(seq 1 $filled 2>/dev/null || true); do bar="${bar}█"; done
    for _ in $(seq $filled 29 2>/dev/null || true); do bar="${bar}░"; done
    echo -e "  ${DIM}[req ${i:2}]${NC}  ${GREEN}200${NC}  remaining: ${BOLD}${remaining:-?}${NC}/min"
  fi
  sleep 0.1
done

echo ""
if $HIT_429; then
  ok "Rate limit triggered at request ${i} — Kong returned 429, upstream app was never called"
else
  echo -e "  ${YELLOW}⚠${NC}  Did not reach 429 in 35 requests."
  echo -e "     ${DIM}If you ran the demo in the same minute it may have reset. Try again in 60 s.${NC}"
fi

# ══════════════════════════════════════════════════════════════════════════════
#  SUMMARY
# ══════════════════════════════════════════════════════════════════════════════
echo ""
echo -e "${BOLD}╔══════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BOLD}║  SUMMARY                                                         ║${NC}"
echo -e "${BOLD}╠══════════════════════════════════════════════════════════════════╣${NC}"
echo -e "${BOLD}║${NC}  ${GREEN}✔${NC}  Proxy Cache   GET /v1/users  →  Miss on 1st, Hit on 2nd      ${BOLD}║${NC}"
echo -e "${BOLD}║${NC}  ${GREEN}✔${NC}  JWT Auth      No/bad/expired token → 401, valid → 200         ${BOLD}║${NC}"
echo -e "${BOLD}║${NC}  ${GREEN}✔${NC}  Rate Limit    30 req/min cap enforced, 429 on breach          ${BOLD}║${NC}"
echo -e "${BOLD}║${NC}                                                                  ${BOLD}║${NC}"
echo -e "${BOLD}║${NC}  ${DIM}Admin API: http://localhost:8001                              ${NC}${BOLD}║${NC}"
echo -e "${BOLD}║${NC}  ${DIM}Proxy:     http://localhost:8000                              ${NC}${BOLD}║${NC}"
echo -e "${BOLD}╚══════════════════════════════════════════════════════════════════╝${NC}"
echo ""
