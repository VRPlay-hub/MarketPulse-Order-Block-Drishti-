import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.ts';

test('Cloudflare Worker handles CORS OPTIONS preflight for allowed origin', async () => {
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
  assert.equal(res.headers.get('Vary'), 'Origin');
});

test('Cloudflare Worker rejects CORS OPTIONS preflight from unauthorized origin with 403', async () => {
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'OPTIONS',
    headers: {
      'Origin': 'https://malicious-third-party.com'
    }
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 403);
});

test('Cloudflare Worker does not emit CORS headers on direct requests without Origin header', async () => {
  const req = new Request('http://localhost:3000/api/market/status', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('Cloudflare Worker serves GET /api/market/status', async () => {
  const req = new Request('http://localhost/api/market/status', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {
    MARKET_DATA_PROVIDER: 'synthetic_demo'
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');

  const json = await res.json() as { success: boolean; data: { providerId: string; upstoxConnection: { isConnected: boolean } } };
  assert.equal(json.success, true);
  assert.ok(json.data);
  assert.ok(json.data.providerId);
  assert.ok(json.data.upstoxConnection);
});

test('Cloudflare Worker serves GET /api/market/quotes with batched symbols', async () => {
  const req = new Request('http://localhost/api/market/quotes?symbols=RELIANCE,TCS', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; count: number; data: Array<{ symbol: string; lastPrice: number }> };
  assert.equal(json.success, true);
  assert.equal(json.count, 2);
  assert.equal(json.data[0].symbol, 'RELIANCE');
  assert.equal(json.data[1].symbol, 'TCS');
});

test('Cloudflare Worker serves GET /api/market/candles', async () => {
  const req = new Request('http://localhost/api/market/candles?symbol=RELIANCE&timeframe=1D&count=10', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; symbol: string; count: number; data: Array<{ open: number; close: number }> };
  assert.equal(json.success, true);
  assert.equal(json.symbol, 'RELIANCE');
  assert.ok(json.count > 0);
  assert.ok(json.data.length > 0);
});

test('Cloudflare Worker serves GET /api/market/indices', async () => {
  const req = new Request('http://localhost/api/market/indices', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; data: Array<{ symbol: string; name: string }> };
  assert.equal(json.success, true);
  assert.ok(json.data.length >= 2);
  assert.ok(json.data.some(idx => idx.symbol === 'NIFTY'));
});

test('Cloudflare Worker serves GET /api/market/upstox/status safely as read-only', async () => {
  const req = new Request('http://localhost/api/market/upstox/status', {
    method: 'GET'
  });
  const res = await worker.fetch(req, {
    UPSTOX_ACCESS_TOKEN: 'mock-secret-encrypted-token'
  });
  assert.equal(res.status, 200);

  const json = await res.json() as { success: boolean; data: { isConnected: boolean; source: string; tokenPreview?: string } };
  assert.equal(json.success, true);
  assert.equal(json.data.isConnected, true);
  assert.equal(json.data.source, 'env_variable');
  // Confirm raw token is never exposed in response
  assert.notEqual(json.data.tokenPreview, 'mock-secret-encrypted-token');
});

test('Cloudflare Worker blocks unauthenticated visitors on POST /api/market/upstox/connect with 403', async () => {
  const req = new Request('http://localhost/api/market/upstox/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'injected_token_attempt' })
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; error: string };
  assert.equal(json.success, false);
  assert.ok(json.error.includes('Unauthenticated session modification is disabled'));
});

test('Cloudflare Worker disables dynamic POST /api/market/upstox/connect when UPSTOX_ACCESS_TOKEN secret is present', async () => {
  const req = new Request('http://localhost/api/market/upstox/connect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-key': 'admin123'
    },
    body: JSON.stringify({ token: 'some_other_token' })
  });
  const res = await worker.fetch(req, {
    UPSTOX_ACCESS_TOKEN: 'production-secret-token',
    ADMIN_API_KEY: 'admin123'
  });
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; error: string };
  assert.equal(json.success, false);
  assert.ok(json.error.includes('configured via Cloudflare encrypted secrets'));
});

test('Cloudflare Worker blocks unauthenticated POST /api/market/upstox/disconnect with 403', async () => {
  const req = new Request('http://localhost/api/market/upstox/disconnect', {
    method: 'POST'
  });
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 403);
  const json = await res.json() as { success: boolean; error: string };
  assert.equal(json.success, false);
});

test('Cloudflare Worker allows authorized POST /api/market/upstox/disconnect with admin key', async () => {
  const req = new Request('http://localhost/api/market/upstox/disconnect', {
    method: 'POST',
    headers: {
      'x-admin-key': 'secret-admin-pass'
    }
  });
  const res = await worker.fetch(req, {
    ADMIN_API_KEY: 'secret-admin-pass'
  });
  assert.equal(res.status, 200);
  const json = await res.json() as { success: boolean; message: string };
  assert.equal(json.success, true);
  assert.ok(json.message.includes('disconnected'));
});

test('Cloudflare Worker delegates static assets to env.ASSETS', async () => {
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
  const req = new Request('http://localhost/unknown-path');
  const res = await worker.fetch(req, {});
  assert.equal(res.status, 404);
});
