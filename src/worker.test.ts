import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { createWorkerHandler, type Env } from './worker.ts';

const TEST_PROJECT_ID = 'test-worker-firebase-project';
const OWNER_EMAIL = 'owner@example.com';

async function setupAuthenticatedWorker() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'worker-test-key-1';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  const worker = createWorkerHandler({ jwks });

  const makeToken = async (overrides: Record<string, unknown> = {}) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return new SignJWT({
      email: OWNER_EMAIL,
      email_verified: true,
      auth_time: nowSec - 30,
      firebase: { sign_in_provider: 'google.com' },
      ...overrides
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'worker-test-key-1' })
      .setIssuedAt(typeof overrides.iat === 'number' ? overrides.iat : nowSec - 30)
      .setExpirationTime(typeof overrides.exp === 'number' ? overrides.exp : nowSec + 3600)
      .setIssuer(`https://securetoken.google.com/${TEST_PROJECT_ID}`)
      .setAudience(TEST_PROJECT_ID)
      .setSubject('owner_uid_worker_1')
      .sign(privateKey);
  };

  const baseEnv: Env = {
    AUTHORIZED_EMAIL: OWNER_EMAIL,
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID,
    MARKET_DATA_PROVIDER: 'synthetic_demo'
  };

  return { worker, makeToken, baseEnv };
}

test('Cloudflare Worker handles CORS OPTIONS preflight for allowed origin', async () => {
  const { worker } = await setupAuthenticatedWorker();
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'OPTIONS',
    headers: {
      'Origin': 'http://localhost:3000'
    }
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'http://localhost:3000');
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
  assert.ok((res.headers.get('Access-Control-Allow-Headers') || '').includes('Authorization'));
  assert.equal(res.headers.get('Vary'), 'Origin');
});

test('Cloudflare Worker rejects CORS OPTIONS preflight from unauthorized origin with 403', async () => {
  const { worker } = await setupAuthenticatedWorker();
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'OPTIONS',
    headers: {
      'Origin': 'https://malicious-third-party.com'
    }
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 403);
});

test('Cloudflare Worker fails closed with 503 when AUTHORIZED_EMAIL is not configured', async () => {
  const { worker, makeToken } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, { FIREBASE_PROJECT_ID: TEST_PROJECT_ID });
  assert.equal(res.status, 503);
  const json = await res.json() as { success: boolean; code: string };
  assert.equal(json.success, false);
  assert.equal(json.code, 'AUTH_CONFIG_MISSING');
});

test('Cloudflare Worker blocks direct unauthenticated access to every /api/market/* endpoint with 401', async () => {
  const { worker, baseEnv } = await setupAuthenticatedWorker();
  const endpoints: Array<{ method: string; path: string }> = [
    { method: 'GET', path: '/api/market/auth/verify' },
    { method: 'GET', path: '/api/market/status' },
    { method: 'GET', path: '/api/market/quotes?symbols=RELIANCE' },
    { method: 'GET', path: '/api/market/candles?symbol=RELIANCE' },
    { method: 'GET', path: '/api/market/indices' },
    { method: 'GET', path: '/api/market/diagnostics' },
    { method: 'GET', path: '/api/market/upstox/status' },
    { method: 'POST', path: '/api/market/upstox/connect' },
    { method: 'POST', path: '/api/market/upstox/disconnect' },
    { method: 'GET', path: '/api/market/unknown' }
  ];

  for (const ep of endpoints) {
    const req = new Request(`http://localhost:3000${ep.path}`, {
      method: ep.method,
      headers: {
        // Spoofed email header must never be trusted
        'X-User-Email': OWNER_EMAIL
      }
    });
    const res = await worker.fetch(req, baseEnv);
    assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`);
    assert.equal(res.headers.get('WWW-Authenticate'), 'Bearer realm="MarketPulse India"');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }
});

test('Cloudflare Worker rejects unauthorized Google account with 403 and ignores spoofed email headers/query', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken({ email: 'other-user@example.com' });
  const req = new Request(`http://localhost:3000/api/market/quotes?symbols=RELIANCE&email=${OWNER_EMAIL}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-User-Email': OWNER_EMAIL
    }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; code: string; error: string };
  assert.equal(json.success, false);
  assert.equal(json.code, 'UNAUTHORIZED_USER');
  assert.ok(!json.error.includes(OWNER_EMAIL));
});

test('Cloudflare Worker does not emit CORS headers on direct requests without Origin header', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('Cloudflare Worker serves GET /api/market/auth/verify for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/auth/verify', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);
  const json = await res.json() as { success: boolean; data: { authorized: boolean; email: string; provider: string } };
  assert.equal(json.success, true);
  assert.equal(json.data.authorized, true);
  assert.equal(json.data.email, OWNER_EMAIL);
  assert.equal(json.data.provider, 'google.com');
});

test('Cloudflare Worker serves GET /api/market/status for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/status', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');

  const json = await res.json() as { success: boolean; data: { providerId: string; upstoxConnection: { isConnected: boolean } } };
  assert.equal(json.success, true);
  assert.ok(json.data);
  assert.ok(json.data.providerId);
  assert.ok(json.data.upstoxConnection);
});

test('Cloudflare Worker serves GET /api/market/quotes with batched symbols for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/quotes?symbols=RELIANCE,TCS', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; count: number; data: Array<{ symbol: string; lastPrice: number }> };
  assert.equal(json.success, true);
  assert.equal(json.count, 2);
  assert.equal(json.data[0].symbol, 'RELIANCE');
  assert.equal(json.data[1].symbol, 'TCS');
});

test('Cloudflare Worker serves GET /api/market/candles for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/candles?symbol=RELIANCE&timeframe=1D&count=10', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; symbol: string; count: number; data: Array<{ open: number; close: number }> };
  assert.equal(json.success, true);
  assert.equal(json.symbol, 'RELIANCE');
  assert.ok(json.count > 0);
  assert.ok(json.data.length > 0);
});

test('Cloudflare Worker serves GET /api/market/indices for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/indices', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; data: Array<{ symbol: string; name: string }> };
  assert.equal(json.success, true);
  assert.ok(json.data.length >= 2);
  assert.ok(json.data.some(idx => idx.symbol === 'NIFTY'));
});

test('Cloudflare Worker serves GET /api/market/diagnostics for authorized owner with no-store caching', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/diagnostics', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const json = await res.json() as { success: boolean; data: { overallStatus: string; checks: unknown[] } };
  assert.equal(json.success, true);
  assert.equal(json.data.overallStatus, 'DEMO_MODE');
  assert.ok(Array.isArray(json.data.checks) && json.data.checks.length > 0);
});

test('Cloudflare Worker serves GET /api/market/upstox/status safely as read-only for authorized owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/upstox/status', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, {
    ...baseEnv,
    UPSTOX_ACCESS_TOKEN: 'mock-secret-encrypted-token'
  });
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; data: { isConnected: boolean; source: string; tokenPreview?: string } };
  assert.equal(json.success, true);
  assert.equal(json.data.isConnected, true);
  assert.equal(json.data.source, 'env_variable');
  assert.notEqual(json.data.tokenPreview, 'mock-secret-encrypted-token');
});

test('Cloudflare Worker blocks POST /api/market/upstox/connect without admin key even for owner', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/upstox/connect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ token: 'injected_token_attempt' })
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; error: string };
  assert.equal(json.success, false);
  assert.ok(json.error.includes('Unauthenticated session modification is disabled'));
});

test('Cloudflare Worker disables dynamic POST /api/market/upstox/connect when UPSTOX_ACCESS_TOKEN secret is present', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/upstox/connect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-admin-key': 'admin123'
    },
    body: JSON.stringify({ token: 'some_other_token' })
  });
  const res = await worker.fetch(req, {
    ...baseEnv,
    UPSTOX_ACCESS_TOKEN: 'production-secret-token',
    ADMIN_API_KEY: 'admin123'
  });
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; error: string };
  assert.equal(json.success, false);
  assert.ok(json.error.includes('configured via Cloudflare encrypted secrets'));
});

test('Cloudflare Worker blocks POST /api/market/upstox/disconnect without admin key', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/upstox/disconnect', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, baseEnv);
  assert.equal(res.status, 403);
});

test('Cloudflare Worker allows authorized owner POST /api/market/upstox/disconnect with admin key', async () => {
  const { worker, makeToken, baseEnv } = await setupAuthenticatedWorker();
  const token = await makeToken();
  const req = new Request('http://localhost/api/market/upstox/disconnect', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-admin-key': 'secret-admin-pass'
    }
  });
  const res = await worker.fetch(req, {
    ...baseEnv,
    ADMIN_API_KEY: 'secret-admin-pass'
  });
  assert.equal(res.status, 200);
  const json = await res.json() as { success: boolean; message: string };
  assert.equal(json.success, true);
  assert.ok(json.message.includes('disconnected'));
});

test('Cloudflare Worker delegates static assets to env.ASSETS', async () => {
  const { worker } = await setupAuthenticatedWorker();
  let assetFetchCalled = false;
  const mockAssets = {
    fetch: async () => {
      assetFetchCalled = true;
      return new Response('<html>Mock Index</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
  };

  const req = new Request('http://localhost/dashboard');
  const res = await worker.fetch(req, { ASSETS: mockAssets });
  assert.equal(assetFetchCalled, true);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text, '<html>Mock Index</html>');
});

test('Cloudflare Worker returns 404 for non-API route when ASSETS binding is missing', async () => {
  const { worker } = await setupAuthenticatedWorker();
  const req = new Request('http://localhost/unknown-path');
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 404);
});
