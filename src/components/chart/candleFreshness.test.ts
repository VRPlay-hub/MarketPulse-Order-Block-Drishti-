import test from 'node:test';
import assert from 'node:assert/strict';
import type { OHLCVCandle } from '../../types/market.ts';
import {
  UpstoxMarketProvider,
  globalMarketCache,
  resetProviderTelemetryForTests,
  validateMarketCandles
} from '../../server/marketDataService.ts';
import { buildLightweightChartSeries, formatISTTimestamp } from '../../utils/marketFormat.ts';
import {
  awaitingIntradaySlot,
  computeCandleUpdatePlan,
  mergeCandlesPreserveCompleted
} from '../../utils/marketSync.ts';
import { buildChartFreshnessSummary } from './candleFreshness.ts';

function upstoxRow(iso: string, open: number, high: number, low: number, close: number, volume = 1000) {
  return [`${iso}+05:30`, open, high, low, close, volume] as [string, number, number, number, number, number];
}

function makeCandle(iso: string, open: number, high: number, low: number, close: number, volume = 1000): OHLCVCandle {
  return {
    timestamp: formatISTTimestamp(Date.parse(`${iso}+05:30`)).replace(' IST', ''),
    timeUnix: Math.floor(Date.parse(`${iso}+05:30`) / 1000),
    open,
    high,
    low,
    close,
    volume
  };
}

function build80BarsEndingAt0945(): OHLCVCandle[] {
  const startMs = Date.parse('2026-12-31T09:45:00+05:30');
  const bars: OHLCVCandle[] = [];
  for (let i = 79; i >= 0; i--) {
    const ms = startMs - i * 15 * 60 * 1000;
    const iso = new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 19);
    bars.push(makeCandle(iso, 1200 + (79 - i) * 0.1, 1201 + (79 - i) * 0.1, 1199 + (79 - i) * 0.1, 1200.5 + (79 - i) * 0.1, 1000));
  }
  return bars;
}

test('Phase 11 audit: session-only reuseClientHistory, dedup, validation, and chart series do not hide a newer 10:00 or 10:30 bar', async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  resetProviderTelemetryForTests();

  let clockMs = Date.parse('2026-12-31T10:01:13+05:30');
  Date.now = () => clockMs;

  const intraRows: Array<[string, number, number, number, number, number]> = [
    upstoxRow('2026-12-31T09:15:00', 1207, 1209, 1206, 1208, 1500),
    upstoxRow('2026-12-31T09:30:00', 1208, 1210, 1207, 1209, 1600),
    upstoxRow('2026-12-31T09:45:00', 1209, 1211, 1208, 1210, 1700),
    upstoxRow('2026-12-31T10:00:00', 1210, 1212, 1209, 1211.5, 900)
  ];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/market/status/NSE')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/market/holidays')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    if (url.includes('/historical-candle/intraday/')) {
      return new Response(JSON.stringify({ status: 'success', data: { candles: intraRows } }), { status: 200 });
    }
    throw new Error(`Unexpected URL in session-only test: ${url}`);
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider('test-token-123456', { allowDemoFallback: false });
    const prev80 = build80BarsEndingAt0945();

    const res = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental',
      baselineDate: '2026-12-31'
    });

    assert.equal(res.meta.cacheTier, 'live_developing');
    assert.equal(res.candles.length, 4);
    assert.equal(res.candles.at(-1)?.timeUnix, Math.floor(Date.parse('2026-12-31T10:00:00+05:30') / 1000));

    // Validate chronological & OHLC integrity
    assert.equal(validateMarketCandles(res.candles).isValid, true);

    // Client merge on rolling 80-bar window preserves length 80 and exposes 10:00 bar
    const merged = mergeCandlesPreserveCompleted(prev80, res.candles, '15M', {
      nowMs: clockMs,
      sessionState: res.meta.marketSessionState,
      preserveDevelopingOpen: true,
      allowCompletedCorrection: true,
      maxCount: 80
    });
    assert.equal(merged.length, 80);
    assert.equal(merged.at(-1)?.timeUnix, Math.floor(Date.parse('2026-12-31T10:00:00+05:30') / 1000));

    // Chart normalization and update plan emit SET_DATA (rolling 80-bar window) exposing 10:00 bar
    const prevSeries = buildLightweightChartSeries(prev80, '15M', [20, 50]);
    const nextSeries = buildLightweightChartSeries(merged, '15M', [20, 50]);
    assert.equal(nextSeries.candles.at(-1)?.time, Math.floor(Date.parse('2026-12-31T10:00:00+05:30') / 1000));
    assert.deepEqual(computeCandleUpdatePlan(prevSeries.candles, nextSeries.candles), {
      type: 'SET_DATA',
      reason: 'history_changed'
    });
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    resetProviderTelemetryForTests();
  }
});

test('Phase 11 audit: upstreamFetchedAtMs is retained across cache hits and stale fallback, never overwritten by request check time', async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  resetProviderTelemetryForTests();

  const t0 = Date.parse('2026-12-31T10:00:03+05:30');
  const t1 = Date.parse('2026-12-31T10:00:07+05:30'); // within 8s DEVELOPING_OPEN TTL
  const t2 = Date.parse('2026-12-31T10:00:09+05:30'); // still within TTL, upstream fails -> stale_preserved with retained fetch time
  const t3 = Date.parse('2026-12-31T10:01:13+05:30'); // TTL expired, fresh live fetch

  let clockMs = t0;
  let shouldFailIntraday = false;
  let intradayCalls = 0;
  let return1000Bar = false;
  Date.now = () => clockMs;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/market/status/NSE')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/market/holidays')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    if (url.includes('/historical-candle/intraday/')) {
      intradayCalls++;
      if (shouldFailIntraday) {
        return new Response(JSON.stringify({ status: 'error', errors: [{ message: 'Temporary upstream failure' }] }), { status: 500 });
      }
      const candles = [
        upstoxRow('2026-12-31T09:30:00', 1208, 1210, 1207, 1209, 1600),
        upstoxRow('2026-12-31T09:45:00', 1209, 1211, 1208, 1210, 1700)
      ];
      if (return1000Bar) {
        candles.push(upstoxRow('2026-12-31T10:00:00', 1210, 1212, 1209, 1211.5, 900));
      }
      return new Response(JSON.stringify({ status: 'success', data: { candles } }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider('test-token-123456', { allowDemoFallback: false });

    // 1. Live fetch at 10:00:03
    const live1 = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental',
      baselineDate: '2026-12-31'
    });
    assert.equal(intradayCalls, 1);
    assert.equal(live1.meta.cacheTier, 'live_developing');
    assert.equal(live1.meta.upstreamFetchedAtMs, t0);
    assert.equal(live1.meta.serverFetchedAtMs, t0);

    // 2. Cache hit at 10:00:07 — serverFetchedAtMs advances, upstreamFetchedAtMs stays t0
    clockMs = t1;
    const cached = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental',
      baselineDate: '2026-12-31'
    });
    assert.equal(intradayCalls, 1);
    assert.equal(cached.meta.cacheTier, 'cached_developing');
    assert.equal(cached.meta.upstreamFetchedAtMs, t0);
    assert.equal(cached.meta.serverFetchedAtMs, t1);

    // 3. Forced upstream failure at 10:00:09 — stale_preserved keeps retained t0 fetch time
    clockMs = t2;
    shouldFailIntraday = true;
    const stale = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental',
      baselineDate: '2026-12-31',
      forceRefresh: true
    });
    assert.equal(stale.meta.cacheTier, 'stale_preserved');
    assert.equal(stale.meta.upstreamFetchedAtMs, t0);
    assert.equal(stale.meta.serverFetchedAtMs, t2);
    assert.ok(stale.meta.staleWarning);

    // 4. Fresh live fetch at 10:01:13 — returns 10:00 bar and updates upstreamFetchedAtMs to t3
    clockMs = t3;
    shouldFailIntraday = false;
    return1000Bar = true;
    const live2 = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental',
      baselineDate: '2026-12-31'
    });
    assert.equal(live2.meta.cacheTier, 'live_developing');
    assert.equal(live2.meta.upstreamFetchedAtMs, t3);
    assert.equal(live2.candles.at(-1)?.timeUnix, Math.floor(Date.parse('2026-12-31T10:00:00+05:30') / 1000));

    // 5. Cache entry without storedAtMs -> upstreamFetchedAtMs stays null (Unknown), never Date.now()
    globalMarketCache.clear();
    const unconfigured = new UpstoxMarketProvider('', { allowDemoFallback: false });
    const unavail = await unconfigured.getCandlesWithMeta('RELIANCE', '15M', 80);
    assert.equal(unavail.meta.upstreamFetchedAtMs, null);
    assert.equal(unavail.meta.upstreamFetchedAtIST, null);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    resetProviderTelemetryForTests();
  }
});

test('Phase 11 diagnostic: buildChartFreshnessSummary distinguishes live broker delay, local cache, stale, and unknown source time', () => {
  const checked100113 = Date.parse('2026-12-31T10:01:13+05:30');
  const latest0945 = Math.floor(Date.parse('2026-12-31T09:45:00+05:30') / 1000);
  const awaiting1000 = awaitingIntradaySlot('15M', latest0945, checked100113, 'MARKET_OPEN');
  assert.equal(awaiting1000, '10:00');

  const baseMeta = {
    symbol: 'RELIANCE',
    timeframe: '15M' as const,
    mode: 'incremental' as const,
    marketSessionState: 'MARKET_OPEN' as const,
    sessionSource: 'upstox_api' as const,
    isDevelopingLastCandle: false,
    developingBarStatus: 'CONFIRMED' as const,
    latestCandleTimeUnix: latest0945,
    latestCandleTimestampIST: '31 Dec 2026, 09:45:00',
    serverFetchedAtIST: '31 Dec 2026, 10:01:13 IST',
    serverFetchedAtMs: checked100113,
    upstreamFetchedAtIST: '31 Dec 2026, 10:01:13 IST',
    upstreamFetchedAtMs: checked100113,
    cacheTier: 'live_developing' as const,
    historicalCached: false
  };

  // Live fetch awaiting 10:00 -> broker publication delay / no bar yet, elapsed 1m 13s
  const liveSummary = buildChartFreshnessSummary({ meta: baseMeta, awaitingSlot: awaiting1000 });
  assert.equal(liveSummary.sourceLabel, 'Live');
  assert.equal(liveSummary.awaitingElapsedLabel, '1m 13s');
  assert.ok(liveSummary.brokerDelayNote.toLowerCase().includes('broker'));

  // Cache hit at 10:31:28 awaiting 10:30 with earlier upstream fetch 10:31:21 -> elapsed 1m 28s
  const checked103128 = Date.parse('2026-12-31T10:31:28+05:30');
  const upstream103121 = Date.parse('2026-12-31T10:31:21+05:30');
  const cacheSummary = buildChartFreshnessSummary({
    meta: {
      ...baseMeta,
      serverFetchedAtMs: checked103128,
      upstreamFetchedAtMs: upstream103121,
      upstreamFetchedAtIST: '31 Dec 2026, 10:31:21 IST',
      cacheTier: 'cached_developing'
    },
    awaitingSlot: '10:30'
  });
  assert.equal(cacheSummary.sourceLabel, 'Cache');
  assert.equal(cacheSummary.awaitingElapsedLabel, '1m 28s');
  assert.ok(cacheSummary.brokerDelayNote.toLowerCase().includes('cache'));
  assert.ok(cacheSummary.upstreamTimeLabel.includes('10:31:21'));

  // Stale fallback
  const staleSummary = buildChartFreshnessSummary({
    meta: { ...baseMeta, cacheTier: 'stale_preserved' },
    awaitingSlot: '10:00',
    isStale: true
  });
  assert.equal(staleSummary.sourceLabel, 'Stale');
  assert.ok(staleSummary.brokerDelayNote.toLowerCase().includes('error'));

  // Unknown upstream timestamp
  const unknownSummary = buildChartFreshnessSummary({
    meta: { ...baseMeta, upstreamFetchedAtMs: null, upstreamFetchedAtIST: null },
    awaitingSlot: '10:00'
  });
  assert.equal(unknownSummary.upstreamTimeLabel, 'Unknown');
  assert.ok(unknownSummary.brokerDelayNote.toLowerCase().includes('unavailable'));
});

test('Phase 11 edge case: fresh empty intraday response keeps historical cacheTier and upstreamFetchedAtMs separate from probe time', async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  resetProviderTelemetryForTests();

  const tHist = Date.parse('2026-12-31T09:15:00+05:30');
  const tEmpty = Date.parse('2026-12-31T10:00:13+05:30');
  let clockMs = tHist;
  let intradayCalls = 0;
  Date.now = () => clockMs;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/market/status/NSE')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/market/holidays')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    if (url.includes('/historical-candle/intraday/')) {
      intradayCalls++;
      return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
    }
    if (url.includes('/historical-candle/')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            upstoxRow('2026-12-30T15:00:00', 1200, 1202, 1199, 1201, 1000),
            upstoxRow('2026-12-30T15:15:00', 1201, 1203, 1200, 1202, 1100)
          ]
        }
      }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider('test-token-123456', { allowDemoFallback: false });

    // Initial full fetch stores historical bars at tHist while intraday returns empty
    const first = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'full' });
    assert.equal(first.candles.length, 2);
    assert.equal(first.meta.cacheTier, 'full_fetch');
    assert.equal(first.meta.upstreamFetchedAtMs, tHist);
    assert.equal(first.meta.intradayProbeStatus, 'EMPTY');
    assert.equal(first.meta.intradayProbeAtMs, tHist);

    // Later fresh empty intraday probe at tEmpty leaves cached historical bars on screen
    clockMs = tEmpty;
    const second = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
    assert.equal(intradayCalls, 2);
    assert.equal(second.candles.length, 2);
    assert.equal(second.meta.cacheTier, 'cached_historical');
    assert.equal(second.meta.upstreamFetchedAtMs, tHist);
    assert.equal(second.meta.intradayProbeStatus, 'EMPTY');
    assert.equal(second.meta.intradayProbeAtMs, tEmpty);

    const summary = buildChartFreshnessSummary({
      meta: second.meta,
      awaitingSlot: '10:00'
    });
    assert.equal(summary.sourceLabel, 'Cache');
    assert.ok(summary.upstreamTimeLabel.includes('09:15:00'));
    assert.ok(summary.probeLabel?.includes('Intraday: Empty'));
    assert.ok(summary.probeLabel?.includes('10:00:13'));
    assert.ok(summary.brokerDelayNote.includes('broker had no bar after 10:00 IST'));
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    resetProviderTelemetryForTests();
  }
});

test('Phase 11 edge case: pre-slot successful fetch never attributes delay to broker', () => {
  const preSlot = Date.parse('2026-12-31T09:59:58+05:30');
  const postSlot = Date.parse('2026-12-31T10:00:05+05:30');
  const checked100003 = Date.parse('2026-12-31T10:00:03+05:30');
  const latest0945 = Math.floor(Date.parse('2026-12-31T09:45:00+05:30') / 1000);

  const baseMeta = {
    symbol: 'RELIANCE',
    timeframe: '15M' as const,
    mode: 'incremental' as const,
    marketSessionState: 'MARKET_OPEN' as const,
    sessionSource: 'upstox_api' as const,
    isDevelopingLastCandle: false,
    developingBarStatus: 'CONFIRMED' as const,
    latestCandleTimeUnix: latest0945,
    latestCandleTimestampIST: '31 Dec 2026, 09:45:00',
    serverFetchedAtIST: '31 Dec 2026, 10:00:03 IST',
    serverFetchedAtMs: checked100003,
    upstreamFetchedAtIST: '31 Dec 2026, 09:59:58 IST',
    upstreamFetchedAtMs: preSlot,
    intradayProbeStatus: 'DATA' as const,
    intradayProbeAtIST: '31 Dec 2026, 09:59:58 IST',
    intradayProbeAtMs: preSlot,
    cacheTier: 'live_developing' as const,
    historicalCached: false
  };

  // Pre-slot DATA fetch must NOT blame broker
  const preData = buildChartFreshnessSummary({ meta: baseMeta, awaitingSlot: '10:00' });
  assert.ok(preData.brokerDelayNote.includes('cannot attribute delay to broker'));
  assert.ok(preData.brokerDelayNote.includes('before 10:00 IST'));

  // Pre-slot EMPTY fetch must NOT blame broker
  const preEmpty = buildChartFreshnessSummary({
    meta: { ...baseMeta, intradayProbeStatus: 'EMPTY' },
    awaitingSlot: '10:00'
  });
  assert.ok(preEmpty.brokerDelayNote.includes('not verified after 10:00 IST'));

  // Post-slot DATA fetch MAY attribute delay to broker/no new bar yet
  const postData = buildChartFreshnessSummary({
    meta: {
      ...baseMeta,
      serverFetchedAtMs: postSlot,
      upstreamFetchedAtMs: postSlot,
      intradayProbeAtMs: postSlot,
      intradayProbeAtIST: '31 Dec 2026, 10:00:05 IST'
    },
    awaitingSlot: '10:00'
  });
  assert.ok(postData.brokerDelayNote.includes('broker publication delay'));

  // ERROR probe must NOT blame broker
  const errProbe = buildChartFreshnessSummary({
    meta: { ...baseMeta, intradayProbeStatus: 'ERROR', intradayProbeAtMs: null, intradayProbeAtIST: null },
    awaitingSlot: '10:00'
  });
  assert.equal(errProbe.probeLabel, 'Intraday: Error');
  assert.ok(errProbe.brokerDelayNote.includes('cannot be attributed to broker'));
});
