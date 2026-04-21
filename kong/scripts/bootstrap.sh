#!/bin/sh
set -e

KONG_ADMIN="http://kong:8001"

echo "==> Waiting for Kong Admin API..."
until curl -sf "${KONG_ADMIN}/status" > /dev/null; do
  sleep 2
done
echo "==> Kong is ready."

# ─────────────────────────────────────────────────────────────────────────────
# UPSTREAM + TARGETS  (load-balanced round-robin across app-1 and app-2)
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Creating upstream: go-app-upstream"
curl -sf -X PUT "${KONG_ADMIN}/upstreams/go-app-upstream" \
  -H "Content-Type: application/json" \
  -d '{
    "name":      "go-app-upstream",
    "algorithm": "consistent-hashing",
    "hash_on":   "ip",
    "healthchecks": {
      "active": {
        "http_path": "/v1/health",
        "healthy":   { "interval": 10, "successes": 1 },
        "unhealthy": { "interval": 10, "http_failures": 2 }
      }
    }
  }' | cat

echo "==> Adding targets"
curl -sf -X POST "${KONG_ADMIN}/upstreams/go-app-upstream/targets" \
  -d "target=app-1:8080" -d "weight=100" | cat
curl -sf -X POST "${KONG_ADMIN}/upstreams/go-app-upstream/targets" \
  -d "target=app-2:8080" -d "weight=100" | cat

# ─────────────────────────────────────────────────────────────────────────────
# SERVICES
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Creating services"

create_service() {
  NAME=$1
  PATH_PREFIX=$2
  curl -sf -X PUT "${KONG_ADMIN}/services/${NAME}" \
    -H "Content-Type: application/json" \
    -d "{
      \"name\":     \"${NAME}\",
      \"host\":     \"go-app-upstream\",
      \"port\":     8080,
      \"protocol\": \"http\",
      \"path\":     \"${PATH_PREFIX}\"
    }" | cat
}

create_service "users-service"    "/"
create_service "products-service" "/"
create_service "health-service"   "/"

# ─────────────────────────────────────────────────────────────────────────────
# ROUTES
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Creating routes"

# Public health route (no auth)
curl -sf -X PUT "${KONG_ADMIN}/services/health-service/routes/health-route" \
  -H "Content-Type: application/json" \
  -d '{
    "name":       "health-route",
    "paths":      ["/v1/health"],
    "methods":    ["GET"],
    "strip_path": false
  }' | cat

# Users routes  (key-auth protected)
curl -sf -X PUT "${KONG_ADMIN}/services/users-service/routes/users-route" \
  -H "Content-Type: application/json" \
  -d '{
    "name":       "users-route",
    "paths":      ["/v1/users"],
    "methods":    ["GET","POST","PUT","DELETE"],
    "strip_path": false
  }' | cat

# Products routes  (JWT protected)
curl -sf -X PUT "${KONG_ADMIN}/services/products-service/routes/products-route" \
  -H "Content-Type: application/json" \
  -d '{
    "name":       "products-route",
    "paths":      ["/v1/products"],
    "methods":    ["GET","POST","PUT","DELETE"],
    "strip_path": false
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# GLOBAL PLUGINS
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding global plugins"

# Correlation-ID — stamps every request/response with a unique ID
curl -sf -X POST "${KONG_ADMIN}/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "correlation-id",
    "config": {
      "header_name":  "X-Request-ID",
      "generator":    "uuid#counter",
      "echo_downstream": true
    }
  }' | cat

# Request-size-limiting — block bodies > 1 MB
curl -sf -X POST "${KONG_ADMIN}/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "request-size-limiting",
    "config": { "allowed_payload_size": 1, "size_unit": "megabytes" }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# RATE LIMITING  (per route)
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding rate-limit plugins"

# Users: 60 req/min per consumer
curl -sf -X POST "${KONG_ADMIN}/routes/users-route/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "rate-limiting",
    "config": {
      "minute":         60,
      "policy":         "local",
      "limit_by":       "consumer",
      "fault_tolerant": true,
      "hide_client_headers": false
    }
  }' | cat

# Products: 30 req/min per consumer
curl -sf -X POST "${KONG_ADMIN}/routes/products-route/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "rate-limiting",
    "config": {
      "minute":         30,
      "policy":         "local",
      "limit_by":       "consumer",
      "fault_tolerant": true,
      "hide_client_headers": false
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# PROXY CACHE  (GET responses cached 30 s)
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding proxy-cache plugin"
curl -sf -X POST "${KONG_ADMIN}/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "proxy-cache",
    "config": {
      "request_method":    ["GET"],
      "response_code":     [200],
      "content_type":      ["application/json"],
      "cache_ttl":         30,
      "strategy":          "memory"
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# AUTH — KEY-AUTH on users route
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding key-auth to users-route"
curl -sf -X POST "${KONG_ADMIN}/routes/users-route/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "key-auth",
    "config": {
      "key_names":       ["X-API-Key","apikey"],
      "hide_credentials": true
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# AUTH — JWT on products route
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding jwt plugin to products-route"
curl -sf -X POST "${KONG_ADMIN}/routes/products-route/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "jwt",
    "config": {
      "claims_to_verify": ["exp"],
      "header_names":     ["Authorization"]
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# REQUEST TRANSFORMER  (inject backend header, remove auth header upstream)
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding request-transformer to users-route"
curl -sf -X POST "${KONG_ADMIN}/routes/users-route/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "request-transformer",
    "config": {
      "add": {
        "headers": ["X-Gateway:kong","X-Forwarded-By:kong-gateway"]
      },
      "remove": {
        "headers": ["X-API-Key","apikey"]
      }
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# RESPONSE TRANSFORMER  (add custom response headers)
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Adding response-transformer globally"
curl -sf -X POST "${KONG_ADMIN}/plugins" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "response-transformer",
    "config": {
      "add": {
        "headers": ["X-Powered-By:Kong","X-API-Version:v1"]
      }
    }
  }' | cat

# ─────────────────────────────────────────────────────────────────────────────
# CONSUMERS + CREDENTIALS
# ─────────────────────────────────────────────────────────────────────────────
echo "==> Creating consumers"

# admin consumer with key-auth
curl -sf -X PUT "${KONG_ADMIN}/consumers/admin-user" \
  -d "username=admin-user" | cat

curl -sf -X POST "${KONG_ADMIN}/consumers/admin-user/key-auth" \
  -d "key=admin-secret-key-12345" | cat

# service consumer with key-auth + JWT
curl -sf -X PUT "${KONG_ADMIN}/consumers/service-account" \
  -d "username=service-account" | cat

curl -sf -X POST "${KONG_ADMIN}/consumers/service-account/key-auth" \
  -d "key=service-secret-key-67890" | cat

curl -sf -X POST "${KONG_ADMIN}/consumers/service-account/jwt" \
  -H "Content-Type: application/json" \
  -d '{
    "algorithm": "HS256",
    "key":       "service-account-jwt-key",
    "secret":    "service-account-jwt-secret-super-long-32chars"
  }' | cat

echo ""
echo "========================================="
echo " Kong bootstrap complete!"
echo "========================================="
echo " Proxy:       http://localhost:8000"
echo " Admin API:   http://localhost:8001"
echo ""
echo " Endpoints:"
echo "   GET  /v1/health              (public)"
echo "   *    /v1/users    X-API-Key: admin-secret-key-12345"
echo "   *    /v1/products Authorization: Bearer <JWT>"
echo ""
echo " JWT credential:"
echo "   key:    service-account-jwt-key"
echo "   secret: service-account-jwt-secret-super-long-32chars"
echo "========================================="
