import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MarketCacheManager,
  validateMarketCandles,
  checkFeedStaleness,
  UpstoxMarketProvider
} from './marketDataService.ts';
import type { OHLCVCandle } from '../types/market.ts';

test('MarketCacheManager handles hits, misses, and TTL expiration accurately', async () => {
  const cache = new MarketCacheManager();

  // Initial miss
  assert.equal(cache.get('test_key'), null);
  assert.equal(cache.getStats().misses, 1);
  assert.equal(cache.getStats().hits, 0);

  // Set with 1-second TTL
  cache.set('test_key', { price: 2850.5 }, 1);
  const item = cache.get<{ price: number }>('test_key');
  assert.ok(item);
  assert.equal(item.price, 2850.5);
  assert.equal(cache.getStats().hits, 1);

  // Wait 1.1s for expiration
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(cache.get('test_key'), null);
  assert.equal(cache.getStats().misses, 2);
});

test('validateMarketCandles enforces strict chronological monotonicity and price envelopes', () => {
  const validCandles: OHLCVCandle[] = [
    {
      timestamp: '2026-03-01',
      timeUnix: 1772323200,
      open: 2800,
      high: 2850,
      low: 2790,
      close: 2840,
      volume: 1500000
    },
    {
      timestamp: '2026-03-02',
      timeUnix: 1772409600,
      open: 2840,
      high: 2890,
      low: 2830,
      close: 2880,
      volume: 1800000
    }
  ];

  const validResult = validateMarketCandles(validCandles);
  assert.equal(validResult.isValid, true);
  assert.equal(validResult.errors.length, 0);
  assert.equal(validResult.sanitized.length, 2);

  // Invariant Violation 1: High < Low
  const invalidHighLow: OHLCVCandle[] = [
    {
      timestamp: '2026-03-01',
      timeUnix: 1772323200,
      open: 2800,
      high: 2750, // invalid high below low
      low: 2790,
      close: 2780,
      volume: 1000
    }
  ];
  const highLowResult = validateMarketCandles(invalidHighLow);
  assert.equal(highLowResult.isValid, false);
  assert.ok(highLowResult.errors[0].includes('High (2750) < Low (2790)'));

  // Invariant Violation 2: Chronological disorder (t2 <= t1)
  const disorderedCandles: OHLCVCandle[] = [
    {
      timestamp: '2026-03-02',
      timeUnix: 1772409600,
      open: 2800,
      high: 2850,
      low: 2790,
      close: 2840,
      volume: 1000
    },
    {
      timestamp: '2026-03-01',
      timeUnix: 1772323200, // earlier than first
      open: 2840,
      high: 2890,
      low: 2830,
      close: 2880,
      volume: 1000
    }
  ];
  const disorderResult = validateMarketCandles(disorderedCandles);
  assert.equal(disorderResult.isValid, false);
  assert.ok(disorderResult.errors[0].includes('Chronological violation'));

  // Invariant Violation 3: Negative volume
  const negVolCandles: OHLCVCandle[] = [
    {
      timestamp: '2026-03-01',
      timeUnix: 1772323200,
      open: 100,
      high: 110,
      low: 95,
      close: 105,
      volume: -500
    }
  ];
  const negVolResult = validateMarketCandles(negVolCandles);
  assert.equal(negVolResult.isValid, false);
  assert.ok(negVolResult.errors[0].includes('Volume cannot be negative'));
});

test('checkFeedStaleness correctly identifies stale ticks during market hours', () => {
  // Tuesday at 11:30 AM IST (06:00 UTC)
  const marketHoursDate = new Date('2026-03-10T06:00:00Z');

  // Fresh tick 15 seconds ago
  const freshTickTime = marketHoursDate.getTime() - 15 * 1000;
  const freshResult = checkFeedStaleness(freshTickTime, marketHoursDate);
  assert.equal(freshResult.isStale, false);
  assert.equal(freshResult.status, 'ACTIVE_LIVE');

  // Stale tick 120 seconds ago
  const staleTickTime = marketHoursDate.getTime() - 120 * 1000;
  const staleResult = checkFeedStaleness(staleTickTime, marketHoursDate);
  assert.equal(staleResult.isStale, true);
  assert.equal(staleResult.status, 'FEED_STALE');

  // Sunday (weekend outside operating hours)
  const weekendDate = new Date('2026-03-15T06:00:00Z');
  const weekendResult = checkFeedStaleness(freshTickTime, weekendDate);
  assert.equal(weekendResult.status, 'SESSION_CLOSED');
  assert.equal(weekendResult.isStale, false);
});

test('UpstoxMarketProvider returns graceful simulation when unconfigured', async () => {
  delete process.env.UPSTOX_ACCESS_TOKEN;
  const provider = new UpstoxMarketProvider();

  assert.equal(provider.isConfigured, false);
  const status = provider.getStatus();
  assert.equal(status.feedHealth, 'SYNTHETIC_SIMULATION');
  assert.equal(status.providerId, 'upstox');

  // Quotes return valid default constituents without throwing
  const quotes = await provider.getQuotes(['RELIANCE', 'TCS']);
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].symbol, 'RELIANCE');
});

test('DemonstrationMarketProvider operates with zero config and attaches DEMO DATA notice', async () => {
  // Ensure no credentials are set
  delete process.env.UPSTOX_ACCESS_TOKEN;
  delete process.env.MARKET_DATA_PROVIDER;

  const { DemonstrationMarketProvider, getMarketDataProvider, DEMO_DATA_NOTICE } = await import('./marketDataService.ts');
  const provider = new DemonstrationMarketProvider();

  assert.equal(provider.isConfigured, true);
  const status = provider.getStatus();
  assert.equal(status.feedHealth, 'SYNTHETIC_SIMULATION');
  assert.equal(status.demoNotice, DEMO_DATA_NOTICE);

  const quotes = await provider.getQuotes(['RELIANCE', 'INFY']);
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].isDemoData, true);
  assert.equal(quotes[0].demoNotice, DEMO_DATA_NOTICE);

  const indices = await provider.getIndices();
  assert.ok(indices.length > 0);
  assert.equal(indices[0].isDemoData, true);
  assert.equal(indices[0].demoNotice, DEMO_DATA_NOTICE);

  // Default provider factory returns DemonstrationMarketProvider
  const defaultProvider = getMarketDataProvider();
  assert.equal(defaultProvider.providerId, 'synthetic_demo');

  // getCandles returns valid OHLCV candles with positive prices
  const candles = await provider.getCandles('RELIANCE', '1D', 30);
  assert.ok(candles.length > 0);
  assert.ok(candles[0].open > 0);
  assert.ok(candles[0].high >= candles[0].low);
});

test('getMarketDataProvider cleanly defaults to demo only when Upstox is not explicitly selected, and fails closed when MARKET_DATA_PROVIDER=upstox lacks a token', async () => {
  const { getMarketDataProvider, DemonstrationMarketProvider, UpstoxMarketProvider } = await import('./marketDataService.ts');
  const prevProvider = process.env.MARKET_DATA_PROVIDER;
  const prevToken = process.env.UPSTOX_ACCESS_TOKEN;

  try {
    // Case 1: Provider explicitly requested is upstox, but token is missing -> honest unavailable (NO silent demo fallback)
    process.env.MARKET_DATA_PROVIDER = 'upstox';
    delete process.env.UPSTOX_ACCESS_TOKEN;
    const p1 = getMarketDataProvider();
    assert.equal(p1.providerId, 'upstox');
    assert.ok(p1 instanceof UpstoxMarketProvider);
    assert.equal(p1.isConfigured, false);
    assert.equal(p1.getStatus().feedState, 'DATA_UNAVAILABLE');

    // Case 2: Provider requested is empty/unset -> demonstration mode
    delete process.env.MARKET_DATA_PROVIDER;
    const p2 = getMarketDataProvider();
    assert.equal(p2.providerId, 'synthetic_demo');
    assert.ok(p2 instanceof DemonstrationMarketProvider);

    // Case 3: Arbitrary or unknown provider requested -> demonstration mode
    process.env.MARKET_DATA_PROVIDER = 'zerodha_unsupported';
    const p3 = getMarketDataProvider();
    assert.equal(p3.providerId, 'synthetic_demo');
    assert.ok(p3 instanceof DemonstrationMarketProvider);
  } finally {
    if (prevProvider !== undefined) process.env.MARKET_DATA_PROVIDER = prevProvider;
    else delete process.env.MARKET_DATA_PROVIDER;
    if (prevToken !== undefined) process.env.UPSTOX_ACCESS_TOKEN = prevToken;
    else delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('getUpstoxInstrumentKey accurately resolves symbols to canonical Upstox ISIN keys', async () => {
  const { getUpstoxInstrumentKey } = await import('./marketDataService.ts');

  // Known NIFTY Equities & updated post-split/demerger ISINs
  assert.equal(getUpstoxInstrumentKey('RELIANCE'), 'NSE_EQ|INE002A01018');
  assert.equal(getUpstoxInstrumentKey('TCS'), 'NSE_EQ|INE467B01029');
  assert.equal(getUpstoxInstrumentKey('HDFCBANK'), 'NSE_EQ|INE040A01034');
  assert.equal(getUpstoxInstrumentKey('INFY'), 'NSE_EQ|INE009A01021');
  assert.equal(getUpstoxInstrumentKey('TMPV'), 'NSE_EQ|INE155A01022');
  assert.equal(getUpstoxInstrumentKey('TATAMOTORS'), 'NSE_EQ|INE155A01022'); // Legacy alias
  assert.equal(getUpstoxInstrumentKey('BAJFINANCE'), 'NSE_EQ|INE296A01032');
  assert.equal(getUpstoxInstrumentKey('KOTAKBANK'), 'NSE_EQ|INE237A01036');

  // Indices
  assert.equal(getUpstoxInstrumentKey('NIFTY'), 'NSE_INDEX|Nifty 50');
  assert.equal(getUpstoxInstrumentKey('BANKNIFTY'), 'NSE_INDEX|Nifty Bank');

  // Already prefixed keys
  assert.equal(getUpstoxInstrumentKey('NSE_EQ|INE002A01018'), 'NSE_EQ|INE002A01018');

  // Unknown fallback key
  assert.equal(getUpstoxInstrumentKey('CUSTOMSTOCK'), 'NSE_EQ|CUSTOMSTOCK');
});

test('UpstoxMarketProvider returns unavailable (never synthetic fallback) on 401 unauthorized and 429 rate limit', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'expired_mock_token_12345';

  const originalFetch = globalThis.fetch;
  let mockStatus = 401;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Unauthorized' }), {
      status: mockStatus,
      headers: { 'Content-Type': 'application/json' }
    })) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    assert.equal(provider.isConfigured, true);

    // 401 Unauthorized: NEVER substitutes synthetic demo data
    const quotes401 = await provider.getQuotes(['RELIANCE']);
    assert.equal(quotes401.length, 1);
    assert.equal(quotes401[0].symbol, 'RELIANCE');
    assert.equal(quotes401[0].isDemoData, false);
    assert.equal(quotes401[0].dataAvailable, false);
    assert.equal(quotes401[0].analyticsAvailable, false);
    assert.equal(quotes401[0].feedStatus, 'UNAVAILABLE');
    assert.equal(quotes401[0].lastPrice, 0);
    assert.equal(quotes401[0].activeOrderBlocks.length, 0);
    assert.equal(quotes401[0].liquidityLevels.length, 0);

    // Status surfaces upstream error for env_variable source without exposing token
    const sessionStatus = UpstoxSessionManager.getStatusInfo();
    assert.equal(sessionStatus.source, 'env_variable');
    assert.ok(sessionStatus.error && sessionStatus.error.includes('401'));
    assert.equal(sessionStatus.error.includes('expired_mock_token_12345'), false);

    // Candles return empty array instead of fake demo candles
    const candles = await provider.getCandles('RELIANCE', '1D', 10);
    assert.equal(candles.length, 0);

    // 429 Rate Limit
    mockStatus = 429;
    resetProviderTelemetryForTests();
    const allQuotes = await provider.getQuotes([]);
    assert.equal(allQuotes.length, 24);
    assert.ok(allQuotes.some(q => q.symbol === 'RELIANCE'));
    assert.ok(allQuotes.every(q => q.isDemoData === false && q.dataAvailable === false && q.feedStatus === 'UNAVAILABLE'));

    // Unmapped/custom symbols return unavailable cleanly
    const unmappedQuotes = await provider.getQuotes(['UNMAPPED_XYZ_STOCK']);
    assert.equal(unmappedQuotes.length, 1);
    assert.equal(unmappedQuotes[0].symbol, 'UNMAPPED_XYZ_STOCK');
    assert.equal(unmappedQuotes[0].isDemoData, false);
    assert.equal(unmappedQuotes[0].dataAvailable, false);
    assert.equal(unmappedQuotes[0].feedStatus, 'UNAVAILABLE');
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10: UpstoxMarketProvider never inherits synthetic mock fields and derives analytics strictly from genuine candles', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  const { MOCK_STOCKS } = await import('../data/mockMarketData.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'valid_mock_test_token_abcdef';

  const mockReliance = MOCK_STOCKS.find(s => s.symbol === 'RELIANCE')!;
  const originalFetch = globalThis.fetch;

  // Build two distinct candle series (downtrend vs strong bullish displacement)
  const makeDailyCandles = (direction: 'up' | 'down') => {
    const rows: [string, number, number, number, number, number, number][] = [];
    const baseMs = Date.parse('2026-02-01T00:00:00+05:30');
    for (let i = 0; i < 25; i++) {
      const dateStr = new Date(baseMs + i * 86400000).toISOString();
      if (direction === 'up') {
        const base = 1000 + i * 10;
        // Inject a clear bearish candle followed by strong bullish displacement at index 18-19
        if (i === 18) rows.push([dateStr, base + 12, base + 15, base - 5, base - 2, 1000000, 0]);
        else if (i === 19) rows.push([dateStr, base - 2, base + 75, base - 4, base + 72, 3500000, 0]);
        else rows.push([dateStr, base, base + 12, base - 3, base + 8, 1200000, 0]);
      } else {
        const base = 1500 - i * 12;
        if (i === 18) rows.push([dateStr, base - 10, base + 5, base - 12, base + 2, 1000000, 0]);
        else if (i === 19) rows.push([dateStr, base + 2, base + 4, base - 95, base - 90, 4000000, 0]);
        else rows.push([dateStr, base, base + 4, base - 14, base - 10, 1200000, 0]);
      }
    }
    // Upstox returns newest-first
    return rows.reverse();
  };

  let activeDirection: 'up' | 'down' = 'up';
  let requestedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes('/market-quote/quotes')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          'NSE_EQ:INE002A01018': {
            last_price: 1295.5,
            net_change: 18.25,
            ohlc: { open: 1280, high: 1300, low: 1275, close: 1277.25 },
            volume: 2400000,
            last_trade_time: String(Date.now())
          }
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/historical-candle/')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: { candles: makeDailyCandles(activeDirection) }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: 'error' }), { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();

    // 1. Without candle hydration: quote has REAL price, NO synthetic mock inheritance
    const rawQuotes = await provider.getQuotes(['RELIANCE'], { hydrateCandles: false });
    assert.equal(rawQuotes.length, 1);
    const q = rawQuotes[0];
    assert.equal(q.isDemoData, false);
    assert.equal(q.dataAvailable, true);
    assert.equal(q.lastPrice, 1295.5);
    assert.equal(q.marketCapCr, 0); // NOT inherited from mockReliance.marketCapCr
    assert.notEqual(q.marketCapCr, mockReliance.marketCapCr);
    assert.equal(q.analyticsAvailable, false);
    assert.equal(q.candlesAvailable, false);
    assert.equal(q.candles1D.length, 0);
    assert.equal(q.activeOrderBlocks.length, 0);
    assert.equal(q.liquidityLevels.length, 0);
    assert.equal(q.score.dataCompleteness, 0);
    assert.ok(q.marketTimestamp);

    // 2. Hydrate UP candles -> derived bullish analytics
    activeDirection = 'up';
    const hydratedUp = await provider.getQuotes(['RELIANCE'], { hydrateCandles: true, batchOffset: 0, batchLimit: 8 });
    const qUp = hydratedUp[0];
    assert.equal(qUp.analyticsAvailable, true);
    assert.equal(qUp.candlesAvailable, true);
    assert.equal(qUp.candles1D.length, 25);
    assert.equal(qUp.score.dataCompleteness, 100);
    assert.ok(qUp.relativeVolume > 0);
    assert.ok(qUp.activeOrderBlocks.some(ob => ob.direction === 'BULLISH_DEMAND'));

    // 3. Clear cache and hydrate DOWN candles -> derived analytics genuinely change!
    resetProviderTelemetryForTests();
    activeDirection = 'down';
    const hydratedDown = await provider.getQuotes(['RELIANCE'], { hydrateCandles: true, batchOffset: 0, batchLimit: 8, forceRefresh: true });
    const qDown = hydratedDown[0];
    assert.equal(qDown.analyticsAvailable, true);
    assert.ok(qDown.score.totalScore < qUp.score.totalScore);
    assert.ok(qDown.activeOrderBlocks.some(ob => ob.direction === 'BEARISH_SUPPLY'));
    assert.ok(requestedUrls.some(u => u.includes('/v3/historical-candle/NSE_EQ%7CINE002A01018/days/1/')));
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10: getIndices queries genuine INDIA VIX and marks missing VIX unavailable without synthetic values', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'valid_mock_test_token_vix';

  const originalFetch = globalThis.fetch;
  let capturedUrl = '';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    capturedUrl = String(input);
    return new Response(JSON.stringify({
      status: 'success',
      data: {
        'NSE_INDEX:Nifty 50': {
          last_price: 24500.5,
          net_change: -120.25,
          ohlc: { open: 24610, high: 24620, low: 24480, close: 24620.75 },
          last_trade_time: '1773124200000'
        },
        'NSE_INDEX:Nifty Bank': {
          last_price: 52100.0,
          net_change: 80.0,
          ohlc: { open: 52000, high: 52200, low: 51950, close: 52020.0 },
          last_trade_time: '1773124200000'
        }
        // Intentionally omit India VIX to verify NO synthetic VIX is invented
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    const indices = await provider.getIndices();
    assert.ok(capturedUrl.includes(encodeURIComponent('NSE_INDEX|India VIX')));
    assert.equal(indices.length, 3);

    const nifty = indices.find(i => i.symbol === 'NIFTY')!;
    assert.equal(nifty.dataAvailable, true);
    assert.equal(nifty.isDemoData, false);
    assert.equal(nifty.lastPrice, 24500.5);
    assert.equal(nifty.advancingCount, 0); // never fabricated index A/D
    assert.equal(nifty.decliningCount, 0);

    const vix = indices.find(i => i.symbol === 'VIX')!;
    assert.equal(vix.dataAvailable, false);
    assert.equal(vix.isDemoData, false);
    assert.equal(vix.feedStatus, 'UNAVAILABLE');
    assert.equal(vix.lastPrice, 0);
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.1: getCandles uses Upstox v3 endpoints, returns identical counts cached vs uncached, and returns [] on failure', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'valid_mock_test_token_v3_intraday';

  const originalFetch = globalThis.fetch;
  let shouldFail = false;
  const calledUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calledUrls.push(url);
    if (shouldFail) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (url.includes('/minutes/15')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-10T09:45:00+05:30', 105, 108, 104, 107, 600, 0],
            ['2026-03-10T09:30:00+05:30', 104, 106, 102, 105, 400, 0],
            ['2026-03-10T09:15:00+05:30', 100, 105, 99, 104, 1200, 0]
          ]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/hours/1')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-10T15:15:00+05:30', 110, 112, 109, 111, 200, 0],
            ['2026-03-10T14:15:00+05:30', 108, 111, 107, 110, 500, 0],
            ['2026-03-10T10:15:00+05:30', 104, 109, 103, 108, 700, 0],
            ['2026-03-10T09:15:00+05:30', 100, 105, 99, 104, 1200, 0]
          ]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: 'success', data: { candles: [] } }), { status: 200 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    // Fresh fetch (uncached) with count = 2
    const bars15MFresh = await provider.getCandles('RELIANCE', '15M', 2);
    // Repeat fetch (cached) with count = 2 -> exact same count!
    const bars15MCached = await provider.getCandles('RELIANCE', '15M', 2);
    assert.equal(bars15MFresh.length, 2);
    assert.equal(bars15MCached.length, 2);
    assert.deepEqual(bars15MCached, bars15MFresh);
    assert.ok(calledUrls.some(u => u.includes('/v3/historical-candle/NSE_EQ%7CINE002A01018/minutes/15/')));

    // 4H aggregates 1-hour bars strictly within IST trading day and keeps shortened final bar
    const bars4H = await provider.getCandles('RELIANCE', '4H', 10);
    assert.equal(bars4H.length, 2);
    assert.equal(bars4H[0].open, 100);
    assert.equal(bars4H[0].close, 108);
    assert.equal(bars4H[0].volume, 1900);
    assert.equal(bars4H[1].open, 108);
    assert.equal(bars4H[1].close, 111);
    assert.equal(bars4H[1].volume, 700);
    assert.ok(calledUrls.some(u => u.includes('/v3/historical-candle/NSE_EQ%7CINE002A01018/hours/1/')));

    // On failure, returns [] instead of fabricating intraday candles from daily data
    shouldFail = true;
    resetProviderTelemetryForTests();
    const emptyBars = await provider.getCandles('RELIANCE', '1H', 20);
    assert.deepEqual(emptyBars, []);
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.1: UpstoxMarketProvider matches quotes by instrument_token and resolves TATAMOTORS alias to TMPV', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'valid_mock_token_match_by_token';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({
      status: 'success',
      data: {
        // Deliberately use unexpected object keys to confirm instrument_token matching works
        'NSE_EQ:BAJFINANCE': {
          instrument_token: 'NSE_EQ|INE296A01032',
          last_price: 895.25,
          net_change: 10.25,
          ohlc: { open: 886, high: 900, low: 882, close: 885 },
          volume: 1200000,
          last_trade_time: '1773124200000'
        },
        'NSE_EQ:KOTAKBANK': {
          instrument_token: 'NSE_EQ|INE237A01036',
          last_price: 420.5,
          net_change: -3.5,
          ohlc: { open: 425, high: 427, low: 419, close: 424 },
          volume: 950000,
          last_trade_time: '1773124200000'
        },
        'NSE_EQ:TMPV': {
          instrument_token: 'NSE_EQ|INE155A01022',
          last_price: 710.0,
          net_change: 5.0,
          ohlc: { open: 705, high: 714, low: 703, close: 705 },
          volume: 800000,
          last_trade_time: '1773124200000'
        }
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    const quotes = await provider.getQuotes(['BAJFINANCE', 'KOTAKBANK', 'TATAMOTORS']);
    assert.equal(quotes.length, 3);
    assert.equal(quotes[0].symbol, 'BAJFINANCE');
    assert.equal(quotes[0].dataAvailable, true);
    assert.equal(quotes[0].lastPrice, 895.25);

    assert.equal(quotes[1].symbol, 'KOTAKBANK');
    assert.equal(quotes[1].dataAvailable, true);
    assert.equal(quotes[1].lastPrice, 420.5);

    // TATAMOTORS resolves to canonical TMPV
    assert.equal(quotes[2].symbol, 'TMPV');
    assert.equal(quotes[2].dataAvailable, true);
    assert.equal(quotes[2].lastPrice, 710.0);
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.1: runDiagnostics reports genuine checks, partial unavailable instruments, and 403 without secret leakage', async () => {
  const { UpstoxMarketProvider, resetProviderTelemetryForTests, UpstoxSessionManager } = await import('./marketDataService.ts');
  const secretToken = 'SUPER_SECRET_UPSTOX_DIAG_TOKEN_12345';
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = secretToken;

  const originalFetch = globalThis.fetch;
  let force403 = false;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (force403) {
      return new Response(JSON.stringify({ message: `Forbidden ${secretToken}` }), { status: 403 });
    }
    const url = String(input);
    if (url.includes('/market-quote/quotes')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          'NSE_EQ:INE002A01018': {
            instrument_token: 'NSE_EQ|INE002A01018',
            last_price: 1320.0,
            last_trade_time: String(Date.now())
          },
          'NSE_INDEX:Nifty 50': { last_price: 24500, last_trade_time: String(Date.now()) },
          'NSE_INDEX:Nifty Bank': { last_price: 52000, last_trade_time: String(Date.now()) },
          'NSE_INDEX:India VIX': { last_price: 14.2, last_trade_time: String(Date.now()) }
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/v3/historical-candle/')) {
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-10T09:30:00+05:30', 1310, 1325, 1305, 1320, 50000, 0],
            ['2026-03-10T09:15:00+05:30', 1300, 1315, 1295, 1310, 60000, 0]
          ]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    const report = await provider.runDiagnostics();
    assert.equal(report.overallStatus, 'DEGRADED'); // partial instruments unavailable in mock
    assert.equal(report.availableInstruments.includes('RELIANCE'), true);
    assert.ok(report.unavailableInstruments.length > 0);
    assert.equal(report.checks.find(c => c.id === 'quote_reliance')?.status, 'PASS');
    assert.equal(report.checks.find(c => c.id === 'indices_snapshot')?.status, 'PASS');
    assert.equal(report.checks.find(c => c.id === 'candle_1d_reliance')?.status, 'PASS');
    assert.equal(report.checks.find(c => c.id === 'candle_15m_reliance')?.status, 'PASS');
    assert.ok(report.lastMarketTimestampIST);
    assert.equal(JSON.stringify(report).includes(secretToken), false);

    // 403 Forbidden classified explicitly without exposing token
    force403 = true;
    const failedReport = await provider.runDiagnostics();
    assert.equal(failedReport.overallStatus, 'FAILED');
    assert.equal(failedReport.checks.find(c => c.id === 'quote_reliance')?.code, 'HTTP_403');
    assert.equal(JSON.stringify(failedReport).includes(secretToken), false);
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Real vs synthetic data tagging: verifies feedStatus and demo notices are strictly segregated', async () => {
  const { DemonstrationMarketProvider } = await import('./marketDataService.ts');
  const demoProvider = new DemonstrationMarketProvider();

  const quotes = await demoProvider.getQuotes(['INFY', 'TCS']);
  for (const q of quotes) {
    assert.equal(q.isDemoData, true);
    assert.equal(q.feedStatus, 'SIMULATED');
    assert.ok(q.lastUpdated && q.lastUpdated.includes('IST'));
    assert.equal(q.dataSource, 'Synthetic Demonstration Provider');
  }

  const indices = await demoProvider.getIndices();
  for (const idx of indices) {
    assert.equal(idx.isDemoData, true);
    assert.equal(idx.feedStatus, 'SIMULATED');
    assert.equal(idx.dataSource, 'Synthetic Demonstration Provider');
  }
});

test('UpstoxSessionManager manages volatile server memory sessions safely without token leakage', async () => {
  const { UpstoxSessionManager, getMarketDataProvider, UpstoxMarketProvider, DemonstrationMarketProvider } = await import('./marketDataService.ts');

  // Reset any preexisting session
  UpstoxSessionManager.clearToken();
  delete process.env.UPSTOX_ACCESS_TOKEN;

  // 1. Initial State
  assert.equal(UpstoxSessionManager.isConnected(), false);
  const initialStatus = UpstoxSessionManager.getStatusInfo();
  assert.equal(initialStatus.isConnected, false);
  assert.equal(initialStatus.source, 'none');
  // Confirm token property does not exist on status info
  assert.equal((initialStatus as unknown as Record<string, unknown>).token, undefined);

  // 2. Set Memory Session
  const sampleToken = 'eySAMPLE_JWT_TOKEN_FOR_UPSTOX_AUTH_987654321';
  UpstoxSessionManager.setToken(sampleToken, 'RELIANCE', 2895.5);

  assert.equal(UpstoxSessionManager.isConnected(), true);
  const connectedStatus = UpstoxSessionManager.getStatusInfo();
  assert.equal(connectedStatus.isConnected, true);
  assert.equal(connectedStatus.source, 'memory_session');
  assert.equal(connectedStatus.verifiedSymbol, 'RELIANCE');
  assert.equal(connectedStatus.samplePrice, 2895.5);
  assert.ok(connectedStatus.connectedAt);
  // CRITICAL: Ensure token string is NEVER exposed in status object
  assert.equal((connectedStatus as unknown as Record<string, unknown>).token, undefined);
  assert.equal(JSON.stringify(connectedStatus).includes(sampleToken), false);

  // 3. getMarketDataProvider returns UpstoxMarketProvider when session is active
  const provider = getMarketDataProvider();
  assert.ok(provider instanceof UpstoxMarketProvider);
  assert.equal(provider.isConfigured, true);

  // 4. Clear Session
  UpstoxSessionManager.clearToken();
  assert.equal(UpstoxSessionManager.isConnected(), false);
  const clearedStatus = UpstoxSessionManager.getStatusInfo();
  assert.equal(clearedStatus.isConnected, false);
  assert.equal(clearedStatus.source, 'none');

  // 5. getMarketDataProvider falls back cleanly to DemonstrationMarketProvider
  const fallbackProvider = getMarketDataProvider();
  assert.ok(fallbackProvider instanceof DemonstrationMarketProvider);
  assert.equal(fallbackProvider.providerId, 'synthetic_demo');
});

test('verifyUpstoxToken rejects invalid, empty, or malformed tokens safely', async () => {
  const { verifyUpstoxToken } = await import('./marketDataService.ts');

  // Empty string
  const resEmpty = await verifyUpstoxToken('');
  assert.equal(resEmpty.success, false);
  assert.ok(resEmpty.message.includes('empty or too short'));

  // Short string
  const resShort = await verifyUpstoxToken('12345');
  assert.equal(resShort.success, false);
  assert.ok(resShort.message.includes('empty or too short'));

  // Whitespace only
  const resWhitespace = await verifyUpstoxToken('       ');
  assert.equal(resWhitespace.success, false);
  assert.ok(resWhitespace.message.includes('empty or too short'));

  // Invalid fake token (live API will return 401 Unauthorized or failure, safely redacted)
  const fakeToken = 'INVALID_FAKE_TOKEN_SECRET_XYZ999';
  const resInvalid = await verifyUpstoxToken(fakeToken);
  assert.equal(resInvalid.success, false);
  // Check that the fake token secret is never reflected in the returned error message
  assert.equal(resInvalid.message.includes(fakeToken), false);
});

test('Phase 10.2: split cache serves warm incremental 15M updates without re-fetching full historical dataset', async () => {
  const {
    UpstoxMarketProvider,
    CACHE_TTL_SECONDS,
    resetProviderTelemetryForTests,
    UpstoxSessionManager
  } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'valid_mock_phase102_split_cache';

  // Confirm live developing TTL is short (8s in Phase 10.2.1 for 10s chart refresh; eliminates 300s/1800s lag)
  assert.ok(CACHE_TTL_SECONDS.DEVELOPING_OPEN >= 5 && CACHE_TTL_SECONDS.DEVELOPING_OPEN <= 15);
  assert.ok(CACHE_TTL_SECONDS.QUOTES_OPEN <= 15);
  assert.ok(CACHE_TTL_SECONDS.HISTORICAL_OPEN >= 3600);

  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  let mockNowMs = Date.parse('2026-03-10T10:30:00+05:30'); // Tuesday during NSE active hours
  Date.now = () => mockNowMs;

  let histCalls = 0;
  let intraCalls = 0;
  let statusCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/v2/market/holidays')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    if (url.includes('/v2/market/status/NSE')) {
      statusCalls++;
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/intraday/')) {
      intraCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-10T09:30:00+05:30', 105, 108 + intraCalls, 104, 107 + intraCalls, 500 + intraCalls * 100, 0]
          ]
        }
      }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/')) {
      histCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-09T15:15:00+05:30', 100, 105, 99, 104, 1000, 0]
          ]
        }
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    // 1. Initial full fetch pulls historical + developing intraday
    const first = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'full' });
    assert.equal(first.candles.length, 2);
    assert.equal(first.meta.marketSessionState, 'MARKET_OPEN');
    assert.equal(first.meta.sessionSource, 'upstox_api');
    assert.equal(histCalls, 1);
    assert.equal(intraCalls, 1);

    // 2. Warm incremental request within 12s cache window uses BOTH caches (0 new Upstox calls)
    const second = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
    assert.equal(second.meta.historicalCached, true);
    assert.equal(second.meta.cacheTier, 'cached_developing');
    assert.equal(histCalls, 1);
    assert.equal(intraCalls, 1);
    assert.equal(statusCalls, 1);

    // 3. Forced refresh bypasses ONLY developing intraday cache while keeping historical cached!
    const third = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental', forceRefresh: true });
    assert.equal(third.meta.historicalCached, true);
    assert.equal(third.meta.cacheTier, 'live_developing');
    assert.equal(histCalls, 1); // historical NOT re-downloaded
    assert.equal(intraCalls, 2); // only developing endpoint revalidated
    assert.equal(third.candles[1].close, 109); // updated live bar

    // 4. Advance clock by 15s (past 12s developing TTL, well inside 6h historical TTL)
    mockNowMs += 15 * 1000;
    const fourth = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, { mode: 'incremental' });
    assert.equal(fourth.meta.historicalCached, true);
    assert.equal(fourth.meta.cacheTier, 'live_developing');
    assert.equal(histCalls, 1); // historical still cached!
    assert.equal(intraCalls, 3); // developing bar refreshed automatically!

    // A fresh isolate receives a same-day hint from an already populated chart.
    resetProviderTelemetryForTests();
    const delta = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode:'incremental', baselineDate:'2026-03-10'
    });
    assert.equal(delta.meta.historicalCached, false);
    assert.equal(delta.meta.cacheTier, 'live_developing');
    assert.equal(delta.candles.length, 1);
    assert.equal(intraCalls, 4);
    assert.equal(histCalls, 1);

    // 5. Advance to next IST trading day (Wednesday 2026-03-11 09:20 IST) -> stale session caches invalidated
    mockNowMs = Date.parse('2026-03-11T09:20:00+05:30');
    const fifth = await provider.getCandlesWithMeta('RELIANCE', '15M', 80, {
      mode: 'incremental', baselineDate:'2026-03-10'
    });
    assert.equal(fifth.meta.historicalCached, false);
    assert.equal(histCalls, 2); // new day fetches fresh historical baseline
    assert.equal(intraCalls, 5);
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2: 401 circuit breaker stops repeated unauthorized calls & 429 honors Retry-After', async () => {
  const {
    UpstoxMarketProvider,
    resetProviderTelemetryForTests,
    UpstoxSessionManager
  } = await import('./marketDataService.ts');
  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'expired_phase102_token_xyz';

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let mode: '401' | '429' = '401';

  globalThis.fetch = (async () => {
    fetchCount++;
    if (mode === '401') {
      return new Response(JSON.stringify({ message: 'Invalid token' }), { status: 401 });
    }
    return new Response(JSON.stringify({ message: 'Rate limited' }), {
      status: 429,
      headers: { 'Retry-After': '45' }
    });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    // First 401 sets expired breaker
    const q1 = await provider.getQuotes(['RELIANCE']);
    assert.equal(q1[0].dataAvailable, false);
    assert.equal(fetchCount, 1);
    assert.equal(provider.getStatus().authExpired, true);

    // Second request with SAME expired token does NOT hit Upstox again
    const q2 = await provider.getQuotes(['RELIANCE']);
    assert.equal(q2[0].dataAvailable, false);
    assert.equal(fetchCount, 1); // halted!

    // Rotate token -> breaker resets and hits upstream cleanly; test 429 Retry-After
    mode = '429';
    process.env.UPSTOX_ACCESS_TOKEN = 'rotated_phase102_token_rate';
    const rotatedProvider = new UpstoxMarketProvider();
    const res429 = await rotatedProvider.getCandlesWithMeta('RELIANCE', '15M', 20);
    assert.equal(res429.candles.length, 0);
    assert.equal(res429.meta.errorCode, 'HTTP_429');
    assert.equal(res429.meta.retryAfterSeconds, 45);
    const countAfter429 = fetchCount;

    // Subsequent candle call within active Retry-After window short-circuits without hitting upstream
    const candleDuringWindow = await rotatedProvider.getCandlesWithMeta('RELIANCE', '15M', 20);
    assert.equal(candleDuringWindow.candles.length, 0);
    assert.equal(fetchCount, countAfter429);

    // Phase 10.2.4: Quotes category is isolated from candle 429; a 429 on quotes then short-circuits quotes
    const qFirst = await rotatedProvider.getQuotes(['RELIANCE']);
    assert.equal(qFirst[0].dataAvailable, false);
    const countAfterQuote429 = fetchCount;
    assert.equal(countAfterQuote429, countAfter429 + 1);

    const qSecond = await rotatedProvider.getQuotes(['RELIANCE']);
    assert.equal(qSecond[0].dataAvailable, false);
    assert.equal(fetchCount, countAfterQuote429); // quote cooldown short-circuits!
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2.1: cache TTLs align with 5s price & 10s developing chart polling and getSnapshot batches 24 equities + 3 indices', async () => {
  const {
    CACHE_TTL_SECONDS,
    UpstoxMarketProvider,
    UpstoxSessionManager,
    resetProviderTelemetryForTests
  } = await import('./marketDataService.ts');
  const { TRACKED_UNIVERSE_METADATA, TRACKED_INDEX_METADATA } = await import('../data/trackedUniverse.ts');

  assert.equal(CACHE_TTL_SECONDS.QUOTES_OPEN, 3);
  assert.equal(CACHE_TTL_SECONDS.INDICES_OPEN, 3);
  assert.equal(CACHE_TTL_SECONDS.DEVELOPING_OPEN, 8);

  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'test_phase1021_snapshot_token';

  // Mock weekday open session: Tuesday 2026-03-10 10:30 IST
  const originalDateNow = Date.now;
  let mockNowMs = Date.parse('2026-03-10T10:30:00+05:30');
  Date.now = () => mockNowMs;

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let omitIndices = false;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);

    if (url.includes('/v2/market-quote/quotes')) {
      const data: Record<string, unknown> = {};
      const parsedUrl = new URL(url);
      const keys = (parsedUrl.searchParams.get('instrument_key') || '').split(',').map(k => decodeURIComponent(k));
      const tsIso = new Date(mockNowMs - 1000).toISOString();

      for (const key of keys) {
        if (omitIndices && key.startsWith('NSE_INDEX|') && keys.length > 3) {
          continue; // Simulate combined call omitting indices to verify fallback
        }
        const colonKey = key.replace('|', ':');
        data[colonKey] = {
          instrument_token: key,
          last_price: 1000 + fetchCalls,
          net_change: 12.5,
          volume: 500000,
          ohlc: { open: 990, high: 1020, low: 985, close: 987.5 },
          last_trade_time: tsIso
        };
      }
      return new Response(JSON.stringify({ status: 'success', data }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();

    // 1. Combined snapshot batches ALL 24 equities + ALL 3 indices into ONE Upstox v2 quote call
    const snap1 = await provider.getSnapshot();
    assert.equal(snap1.quotes.length, TRACKED_UNIVERSE_METADATA.length);
    assert.equal(snap1.indices.length, TRACKED_INDEX_METADATA.length);
    assert.equal(snap1.batchedUpstoxCalls, 1);
    assert.equal(snap1.usedIndexFallback, false);
    assert.equal(snap1.fromCache, false);
    assert.equal(fetchCalls, 1);
    assert.ok(snap1.quotes.every(q => q.dataAvailable === true && q.isDemoData === false));
    assert.ok(snap1.indices.every(i => i.dataAvailable === true && i.isDemoData === false));

    // Verify all 27 keys were requested together
    const firstParams = new URL(requestedUrls[0]).searchParams.get('instrument_key') || '';
    const sentKeyCount = firstParams.split(',').filter(Boolean).length;
    assert.equal(sentKeyCount, TRACKED_UNIVERSE_METADATA.length + TRACKED_INDEX_METADATA.length);

    // 2. Poll +1s later hits the 3s cache (0 extra Upstox calls)
    mockNowMs += 1000;
    const snap2 = await provider.getSnapshot();
    assert.equal(snap2.fromCache, true);
    assert.equal(snap2.batchedUpstoxCalls, 0);
    assert.equal(fetchCalls, 1);

    // 3. Poll at +5s (past 3s QUOTES_OPEN TTL) fetches a fresh snapshot with 1 Upstox call
    mockNowMs += 4000;
    const snap3 = await provider.getSnapshot();
    assert.equal(snap3.fromCache, false);
    assert.equal(snap3.batchedUpstoxCalls, 1);
    assert.equal(fetchCalls, 2);
    assert.equal(snap3.quotes[0].lastPrice, 1002);

    // 4. Fallback: if combined response omits indices, automatically executes 1 separate index call
    omitIndices = true;
    mockNowMs += 5000;
    const snap4 = await provider.getSnapshot();
    assert.equal(snap4.usedIndexFallback, true);
    assert.equal(snap4.batchedUpstoxCalls, 2);
    assert.equal(fetchCalls, 4);
    assert.ok(snap4.indices.every(i => i.dataAvailable === true));
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});

test('Phase 10.2.1: developing candle 8s TTL refreshes cleanly on 10s cadence while keeping historical cached', async () => {
  const {
    UpstoxMarketProvider,
    UpstoxSessionManager,
    resetProviderTelemetryForTests
  } = await import('./marketDataService.ts');

  UpstoxSessionManager.clearToken();
  resetProviderTelemetryForTests();
  process.env.UPSTOX_ACCESS_TOKEN = 'test_phase1021_candle_ttl_token';

  const originalDateNow = Date.now;
  let mockNowMs = Date.parse('2026-03-10T10:30:00+05:30');
  Date.now = () => mockNowMs;

  const originalFetch = globalThis.fetch;
  let histCalls = 0;
  let intraCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/v2/market/holidays')) {
      return new Response(JSON.stringify({ status: 'success', data: [] }), { status: 200 });
    }
    if (url.includes('/v2/market/status/NSE')) {
      return new Response(JSON.stringify({ status: 'success', data: { status: 'NORMAL_OPEN' } }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/intraday/')) {
      intraCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-10T10:15:00+05:30', 100, 105 + intraCalls, 99, 104 + intraCalls, 1000 * intraCalls, 0]
          ]
        }
      }), { status: 200 });
    }
    if (url.includes('/v3/historical-candle/')) {
      histCalls++;
      return new Response(JSON.stringify({
        status: 'success',
        data: {
          candles: [
            ['2026-03-09T15:15:00+05:30', 98, 101, 97, 100, 5000, 0]
          ]
        }
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const provider = new UpstoxMarketProvider();
    await provider.getCandlesWithMeta('RELIANCE', '15M', 40, { mode: 'full' });
    assert.equal(histCalls, 1);
    assert.equal(intraCalls, 1);

    // At +4s (within 8s TTL) -> cache hit
    mockNowMs += 4000;
    const warm = await provider.getCandlesWithMeta('RELIANCE', '15M', 40, { mode: 'incremental' });
    assert.equal(warm.meta.cacheTier, 'cached_developing');
    assert.equal(histCalls, 1);
    assert.equal(intraCalls, 1);

    // At +10s (past 8s developing TTL, simulates 10s chart refresh in 5s mode) -> developing bar refreshes, historical stays cached
    mockNowMs += 6000;
    const refreshed = await provider.getCandlesWithMeta('RELIANCE', '15M', 40, { mode: 'incremental' });
    assert.equal(refreshed.meta.cacheTier, 'live_developing');
    assert.equal(refreshed.meta.historicalCached, true);
    assert.equal(histCalls, 1);
    assert.equal(intraCalls, 2);
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
    resetProviderTelemetryForTests();
    delete process.env.UPSTOX_ACCESS_TOKEN;
  }
});


