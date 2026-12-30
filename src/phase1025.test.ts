import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UpstoxMarketProvider,
  UpstoxSessionManager,
  getCategoryRateLimitSnapshot,
  isCategoryInCooldown
} from './server/marketDataService.ts';
import worker from './worker.ts';
import {
  ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY,
  loadIsolatedDiagnosticMode,
  saveIsolatedDiagnosticMode
} from './utils/marketSync.ts';

function withFrozenClock(nowMs: number, fn: () => Promise<void> | void): Promise<void> {
  const realDateNow = Date.now;
  Date.now = () => nowMs;
  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      Date.now = realDateNow;
    });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    }
  };
}

const LIVE_MARKET_MS = new Date('2026-12-29T11:30:00+05:30').getTime();

// 1. Generic HTTP 429 ("Too Many Requests") without confirmed Upstox error code -> UNKNOWN_HTTP_429
test('Phase 10.2.5: generic HTTP 429 message classifies as UNKNOWN_HTTP_429 (not confirmed quota)', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-generic-429-001');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Too Many Requests — rate limit reached' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': '120'
        }
      })) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(res.status, 'RATE_LIMITED');
      assert.equal(res.upstreamRequestSent, true);
      assert.equal(res.cause, 'UNKNOWN_HTTP_429');
      assert.equal(res.responseMetadata.classificationConfidence, 'LOW');
      assert.equal(res.responseMetadata.responseFormat, 'JSON');
      assert.equal(res.responseMetadata.upstreamErrorCode, null);
      assert.equal(res.responseMetadata.rawRetryAfter, '120');
      assert.equal(res.responseMetadata.retryAfterSeconds, 120);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 2. Confirmed Upstox JSON error code UDAPI10005 -> CONFIRMED_UPSTOX_RATE_LIMIT (HIGH)
test('Phase 10.2.5: confirmed UDAPI10005 JSON error classifies as CONFIRMED_UPSTOX_RATE_LIMIT', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-udapi-429-002');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: 'error',
          errors: [{ errorCode: 'UDAPI10005', message: 'Too Many Request Sent' }]
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Retry-After': '327',
            'x-request-id': 'req_abc-123_XYZ'
          }
        }
      )) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(res.cause, 'CONFIRMED_UPSTOX_RATE_LIMIT');
      assert.equal(res.responseMetadata.classificationConfidence, 'HIGH');
      assert.equal(res.responseMetadata.upstreamErrorCode, 'UDAPI10005');
      assert.equal(res.responseMetadata.errorReason, 'Too Many Request Sent');
      assert.equal(res.responseMetadata.retryAfterSeconds, 327);
      assert.equal(res.responseMetadata.upstreamRequestId, 'req_abc-123_XYZ');
      assert.equal(res.responseMetadata.contentType, 'application/json');
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 3. HTML gateway 429 -> SUSPECTED_GATEWAY_THROTTLING (MEDIUM)
test('Phase 10.2.5: HTML HTTP 429 body classifies as SUSPECTED_GATEWAY_THROTTLING without leaking HTML', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-html-429-003');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response('<!DOCTYPE html><html><body><h1>Attention Required</h1><p>secret-internal-html-marker</p></body></html>', {
        status: 429,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Server': 'cloudflare',
          'Retry-After': '60'
        }
      })) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_intraday_15m');
      assert.equal(res.cause, 'SUSPECTED_GATEWAY_THROTTLING');
      assert.equal(res.responseMetadata.responseFormat, 'HTML');
      assert.equal(res.responseMetadata.classificationConfidence, 'MEDIUM');
      assert.equal(res.responseMetadata.serverHeader, 'cloudflare');
      assert.equal(JSON.stringify(res).includes('secret-internal-html-marker'), false);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 4. Empty 429 -> UNKNOWN_HTTP_429 & EMPTY format
test('Phase 10.2.5: empty HTTP 429 body reports responseFormat EMPTY and UNKNOWN_HTTP_429', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-empty-429-004');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response('', {
        status: 429,
        headers: { 'Retry-After': '327' }
      })) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(res.cause, 'UNKNOWN_HTTP_429');
      assert.equal(res.responseMetadata.responseFormat, 'EMPTY');
      assert.equal(res.responseMetadata.errorReason, 'Empty response body');
      assert.equal(res.responseMetadata.retryAfterSeconds, 327);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 5. CF-Ray presence alone MUST NOT establish gateway/Cloudflare throttling
test('Phase 10.2.5: CF-Ray header alone does not classify HTTP 429 as SUSPECTED_GATEWAY_THROTTLING', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-cfray-005');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Too Many Requests' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'cf-ray': '8abc123def456-MAA',
          'Retry-After': '90'
        }
      })) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(res.cause, 'UNKNOWN_HTTP_429');
      assert.equal(res.responseMetadata.cfRayPresent, true);
      assert.ok(res.responseMetadata.classificationReason.includes('does not establish Cloudflare'));
      assert.equal(JSON.stringify(res).includes('8abc123def456-MAA'), false);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 6 & 7. Concurrent cooldown race conditions: 429-then-200 AND 200-then-429
test('Phase 10.2.5: concurrent HTTP 200 never clears an active unexpired 429 cooldown (both orders)', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-race-006');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    let release429!: () => void;
    let release200!: () => void;
    let started429!: () => void;
    let started200!: () => void;
    const p429 = new Promise<void>(r => (release429 = r));
    const p200 = new Promise<void>(r => (release200 = r));
    const s429 = new Promise<void>(r => (started429 = r));
    const s200 = new Promise<void>(r => (started200 = r));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/days/1/')) {
        started429();
        await p429;
        return new Response(
          JSON.stringify({ errors: [{ errorCode: 'UDAPI10005', message: 'Too Many Request Sent' }] }),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '300' }
          }
        );
      }
      if (url.includes('/weeks/1/')) {
        started200();
        await p200;
        return new Response(
          JSON.stringify({
            status: 'success',
            data: { candles: [['2026-12-21T00:00:00+05:30', 1200, 1250, 1190, 1220, 500000]] }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
    }) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();

      // Order A: BOTH requests are genuinely in flight; 429 finishes first, then concurrent 200 finishes
      // Cooldown MUST persist AND 200 data MUST remain usable
      const reqA = provider.runIsolatedDiagnostic('reliance_daily');
      const reqB = provider.getCandlesWithMeta('RELIANCE', '1W', 10);
      await Promise.all([s429, s200]);

      release429();
      const resA = await reqA;
      assert.equal(resA.status, 'RATE_LIMITED');
      assert.equal(isCategoryInCooldown('historical_candles', LIVE_MARKET_MS), true);

      release200();
      const resB = await reqB;
      assert.ok(resB.candles.length >= 1, 'Successful concurrent 200 candle data must remain usable');
      assert.equal(isCategoryInCooldown('historical_candles', LIVE_MARKET_MS), true);
      assert.equal(getCategoryRateLimitSnapshot('historical_candles', LIVE_MARKET_MS).remainingSeconds, 300);

      // Order B: after expiry, start BOTH requests; 200 completes first, 429 sets cooldown immediately after
      const afterExpiry = LIVE_MARKET_MS + 301_000;
      Date.now = () => afterExpiry;
      assert.equal(isCategoryInCooldown('historical_candles', afterExpiry), false);

      let release200B!: () => void;
      let release429B!: () => void;
      let started200B!: () => void;
      let started429B!: () => void;
      const p200B = new Promise<void>(r => (release200B = r));
      const p429B = new Promise<void>(r => (release429B = r));
      const s200B = new Promise<void>(r => (started200B = r));
      const s429B = new Promise<void>(r => (started429B = r));

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/weeks/1/')) {
          started200B();
          await p200B;
          return new Response(
            JSON.stringify({
              status: 'success',
              data: { candles: [['2026-12-28T00:00:00+05:30', 1210, 1260, 1200, 1230, 600000]] }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/days/1/')) {
          started429B();
          await p429B;
          return new Response(
            JSON.stringify({ errors: [{ errorCode: 'UDAPI10005', message: 'Too Many Request Sent' }] }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '180' } }
          );
        }
        return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
      }) as typeof fetch;

      const req200B = provider.getCandlesWithMeta('TCS', '1W', 10);
      const req429B = provider.runIsolatedDiagnostic('reliance_daily');
      await Promise.all([s200B, s429B]);

      release200B();
      const res200B = await req200B;
      assert.ok(res200B.candles.length >= 1);
      release429B();
      await req429B;
      assert.equal(isCategoryInCooldown('historical_candles', afterExpiry), true);
      assert.equal(getCategoryRateLimitSnapshot('historical_candles', afterExpiry).remainingSeconds, 180);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 8. Overlapping shorter Retry-After MUST NOT shorten an existing longer cooldown
test('Phase 10.2.5: shorter subsequent Retry-After never shortens a longer active cooldown', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-overlap-008');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    let releaseShort!: () => void;
    let releaseLong!: () => void;
    const pShort = new Promise<void>(r => (releaseShort = r));
    const pLong = new Promise<void>(r => (releaseLong = r));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/days/1/')) {
        await pLong;
        return new Response('', { status: 429, headers: { 'Retry-After': '600' } });
      }
      if (url.includes('/weeks/1/')) {
        await pShort;
        return new Response('', { status: 429, headers: { 'Retry-After': '45' } });
      }
      return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
    }) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const longReq = provider.runIsolatedDiagnostic('reliance_daily');
      const shortReq = provider.getCandlesWithMeta('INFY', '1W', 10);

      releaseLong();
      await longReq;
      assert.equal(getCategoryRateLimitSnapshot('historical_candles', LIVE_MARKET_MS).remainingSeconds, 600);

      releaseShort();
      await shortReq;
      assert.equal(
        getCategoryRateLimitSnapshot('historical_candles', LIVE_MARKET_MS).remainingSeconds,
        600,
        'Shorter Retry-After (45s) must never overwrite longer active cooldown (600s)'
      );
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 9. Retry-After > 300s is preserved without truncation
test('Phase 10.2.5: Retry-After exceeding 300s is preserved completely', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-long-retry-009');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response('', { status: 429, headers: { 'Retry-After': '327' } })) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(res.responseMetadata.retryAfterSeconds, 327);
      assert.equal(res.cooldownRemainingSeconds, 327);
      assert.equal(getCategoryRateLimitSnapshot('historical_candles', LIVE_MARKET_MS).remainingSeconds, 327);
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 10 & 11. Isolated diagnostic sends strictly 1 request and 0 requests during cooldown
test('Phase 10.2.5: isolated diagnostic sends strictly 1 request and 0 requests while cooling down', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-single-010');
  const origFetch = globalThis.fetch;
  let upstreamCount = 0;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () => {
      upstreamCount++;
      return new Response('', { status: 429, headers: { 'Retry-After': '120' } });
    }) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const first = await provider.runIsolatedDiagnostic('reliance_intraday_15m');
      assert.equal(upstreamCount, 1);
      assert.equal(first.upstreamRequestSent, true);
      assert.equal(first.status, 'RATE_LIMITED');

      const second = await provider.runIsolatedDiagnostic('reliance_intraday_15m');
      assert.equal(upstreamCount, 1, 'Second isolated call during active cooldown must NOT hit upstream');
      assert.equal(second.upstreamRequestSent, false);
      assert.equal(second.status, 'SKIPPED_COOLDOWN');
      assert.ok(second.skippedReason?.includes('cooldown'));
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 12. Isolated Diagnostic Mode persistence defaults to false and persists across reloads
test('Phase 10.2.5: Isolated Diagnostic Mode defaults to false and persists cleanly in storage', () => {
  const storage = createMemoryStorage();
  assert.equal(loadIsolatedDiagnosticMode(storage), false);

  saveIsolatedDiagnosticMode(true, storage);
  assert.equal(storage.getItem(ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY), 'true');
  assert.equal(loadIsolatedDiagnosticMode(storage), true);

  saveIsolatedDiagnosticMode(false, storage);
  assert.equal(storage.getItem(ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY), null);
  assert.equal(loadIsolatedDiagnosticMode(storage), false);
});

// 13. Worker auth protection on /api/market/diagnostics/isolated (fail closed 503/401)
test('Phase 10.2.5: Worker /api/market/diagnostics/isolated rejects unauthenticated and misconfigured requests', async () => {
  const req = new Request('https://example.com/api/market/diagnostics/isolated?target=reliance_daily');

  // Missing AUTHORIZED_EMAIL -> 503 fail closed
  const res503 = await worker.fetch(req, {
    FIREBASE_PROJECT_ID: 'demo-proj'
  } as any);
  assert.equal(res503.status, 503);

  // Configured AUTHORIZED_EMAIL but missing Bearer token -> 401
  const res401 = await worker.fetch(req, {
    FIREBASE_PROJECT_ID: 'demo-proj',
    AUTHORIZED_EMAIL: 'owner@example.com'
  } as any);
  assert.equal(res401.status, 401);
});

// 14. Secret / Authorization / raw body redaction on isolated diagnostic responses
test('Phase 10.2.5: diagnostic output never leaks bearer tokens, cookies, or raw error bodies', async () => {
  const secretToken = 'super-secret-upstox-jwt-token-xyz-999999';
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken(secretToken);
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          errors: [{ errorCode: 'UDAPI10005', message: `Rate limited for token ${secretToken} cookie=abc123` }]
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'session=top-secret-cookie',
            'Retry-After': '60'
          }
        }
      )) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const res = await provider.runIsolatedDiagnostic('reliance_quote');
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes(secretToken), false);
      assert.equal(serialized.includes('top-secret-cookie'), false);
      assert.equal(serialized.includes('cookie=abc123'), false);
      assert.equal(res.responseMetadata.upstreamErrorCode, 'UDAPI10005');
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

// 15. Quotes continue working independently while candles fail -> overallHealth is DEGRADED
test('Phase 10.2.5: healthy quotes paired with rate-limited candles report overallHealth DEGRADED', async () => {
  UpstoxSessionManager.clearToken();
  UpstoxSessionManager.setToken('phase1025-test-token-health-015');
  const origFetch = globalThis.fetch;

  await withFrozenClock(LIVE_MARKET_MS, async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v2/market-quote/quotes')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              'NSE_EQ:RELIANCE': {
                last_price: 1216.9,
                last_trade_time: String(LIVE_MARKET_MS - 2000),
                timestamp: String(LIVE_MARKET_MS),
                ohlc: { open: 1210, high: 1220, low: 1205, close: 1215 },
                volume: 1000000
              }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/v3/historical-candle/')) {
        return new Response(
          JSON.stringify({ errors: [{ errorCode: 'UDAPI10005', message: 'Too Many Request Sent' }] }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '327' } }
        );
      }
      return new Response(JSON.stringify({ status: 'success', data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const provider = new UpstoxMarketProvider();
      const quoteProbe = await provider.runIsolatedDiagnostic('reliance_quote');
      const dailyProbe = await provider.runIsolatedDiagnostic('reliance_daily');
      const intraProbe = await provider.runIsolatedDiagnostic('reliance_intraday_15m');

      assert.equal(quoteProbe.status, 'PASS');
      assert.equal(quoteProbe.samplePrice, 1216.9);
      assert.equal(dailyProbe.status, 'RATE_LIMITED');
      assert.equal(intraProbe.status, 'RATE_LIMITED');

      const status = provider.getStatus();
      assert.equal(status.authHealth, 'AUTHENTICATED');
      assert.equal(status.quoteHealth, 'HEALTHY');
      assert.equal(status.historicalCandleHealth, 'RATE_LIMITED');
      assert.equal(status.intradayCandleHealth, 'RATE_LIMITED');
      assert.equal(status.analyticsAvailability, 'UNAVAILABLE');
      assert.equal(status.overallHealth, 'DEGRADED');
    } finally {
      globalThis.fetch = origFetch;
      UpstoxSessionManager.clearToken();
    }
  });
});

test('Only a documented rate-limit code can confirm an Upstox quota on a 429', async () => {
  const original = globalThis.fetch;
  try {
    for (const errorCode of ['UDAPI10000', 'UDAPI10006', 'UDAPI10050', 'UDAPI99999']) {
      UpstoxSessionManager.clearToken();
      UpstoxSessionManager.setToken('mock-isolated-test-' + errorCode);
      globalThis.fetch = async () => Response.json(
        { errors: [{ errorCode, message: 'Too many requests' }] },
        { status: 429, headers: { 'Retry-After': '327' } }
      );
      const provider = new UpstoxMarketProvider();
      const result = await provider.runIsolatedDiagnostic('reliance_daily');
      assert.equal(result.responseMetadata.upstreamErrorCode, errorCode);
      assert.equal(result.cause, 'UNKNOWN_HTTP_429');
      assert.equal(result.responseMetadata.retryAfterSeconds, 327);
      assert.equal((await provider.runIsolatedDiagnostic('reliance_daily')).status, 'SKIPPED_COOLDOWN');
    }
  } finally {
    globalThis.fetch = original;
    UpstoxSessionManager.clearToken();
  }
});

test('Isolated candle probes distinguish a Cloudflare 1015 marker from ordinary plain text', async () => {
  const previous = globalThis.fetch;
  try {
    for (const [body, server, expected] of [
      ['error code: 1015\n', 'cloudflare', 'SUSPECTED_GATEWAY_THROTTLING'],
      ['error code: 1015', 'other', 'UNKNOWN_HTTP_429'],
      ['Too Many Requests', 'cloudflare', 'UNKNOWN_HTTP_429'],
      ['unrelated order 1015', 'cloudflare', 'UNKNOWN_HTTP_429']
    ] as const) {
      UpstoxSessionManager.clearToken();
      UpstoxSessionManager.setToken('phase11-local-only-candle-check');
      globalThis.fetch = async () => new Response(body, {
        status: 429, headers: {server, 'cf-ray':'fixture', 'Retry-After':'388', 'Content-Type':'text/plain'}
      });
      const result = await new UpstoxMarketProvider().runIsolatedDiagnostic('reliance_daily');
      assert.equal(result.cause, expected);
      assert.equal(result.responseMetadata.retryAfterSeconds, 388);
      assert.equal(result.status, 'RATE_LIMITED');
      assert.equal(result.responseMetadata.upstreamErrorCode, null);
    }
  } finally {
    globalThis.fetch = previous;
    UpstoxSessionManager.clearToken();
  }
});
