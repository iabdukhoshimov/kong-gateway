# Kong Gateway — PoC

A production-shaped proof-of-concept demonstrating Kong Gateway 3.6 as a drop-in API gateway in front of a Go gRPC/REST backend. Covers proxy caching, JWT auth, API-key auth, rate limiting, load balancing, and health checks — all observable via a live demo script and a full k6 load-test suite.

---

## Architecture

```
                        ┌─────────────────────────────────────────────┐
                        │              Docker network: kong-net        │
                        │                                              │
  Client / k6           │   ┌──────────────────────────────────────┐  │
  ──────────────── :8000 ──▶│            Kong Gateway 3.6          │  │
                        │   │                                      │  │
                        │   │  Plugins (per route or global):      │  │
                        │   │  • proxy-cache   (memory, 30 s TTL)  │  │
                        │   │  • jwt           (products route)    │  │
                        │   │  • key-auth      (users route)       │  │
                        │   │  • rate-limiting (30–60 req/min)     │  │
                        │   │  • correlation-id                    │  │
                        │   │  • request/response-transformer      │  │
                        │   │  • request-size-limiting (1 MB)      │  │
                        │   └────────────────┬─────────────────────┘  │
                        │                    │                         │
                        │  /v1/*        → go-app-upstream (hash ip)   │
                        │           ┌────────┴────────┐               │
                        │           ▼                 ▼               │
                        │    ┌────────────┐   ┌────────────┐          │
                        │    │   app-1    │   │   app-2    │          │
                        │    │  Go :8080  │   │  Go :8080  │          │
                        │    └────────────┘   └────────────┘          │
                        │                                              │
                        │  /node/v1/*   → node-app-upstream (hash ip) │
                        │           ┌────────┴────────┐               │
                        │           ▼                 ▼               │
                        │    ┌────────────┐   ┌────────────┐          │
                        │    │   node-1   │   │   node-2   │          │
                        │    │  Node:3000 │   │  Node:3000 │          │
                        │    └────────────┘   └────────────┘          │
                        │                                              │
                        │  /mixed/v1/*  → mixed-upstream (round-robin)│
                        │     ┌──────┬──────┬──────┐                  │
                        │     ▼      ▼      ▼      ▼                  │
                        │  app-1  app-2  node-1  node-2               │
                        │                                              │
                        │    ┌──────────────────────────────────┐     │
                        │    │       PostgreSQL 16  :5432        │     │
                        │    │    (Kong config store)            │     │
                        │    └──────────────────────────────────┘     │
                        │                                              │
  Admin / ops    :8001 ──▶  Kong Admin API                            │
                        └─────────────────────────────────────────────┘
```

**Startup order:** `postgres` → `kong-migrations` → `kong` → `kong-bootstrap` → ready

**Load balancing:** consistent-hashing on client IP keeps requests from a single source
on one replica, so in-memory state is consistent during demos and load tests.

---

## Quick Start

**Prerequisites:** Docker, Docker Compose, `bash`, `openssl`

```bash
# 1. Start the full stack
make up

# 2. Wait ~20 s for bootstrap to finish, then run the feature demo
make demo

# 3. Run the smoke-test suite
make test
```

That's it. Kong is now listening on `http://localhost:8000`.

### Useful commands

| Command | What it does |
|---|---|
| `make up` | Build images, start all services |
| `make down` | Stop and remove containers |
| `make restart` | `down` + `up` |
| `make logs` | Follow logs for kong, app-1, app-2 |
| `make ps` | Show container status |
| `make demo` | Run the feature demo (cache / JWT / rate-limit) |
| `make test` | Run the smoke-test suite |
| `make admin-info` | Dump services, routes, plugins from Admin API |
| `make clean` | Remove containers, volumes, and images |
| `make k6` | Run all k6 scenarios (~30 min) |
| `make k6-smoke` | k6 smoke only (30 s, 2 VUs) |
| `make k6-load` | k6 load scenario (4.5 min, up to 50 VUs) |
| `make k6-stress` | k6 stress scenario (7 min, up to 300 VUs) |
| `make k6-spike` | k6 spike scenario (2.5 min, up to 500 VUs) |
| `make k6-soak` | k6 soak scenario (10 min, 20 VUs) |
| `make k6-monitor` | Load test + Docker stats CSV side by side |

---

## API Endpoints

All traffic goes through Kong on port **8000**.

### Health

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/v1/health` | None | Returns gateway + app status |
| `GET` | `/v1/ready` | None | Readiness probe |

### Users  *(Key-Auth required)*

Pass `X-API-Key: admin-secret-key-12345` on every request.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/v1/users` | List users (paginated) |
| `POST` | `/v1/users` | Create user |
| `GET` | `/v1/users/{id}` | Get user by ID |
| `PUT` | `/v1/users/{id}` | Update user |
| `DELETE` | `/v1/users/{id}` | Delete user |

**Rate limit:** 60 req/min per consumer
**Caching:** GET responses cached 30 s (`X-Cache-Status: Hit/Miss`)

### Mixed upstream — all 4 backends together  *(prefixed with `/mixed`)*

Kong can load balance across heterogeneous backends in a single upstream.
`/mixed/v1/*` routes to **all four replicas** (app-1, app-2, node-1, node-2) in
round-robin. Since the Node app includes `"runtime": "node"` in every response
and the Go app does not, you can see which backend Kong picks on each request.

```bash
# Hit the mixed upstream several times — watch "runtime" appear/disappear
for i in $(seq 1 8); do
  curl -s http://localhost:8000/mixed/v1/health | python3 -m json.tool
done
```

Same credentials and same plugins (key-auth, JWT, rate-limiting) apply.

```bash
# Mixed users (key-auth)
curl -H "X-API-Key: admin-secret-key-12345" http://localhost:8000/mixed/v1/users

# Mixed products (JWT)
curl -H "Authorization: Bearer $JWT" http://localhost:8000/mixed/v1/products
```

---

### Node.js backend  *(same auth rules, prefixed with `/node`)*

The stack runs a second backend written in Node.js (Express) alongside the Go app.
Kong routes `/node/v1/*` to the Node replicas and strips the `/node` prefix before
forwarding, so the Node app handles the same `/v1/*` paths internally.

Every Node response includes a `"runtime": "node"` field so you can see which backend
served the request.

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/node/v1/health` | None | Node health check |
| `GET` | `/node/v1/users` | API key | List users |
| `POST` | `/node/v1/users` | API key | Create user |
| `GET` | `/node/v1/users/{id}` | API key | Get user |
| `PUT` | `/node/v1/users/{id}` | API key | Update user |
| `DELETE` | `/node/v1/users/{id}` | API key | Delete user |
| `GET` | `/node/v1/products` | JWT | List products |
| `POST` | `/node/v1/products` | JWT | Create product |
| `GET` | `/node/v1/products/{id}` | JWT | Get product |
| `PUT` | `/node/v1/products/{id}` | JWT | Update product |
| `DELETE` | `/node/v1/products/{id}` | JWT | Delete product |

Same credentials, same rate limits, same proxy-cache apply to the Node routes.

```bash
# Compare Go vs Node side by side
curl -H "X-API-Key: $API_KEY" http://localhost:8000/v1/health        # Go
curl http://localhost:8000/node/v1/health                             # Node (public)
```

---

### Products  *(JWT required)*

Generate a token (see below) and pass `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/v1/products` | List products (filter by `?category=`) |
| `POST` | `/v1/products` | Create product |
| `GET` | `/v1/products/{id}` | Get product by ID |
| `PUT` | `/v1/products/{id}` | Update product |
| `DELETE` | `/v1/products/{id}` | Delete product |

**Rate limit:** 30 req/min per consumer
**Caching:** GET responses cached 30 s

---

## Credentials

| Consumer | Type | Value |
|---|---|---|
| `admin-user` | API key | `admin-secret-key-12345` |
| `service-account` | API key | `service-secret-key-67890` |
| `service-account` | JWT key | `service-account-jwt-key` |
| `service-account` | JWT secret | `service-account-jwt-secret-super-long-32chars` |

### Generate a JWT (bash)

```bash
JWT_KEY="service-account-jwt-key"
JWT_SECRET="service-account-jwt-secret-super-long-32chars"

HEADER=$(printf '{"alg":"HS256","typ":"JWT"}' | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
NOW=$(date +%s); EXP=$((NOW + 3600))
PAYLOAD=$(printf '{"iss":"%s","exp":%d,"iat":%d}' "$JWT_KEY" "$EXP" "$NOW" \
  | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
INPUT="${HEADER}.${PAYLOAD}"
SIG=$(printf '%s' "$INPUT" | openssl dgst -binary -sha256 -hmac "$JWT_SECRET" \
  | base64 | tr -d '=' | tr '/+' '_-' | tr -d '\n')
echo "${INPUT}.${SIG}"
```

---

## Example Requests

```bash
KONG="http://localhost:8000"
API_KEY="admin-secret-key-12345"

# Health (public)
curl $KONG/v1/health

# List users
curl -H "X-API-Key: $API_KEY" $KONG/v1/users

# Create a user
curl -X POST $KONG/v1/users \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Alice","email":"alice@example.com","role":"admin"}'

# List products (generate JWT first — see above)
curl -H "Authorization: Bearer $JWT" $KONG/v1/products

# Create a product
curl -X POST $KONG/v1/products \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"name":"Laptop","description":"High-end","price":1299.99,"stock":50,"category":"electronics"}'
```

Kong response headers on every request:

| Header | Value | Set by |
|---|---|---|
| `X-Cache-Status` | `Hit` / `Miss` | proxy-cache plugin |
| `X-Request-ID` | `uuid#counter` | correlation-id plugin |
| `X-Powered-By` | `Kong` | response-transformer plugin |
| `X-API-Version` | `v1` | response-transformer plugin |
| `X-RateLimit-Limit-Minute` | `60` or `30` | rate-limiting plugin |
| `X-RateLimit-Remaining-Minute` | countdown | rate-limiting plugin |

---

## Feature Demo

`make demo` runs three back-to-back demos with colour-coded terminal output:

**Demo 1 — Proxy Cache**
- Request 1 → `X-Cache-Status: Miss` (forwarded to app, ~15 ms)
- Request 2 → `X-Cache-Status: Hit` (served by Kong, ~2 ms)

**Demo 2 — JWT Authentication**
- No token → `401 Unauthorized`
- Tampered token → `401 Unauthorized`
- Expired token → `401 Unauthorized` (exp claim verified by Kong)
- Valid HS256 token → `200 OK`

**Demo 3 — Rate Limiting**
- Fires requests in a tight loop, printing `X-RateLimit-Remaining-Minute` on each
- Prints `429 Too Many Requests` when the 30 req/min cap is hit

---

## Load Testing (k6)

**Prerequisites:** [k6](https://k6.io/docs/getting-started/installation/) installed locally

### Run a single scenario

```bash
# Quick sanity check — 2 VUs, 30 s
make k6-smoke

# Sustained load — ramp to 50 VUs over 4.5 min
make k6-load

# Find the breaking point — ramp to 300 VUs
make k6-stress

# Spike traffic — burst to 500 VUs instantly
make k6-spike

# Memory leak detection — 20 VUs for 10 min
make k6-soak

# All scenarios back-to-back (~30 min total)
make k6
```

### Run with Docker stats collection

```bash
make k6-monitor   # saves k6 results + Docker CPU/mem to k6/results/
```

### Traffic distribution

| Group | Share | Requests |
|---|---|---|
| Health checks | 30% | `GET /v1/health` |
| User reads | 25% | `GET /v1/users` |
| User writes | 20% | `POST /v1/users` |
| Product reads | 15% | `GET /v1/products` |
| Product writes | 7% | `POST /v1/products` |
| Auth failure probes | 3% | Requests without credentials |

### Performance thresholds

| Metric | Threshold |
|---|---|
| Overall p95 latency | < 2 000 ms |
| Overall p99 latency | < 5 000 ms |
| User / product endpoint p95 | < 1 500 ms |
| Health endpoint p95 | < 500 ms |
| 5xx error rate | < 5% |

### Reading the k6 summary

```
✓ health: status 200
✓ users GET: status 200 or 429
✓ products GET: 200 or 429

rate_limit_hits.....: 412    ← Kong blocked over-limit requests (expected under stress)
cache_hits..........: 8 941  ← responses served from Kong memory
cache_misses........: 523    ← requests forwarded to app  →  hit rate ≈ 94–97%
error_rate..........: 0.00%  ← zero 5xx errors

http_req_duration p(95)=87ms p(99)=210ms
```

**cache_hits / (cache_hits + cache_misses)** is the headline number — we measured
**96–97%** during load testing, meaning Kong absorbed almost all read traffic before
it reached the app.

`rate_limit_hits` being non-zero under stress is correct: Kong is enforcing quotas
and returning `429` instead of letting the app absorb burst traffic.

---

## Kong Admin API

Available at `http://localhost:8001` (not exposed to clients).

```bash
# List configured services
curl -s http://localhost:8001/services | python3 -m json.tool

# List routes
curl -s http://localhost:8001/routes | python3 -m json.tool

# List plugins with config
curl -s http://localhost:8001/plugins | python3 -m json.tool

# Check upstream health (both replicas)
curl -s http://localhost:8001/upstreams/go-app-upstream/health | python3 -m json.tool

# One-command dump of everything
make admin-info
```

---

## Project Structure

```
Kong/
├── docker-compose.yml          orchestration (postgres, kong, app-1, app-2, bootstrap)
├── .env                        environment variables (ports, credentials)
├── Makefile                    developer commands
├── golang/
│   ├── cmd/server/main.go      entrypoint — starts gRPC + HTTP gateway
│   ├── internal/
│   │   ├── server/server.go    server wiring
│   │   ├── handlers/           user, product, health gRPC handlers
│   │   └── middleware/         structured request logging
│   ├── proto/                  protobuf service definitions
│   ├── gen/                    generated Go code (do not edit)
│   └── Dockerfile              multi-stage build → distroless image
├── kong/
│   └── scripts/
│       ├── bootstrap.sh        configures Kong via Admin API on first start
│       ├── demo.sh             feature demo (cache / JWT / rate-limit)
│       └── test.sh             smoke-test suite
├── node/
│   ├── src/index.js            Express app — same /v1/* endpoints as Go
│   ├── package.json
│   └── Dockerfile              Node 20 alpine, non-root
└── k6/
    ├── load-test.js            5-scenario load test suite
    └── monitor.sh              Docker stats collector (runs alongside k6)
```

---

## Ports

| Port | Service |
|---|---|
| `8000` | Kong proxy (HTTP) — client-facing |
| `8001` | Kong Admin API — internal only |
| `8443` | Kong proxy (HTTPS) |
| `8444` | Kong Admin API (HTTPS) |
| `5432` | PostgreSQL (Kong config store) |
