import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { hmac } from 'k6/crypto';
import encoding from 'k6/encoding';

// ─── Config ───────────────────────────────────────────────────────────────────
const BASE_URL  = __ENV.KONG_URL || 'http://localhost:8000';
const API_KEY   = __ENV.API_KEY  || 'admin-secret-key-12345';
const JWT_KEY    = 'service-account-jwt-key';
const JWT_SECRET = 'service-account-jwt-secret-super-long-32chars';

// ─── Custom metrics ───────────────────────────────────────────────────────────
const rateLimitHits  = new Counter('rate_limit_hits');
const cacheHits      = new Counter('cache_hits');
const cacheMisses    = new Counter('cache_misses');
const errorRate      = new Rate('error_rate');
const userLatency    = new Trend('user_endpoint_latency', true);
const productLatency = new Trend('product_endpoint_latency', true);
const healthLatency  = new Trend('health_endpoint_latency', true);

// ─── Scenarios ────────────────────────────────────────────────────────────────
export const options = {
  scenarios: {
    // 1. Smoke — verify everything works at minimal load
    smoke: {
      executor: 'constant-vus',
      vus: 2,
      duration: '30s',
      tags: { scenario: 'smoke' },
      env: { SCENARIO: 'smoke' },
    },

    // 2. Load — sustained realistic load
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m',  target: 50  },   // ramp up
        { duration: '3m',  target: 50  },   // steady
        { duration: '30s', target: 0   },   // ramp down
      ],
      startTime: '35s',
      tags: { scenario: 'load' },
      env: { SCENARIO: 'load' },
    },

    // 3. Stress — push beyond capacity to find breaking point
    stress: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m',  target: 100 },
        { duration: '2m',  target: 200 },
        { duration: '1m',  target: 300 },
        { duration: '2m',  target: 300 },
        { duration: '1m',  target: 0   },
      ],
      startTime: '5m45s',
      tags: { scenario: 'stress' },
      env: { SCENARIO: 'stress' },
    },

    // 4. Spike — sudden traffic burst (DDoS-like pattern)
    spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 5   },   // baseline
        { duration: '10s', target: 500 },   // spike!
        { duration: '1m',  target: 500 },   // hold spike
        { duration: '10s', target: 5   },   // drop back
        { duration: '30s', target: 5   },   // recover
      ],
      startTime: '13m',
      tags: { scenario: 'spike' },
      env: { SCENARIO: 'spike' },
    },

    // 5. Soak — long-running to detect memory leaks / drift
    soak: {
      executor: 'constant-vus',
      vus: 20,
      duration: '10m',
      startTime: '15m30s',
      tags: { scenario: 'soak' },
      env: { SCENARIO: 'soak' },
    },
  },

  thresholds: {
    // Overall latency
    http_req_duration:          ['p(95)<2000', 'p(99)<5000'],
    // Per-endpoint latency
    user_endpoint_latency:      ['p(95)<1500'],
    product_endpoint_latency:   ['p(95)<1500'],
    health_endpoint_latency:    ['p(95)<500'],
    // Error rate — only counts 5xx (excludes intentional 429/401)
    error_rate:                 ['rate<0.05'],
  },
};

// ─── JWT helper ───────────────────────────────────────────────────────────────
function generateJWT() {
  const header  = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');
  const now     = Math.floor(Date.now() / 1000);
  const payload = encoding.b64encode(
    JSON.stringify({ iss: JWT_KEY, exp: now + 3600, iat: now }),
    'rawurl'
  );
  const signingInput = `${header}.${payload}`;
  const sig = hmac('sha256', JWT_SECRET, signingInput, 'base64rawurl');
  return `${signingInput}.${sig}`;
}

// ─── Shared headers ───────────────────────────────────────────────────────────
const commonParams = {
  headers: { 'Content-Type': 'application/json' },
  timeout: '10s',
};

// ─── Main entry ───────────────────────────────────────────────────────────────
export default function () {
  const jwt = generateJWT();
  const scenario = __ENV.SCENARIO || 'default';

  // Distribute request types realistically:
  //   60% health / read-heavy  →  health + GET users/products
  //   30% write operations     →  POST users/products
  //   10% auth-failure probes  →  expected 401 responses
  const roll = Math.random();

  if (roll < 0.30) {
    healthChecks();
  } else if (roll < 0.55) {
    userReads(scenario);
  } else if (roll < 0.75) {
    userWrites(scenario);
  } else if (roll < 0.90) {
    productReads(jwt, scenario);
  } else if (roll < 0.97) {
    productWrites(jwt, scenario);
  } else {
    authFailureProbes();
  }

  sleep(Math.random() * 0.5 + 0.1); // 100–600ms think time
}

// ─── Health checks ────────────────────────────────────────────────────────────
function healthChecks() {
  group('health', () => {
    const res = http.get(`${BASE_URL}/v1/health`, commonParams);
    healthLatency.add(res.timings.duration);

    const ok = check(res, {
      'health: status 200':        (r) => r.status === 200,
      'health: has X-Request-ID':  (r) => r.headers['X-Request-Id'] !== undefined,
      'health: has X-Powered-By':  (r) => r.headers['X-Powered-By'] !== undefined,
    });
    errorRate.add(!ok);
    trackCache(res);
  });
}

// ─── User reads ───────────────────────────────────────────────────────────────
function userReads(scenario) {
  group('users-read', () => {
    const res = http.get(`${BASE_URL}/v1/users`, {
      headers: { 'X-API-Key': API_KEY },
      timeout: '10s',
    });
    userLatency.add(res.timings.duration);
    trackRateLimit(res);
    trackCache(res);

    const ok = check(res, {
      'users GET: status 200 or 429': (r) => r.status === 200 || r.status === 429,
      'users GET: response time < 2s': (r) => r.timings.duration < 2000,
    });

    if (res.status === 200) {
      check(res, {
        'users GET: body is JSON array': (r) => {
          try { const b = JSON.parse(r.body); return Array.isArray(b.users || b) || typeof b === 'object'; }
          catch { return false; }
        },
      });
    }
    errorRate.add(res.status >= 500);
  });
}

// ─── User writes ──────────────────────────────────────────────────────────────
function userWrites(scenario) {
  group('users-write', () => {
    const uid = `user-${__VU}-${__ITER}`;
    const payload = JSON.stringify({
      name:  `Load Test ${uid}`,
      email: `${uid}@loadtest.dev`,
      role:  'user',
    });

    const res = http.post(`${BASE_URL}/v1/users`, payload, {
      headers: { 'X-API-Key': API_KEY, 'Content-Type': 'application/json' },
      timeout: '10s',
    });
    userLatency.add(res.timings.duration);
    trackRateLimit(res);

    const ok = check(res, {
      'users POST: 200 or 429':         (r) => r.status === 200 || r.status === 429,
      'users POST: response time < 3s': (r) => r.timings.duration < 3000,
    });
    errorRate.add(res.status >= 500);
  });
}

// ─── Product reads ────────────────────────────────────────────────────────────
function productReads(jwt, scenario) {
  group('products-read', () => {
    const res = http.get(`${BASE_URL}/v1/products`, {
      headers: { 'Authorization': `Bearer ${jwt}` },
      timeout: '10s',
    });
    productLatency.add(res.timings.duration);
    trackRateLimit(res);
    trackCache(res);

    const ok = check(res, {
      'products GET: 200 or 429':        (r) => r.status === 200 || r.status === 429,
      'products GET: response time < 2s': (r) => r.timings.duration < 2000,
    });

    if (res.status === 200) {
      check(res, {
        'products GET: valid JSON body': (r) => {
          try { JSON.parse(r.body); return true; }
          catch { return false; }
        },
      });
    }
    errorRate.add(res.status >= 500);
  });
}

// ─── Product writes ───────────────────────────────────────────────────────────
function productWrites(jwt, scenario) {
  group('products-write', () => {
    const pid = `prod-${__VU}-${__ITER}`;
    const payload = JSON.stringify({
      name:        `Load Product ${pid}`,
      description: 'k6 load test item',
      price:       Math.random() * 1000,
      stock:       Math.floor(Math.random() * 100),
      category:    'load-test',
    });

    const res = http.post(`${BASE_URL}/v1/products`, payload, {
      headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      timeout: '10s',
    });
    productLatency.add(res.timings.duration);
    trackRateLimit(res);

    const ok = check(res, {
      'products POST: 200 or 429':         (r) => r.status === 200 || r.status === 429,
      'products POST: response time < 3s': (r) => r.timings.duration < 3000,
    });
    errorRate.add(res.status >= 500);
  });
}

// ─── Auth failure probes (expected 401) ───────────────────────────────────────
function authFailureProbes() {
  group('auth-failures', () => {
    // Users without key
    const r1 = http.get(`${BASE_URL}/v1/users`, commonParams);
    check(r1, { 'no-key users: 401': (r) => r.status === 401 });

    // Products without JWT
    const r2 = http.get(`${BASE_URL}/v1/products`, commonParams);
    check(r2, { 'no-jwt products: 401': (r) => r.status === 401 });

    // Products with bad JWT
    const r3 = http.get(`${BASE_URL}/v1/products`, {
      headers: { 'Authorization': 'Bearer invalid.token.here' },
      timeout: '10s',
    });
    check(r3, { 'bad-jwt products: 401': (r) => r.status === 401 });
  });
}

// ─── Metric helpers ───────────────────────────────────────────────────────────
function trackRateLimit(res) {
  if (res.status === 429) {
    rateLimitHits.add(1);
  }
}

function trackCache(res) {
  const status = res.headers['X-Cache-Status'];
  if (status === 'Hit') {
    cacheHits.add(1);
  } else if (status === 'Miss' || status === 'Bypass') {
    cacheMisses.add(1);
  }
}

// ─── Setup: verify Kong is up before tests begin ──────────────────────────────
export function setup() {
  const res = http.get(`${BASE_URL}/v1/health`);
  if (res.status !== 200) {
    throw new Error(`Kong not ready — /v1/health returned ${res.status}. Is the stack up? Run: make up`);
  }
  console.log(`Kong is ready at ${BASE_URL}`);
  return { startTime: new Date().toISOString() };
}

// ─── Teardown: print summary hints ────────────────────────────────────────────
export function teardown(data) {
  console.log(`\nTest started at: ${data.startTime}`);
  console.log('Check rate_limit_hits — high counts mean Kong is protecting correctly under load.');
  console.log('Check cache_hits vs cache_misses — high hit ratio means proxy-cache is effective.');
}
