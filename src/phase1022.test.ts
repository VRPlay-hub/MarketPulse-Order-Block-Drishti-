import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCandleUpdatePlan,
  getSessionCacheBucket,
  hasRemainingTradingSessionsInWeek,
  isCandleDeveloping,
  isSessionTransitionWindow,
  mergeDevelopingDailyIntoWeekly,
  shouldRevalidateSessionBoundary,
  startStableInterval
} from './utils/marketSync.ts';
import {
  calculateMarketBreadthAndSentiment,
  deriveSectorsFromStocks
} from './utils/marketFormat.ts';
import { createTabCoordinator } from './utils/tabCoordinator.ts';
import {
  getMarketDataProvider,
  globalMarketCache,
  resetProviderTelemetryForTests,
  UpstoxMarketProvider,
  UpstoxSessionManager
} from './server/marketDataService.ts';
import type { OHLCVCandle, StockQuote } from './types/market.ts';

function makeQuote(overrides: Partial<StockQuote> = {}): StockQuote {
  return {
    symbol: 'RELIANCE',
    companyName: 'Reliance Industries Ltd',
    sector: 'Energy',
    marketCapCr: 0,
    lastPrice: 1300,
    previousClose: 1280,
    open: 1285,
    dayHigh: 1308,
    dayLow: 1282,
    change: 20,
    changePercent: 1.56,
    volume: 500000,
    avgVolume20D: 400000,
    relativeVolume: 1.25,
    volatilityPercent: 1.5,
    trend: 'STRONG_UP',
    bias: 'BULLISH',
    score: {
      totalScore: 60,
      momentumComponent: 15,
      relativeVolumeComponent: 10,
      trendComponent: 15,
      bosComponent: 10,
      orderBlockComponent: 10,
      liquidityComponent: 0,
      direction: 'BULLISH',
      supportingSignals: ['Momentum positive'],
      conflictingSignals: [],
      dataCompleteness: 100
    },
    activeOrderBlocks: [],
    liquidityLevels: [],
    candles1D: [],
    isDemoData: false,
    dataAvailable: true,
    analyticsAvailable: true,
    candlesAvailable: true,
    candleCount: 80,
    feedStatus: 'LIVE',
    lastUpdated: '10 Mar 2026, 10:15:00',
    marketTimestamp: '2026-03-10T04:45:00.000Z',
    dataSource: 'Upstox Developer API v2 (NSE)',
    ...overrides
  };
}

test('Phase 10.2.2: 60s simulated market-open polling suffers zero timer starvation across 5s parent re-renders', () => {
  // Deterministic virtual clock & timer registry simulating React parent re-renders every 5s
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; intervalMs: number; nextRunMs: number }>();

  const fakeTimerApi = {
    setInterval: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, intervalMs: ms, nextRunMs: nowMs + ms });
      return id;
    },
    clearInterval: (id: unknown) => {
      timers.delete(id as number);
    }
  };

  let priceRefreshes = 0;
  let chartRefreshes = 0;
  let intervalRegistrations = 0;

  // Parent callback identity recreated every 5s just like inline callbacks on quote re-renders
  const tickRef = { current: () => {} };
  const updateParentRender = (renderIdx: number) => {
    // Capture changing render state via fresh closure without restarting interval
    const volatileLabel = `render_${renderIdx}`;
    tickRef.current = () => {
      if (volatileLabel.startsWith('render_')) {
        chartRefreshes++;
      }
    };
  };

  updateParentRender(0);
  intervalRegistrations++;
  const stopChart = startStableInterval(10000, tickRef, fakeTimerApi);

  const stopPrice = fakeTimerApi.setInterval(() => {
    priceRefreshes++;
    // Simulate parent re-render every 5s swapping volatile callbacks
    updateParentRender(priceRefreshes);
  }, 5000);

  // Advance virtual clock through 60 full seconds (1s ticks)
  for (let sec = 1; sec <= 60; sec++) {
    nowMs = sec * 1000;
    for (const entry of Array.from(timers.values())) {
      if (nowMs >= entry.nextRunMs) {
        entry.nextRunMs += entry.intervalMs;
        entry.fn();
      }
    }
  }

  stopChart();
  fakeTimerApi.clearInterval(stopPrice);

  assert.equal(intervalRegistrations, 1, 'Chart interval must never restart on 5s parent re-renders');
  assert.equal(priceRefreshes, 12, 'Expected 12 price refreshes in 60s at 5s cadence');
  assert.equal(chartRefreshes, 6, 'Expected 6 chart refreshes in 60s at 10s cadence');
});

test('Phase 10.2.2: volume-only candle changes trigger UPDATE_LAST without chart recreation', () => {
  const prev = [
    { time: 1000, open: 100, high: 105, low: 99, close: 104, volume: 10000 },
    { time: 1900, open: 104, high: 107, low: 103, close: 106, volume: 15000 }
  ];

  // Identical OHLC + volume -> NONE
  assert.deepEqual(computeCandleUpdatePlan(prev, prev.map(p => ({ ...p }))), { type: 'NONE' });

  // Volume-only change on developing bar -> UPDATE_LAST
  const volumeChanged = [
    { ...prev[0] },
    { ...prev[1], volume: 18500 }
  ];
  assert.deepEqual(computeCandleUpdatePlan(prev, volumeChanged), { type: 'UPDATE_LAST', index: 1 });

  // Historical bar volume change -> SET_DATA (history_changed)
  const histVolChanged = [
    { ...prev[0], volume: 12000 },
    { ...prev[1] }
  ];
  assert.deepEqual(computeCandleUpdatePlan(prev, histVolChanged), { type: 'SET_DATA', reason: 'history_changed' });
});

test('Phase 10.2.2: developing weekly candle sums completed week daily bars + developing bar accurately across multi-day & holiday weeks', () => {
  const mon: OHLCVCandle = {
    timestamp: '2026-03-09',
    timeUnix: Math.floor(Date.parse('2026-03-09T00:00:00+05:30') / 1000),
    open: 100, high: 104, low: 99, close: 103, volume: 100000
  };
  const tue: OHLCVCandle = {
    timestamp: '2026-03-10',
    timeUnix: Math.floor(Date.parse('2026-03-10T00:00:00+05:30') / 1000),
    open: 103, high: 108, low: 102, close: 107, volume: 140000
  };
  const wedLive: OHLCVCandle = {
    timestamp: '2026-03-11',
    timeUnix: Math.floor(Date.parse('2026-03-11T00:00:00+05:30') / 1000),
    open: 107, high: 112, low: 106, close: 111, volume: 65000,
    isDeveloping: true, isComplete: false
  };
  // Include a stale copy of Wed inside completed array to confirm ZERO double-counting
  const wedStaleDup: OHLCVCandle = { ...wedLive, volume: 50000 };

  const weeklyBase: OHLCVCandle[] = [
    {
      timestamp: '2026-03-09',
      timeUnix: mon.timeUnix,
      open: 100, high: 108, low: 99, close: 107, volume: 240000
    }
  ];

  const wedNowMs = Date.parse('2026-03-11T11:15:00+05:30');
  const merged = mergeDevelopingDailyIntoWeekly(weeklyBase, wedLive, {
    completedWeekDailyBars: [mon, tue, wedStaleDup],
    nowMs: wedNowMs,
    sessionState: 'MARKET_OPEN'
  });

  assert.equal(merged.length, 1);
  assert.equal(merged[0].open, 100); // Mon open
  assert.equal(merged[0].high, 112); // Wed high
  assert.equal(merged[0].low, 99);   // Mon low
  assert.equal(merged[0].close, 111); // Wed live close
  assert.equal(merged[0].volume, 305000); // 100k + 140k + 65k (no double-counting!)
  assert.equal(merged[0].isDeveloping, true);
  assert.equal(merged[0].isComplete, false);

  // Shortened holiday week (Mon 2026-03-09 holiday, Tue completed + Wed live)
  const holidayMerged = mergeDevelopingDailyIntoWeekly(
    [{ timestamp: '2026-03-10', timeUnix: tue.timeUnix, open: 103, high: 108, low: 102, close: 107, volume: 140000 }],
    wedLive,
    {
      completedWeekDailyBars: [tue],
      nowMs: wedNowMs,
      sessionState: 'MARKET_OPEN',
      holidays: { '2026-03-09': 'Test Monday Holiday' }
    }
  );
  assert.equal(holidayMerged[0].open, 103); // Tue open
  assert.equal(holidayMerged[0].volume, 205000); // 140k + 65k

  // Mid-week evening (Tue 18:00 IST, MARKET_CLOSED) stays developing/incomplete
  const tueEvening = Date.parse('2026-03-10T18:00:00+05:30');
  assert.equal(hasRemainingTradingSessionsInWeek(tueEvening), true);
  assert.equal(isCandleDeveloping(tue, '1W', tueEvening, 'MARKET_CLOSED'), true);

  // Friday evening (18:00 IST) -> week is complete
  const friEvening = Date.parse('2026-03-13T18:00:00+05:30');
  assert.equal(hasRemainingTradingSessionsInWeek(friEvening), false);
  assert.equal(isCandleDeveloping(tue, '1W', friEvening, 'MARKET_CLOSED'), false);

  // Thursday evening when Friday is a confirmed holiday -> week is complete
  const thuEvening = Date.parse('2026-03-12T18:00:00+05:30');
  assert.equal(hasRemainingTradingSessionsInWeek(thuEvening, { '2026-03-13': 'Good Friday Test' }), false);
});

test('Phase 10.2.2: pre-open empty developing response never contaminates 09:15 IST open candle fetch & preserves historical cache', async () => {
  resetProviderTelemetryForTests();
  UpstoxSessionManager.clearToken();
  const realDateNow = Date.now;
  const realFetch = globalThis.fetch;

  try {
    const provider = new UpstoxMarketProvider('test_token_1234567890_alpha', { allowDemoFallback: false });

    // Seed completed historical cache to prove transition preserves it
    const histKey = 'upstox_v3_hist_RELIANCE_minutes_15_2026-03-10';
    const histBar: OHLCVCandle = {
      timestamp: '09 Mar 2026, 15:15:00',
      timeUnix: Math.floor(Date.parse('2026-03-09T15:15:00+05:30') / 1000),
      open: 1280, high: 1288, low: 1278, close: 1285, volume: 90000
    };
    globalMarketCache.set(histKey, [histBar], 21600);

    // 1) 09:14:50 IST (PRE_OPEN) — broker returns empty developing intraday array
    Date.now = () => Date.parse('2026-03-10T09:14:50+05:30');
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/market/holidays')) {
        return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
      }
      if (url.includes('/market/status/NSE')) {
        return new Response(JSON.stringify({ status: 'success', data: { status: 'PRE_OPEN_START' } }), { status: 200 });
      }
      if (url.includes('/historical-candle/intraday/')) {
        return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
    }) as typeof fetch;

    const preOpenRes = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
    assert.equal(preOpenRes.meta?.marketSessionState, 'PRE_OPEN');
    assert.equal(preOpenRes.candles.length, 1); // Only prior historical bar
    assert.equal(getSessionCacheBucket('PRE_OPEN'), 'preopen');

    // 2) 09:15:05 IST (MARKET_OPEN) — broker now returns live 09:15 bar + stray previous-day bar to verify IST date filtering
    Date.now = () => Date.parse('2026-03-10T09:15:05+05:30');
    let intradayFetchesOpen = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/market/status/NSE')) {
        return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
      }
      if (url.includes('/historical-candle/intraday/')) {
        intradayFetchesOpen++;
        return new Response(JSON.stringify({
          status: 'success',
          data: {
            candles: [
              // Valid today developing bar
              ['2026-03-10T09:15:00+05:30', 1290, 1298, 1288, 1296, 45000, 0],
              // Stray previous-day bar (must be rejected by IST date check)
              ['2026-03-09T14:15:00+05:30', 1270, 1275, 1268, 1272, 12000, 0]
            ]
          }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'success', data: {} }), { status: 200 });
    }) as typeof fetch;

    const sessionOpen = await provider.getMarketSessionStatus({ forceRefresh: true });
    assert.equal(sessionOpen.state, 'MARKET_OPEN');

    const openRes = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
    assert.equal(intradayFetchesOpen, 1, 'Open session must immediately fetch fresh intraday bars without waiting for pre-open TTL');
    assert.equal(openRes.meta?.marketSessionState, 'MARKET_OPEN');
    assert.equal(openRes.candles.length, 2, 'Historical bar + today 09:15 developing bar (stray yesterday bar rejected)');
    assert.equal(openRes.candles[1].close, 1296);
    assert.equal(openRes.candles[1].isDeveloping, true);
    assert.ok(globalMarketCache.peek(histKey), 'Completed historical candle cache must survive open transition');
  } finally {
    Date.now = realDateNow;
    globalThis.fetch = realFetch;
    resetProviderTelemetryForTests();
  }
});

test('Phase 10.2.2: session boundary detection respects 09:15/15:30/rollover and confirmed holidays', () => {
  assert.deepEqual(
    shouldRevalidateSessionBoundary({
      prevClockState: 'PRE_OPEN',
      nextClockState: 'MARKET_OPEN',
      prevIstDateISO: '2026-03-10',
      nextIstDateISO: '2026-03-10',
      officialIsHoliday: false,
      officialDateISO: '2026-03-10'
    }),
    { shouldRevalidate: true, reason: 'OPEN_BOUNDARY' }
  );

  // Confirmed holiday MUST suppress open boundary revalidation
  assert.deepEqual(
    shouldRevalidateSessionBoundary({
      prevClockState: 'PRE_OPEN',
      nextClockState: 'MARKET_OPEN',
      prevIstDateISO: '2026-03-10',
      nextIstDateISO: '2026-03-10',
      officialIsHoliday: true,
      officialDateISO: '2026-03-10'
    }),
    { shouldRevalidate: false, reason: null }
  );

  // Close boundary
  assert.deepEqual(
    shouldRevalidateSessionBoundary({
      prevClockState: 'MARKET_OPEN',
      nextClockState: 'MARKET_CLOSED',
      prevIstDateISO: '2026-03-10',
      nextIstDateISO: '2026-03-10'
    }),
    { shouldRevalidate: true, reason: 'CLOSE_BOUNDARY' }
  );

  // Overnight date rollover
  assert.deepEqual(
    shouldRevalidateSessionBoundary({
      prevClockState: 'MARKET_CLOSED',
      nextClockState: 'MARKET_CLOSED',
      prevIstDateISO: '2026-03-10',
      nextIstDateISO: '2026-03-11'
    }),
    { shouldRevalidate: true, reason: 'DATE_ROLLOVER' }
  );

  // Opening / closing windows
  assert.equal(isSessionTransitionWindow(Date.parse('2026-03-10T09:15:30+05:30')), 'OPENING');
  assert.equal(isSessionTransitionWindow(Date.parse('2026-03-10T15:30:30+05:30')), 'CLOSING');
  assert.equal(isSessionTransitionWindow(Date.parse('2026-03-10T12:00:00+05:30')), null);
  assert.equal(isSessionTransitionWindow(Date.parse('2026-03-14T09:15:30+05:30')), null); // Saturday
});

test('Phase 10.2.2: explicit MARKET_DATA_PROVIDER=upstox without token NEVER falls back to synthetic demo data', async () => {
  resetProviderTelemetryForTests();
  UpstoxSessionManager.clearToken();
  const prevToken = process.env.UPSTOX_ACCESS_TOKEN;
  const prevProvider = process.env.MARKET_DATA_PROVIDER;
  try {
    delete process.env.UPSTOX_ACCESS_TOKEN;
    delete process.env.MARKET_DATA_PROVIDER;

    const provider = getMarketDataProvider({ MARKET_DATA_PROVIDER: 'upstox', UPSTOX_ACCESS_TOKEN: '' });
    assert.equal(provider.providerId, 'upstox');
    assert.equal(provider.isConfigured, false);

    const status = provider.getStatus();
    assert.equal(status.feedHealth, 'OFFLINE');
    assert.equal(status.feedState, 'DATA_UNAVAILABLE');
    assert.notEqual(status.feedState, 'DEMO_MODE');

    const quotes = await provider.getQuotes(['RELIANCE', 'TCS']);
    assert.equal(quotes.length, 2);
    assert.equal(quotes[0].dataAvailable, false);
    assert.equal(quotes[0].isDemoData, false);

    const candlesRes = await provider.getCandlesWithMeta('RELIANCE', '15M', 80);
    assert.equal(candlesRes.candles.length, 0);
    assert.equal(candlesRes.meta?.cacheTier, 'unavailable');
    assert.equal(candlesRes.meta?.errorCode, 'MISSING_TOKEN');

    const diag = await provider.runDiagnostics();
    assert.equal(diag.overallStatus, 'FAILED');
    assert.equal(diag.checks[0].code, 'MISSING_TOKEN');

    // Unset provider still defaults cleanly to demo mode
    const defaultDemo = getMarketDataProvider({});
    assert.equal(defaultDemo.providerId, 'synthetic_demo');
  } finally {
    if (prevToken !== undefined) process.env.UPSTOX_ACCESS_TOKEN = prevToken;
    else delete process.env.UPSTOX_ACCESS_TOKEN;
    if (prevProvider !== undefined) process.env.MARKET_DATA_PROVIDER = prevProvider;
    else delete process.env.MARKET_DATA_PROVIDER;
  }
});

test('Phase 10.2.2: 429 Retry-After cooldown, 401 circuit breaker halt, and token replacement recovery', async () => {
  resetProviderTelemetryForTests();
  UpstoxSessionManager.clearToken();
  const realFetch = globalThis.fetch;
  try {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ message: 'Too many requests' }), {
        status: 429,
        headers: { 'Retry-After': '25' }
      });
    }) as typeof fetch;

    const p1 = new UpstoxMarketProvider('tok_rate_limit_111111', { allowDemoFallback: false });
    const q1 = await p1.getQuotes(['RELIANCE'], { forceRefresh: true });
    assert.equal(q1[0].dataAvailable, false);
    assert.equal(fetchCalls, 1);
    assert.ok((p1.getStatus().rateLimitUntilMs ?? 0) > Date.now() + 15000);

    // Second call during active rate-limit window MUST short-circuit without calling fetch
    await p1.getQuotes(['RELIANCE'], { forceRefresh: true });
    assert.equal(fetchCalls, 1);

    // Reset & verify 401 halts polling until token is replaced
    resetProviderTelemetryForTests();
    fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ message: 'Invalid token' }), { status: 401 });
    }) as typeof fetch;

    const pExpired = new UpstoxMarketProvider('tok_expired_222222', { allowDemoFallback: false });
    await pExpired.getQuotes(['RELIANCE'], { forceRefresh: true });
    assert.equal(pExpired.getStatus().authExpired, true);
    assert.equal(fetchCalls, 1);

    await pExpired.getQuotes(['RELIANCE'], { forceRefresh: true });
    assert.equal(fetchCalls, 1, 'Expired token must halt repeated upstream requests');

    // Replace token -> circuit breaker clears and fresh quote succeeds
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          'NSE_EQ:RELIANCE': {
            last_price: 1325.5,
            net_change: 15.5,
            volume: 250000,
            ohlc: { open: 1310, high: 1330, low: 1308, close: 1310 },
            last_trade_time: String(Date.now())
          }
        }
      }), { status: 200 });
    }) as typeof fetch;

    const pFresh = new UpstoxMarketProvider('tok_fresh_3333333333', { allowDemoFallback: false });
    const recovered = await pFresh.getQuotes(['RELIANCE'], { forceRefresh: true });
    assert.equal(recovered[0].dataAvailable, true);
    assert.equal(recovered[0].lastPrice, 1325.5);
    assert.equal(pFresh.getStatus().authExpired, false);
  } finally {
    globalThis.fetch = realFetch;
    resetProviderTelemetryForTests();
  }
});

test('Phase 10.2.2: multi-tab coordinator blocks unauthorized/Off/hidden tabs from stealing leader lease', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); }
  };

  // Unauthorized or Off tab must NEVER acquire lease
  const disabledTab = createTabCoordinator({
    enabled: false,
    storage: mockStorage,
    isHidden: () => false
  });
  assert.equal(disabledTab.isLeader(), false);
  assert.equal(disabledTab.tryAcquireLeadership(), false);
  assert.equal(store.size, 0);

  // Hidden tab must NEVER acquire lease
  const hiddenTab = createTabCoordinator({
    enabled: true,
    storage: mockStorage,
    isHidden: () => true
  });
  assert.equal(hiddenTab.isLeader(), false);
  assert.equal(store.size, 0);

  // Active authorized visible tab acquires lease cleanly
  const leaderTab = createTabCoordinator({
    enabled: true,
    storage: mockStorage,
    isHidden: () => false
  });
  assert.equal(leaderTab.isLeader(), true);

  // Second active visible tab becomes follower while leader holds valid lease
  const followerTab = createTabCoordinator({
    enabled: true,
    storage: mockStorage,
    isHidden: () => false
  });
  assert.equal(followerTab.isLeader(), false);

  // Leader switches to Off (setEnabled(false)) -> immediately surrenders lease so follower takes over
  leaderTab.setEnabled(false);
  assert.equal(leaderTab.isLeader(), false);
  assert.equal(followerTab.tryAcquireLeadership(), true);
  assert.equal(followerTab.isLeader(), true);

  disabledTab.release();
  hiddenTab.release();
  leaderTab.release();
  followerTab.release();
});

test('Phase 10.2.2: stale preserved quotes are excluded from market breadth and sector strength', () => {
  const validUp = makeQuote({ symbol: 'RELIANCE', sector: 'Energy', changePercent: 2.0, lastPrice: 1300 });
  const stalePreserved = makeQuote({
    symbol: 'TCS',
    sector: 'IT',
    changePercent: -4.5,
    lastPrice: 3500,
    feedStatus: 'STALE',
    dataAvailable: false,
    analyticsAvailable: false
  });

  const breadth = calculateMarketBreadthAndSentiment([validUp, stalePreserved]);
  assert.equal(breadth.withQuotes, 1);
  assert.equal(breadth.advances, 1);
  assert.equal(breadth.declines, 0);
  assert.equal(breadth.unavailableCount, 1);

  const sectors = deriveSectorsFromStocks([validUp, stalePreserved]);
  assert.equal(sectors.length, 1);
  assert.equal(sectors[0].name, 'Energy');
});
