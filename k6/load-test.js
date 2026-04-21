import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { hmac } from 'k6/crypto';
import encoding from 'k6/encoding';

// ─── Config ───────────────────────────────────────────────────────────────────
const BASE_URL   = __ENV.KONG_URL || 'http://localhost:8000';
const API_KEY    = __ENV.API_KEY  || 'admin-secret-key-12345';
const JWT_KEY    = 'service-account-jwt-key';
const JWT_SECRET = 'service-account-jwt-secret-super-long-32chars';

// ─── Custom metrics ───────────────────────────────────────────────────────────

// Latency per upstream
const goLatency    = new Trend('go_latency',    true);
const nodeLatency  = new Trend('node_latency',  true);
const mixedLatency = new Trend('mixed_latency', true);

// Cache tracking per upstream
const goCacheHits      = new Counter('go_cache_hits');
const goCacheMisses    = new Counter('go_cache_misses');
const nodeCacheHits    = new Counter('node_cache_hits');
const nodeCacheMisses  = new Counter('node_cache_misses');
const mixedCacheHits   = new Counter('mixed_cache_hits');
const mixedCacheMisses = new Counter('mixed_cache_misses');

// Kong feature counters
const rateLimitHits       = new Counter('rate_limit_hits');
const authRejections      = new Counter('auth_rejections');       // expected 401s
const sizeLimitRejections = new Counter('size_limit_rejections'); // expected 413s
const nodeRuntimeHits     = new Counter('node_runtime_hits');     // Node responses confirmed
const correlationIdMissed = new Counter('correlation_id_missed'); // missing X-Request-ID
const transformerMissed   = new Counter('transformer_missed');    // missing X-Powered-By

// Overall error rate (5xx only)
const errorRate = new Rate('error_rate');

// ─── Scenario definitions ─────────────────────────────────────────────────────
// startTime is only meaningful when ALL scenarios run together (make k6).
// When a single scenario is selected via SCENARIO=<name>, startTime is dropped
// so it starts immediately.

const SCENARIO = __ENV.SCENARIO;

const ALL_SCENARIOS = {
  // 1. Smoke — quick sanity check across all three upstreams (0s → 30s)
  smoke: {
    executor: 'constant-vus',
    vus: 5,
    duration: '30s',
    tags: { scenario: 'smoke' },
  },

  // 2. Load — sustained realistic traffic (35s → ~7m)
  load: {
    executor: 'ramping-vus',
    startVUs: 0,
    stages: [
      { duration: '2m',    target: 150 },  // ramp up
      { duration: '3m',    target: 150 },  // steady state
      { duration: '1m30s', target: 0   },  // ramp down
    ],
    startTime: '35s',
    tags: { scenario: 'load' },
  },

  // 3. Stress — graduated ramp to 900 VUs to find breaking point (7m30s → 19m30s)
  stress: {
    executor: 'ramping-vus',
    startVUs: 0,
    stages: [
      { duration: '2m', target: 300 },
      { duration: '2m', target: 600 },
      { duration: '2m', target: 900 },
      { duration: '3m', target: 900 },
      { duration: '3m', target: 0   },
    ],
    startTime: '7m30s',
    tags: { scenario: 'stress' },
  },

  // 4. Spike — burst to 1500 VUs to validate rate limiting at scale (19m30s → 23m30s)
  spike: {
    executor: 'ramping-vus',
    startVUs: 0,
    stages: [
      { duration: '15s', target: 20   },
      { duration: '30s', target: 1500 },
      { duration: '2m',  target: 1500 },
      { duration: '30s', target: 20   },
      { duration: '45s', target: 20   },
    ],
    startTime: '19m30s',
    tags: { scenario: 'spike' },
  },

  // 5. Soak — 60 VUs for 10 min to catch memory leaks / drift (23m30s → 33m30s)
  soak: {
    executor: 'constant-vus',
    vus: 60,
    duration: '10m',
    startTime: '23m30s',
    tags: { scenario: 'soak' },
  },
};

// When SCENARIO=<name>, run only that scenario and start it at t=0.
// When SCENARIO is unset or 'all', run the full suite with staggered start times.
function resolveScenarios() {
  if (SCENARIO && SCENARIO !== 'all' && ALL_SCENARIOS[SCENARIO]) {
    const s = Object.assign({}, ALL_SCENARIOS[SCENARIO]);
    delete s.startTime;
    return { [SCENARIO]: s };
  }
  return ALL_SCENARIOS;
}

export const options = {
  scenarios: resolveScenarios(),

  thresholds: {
    http_req_duration:  ['p(95)<2000', 'p(99)<5000'],
    error_rate:         ['rate<0.05'],
    go_latency:         ['p(95)<1500'],
    node_latency:       ['p(95)<1500'],
    mixed_latency:      ['p(95)<2000'],
    auth_rejections:    ['count>0'],
  },
};

// ─── JWT helpers ──────────────────────────────────────────────────────────────
function generateJWT() {
  const header  = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');
  const now     = Math.floor(Date.now() / 1000);
  const payload = encoding.b64encode(
    JSON.stringify({ iss: JWT_KEY, exp: now + 3600, iat: now }),
    'rawurl'
  );
  const input = `${header}.${payload}`;
  return `${input}.${hmac('sha256', JWT_SECRET, input, 'base64rawurl')}`;
}

function expiredJWT() {
  const header  = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');
  const payload = encoding.b64encode(
    JSON.stringify({ iss: JWT_KEY, exp: 1000000000, iat: 999999000 }),
    'rawurl'
  );
  const input = `${header}.${payload}`;
  return `${input}.${hmac('sha256', JWT_SECRET, input, 'base64rawurl')}`;
}

// ─── Kong feature helpers ─────────────────────────────────────────────────────

function hasHeader(res, name) {
  return Object.keys(res.headers).some(k => k.toLowerCase() === name.toLowerCase());
}

function trackCache(res, hitCounter, missCounter) {
  const s = res.headers['X-Cache-Status'];
  if (s === 'Hit')                    hitCounter.add(1);
  else if (s === 'Miss' || s === 'Bypass') missCounter.add(1);
}

function trackKongHeaders(res) {
  if (!hasHeader(res, 'X-Request-ID')) correlationIdMissed.add(1);
  if (!hasHeader(res, 'X-Powered-By')) transformerMissed.add(1);
}

function jwtHeaders(jwt) {
  return { headers: { Authorization: `Bearer ${jwt}` }, timeout: '10s' };
}

function keyHeaders() {
  return { headers: { 'X-API-Key': API_KEY }, timeout: '10s' };
}

function jsonKeyHeaders() {
  return { headers: { 'X-API-Key': API_KEY, 'Content-Type': 'application/json' }, timeout: '10s' };
}

function jsonJwtHeaders(jwt) {
  return { headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, timeout: '10s' };
}

// ─────────────────────────────────────────────────────────────────────────────
//  GO UPSTREAM  (/v1/*)
// ─────────────────────────────────────────────────────────────────────────────

function goHealth() {
  group('go/health', () => {
    const res = http.get(`${BASE_URL}/v1/health`, { timeout: '10s' });
    goLatency.add(res.timings.duration);
    trackCache(res, goCacheHits, goCacheMisses);
    trackKongHeaders(res);

    check(res, {
      'go health: 200':              (r) => r.status === 200,
      'go health: X-Request-ID':     (r) => hasHeader(r, 'X-Request-ID'),
      'go health: X-Powered-By':     (r) => hasHeader(r, 'X-Powered-By'),
      'go health: X-API-Version':    (r) => hasHeader(r, 'X-API-Version'),
    });
    errorRate.add(res.status >= 500);
  });
}

function goUsersRead(jwt) {
  group('go/users-read', () => {
    const res = http.get(`${BASE_URL}/v1/users`, keyHeaders());
    goLatency.add(res.timings.duration);
    trackCache(res, goCacheHits, goCacheMisses);
    trackKongHeaders(res);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'go users GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'go users GET: rate-limit header': (r) => hasHeader(r, 'X-RateLimit-Limit-Minute'),
    });
    if (res.status === 200) {
      check(res, {
        'go users GET: has users array': (r) => {
          try { return typeof JSON.parse(r.body).users !== 'undefined'; } catch { return false; }
        },
      });
    }
    errorRate.add(res.status >= 500);
  });
}

function goUsersWrite() {
  group('go/users-write', () => {
    const uid     = `vu${__VU}-i${__ITER}`;
    const payload = JSON.stringify({ name: `Go User ${uid}`, email: `${uid}@go.test`, role: 'user' });
    const res     = http.post(`${BASE_URL}/v1/users`, payload, jsonKeyHeaders());
    goLatency.add(res.timings.duration);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'go users POST: 200 or 429': (r) => r.status === 200 || r.status === 429,
    });
    errorRate.add(res.status >= 500);
  });
}

function goProductsRead(jwt) {
  group('go/products-read', () => {
    const res = http.get(`${BASE_URL}/v1/products`, jwtHeaders(jwt));
    goLatency.add(res.timings.duration);
    trackCache(res, goCacheHits, goCacheMisses);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'go products GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'go products GET: rate-limit header': (r) => hasHeader(r, 'X-RateLimit-Limit-Minute'),
    });
    errorRate.add(res.status >= 500);
  });
}

function goProductsWrite(jwt) {
  group('go/products-write', () => {
    const pid     = `vu${__VU}-i${__ITER}`;
    const payload = JSON.stringify({
      name: `Go Product ${pid}`, description: 'k6 item',
      price: Math.random() * 500 + 10, stock: Math.floor(Math.random() * 50) + 1, category: 'load-test',
    });
    const res = http.post(`${BASE_URL}/v1/products`, payload, jsonJwtHeaders(jwt));
    goLatency.add(res.timings.duration);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, { 'go products POST: 200 or 429': (r) => r.status === 200 || r.status === 429 });
    errorRate.add(res.status >= 500);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  NODE UPSTREAM  (/node/v1/*)
// ─────────────────────────────────────────────────────────────────────────────

function nodeHealth() {
  group('node/health', () => {
    const res = http.get(`${BASE_URL}/node/v1/health`, { timeout: '10s' });
    nodeLatency.add(res.timings.duration);
    trackCache(res, nodeCacheHits, nodeCacheMisses);
    trackKongHeaders(res);

    check(res, {
      'node health: 200':           (r) => r.status === 200,
      'node health: X-Request-ID':  (r) => hasHeader(r, 'X-Request-ID'),
      'node health: X-Powered-By':  (r) => hasHeader(r, 'X-Powered-By'),
      'node health: runtime=node':  (r) => {
        try { return JSON.parse(r.body).runtime === 'node'; } catch { return false; }
      },
    });

    if (res.status === 200) {
      try {
        if (JSON.parse(res.body).runtime === 'node') nodeRuntimeHits.add(1);
      } catch (_) {}
    }
    errorRate.add(res.status >= 500);
  });
}

function nodeUsersRead() {
  group('node/users-read', () => {
    const res = http.get(`${BASE_URL}/node/v1/users`, keyHeaders());
    nodeLatency.add(res.timings.duration);
    trackCache(res, nodeCacheHits, nodeCacheMisses);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'node users GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'node users GET: rate-limit header': (r) => hasHeader(r, 'X-RateLimit-Limit-Minute'),
    });
    errorRate.add(res.status >= 500);
  });
}

function nodeUsersWrite() {
  group('node/users-write', () => {
    const uid     = `vu${__VU}-i${__ITER}`;
    const payload = JSON.stringify({ name: `Node User ${uid}`, email: `${uid}@node.test`, role: 'user' });
    const res     = http.post(`${BASE_URL}/node/v1/users`, payload, jsonKeyHeaders());
    nodeLatency.add(res.timings.duration);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, { 'node users POST: 200 or 429': (r) => r.status === 200 || r.status === 429 });
    errorRate.add(res.status >= 500);
  });
}

function nodeProductsRead(jwt) {
  group('node/products-read', () => {
    const res = http.get(`${BASE_URL}/node/v1/products`, jwtHeaders(jwt));
    nodeLatency.add(res.timings.duration);
    trackCache(res, nodeCacheHits, nodeCacheMisses);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'node products GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'node products GET: rate-limit header': (r) => hasHeader(r, 'X-RateLimit-Limit-Minute'),
    });
    errorRate.add(res.status >= 500);
  });
}

function nodeProductsWrite(jwt) {
  group('node/products-write', () => {
    const pid     = `vu${__VU}-i${__ITER}`;
    const payload = JSON.stringify({
      name: `Node Product ${pid}`, description: 'k6 node item',
      price: Math.random() * 500 + 10, stock: Math.floor(Math.random() * 50) + 1, category: 'load-test',
    });
    const res = http.post(`${BASE_URL}/node/v1/products`, payload, jsonJwtHeaders(jwt));
    nodeLatency.add(res.timings.duration);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, { 'node products POST: 200 or 429': (r) => r.status === 200 || r.status === 429 });
    errorRate.add(res.status >= 500);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  MIXED UPSTREAM  (/mixed/v1/*) — Go + Node round-robin
// ─────────────────────────────────────────────────────────────────────────────

function mixedHealth() {
  group('mixed/health', () => {
    const res = http.get(`${BASE_URL}/mixed/v1/health`, { timeout: '10s' });
    mixedLatency.add(res.timings.duration);
    trackCache(res, mixedCacheHits, mixedCacheMisses);
    trackKongHeaders(res);

    check(res, {
      'mixed health: 200':          (r) => r.status === 200,
      'mixed health: X-Request-ID': (r) => hasHeader(r, 'X-Request-ID'),
      'mixed health: X-Powered-By': (r) => hasHeader(r, 'X-Powered-By'),
    });

    // Track which runtime responded (Go has no runtime field, Node has runtime:"node")
    if (res.status === 200) {
      try {
        if (JSON.parse(res.body).runtime === 'node') nodeRuntimeHits.add(1);
      } catch (_) {}
    }
    errorRate.add(res.status >= 500);
  });
}

function mixedUsersRead() {
  group('mixed/users-read', () => {
    const res = http.get(`${BASE_URL}/mixed/v1/users`, keyHeaders());
    mixedLatency.add(res.timings.duration);
    trackCache(res, mixedCacheHits, mixedCacheMisses);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'mixed users GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'mixed users GET: rate-limit header': (r) => hasHeader(r, 'X-RateLimit-Limit-Minute'),
    });
    errorRate.add(res.status >= 500);
  });
}

function mixedProductsRead(jwt) {
  group('mixed/products-read', () => {
    const res = http.get(`${BASE_URL}/mixed/v1/products`, jwtHeaders(jwt));
    mixedLatency.add(res.timings.duration);
    trackCache(res, mixedCacheHits, mixedCacheMisses);
    if (res.status === 429) rateLimitHits.add(1);

    check(res, {
      'mixed products GET: 200 or 429': (r) => r.status === 200 || r.status === 429,
    });
    errorRate.add(res.status >= 500);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  AUTH FAILURE PROBES — verify Kong rejects bad credentials on all upstreams
// ─────────────────────────────────────────────────────────────────────────────

function authFailureProbes(jwt) {
  group('kong/auth-failures', () => {
    const bad = 'Bearer invalid.jwt.token';
    const exp = `Bearer ${expiredJWT()}`;

    const checks = [
      // Go upstream
      [http.get(`${BASE_URL}/v1/users`,             { timeout: '10s' }),                              'go users: no key → 401'],
      [http.get(`${BASE_URL}/v1/products`,           { timeout: '10s' }),                              'go products: no jwt → 401'],
      [http.get(`${BASE_URL}/v1/products`,           { headers: { Authorization: bad },  timeout: '10s' }), 'go products: bad jwt → 401'],
      [http.get(`${BASE_URL}/v1/products`,           { headers: { Authorization: exp },  timeout: '10s' }), 'go products: expired jwt → 401'],
      // Node upstream
      [http.get(`${BASE_URL}/node/v1/users`,         { timeout: '10s' }),                              'node users: no key → 401'],
      [http.get(`${BASE_URL}/node/v1/products`,      { timeout: '10s' }),                              'node products: no jwt → 401'],
      [http.get(`${BASE_URL}/node/v1/products`,      { headers: { Authorization: bad },  timeout: '10s' }), 'node products: bad jwt → 401'],
      // Mixed upstream
      [http.get(`${BASE_URL}/mixed/v1/users`,        { timeout: '10s' }),                              'mixed users: no key → 401'],
      [http.get(`${BASE_URL}/mixed/v1/products`,     { timeout: '10s' }),                              'mixed products: no jwt → 401'],
    ];

    for (const [res, label] of checks) {
      const passed = check(res, { [label]: (r) => r.status === 401 });
      if (passed) authRejections.add(1);
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  KONG FEATURE PROBES — size limiting, header injection, cache behaviour
// ─────────────────────────────────────────────────────────────────────────────

function kongFeatureProbes(jwt) {
  group('kong/feature-probes', () => {

    // Request size limiting — body > 1 MB must return 413
    const bigBody = JSON.stringify({ name: 'x'.repeat(1_100_000) });
    const r413 = http.post(`${BASE_URL}/v1/users`, bigBody, jsonKeyHeaders());
    const sizeOk = check(r413, { 'size-limit: >1MB body → 413': (r) => r.status === 413 });
    if (sizeOk) sizeLimitRejections.add(1);

    // Correlation ID — present on every route type, not just health
    const rUsers    = http.get(`${BASE_URL}/v1/users`,         keyHeaders());
    const rProducts = http.get(`${BASE_URL}/v1/products`,      jwtHeaders(jwt));
    const rNode     = http.get(`${BASE_URL}/node/v1/health`,   { timeout: '10s' });
    const rMixed    = http.get(`${BASE_URL}/mixed/v1/health`,  { timeout: '10s' });

    check(rUsers,    { 'correlation-id: users route has X-Request-ID':        (r) => hasHeader(r, 'X-Request-ID') });
    check(rProducts, { 'correlation-id: products route has X-Request-ID':     (r) => hasHeader(r, 'X-Request-ID') });
    check(rNode,     { 'correlation-id: node health has X-Request-ID':        (r) => hasHeader(r, 'X-Request-ID') });
    check(rMixed,    { 'correlation-id: mixed health has X-Request-ID':       (r) => hasHeader(r, 'X-Request-ID') });

    // Response transformer — X-Powered-By and X-API-Version on all routes
    check(rUsers,    { 'transformer: users has X-Powered-By:Kong':            (r) => r.headers['X-Powered-By'] === 'Kong' });
    check(rProducts, { 'transformer: products has X-Powered-By:Kong':         (r) => r.headers['X-Powered-By'] === 'Kong' });

    // Request transformer — X-Gateway is added to the upstream REQUEST (not the response),
    // so it is not visible in k6 response headers. Verified via Kong Admin API instead:
    // curl http://localhost:8001/plugins?name=request-transformer

    // Proxy cache — use the public health endpoint (no auth, no rate limit) so both
    // requests always get a 200 and X-Cache-Status is always present.
    const cacheUrl = `${BASE_URL}/v1/health`;
    http.get(cacheUrl); // prime the cache
    const rCache = http.get(cacheUrl);
    check(rCache, {
      'proxy-cache: health GET has X-Cache-Status':      (r) => hasHeader(r, 'X-Cache-Status'),
      'proxy-cache: health GET is Hit or Miss':          (r) => ['Hit', 'Miss'].includes(r.headers['X-Cache-Status']),
      'proxy-cache: second health GET is Hit':           (r) => r.headers['X-Cache-Status'] === 'Hit',
    });
    trackCache(rCache, goCacheHits, goCacheMisses);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  TRAFFIC DISTRIBUTION
//
//  Go      35%  (health 10%, users-read 12%, users-write 6%, products-read 5%, products-write 2%)
//  Node    30%  (health 8%,  users-read 10%, users-write 5%, products-read 5%, products-write 2%)
//  Mixed   20%  (health 8%,  users-read 6%,  products-read 6%)
//  Auth     9%  (failure probes across all upstreams)
//  Feature  6%  (size-limit, header checks, cache verification)
// ─────────────────────────────────────────────────────────────────────────────
export default function () {
  const jwt  = generateJWT();
  const roll = Math.random();

  if      (roll < 0.10) goHealth();
  else if (roll < 0.22) goUsersRead(jwt);
  else if (roll < 0.28) goUsersWrite();
  else if (roll < 0.33) goProductsRead(jwt);
  else if (roll < 0.35) goProductsWrite(jwt);

  else if (roll < 0.43) nodeHealth();
  else if (roll < 0.53) nodeUsersRead();
  else if (roll < 0.58) nodeUsersWrite();
  else if (roll < 0.63) nodeProductsRead(jwt);
  else if (roll < 0.65) nodeProductsWrite(jwt);

  else if (roll < 0.73) mixedHealth();
  else if (roll < 0.79) mixedUsersRead();
  else if (roll < 0.85) mixedProductsRead(jwt);

  else if (roll < 0.94) authFailureProbes(jwt);
  else                   kongFeatureProbes(jwt);

  sleep(Math.random() * 0.5 + 0.1); // 100–600 ms think time
}

// ─── Setup: confirm all three upstreams are reachable ────────────────────────
export function setup() {
  const checks = [
    [`${BASE_URL}/v1/health`,         'Go upstream'],
    [`${BASE_URL}/node/v1/health`,    'Node upstream'],
    [`${BASE_URL}/mixed/v1/health`,   'Mixed upstream'],
  ];

  for (const [url, label] of checks) {
    const res = http.get(url, { timeout: '10s' });
    if (res.status !== 200) {
      throw new Error(`${label} not ready — ${url} returned ${res.status}. Run: make up`);
    }
    console.log(`✓ ${label} ready (${res.timings.duration.toFixed(0)} ms)`);
  }

  return { startTime: new Date().toISOString() };
}

// ─── Teardown: print interpretation hints ────────────────────────────────────
export function teardown(data) {
  console.log(`\nTest started: ${data.startTime}`);
  console.log('─── Kong feature summary ─────────────────────────────────');
  console.log('rate_limit_hits       → Kong 429s under load (expected under stress/spike)');
  console.log('auth_rejections       → Kong correctly rejected bad/missing credentials');
  console.log('size_limit_rejections → Kong blocked >1 MB payloads with 413');
  console.log('node_runtime_hits     → Confirmed Node.js backend served these requests');
  console.log('go_cache_hits         → Go upstream: responses served from Kong cache');
  console.log('node_cache_hits       → Node upstream: responses served from Kong cache');
  console.log('mixed_cache_hits      → Mixed upstream: responses served from Kong cache');
  console.log('correlation_id_missed → Should be 0 (every response must have X-Request-ID)');
  console.log('transformer_missed    → Should be 0 (every response must have X-Powered-By)');
  console.log('──────────────────────────────────────────────────────────');
}
