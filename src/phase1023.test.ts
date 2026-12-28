import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLightweightChartSeries,
  calculateMarketBreadthAndSentiment,
  deriveSectorsFromStocks,
  isQuoteEligibleForAnalytics,
  isStockEligibleForDeepAnalytics,
  markIndicesStaleAfterRefreshFailure,
  markQuotesStaleAfterRefreshFailure,
  mergeStockQuotesPreservingCandles,
  resolveCollectionFeedState
} from './utils/marketFormat.ts';
import { computeCandleUpdatePlan } from './utils/marketSync.ts';
import {
  deriveStockAnalyticsFromCandles,
  detectLiquidityLevels,
  resolveDailyReferenceCandles
} from './utils/calculations.ts';
import { checkFeedStaleness } from './server/marketDataService.ts';
import type { MarketIndexSummary, OHLCVCandle, StockQuote } from './types/market.ts';

function makeStock(overrides: Partial<StockQuote> = {}): StockQuote {
  return {
    symbol: 'RELIANCE',
    companyName: 'Reliance Industries Ltd',
    sector: 'Energy',
    marketCapCr: 0,
    lastPrice: 1450,
    previousClose: 1415,
    open: 1420,
    dayHigh: 1455,
    dayLow: 1418,
    change: 35,
    changePercent: 2.47,
    volume: 1000000,
    avgVolume20D: 800000,
    relativeVolume: 1.25,
    volatilityPercent: 1.4,
    trend: 'STRONG_UP',
    bias: 'BULLISH',
    score: {
      totalScore: 55,
      momentumComponent: 49,
      relativeVolumeComponent: 80,
      trendComponent: 80,
      bosComponent: 0,
      orderBlockComponent: 0,
      liquidityComponent: 0,
      direction: 'BULLISH',
      supportingSignals: ['Positive price change (+2.47%)'],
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
    candleCount: 20,
    feedStatus: 'LIVE',
    lastUpdated: '28 Dec 2026, 10:15:00 IST',
    marketTimestamp: '2026-12-28T04:45:00.000Z',
    dataSource: 'Upstox Developer API v2 (NSE)',
    ...overrides
  };
}

function makeIndex(overrides: Partial<MarketIndexSummary> = {}): MarketIndexSummary {
  return {
    name: 'NIFTY 50',
    symbol: 'NIFTY',
    lastPrice: 24500,
    change: 120,
    changePercent: 0.49,
    dayHigh: 24540,
    dayLow: 24410,
    advancingCount: 0,
    decliningCount: 0,
    unchangedCount: 0,
    isDemoData: false,
    dataAvailable: true,
    feedStatus: 'LIVE',
    lastUpdated: '28 Dec 2026, 10:15:00 IST',
    marketTimestamp: '2026-12-28T04:45:00.000Z',
    dataSource: 'Upstox Developer API v2 (NSE)',
    ...overrides
  };
}

function makeHolidayWeekDailyCandles(options: { includeMondayCandle: boolean; mondaySweepsThuHigh?: boolean }): OHLCVCandle[] {
  const base: OHLCVCandle[] = [
    {
      timestamp: '2026-12-18',
      timeUnix: Math.floor(Date.parse('2026-12-18T09:15:00+05:30') / 1000),
      open: 1380,
      high: 1395,
      low: 1370,
      close: 1390,
      volume: 900000
    },
    {
      timestamp: '2026-12-21',
      timeUnix: Math.floor(Date.parse('2026-12-21T09:15:00+05:30') / 1000),
      open: 1390,
      high: 1410,
      low: 1385,
      close: 1405,
      volume: 950000
    },
    {
      timestamp: '2026-12-22',
      timeUnix: Math.floor(Date.parse('2026-12-22T09:15:00+05:30') / 1000),
      open: 1405,
      high: 1418,
      low: 1398,
      close: 1412,
      volume: 980000
    },
    // Wednesday 23 Dec 2026 — high = 1420, low = 1400
    {
      timestamp: '2026-12-23',
      timeUnix: Math.floor(Date.parse('2026-12-23T09:15:00+05:30') / 1000),
      open: 1410,
      high: 1420,
      low: 1400,
      close: 1415,
      volume: 1000000
    },
    // Thursday 24 Dec 2026 (last completed trading day before Fri 25 Dec holiday + Sat/Sun weekend)
    // Intentionally sweeps Wednesday's high (1435 > 1420, close 1418 <= 1420) so old length-2 bug falsely reports a sweep!
    {
      timestamp: '2026-12-24',
      timeUnix: Math.floor(Date.parse('2026-12-24T09:15:00+05:30') / 1000),
      open: 1416,
      high: 1435,
      low: 1408,
      close: 1418,
      volume: 1100000
    }
  ];

  if (options.includeMondayCandle) {
    base.push({
      timestamp: '2026-12-28',
      timeUnix: Math.floor(Date.parse('2026-12-28T09:15:00+05:30') / 1000),
      open: 1420,
      // Sweep Thursday's high (1435) and close back below it (1430)
      high: options.mondaySweepsThuHigh ? 1442 : 1430,
      low: 1415,
      close: 1430,
      volume: 650000,
      isDeveloping: true
    });
  }

  return base;
}

// ============================================================================
// DEFECT 1: INTEGRATED VOLUME-ONLY CHART UPDATE PIPELINE
// ============================================================================

test('Phase 10.2.3 Defect 1: buildLightweightChartSeries preserves volume so computeCandleUpdatePlan detects volume-only changes (1D & 15M)', () => {
  const prevRaw1D: OHLCVCandle[] = [
    { timestamp: '2026-12-24', timeUnix: Math.floor(Date.parse('2026-12-24T09:15:00+05:30') / 1000), open: 100, high: 105, low: 98, close: 102, volume: 300 },
    { timestamp: '2026-12-28', timeUnix: Math.floor(Date.parse('2026-12-28T09:15:00+05:30') / 1000), open: 102, high: 106, low: 101, close: 104, volume: 400 }
  ];
  const nextRaw1DVolOnly: OHLCVCandle[] = [
    { ...prevRaw1D[0] },
    { ...prevRaw1D[1], volume: 600 }
  ];
  const nextRaw1DHistVolChange: OHLCVCandle[] = [
    { ...prevRaw1D[0], volume: 350 },
    { ...prevRaw1D[1] }
  ];

  const prevSeries1D = buildLightweightChartSeries(prevRaw1D, '1D', [20, 50]);
  const sameSeries1D = buildLightweightChartSeries(prevRaw1D, '1D', [20, 50]);
  const nextSeries1D = buildLightweightChartSeries(nextRaw1DVolOnly, '1D', [20, 50]);
  const histSeries1D = buildLightweightChartSeries(nextRaw1DHistVolChange, '1D', [20, 50]);

  assert.equal(prevSeries1D.candles[1].volume, 400);
  assert.equal(nextSeries1D.candles[1].volume, 600);
  assert.deepEqual(computeCandleUpdatePlan(prevSeries1D.candles, sameSeries1D.candles), { type: 'NONE' });
  assert.deepEqual(computeCandleUpdatePlan(prevSeries1D.candles, nextSeries1D.candles), { type: 'UPDATE_LAST', index: 1 });
  assert.deepEqual(computeCandleUpdatePlan(prevSeries1D.candles, histSeries1D.candles), { type: 'SET_DATA', reason: 'history_changed' });

  // Verify intraday 15M path identically
  const t0 = Math.floor(Date.parse('2026-12-28T09:15:00+05:30') / 1000);
  const prevRaw15M: OHLCVCandle[] = [
    { timestamp: '09:15', timeUnix: t0, open: 200, high: 202, low: 199, close: 201, volume: 1000 },
    { timestamp: '09:30', timeUnix: t0 + 900, open: 201, high: 203, low: 200, close: 202, volume: 400 }
  ];
  const nextRaw15M: OHLCVCandle[] = [
    { ...prevRaw15M[0] },
    { ...prevRaw15M[1], volume: 600 }
  ];

  const prevSeries15M = buildLightweightChartSeries(prevRaw15M, '15M', [20, 50]);
  const nextSeries15M = buildLightweightChartSeries(nextRaw15M, '15M', [20, 50]);
  assert.deepEqual(computeCandleUpdatePlan(prevSeries15M.candles, nextSeries15M.candles), { type: 'UPDATE_LAST', index: 1 });
});

// ============================================================================
// DEFECT 2: STALE QUOTES EXCLUDED FROM ANALYTICS & FAILED SNAPSHOT HANDLING
// ============================================================================

test('Phase 10.2.3 Defect 2: previous-day quote during open session is flagged STALE and excluded from breadth, sectors, and feed state', () => {
  // Simulated active open session: Monday 28 Dec 2026, 10:30:00 IST
  const openNow = new Date('2026-12-28T10:30:00+05:30');
  const prevDayTickMs = Date.parse('2026-12-24T15:29:50+05:30');
  const freshBrokerRespMs = Date.parse('2026-12-28T10:29:55+05:30');

  // Even when broker response timestamp is fresh, a quote from Thursday 24 Dec is ALWAYS stale on open Monday 28 Dec
  const staleness = checkFeedStaleness(prevDayTickMs, openNow, {
    brokerResponseTimestampMs: freshBrokerRespMs,
    isMarketOpen: true,
    istDateISO: '2026-12-28'
  });
  assert.equal(staleness.isStale, true);
  assert.equal(staleness.status, 'FEED_STALE');

  // Stale quote preserves last genuine price + original timestamp for display (dataAvailable: true)
  const staleAdvance = makeStock({
    symbol: 'RELIANCE',
    sector: 'Energy',
    lastPrice: 1450,
    change: 35,
    changePercent: 2.47,
    feedStatus: 'STALE',
    dataAvailable: true,
    analyticsAvailable: false,
    lastUpdated: staleness.lastTickTimeIST,
    marketTimestamp: new Date(prevDayTickMs).toISOString()
  });

  assert.equal(isQuoteEligibleForAnalytics(staleAdvance), false);
  assert.equal(isStockEligibleForDeepAnalytics(staleAdvance), false);

  // Sole stale advancing quote MUST NOT produce STRONGLY BULLISH or be counted as an advance
  const staleOnlyBreadth = calculateMarketBreadthAndSentiment([staleAdvance], { isMarketOpen: true });
  assert.equal(staleOnlyBreadth.withQuotes, 0);
  assert.equal(staleOnlyBreadth.advances, 0);
  assert.equal(staleOnlyBreadth.unavailableCount, 1);
  assert.equal(staleOnlyBreadth.sentimentLabel, 'DATA UNAVAILABLE');
  assert.equal(staleOnlyBreadth.sentimentTone, 'UNAVAILABLE');

  // Mixed universe: only fresh live quote participates in breadth and sectors
  const freshBearish = makeStock({
    symbol: 'TCS',
    sector: 'IT',
    lastPrice: 3800,
    change: -40,
    changePercent: -1.04,
    feedStatus: 'LIVE',
    bias: 'BEARISH',
    dataAvailable: true,
    analyticsAvailable: true
  });
  const mixedBreadth = calculateMarketBreadthAndSentiment([staleAdvance, freshBearish], { isMarketOpen: true });
  assert.equal(mixedBreadth.withQuotes, 1);
  assert.equal(mixedBreadth.advances, 0);
  assert.equal(mixedBreadth.declines, 1);
  assert.equal(mixedBreadth.sentimentTone, 'BEARISH');

  const mixedSectors = deriveSectorsFromStocks([staleAdvance, freshBearish], { isMarketOpen: true });
  assert.equal(mixedSectors.length, 1);
  assert.equal(mixedSectors[0].name, 'IT');

  // Feed state MUST surface STALE_DATA rather than staying LIVE_QUOTES / PERIODICALLY_REFRESHED
  const resolvedState = resolveCollectionFeedState({
    dataSource: 'LIVE_UPSTOX',
    stocks: [staleAdvance, freshBearish],
    indices: [makeIndex()],
    feedState: 'LIVE_QUOTES',
    isPollingActive: true
  });
  assert.equal(resolvedState, 'STALE_DATA');

  // mergeStockQuotesPreservingCandles must NOT resurrect analyticsAvailable=true on a stale incoming quote
  const prevWithCandles = makeStock({
    symbol: 'RELIANCE',
    candlesAvailable: true,
    analyticsAvailable: true,
    candles1D: makeHolidayWeekDailyCandles({ includeMondayCandle: true })
  });
  const incomingStale = makeStock({
    symbol: 'RELIANCE',
    feedStatus: 'STALE',
    dataAvailable: true,
    analyticsAvailable: false,
    candlesAvailable: false,
    candles1D: []
  });
  const merged = mergeStockQuotesPreservingCandles([prevWithCandles], [incomingStale], deriveStockAnalyticsFromCandles);
  assert.equal(merged[0].feedStatus, 'STALE');
  assert.equal(merged[0].analyticsAvailable, false);
  assert.equal(merged[0].candlesAvailable, true);
  assert.equal(merged[0].candles1D.length, prevWithCandles.candles1D.length);
});

test('Phase 10.2.3 Defect 2: distinguishes inactive same-day instrument from stale broker response & preserves closed-market last-close eligibility', () => {
  const openNow = new Date('2026-12-28T10:30:00+05:30');
  const olderSameDayTradeMs = Date.parse('2026-12-28T10:26:00+05:30'); // 4 min ago (same day)
  const freshSameDayRespMs = Date.parse('2026-12-28T10:29:50+05:30'); // 10s ago (same day)
  const staleRespMs = Date.parse('2026-12-28T10:26:30+05:30'); // 3.5 min ago

  const inactiveButFreshResp = checkFeedStaleness(olderSameDayTradeMs, openNow, {
    brokerResponseTimestampMs: freshSameDayRespMs,
    isMarketOpen: true,
    istDateISO: '2026-12-28'
  });
  assert.equal(inactiveButFreshResp.isStale, false);
  assert.equal(inactiveButFreshResp.isInactiveInstrument, true);
  assert.equal(inactiveButFreshResp.status, 'ACTIVE_LIVE');

  const staleBrokerResp = checkFeedStaleness(olderSameDayTradeMs, openNow, {
    brokerResponseTimestampMs: staleRespMs,
    isMarketOpen: true,
    istDateISO: '2026-12-28'
  });
  assert.equal(staleBrokerResp.isStale, true);
  assert.equal(staleBrokerResp.status, 'FEED_STALE');

  const noBrokerResp = checkFeedStaleness(olderSameDayTradeMs, openNow, {
    isMarketOpen: true,
    istDateISO: '2026-12-28'
  });
  assert.equal(noBrokerResp.isStale, true);
  assert.equal(noBrokerResp.status, 'FEED_STALE');

  // Valid last-close prices remain eligible during closed/weekend/holiday sessions
  const closedQuote = makeStock({
    symbol: 'INFY',
    sector: 'IT',
    lastPrice: 1850,
    change: 18,
    changePercent: 0.98,
    feedStatus: 'MARKET_CLOSED',
    dataAvailable: true,
    analyticsAvailable: true
  });
  assert.equal(isQuoteEligibleForAnalytics(closedQuote), true);
  assert.equal(isQuoteEligibleForAnalytics(closedQuote, { isMarketOpen: false }), true);
  assert.equal(isQuoteEligibleForAnalytics(closedQuote, { isMarketOpen: true }), false);

  const closedBreadth = calculateMarketBreadthAndSentiment([closedQuote]);
  assert.equal(closedBreadth.withQuotes, 1);
  assert.equal(closedBreadth.advances, 1);
  assert.equal(deriveSectorsFromStocks([closedQuote]).length, 1);
});

test('Phase 10.2.3 Defect 2: failed snapshot request marks previously LIVE quotes/indices STALE without erasing genuine prices or closed sessions', () => {
  const liveStock = makeStock({
    symbol: 'RELIANCE',
    lastPrice: 1450,
    change: 35,
    changePercent: 2.47,
    feedStatus: 'LIVE',
    lastUpdated: '28 Dec 2026, 10:15:00 IST',
    marketTimestamp: '2026-12-28T04:45:00.000Z'
  });
  const closedStock = makeStock({
    symbol: 'HDFCBANK',
    sector: 'Banking',
    lastPrice: 1720,
    feedStatus: 'MARKET_CLOSED',
    lastUpdated: '24 Dec 2026, 15:29:59 IST'
  });
  const liveIdx = makeIndex({ feedStatus: 'LIVE', lastPrice: 24500 });

  const afterFailureStocks = markQuotesStaleAfterRefreshFailure(
    [liveStock, closedStock],
    'Snapshot refresh failed — showing last genuine price (stale).',
    '28 Dec 2026, 10:16:00 IST'
  );
  const afterFailureIndices = markIndicesStaleAfterRefreshFailure([liveIdx], '28 Dec 2026, 10:16:00 IST');

  const relAfter = afterFailureStocks.find(s => s.symbol === 'RELIANCE')!;
  const hdfcAfter = afterFailureStocks.find(s => s.symbol === 'HDFCBANK')!;

  // Live quote is downgraded to STALE while keeping original genuine price & timestamp
  assert.equal(relAfter.feedStatus, 'STALE');
  assert.equal(relAfter.analyticsAvailable, false);
  assert.equal(relAfter.dataAvailable, true);
  assert.equal(relAfter.lastPrice, 1450);
  assert.equal(relAfter.lastUpdated, '28 Dec 2026, 10:15:00 IST');
  assert.equal(relAfter.marketTimestamp, '2026-12-28T04:45:00.000Z');
  assert.equal(afterFailureIndices[0].feedStatus, 'STALE');
  assert.equal(afterFailureIndices[0].lastPrice, 24500);

  // Market-closed quote is untouched
  assert.equal(hdfcAfter.feedStatus, 'MARKET_CLOSED');
  assert.equal(hdfcAfter.analyticsAvailable, true);

  // Live-session breadth excludes the failed-refresh stale quote
  const breadthAfterFail = calculateMarketBreadthAndSentiment(afterFailureStocks, { isMarketOpen: true });
  assert.equal(breadthAfterFail.withQuotes, 0);
  assert.equal(breadthAfterFail.advances, 0);
  assert.equal(breadthAfterFail.sentimentLabel, 'DATA UNAVAILABLE');

  // Collection state flips to STALE_DATA immediately
  assert.equal(
    resolveCollectionFeedState({
      dataSource: 'LIVE_UPSTOX',
      stocks: afterFailureStocks,
      indices: afterFailureIndices,
      feedState: 'PERIODICALLY_REFRESHED',
      isPollingActive: true
    }),
    'STALE_DATA'
  );
});

// ============================================================================
// DEFECT 3: IST TRADING-DATE-AWARE PDH/PDL REFERENCES (HOLIDAY & WEEKEND)
// ============================================================================

test('Phase 10.2.3 Defect 3: Monday 28 Dec 2026 resolves PDH/PDL to Thursday 24 Dec 2026 (holiday + weekend) both with and without developing candle', () => {
  const mondayOpenMs = Date.parse('2026-12-28T10:15:00+05:30');

  // Case 1: Active open session WITHOUT Monday's developing daily candle yet
  const withoutMonday = makeHolidayWeekDailyCandles({ includeMondayCandle: false });
  const refWithout = resolveDailyReferenceCandles(withoutMonday, {
    nowMs: mondayOpenMs,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  assert.equal(refWithout.prevDayDateISO, '2026-12-24');
  assert.equal(refWithout.currentSessionDateISO, null);
  assert.equal(refWithout.canEvaluateSweep, false);
  assert.equal(refWithout.referenceLabel, 'LATEST_COMPLETED_SESSION_NO_LIVE_BAR');

  const levelsWithout = detectLiquidityLevels(withoutMonday, 'RELIANCE', 0.15, {
    includePrevBarAsPD: true,
    nowMs: mondayOpenMs,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  const pdhWithout = levelsWithout.find(l => l.levelType === 'PREV_DAY_HIGH')!;
  const pdlWithout = levelsWithout.find(l => l.levelType === 'PREV_DAY_LOW')!;
  // MUST be Thursday 24 Dec (1435 / 1408), NOT Wednesday 23 Dec (1420 / 1400)!
  assert.equal(pdhWithout.price, 1435);
  assert.equal(pdhWithout.timestamp, '2026-12-24');
  assert.equal(pdlWithout.price, 1408);
  assert.equal(pdlWithout.timestamp, '2026-12-24');
  // MUST NOT reuse Thu-vs-Wed sweep as a live Monday sweep!
  assert.equal(pdhWithout.isSwept, false);
  assert.equal(pdhWithout.status, 'ACTIVE');
  assert.equal(pdhWithout.sweptTimestamp, undefined);

  // Integrated analytics & scoring consistency (no phantom sweep component)
  const analyticsWithout = deriveStockAnalyticsFromCandles({
    symbol: 'RELIANCE',
    currentVolume: 650000,
    changePercent: 0.5,
    candles: withoutMonday,
    nowMs: mondayOpenMs,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  const analyticsPdhWithout = analyticsWithout.liquidityLevels.find(l => l.levelType === 'PREV_DAY_HIGH')!;
  assert.equal(analyticsPdhWithout.price, 1435);
  assert.equal(analyticsPdhWithout.isSwept, false);
  assert.equal(analyticsWithout.score.liquidityComponent, 0);

  // Case 2: Active open session WITH Monday's developing daily candle sweeping Thursday's high
  const withMondaySweep = makeHolidayWeekDailyCandles({ includeMondayCandle: true, mondaySweepsThuHigh: true });
  const refWith = resolveDailyReferenceCandles(withMondaySweep, {
    nowMs: mondayOpenMs,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  assert.equal(refWith.prevDayDateISO, '2026-12-24');
  assert.equal(refWith.currentSessionDateISO, '2026-12-28');
  assert.equal(refWith.canEvaluateSweep, true);
  assert.equal(refWith.referenceLabel, 'PREV_COMPLETED_SESSION');

  const analyticsWith = deriveStockAnalyticsFromCandles({
    symbol: 'RELIANCE',
    currentVolume: 650000,
    changePercent: 0.85,
    candles: withMondaySweep,
    nowMs: mondayOpenMs,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  const analyticsPdhWith = analyticsWith.liquidityLevels.find(l => l.levelType === 'PREV_DAY_HIGH')!;
  const analyticsPdlWith = analyticsWith.liquidityLevels.find(l => l.levelType === 'PREV_DAY_LOW')!;
  assert.equal(analyticsPdhWith.price, 1435);
  assert.equal(analyticsPdhWith.timestamp, '2026-12-24');
  assert.equal(analyticsPdhWith.isSwept, true);
  assert.equal(analyticsPdhWith.sweptTimestamp, '2026-12-28');
  assert.equal(analyticsPdhWith.status, 'SWEPT');
  assert.equal(analyticsPdlWith.price, 1408);
  assert.equal(analyticsPdlWith.isSwept, false);
  assert.notEqual(analyticsWith.score.liquidityComponent, 0);
});

test('Phase 10.2.3 Defect 3: pre-open, closed weekend reference labeling, and intraday swing separation', () => {
  const withoutMonday = makeHolidayWeekDailyCandles({ includeMondayCandle: false });

  // Pre-open Monday 28 Dec 2026 -> references Thursday 24 Dec with no sweep
  const preOpenLevels = detectLiquidityLevels(withoutMonday, 'RELIANCE', 0.15, {
    includePrevBarAsPD: true,
    nowMs: Date.parse('2026-12-28T09:05:00+05:30'),
    sessionState: 'PRE_OPEN',
    istDateISO: '2026-12-28'
  });
  const prePdh = preOpenLevels.find(l => l.levelType === 'PREV_DAY_HIGH')!;
  assert.equal(prePdh.price, 1435);
  assert.equal(prePdh.timestamp, '2026-12-24');
  assert.equal(prePdh.isSwept, false);

  // Closed weekend (Saturday 26 Dec 2026) -> explicitly anchored relative to latest trading session (2026-12-24)
  const weekendLevels = detectLiquidityLevels(withoutMonday, 'RELIANCE', 0.15, {
    includePrevBarAsPD: true,
    nowMs: Date.parse('2026-12-26T12:00:00+05:30'),
    sessionState: 'WEEKEND',
    istDateISO: '2026-12-26'
  });
  const wkPdh = weekendLevels.find(l => l.levelType === 'PREV_DAY_HIGH')!;
  assert.equal(wkPdh.price, 1420);
  assert.equal(wkPdh.timestamp, '2026-12-23');
  assert.ok(wkPdh.description.includes('2026-12-23'));
  assert.ok(wkPdh.description.includes('prior to 2026-12-24'));

  // Intraday/weekly separation: includePrevBarAsPD=false emits zero daily PDH/PDL references
  const swingOnly = detectLiquidityLevels(withoutMonday, 'RELIANCE', 0.15, {
    includePrevBarAsPD: false,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-12-28'
  });
  assert.equal(swingOnly.some(l => l.levelType === 'PREV_DAY_HIGH' || l.levelType === 'PREV_DAY_LOW'), false);
});
