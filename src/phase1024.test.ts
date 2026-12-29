import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRetryAfterSeconds,
  computeBackoffDelayMs,
  formatCooldownDuration
} from './utils/marketSync.ts';
import {
  calculateMarketBreadthAndSentiment,
  deriveSectorsFromStocks,
  resolveCollectionFeedState,
  getFeedStateDisplay
} from './utils/marketFormat.ts';
import {
  UpstoxMarketProvider,
  UpstoxSessionManager,
  resetProviderTelemetryForTests,
  isCategoryInCooldown,
  getCategoryRateLimitSnapshot,
  CACHE_TTL_SECONDS
} from './server/marketDataService.ts';
import { TRACKED_UNIVERSE_METADATA } from './data/trackedUniverse.ts';

function makeDailyCandlesPayload(count = 30, basePrice = 1200): Array<[string, number, number, number, number, number, number]> {
  const rows: Array<[string, number, number, number, number, number, number]> = [];
  const start = Date.UTC(2026, 10, 1);
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(start + i * 86400_000);
    const isoDate = d.toISOString().slice(0, 10);
    const close = Number((basePrice + i * 2).toFixed(2));
    rows.push([`${isoDate}T00:00:00+05:30`, close - 1, close + 4, close - 3, close, 500000 + i * 1000, 0]);
  }
  return rows;
}

function makeIntradayCandlesPayload(nowMs: number, count = 20, basePrice = 1220): Array<[string, number, number, number, number, number, number]> {
  const rows: Array<[string, number, number, number, number, number, number]> = [];
  const baseMin = Math.floor(nowMs / 60_000) * 60_000;
  for (let i = 0; i < count; i++) {
    const ts = new Date(baseMin - i * 60_000).toISOString();
    const close = Number((basePrice + (i % 5) * 0.5).toFixed(2));
    rows.push([ts, close - 0.5, close + 1, close - 1, close, 12000 + i * 100, 0]);
  }
  return rows;
}

function buildAllQuotesResponse(nowMs: number): Record<string, unknown> {
  const data: Record<string, unknown> = {
    'NSE_INDEX:Nifty 50': { instrument_token: 'NSE_INDEX|Nifty 50', last_price: 24550.25, net_change: 112.4, ohlc: { open: 24480, high: 24610, low: 24450, close: 24437.85 }, last_trade_time: String(nowMs) },
    'NSE_INDEX:Nifty Bank': { instrument_token: 'NSE_INDEX|Nifty Bank', last_price: 52340.5, net_change: 245.1, ohlc: { open: 52100, high: 52490, low: 52050, close: 52095.4 }, last_trade_time: String(nowMs) },
    'NSE_INDEX:India VIX': { instrument_token: 'NSE_INDEX|India VIX', last_price: 13.85, net_change: -0.42, ohlc: { open: 14.2, high: 14.4, low: 13.7, close: 14.27 }, last_trade_time: String(nowMs) }
  };
  for (let i = 0; i < TRACKED_UNIVERSE_METADATA.length; i++) {
    const m = TRACKED_UNIVERSE_METADATA[i];
    const key = m.instrumentKey.replace('|', ':');
    const prev = 1000 + i * 50;
    const change = i % 3 === 0 ? -8.5 : 12.25;
    data[key] = {
      instrument_token: m.instrumentKey,
      last_price: prev + change,
      net_change: change,
      ohlc: { open: prev, high: prev + 20, low: prev - 15, close: prev },
      volume: 1000000 + i * 25000,
      last_trade_time: String(nowMs)
    };
  }
  return { status: 'success', data };
}

test('Phase 10.2.4: parseRetryAfterSeconds & computeBackoffDelayMs preserve explicit Retry-After > 300s and HTTP-date', () => {
  const nowMs = Date.UTC(2026, 11, 29, 5, 30, 0); // 11:00 IST

  // Explicit 900s must NOT be truncated to 300s when no caller maxSeconds is specified
  assert.equal(parseRetryAfterSeconds('900', nowMs), 900);

  // HTTP-date 15 minutes in the future must NOT be truncated to 300s
  const httpDate = new Date(nowMs + 900_000).toUTCString();
  assert.equal(parseRetryAfterSeconds(httpDate, nowMs), 900);

  // Explicit caller cap still respected for backward compatibility
  assert.equal(parseRetryAfterSeconds('999', nowMs, 300), 300);

  // computeBackoffDelayMs must NOT shorten explicit broker Retry-After: 900s
  assert.equal(
    computeBackoffDelayMs(0, { retryAfterSeconds: 900, baseDelayMs: 15000, maxDelayMs: 300000 }),
    900_000
  );

  // Optional jitter is strictly additive (never shortens Retry-After)
  assert.equal(
    computeBackoffDelayMs(0, {
      retryAfterSeconds: 900,
      baseDelayMs: 15000,
      maxDelayMs: 300000,
      jitterFraction: 0.1,
      randomFn: () => 1.0
    }),
    990_000
  );

  assert.equal(formatCooldownDuration(900), '15m');
  assert.equal(formatCooldownDuration(238), '3m 58s');
  assert.equal(formatCooldownDuration(45), '45s');
});

test('Phase 10.2.4: candle 429 (Retry-After: 900) is isolated from quotes, never cleared by successful quotes, blocks forceRefresh, and recovers after expiry', async () => {
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'phase1024_isolation_token_safe';

  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  let fakeNow = Date.UTC(2026, 11, 29, 5, 30, 0); // Tue 11:00 IST (market open)
  Date.now = () => fakeNow;

  let quoteCalls = 0;
  let historicalCalls = 0;
  let intradayCalls = 0;
  let candlesReturn429 = true;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/v2/market-quote/quotes')) {
      quoteCalls++;
      return new Response(JSON.stringify(buildAllQuotesResponse(fakeNow)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/v3/historical-candle/intraday/')) {
      intradayCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeIntradayCandlesPayload(fakeNow, 15, 1221) }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/v3/historical-candle/')) {
      historicalCalls++;
      if (candlesReturn429) {
        return new Response(JSON.stringify({ status: 'error', errors: [{ errorCode: 'UDAPI10005', message: 'Too many requests' }] }), {
          status: 429,
          headers: { 'Retry-After': '900', 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeDailyCandlesPayload(30, 1221) }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/v2/market/status/')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/v2/market/holidays/')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();

    // 1. Historical daily candle returns 429 with explicit Retry-After: 900s
    // (Isolated intraday category succeeded, so only today's genuine developing bar is returned — zero fabricated history!)
    const c1 = await provider.getCandlesWithMeta('RELIANCE', '1D', 30);
    assert.ok(c1.candles.length <= 1);
    assert.equal(c1.meta.errorCode, 'HTTP_429');
    assert.equal(c1.meta.retryAfterSeconds, 900);
    assert.equal(historicalCalls, 1);
    assert.equal(isCategoryInCooldown('historical_candles', fakeNow), true);
    assert.equal(isCategoryInCooldown('quotes', fakeNow), false);
    assert.equal(isCategoryInCooldown('intraday_candles', fakeNow), false);

    const histSnap = getCategoryRateLimitSnapshot('historical_candles', fakeNow);
    assert.equal(histSnap.originalRetryAfterSeconds, 900);
    assert.equal(histSnap.remainingSeconds, 900);
    assert.equal(histSnap.cause, 'CONFIRMED_UPSTOX_RATE_LIMIT');
    assert.equal(histSnap.lastSanitizedUpstreamCode, 'UDAPI10005');

    // 2. Repeated manual forceRefresh during cooldown MUST NOT hit upstream historical_candles
    const cForced = await provider.getCandlesWithMeta('RELIANCE', '1D', 30, { forceRefresh: true });
    assert.ok(cForced.candles.length <= 1);
    assert.equal(cForced.meta.errorCode, 'HTTP_429');
    assert.equal(historicalCalls, 1); // blocked by historical_candles cooldown!
    assert.ok(intradayCalls <= 2); // intraday category is isolated and not rate-limited

    // 3. Successful quotes & indices continue working independently AND do NOT clear historical_candles cooldown
    const quotes = await provider.getQuotes(['RELIANCE', 'TCS', 'INFY'], { forceRefresh: true });
    assert.equal(quoteCalls, 1);
    assert.equal(quotes.every(q => q.dataAvailable === true && q.isDemoData === false), true);
    assert.equal(quotes[0].lastPrice > 0, true);
    assert.equal(isCategoryInCooldown('historical_candles', fakeNow), true);
    assert.equal(provider.getStatus().rateLimitUntilMs, null);
    assert.ok((provider.getStatus().candleRateLimitUntilMs ?? 0) > fakeNow + 890_000);
    assert.equal(provider.getStatus().feedState, 'LIVE_QUOTES_CANDLES_RATE_LIMITED');

    // 4. Quote-only dashboard analytics remain usable while candles are rate-limited
    const breadth = calculateMarketBreadthAndSentiment(quotes);
    assert.equal(breadth.withQuotes, 3);
    assert.equal(breadth.withAnalytics, 0);
    assert.ok(breadth.advances + breadth.declines + breadth.unchanged === 3);
    const sectors = deriveSectorsFromStocks(quotes, { isMarketOpen: true });
    assert.ok(sectors.length > 0);
    assert.equal(
      resolveCollectionFeedState({
        dataSource: 'LIVE_UPSTOX',
        stocks: quotes,
        indices: [],
        candleRateLimited: true,
        candlesLoadedCount: 0,
        isPollingActive: true
      }),
      'LIVE_QUOTES_CANDLES_RATE_LIMITED'
    );

    // 5. Advance clock past genuine 900s cooldown -> automatic recovery succeeds!
    candlesReturn429 = false;
    fakeNow += 901_000;
    assert.equal(isCategoryInCooldown('historical_candles', fakeNow), false);
    const recovered = await provider.getCandlesWithMeta('RELIANCE', '1D', 30);
    assert.equal(recovered.candles.length, 30);
    assert.equal(historicalCalls, 2);
    assert.equal(isCategoryInCooldown('historical_candles', fakeNow), false);
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2.4: cold hydration stops immediately on 429 and deduplicates concurrent in-flight candle requests', async () => {
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'phase1024_dedupe_token_safe';

  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const fakeNow = Date.UTC(2026, 11, 29, 5, 30, 0);
  Date.now = () => fakeNow;

  let historicalCalls = 0;
  let intradayCalls = 0;
  let quoteCalls = 0;
  let releaseCandle!: () => void;
  const candleGate = new Promise<void>(resolve => { releaseCandle = resolve; });
  let mode: 'dedupe' | 'burst429' = 'dedupe';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/v2/market-quote/quotes')) {
      quoteCalls++;
      return new Response(JSON.stringify(buildAllQuotesResponse(fakeNow)), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/intraday/')) {
      intradayCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeIntradayCandlesPayload(fakeNow, 15, 1200) }
      }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/')) {
      historicalCalls++;
      if (mode === 'dedupe') {
        await candleGate;
        return new Response(JSON.stringify({
          status: 'success',
          data: { candles: makeDailyCandlesPayload(30, 1200) }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error', message: 'Rate limited' }), {
        status: 429,
        headers: { 'Retry-After': '120' }
      });
    }
    if (url.includes('/v2/market/status/')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/v2/market/holidays/')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();

    // Concurrent identical requests must coalesce into 1 upstream fetch per endpoint category
    const p1 = provider.getCandlesWithMeta('RELIANCE', '1D', 30);
    const p2 = provider.getCandlesWithMeta('RELIANCE', '1D', 30);
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseCandle();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.candles.length, 30);
    assert.equal(r2.candles.length, 30);
    assert.equal(historicalCalls, 1);
    assert.ok(intradayCalls <= 1);

    // Cold hydration across 24 symbols stops immediately on 429 (bounded concurrency = 2, NOT 24 requests)
    resetProviderTelemetryForTests();
    historicalCalls = 0;
    mode = 'burst429';
    const snapshot = await provider.getSnapshot(undefined, {
      hydrateCandles: true,
      batchOffset: 0,
      batchLimit: 8,
      forceRefresh: true
    });
    assert.equal(snapshot.quotes.length, TRACKED_UNIVERSE_METADATA.length);
    assert.ok(quoteCalls >= 1);
    assert.ok(historicalCalls <= CACHE_TTL_SECONDS.CANDLE_HYDRATION_CONCURRENCY, `Expected <=2 candle calls before cooldown stop, got ${historicalCalls}`);
    assert.equal(isCategoryInCooldown('historical_candles', fakeNow), true);
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2.4: runDiagnostics skips cooled-down categories, reuses warm caches, classifies 429 safely, and returns DEGRADED', async () => {
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  const secretToken = 'SECRET_PHASE_1024_TOKEN_NEVER_LEAK';
  process.env.UPSTOX_ACCESS_TOKEN = secretToken;

  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const fakeNow = Date.UTC(2026, 11, 29, 5, 30, 0);
  Date.now = () => fakeNow;

  let candleCalls = 0;
  let quoteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/v2/market-quote/quotes')) {
      quoteCalls++;
      return new Response(JSON.stringify(buildAllQuotesResponse(fakeNow)), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/')) {
      candleCalls++;
      return new Response(JSON.stringify({ status: 'error', message: `Limit hit ${secretToken}` }), {
        status: 429,
        headers: { 'Retry-After': '238', 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/v2/market/status/')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/v2/market/holidays/')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    const report1 = await provider.runDiagnostics();
    assert.equal(report1.overallStatus, 'DEGRADED'); // quotes pass, only candles 429
    assert.equal(report1.checks.find(c => c.id === 'quote_reliance')?.status, 'PASS');
    assert.equal(report1.checks.find(c => c.id === 'indices_snapshot')?.status, 'PASS');
    assert.equal(report1.checks.find(c => c.id === 'candle_1d_reliance')?.status, 'RATE_LIMITED');
    assert.equal(report1.checks.find(c => c.id === 'candle_1d_reliance')?.originalRetryAfterSeconds, 238);
    assert.equal(report1.requestStats?.scope, 'per_isolate');
    assert.equal(JSON.stringify(report1).includes(secretToken), false);

    const candlesAfterFirst = candleCalls;

    // Second diagnostics call MUST skip cooled-down candle probes with zero extra candle upstream calls
    const report2 = await provider.runDiagnostics();
    assert.equal(report2.overallStatus, 'DEGRADED');
    assert.equal(report2.checks.find(c => c.id === 'candle_1d_reliance')?.status, 'SKIPPED_COOLDOWN');
    assert.equal(report2.checks.find(c => c.id === 'candle_1d_reliance')?.upstreamRequestSent, false);
    assert.equal(candleCalls, candlesAfterFirst);
    assert.ok(quoteCalls >= 2); // quotes remain independent!
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2.4: feed states accurately distinguish manual mode, partial data, auth expired, and healthy', () => {
  const manualState = resolveCollectionFeedState({
    dataSource: 'LIVE_UPSTOX',
    stocks: [{ dataAvailable: true, feedStatus: 'LIVE', isDemoData: false } as any],
    indices: [],
    manualMode: true,
    isPollingActive: false,
    candlesLoadedCount: 1
  });
  assert.equal(manualState, 'CACHED_MANUAL_MODE');
  assert.equal(getFeedStateDisplay(manualState).badge, 'CACHED DATA — MANUAL MODE');

  const partialState = resolveCollectionFeedState({
    dataSource: 'LIVE_UPSTOX',
    stocks: [
      { dataAvailable: true, feedStatus: 'LIVE', isDemoData: false, candlesAvailable: true } as any,
      { dataAvailable: true, feedStatus: 'LIVE', isDemoData: false, candlesAvailable: false } as any
    ],
    indices: [],
    isPollingActive: true,
    candlesLoadedCount: 1
  });
  assert.equal(partialState, 'PARTIAL_DATA');
  assert.equal(getFeedStateDisplay(partialState).badge, 'PARTIAL DATA AVAILABLE');

  const authExpiredState = resolveCollectionFeedState({
    dataSource: 'LIVE_UPSTOX',
    stocks: [],
    indices: [],
    authExpired: true
  });
  assert.equal(authExpiredState, 'AUTH_EXPIRED');
  assert.equal(getFeedStateDisplay(authExpiredState).badge, 'AUTHENTICATION EXPIRED');

  const rateLimitedState = resolveCollectionFeedState({
    dataSource: 'LIVE_UPSTOX',
    stocks: [{ dataAvailable: true, feedStatus: 'LIVE', isDemoData: false } as any],
    indices: [],
    candleRateLimited: true,
    candlesLoadedCount: 0,
    isPollingActive: true
  });
  assert.equal(rateLimitedState, 'LIVE_QUOTES_CANDLES_RATE_LIMITED');
  assert.equal(getFeedStateDisplay(rateLimitedState).badge, 'LIVE QUOTES — CANDLES RATE LIMITED');
});

test('Phase 10.2.4: 1-hour active market simulation verifies request counts per category stay safely within Upstox limits', async () => {
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'phase1024_sim_token_safe';

  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  let fakeNow = Date.UTC(2026, 11, 29, 4, 30, 0); // Tue 10:00 IST
  Date.now = () => fakeNow;

  const counts = {
    quotes: 0,
    historical_candles: 0,
    intraday_candles: 0,
    market_info: 0
  };
  const perMinuteMax = {
    quotes: 0,
    historical_candles: 0,
    intraday_candles: 0,
    market_info: 0
  };
  let minuteBucket = Math.floor(fakeNow / 60_000);
  let minuteCounts = { quotes: 0, historical_candles: 0, intraday_candles: 0, market_info: 0 };

  const bump = (cat: keyof typeof counts) => {
    const b = Math.floor(fakeNow / 60_000);
    if (b !== minuteBucket) {
      for (const k of Object.keys(perMinuteMax) as Array<keyof typeof counts>) {
        if (minuteCounts[k] > perMinuteMax[k]) perMinuteMax[k] = minuteCounts[k];
      }
      minuteBucket = b;
      minuteCounts = { quotes: 0, historical_candles: 0, intraday_candles: 0, market_info: 0 };
    }
    counts[cat]++;
    minuteCounts[cat]++;
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/v2/market-quote/quotes')) {
      bump('quotes');
      return new Response(JSON.stringify(buildAllQuotesResponse(fakeNow)), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/intraday/')) {
      bump('intraday_candles');
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeIntradayCandlesPayload(fakeNow, 25, 1220) }
      }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/')) {
      bump('historical_candles');
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeDailyCandlesPayload(40, 1200) }
      }), { status: 200 });
    }
    if (url.includes('/v2/market/status/') || url.includes('/v2/market/holidays/')) {
      bump('market_info');
      const data = url.includes('/holidays/') ? [] : { status: 'NORMAL_OPEN' };
      return new Response(JSON.stringify({ status: 'success', data }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    const allSymbols = TRACKED_UNIVERSE_METADATA.map(m => m.symbol);

    // Cold initial load: 1 batched snapshot + bounded 4-symbol hydration batches covering all 24 equities
    await provider.getSnapshot();
    for (let i = 0; i < allSymbols.length; i += 4) {
      await provider.getQuotes(allSymbols.slice(i, i + 4), { hydrateCandles: true, batchOffset: 0, batchLimit: 4 });
    }
    // Initial full load of active chart (RELIANCE 15M)
    await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'full' });

    // Simulate 3600 seconds (1 hour) of active NSE trading with 5s quote polling & 10s developing chart refresh
    for (let sec = 5; sec <= 3600; sec += 5) {
      fakeNow += 5000;
      await provider.getSnapshot();
      if (sec % 10 === 0) {
        await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
      }
      if (sec % 120 === 0) {
        await provider.getMarketSessionStatus();
      }
    }

    // Flush final minute bucket
    for (const k of Object.keys(perMinuteMax) as Array<keyof typeof counts>) {
      if (minuteCounts[k] > perMinuteMax[k]) perMinuteMax[k] = minuteCounts[k];
    }

    const totalRequests = counts.quotes + counts.historical_candles + counts.intraday_candles + counts.market_info;
    const avgPer30m = totalRequests / 2;

    console.log('[Phase 10.2.4 1h Simulation]', {
      total1h: counts,
      totalRequests,
      avgPer30m,
      peakPerMinute: perMinuteMax
    });

    // Well within documented Upstox limits (500 req/min, 2,000 req/30 min)
    assert.ok(counts.historical_candles <= 30, `Expected <=30 historical_candles in 1h (got ${counts.historical_candles})`);
    assert.ok(counts.intraday_candles <= 400, `Expected <=400 intraday_candles in 1h (got ${counts.intraday_candles})`);
    assert.ok(counts.quotes <= 750, `Expected <=750 quotes in 1h (got ${counts.quotes})`);
    assert.ok(avgPer30m < 1000, `Expected avg/30m < 1000 (got ${avgPer30m})`);
    assert.ok(
      perMinuteMax.quotes + perMinuteMax.historical_candles + perMinuteMax.intraday_candles + perMinuteMax.market_info < 100,
      'Peak combined requests/minute must stay well under 500/min'
    );
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});
