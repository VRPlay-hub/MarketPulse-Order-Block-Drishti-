import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotateDevelopingCandles,
  computeBackoffDelayMs,
  computeCandleUpdatePlan,
  DEFAULT_REFRESH_INTERVAL_SEC,
  deriveDevelopingDailyCandleFromIntraday,
  estimateSessionApiUsage,
  isCandleDeveloping,
  loadSavedRefreshInterval,
  mergeCandlesPreserveCompleted,
  mergeDevelopingDailyIntoWeekly,
  normalizeRefreshInterval,
  parseRetryAfterSeconds,
  REFRESH_INTERVAL_OPTIONS,
  REFRESH_INTERVAL_STORAGE_KEY,
  resolveRefreshSchedule,
  resolveSessionTransition,
  saveRefreshInterval
} from './marketSync.ts';
import { getMarketSessionInfo } from './marketFormat.ts';
import { detectOrderBlocks } from './calculations.ts';
import type { OHLCVCandle } from '../types/market.ts';

test('Phase 10.2: isCandleDeveloping distinguishes developing vs completed candles in IST', () => {
  // 2026-03-10 is a Tuesday. 10:20 IST = active during 10:15-10:30 15M candle
  const now1020IST = Date.parse('2026-03-10T10:20:00+05:30');
  const currentBar: OHLCVCandle = {
    timestamp: '10 Mar 2026, 10:15:00',
    timeUnix: Math.floor(Date.parse('2026-03-10T10:15:00+05:30') / 1000),
    open: 1300,
    high: 1310,
    low: 1298,
    close: 1308,
    volume: 50000
  };
  const previousBar: OHLCVCandle = {
    timestamp: '10 Mar 2026, 10:00:00',
    timeUnix: Math.floor(Date.parse('2026-03-10T10:00:00+05:30') / 1000),
    open: 1295,
    high: 1302,
    low: 1294,
    close: 1300,
    volume: 42000
  };

  assert.equal(isCandleDeveloping(currentBar, '15M', now1020IST, 'MARKET_OPEN'), true);
  assert.equal(isCandleDeveloping(previousBar, '15M', now1020IST, 'MARKET_OPEN'), false);
  // Outside market hours, no candle is developing
  assert.equal(isCandleDeveloping(currentBar, '15M', now1020IST, 'MARKET_CLOSED'), false);
  assert.equal(isCandleDeveloping(currentBar, '15M', now1020IST, 'HOLIDAY'), false);

  // Daily bar matches IST date
  const todayDaily: OHLCVCandle = {
    timestamp: '2026-03-10',
    timeUnix: Math.floor(Date.parse('2026-03-10T00:00:00+05:30') / 1000),
    open: 1290,
    high: 1310,
    low: 1288,
    close: 1308,
    volume: 120000
  };
  assert.equal(isCandleDeveloping(todayDaily, '1D', now1020IST, 'MARKET_OPEN'), true);
  assert.equal(isCandleDeveloping(todayDaily, '1D', now1020IST, 'MARKET_CLOSED'), false);
});

test('Phase 10.2: mergeCandlesPreserveCompleted updates developing bar, preserves open, appends rollover, deduplicates', () => {
  const now1022IST = Date.parse('2026-03-10T10:22:00+05:30');
  const t0945 = Math.floor(Date.parse('2026-03-10T09:45:00+05:30') / 1000);
  const t1000 = Math.floor(Date.parse('2026-03-10T10:00:00+05:30') / 1000);
  const t1015 = Math.floor(Date.parse('2026-03-10T10:15:00+05:30') / 1000);
  const t1030 = Math.floor(Date.parse('2026-03-10T10:30:00+05:30') / 1000);

  const existing: OHLCVCandle[] = [
    { timestamp: '10 Mar 2026, 09:45:00', timeUnix: t0945, open: 100, high: 105, low: 99, close: 104, volume: 1000 },
    { timestamp: '10 Mar 2026, 10:00:00', timeUnix: t1000, open: 104, high: 107, low: 103, close: 106, volume: 1200 },
    { timestamp: '10 Mar 2026, 10:15:00', timeUnix: t1015, open: 106, high: 108, low: 105, close: 107, volume: 500, isDeveloping: true }
  ];

  // Developing bar updates with a different upstream open -> original open 106 preserved, H/L/C/V updated
  const updated = mergeCandlesPreserveCompleted(
    existing,
    [
      { timestamp: '10 Mar 2026, 10:15:00', timeUnix: t1015, open: 106.5, high: 112, low: 104, close: 111, volume: 950 },
      // Duplicate timestamp at 10:15 must be deduplicated cleanly
      { timestamp: '10 Mar 2026, 10:15:00', timeUnix: t1015, open: 106.5, high: 113, low: 104, close: 112, volume: 1100 }
    ],
    '15M',
    { nowMs: now1022IST, sessionState: 'MARKET_OPEN', preserveDevelopingOpen: true }
  );

  assert.equal(updated.length, 3);
  assert.equal(updated[2].open, 106); // preserved original open
  assert.equal(updated[2].high, 113);
  assert.equal(updated[2].low, 104);
  assert.equal(updated[2].close, 112);
  assert.equal(updated[2].volume, 1100);
  assert.equal(updated[2].isDeveloping, true);
  assert.equal(updated[1].isComplete, true);

  // Interval rollover at 10:31 IST appends new bar & marks 10:15 completed
  const now1031IST = Date.parse('2026-03-10T10:31:00+05:30');
  const rolled = mergeCandlesPreserveCompleted(
    updated,
    [{ timestamp: '10 Mar 2026, 10:30:00', timeUnix: t1030, open: 112, high: 114, low: 111, close: 113.5, volume: 200 }],
    '15M',
    { nowMs: now1031IST, sessionState: 'MARKET_OPEN' }
  );

  assert.equal(rolled.length, 4);
  assert.equal(rolled[2].isDeveloping, false);
  assert.equal(rolled[2].isComplete, true);
  assert.equal(rolled[3].timeUnix, t1030);
  assert.equal(rolled[3].isDeveloping, true);
  // Strictly ascending Unix timestamps
  for (let i = 1; i < rolled.length; i++) {
    assert.ok(rolled[i].timeUnix > rolled[i - 1].timeUnix);
  }
});

test('Phase 10.2: computeCandleUpdatePlan returns minimal Lightweight Charts update operations', () => {
  const prev = [
    { time: 1000, open: 10, high: 12, low: 9, close: 11 },
    { time: 1900, open: 11, high: 13, low: 10, close: 12 }
  ];

  // Identical
  assert.deepEqual(computeCandleUpdatePlan(prev, [...prev]), { type: 'NONE' });

  // Developing bar changed -> UPDATE_LAST (no viewport reset)
  const updatedLast = [prev[0], { time: 1900, open: 11, high: 14, low: 10, close: 13.5 }];
  assert.deepEqual(computeCandleUpdatePlan(prev, updatedLast), { type: 'UPDATE_LAST', index: 1 });

  // Single new bar appended -> APPEND_LAST (no viewport reset)
  const appended = [...prev, { time: 2800, open: 12, high: 15, low: 11.5, close: 14.5 }];
  assert.deepEqual(computeCandleUpdatePlan(prev, appended), { type: 'APPEND_LAST', index: 2 });

  // Historical bar modified -> SET_DATA (with caller restoring logical range)
  const historyChanged = [{ time: 1000, open: 10, high: 12.5, low: 9, close: 11 }, prev[1]];
  assert.deepEqual(computeCandleUpdatePlan(prev, historyChanged), { type: 'SET_DATA', reason: 'history_changed' });

  // Empty -> initial SET_DATA
  assert.deepEqual(computeCandleUpdatePlan([], prev), { type: 'SET_DATA', reason: 'initial' });
});

test('Phase 10.2: deriveDevelopingDailyCandleFromIntraday and mergeDevelopingDailyIntoWeekly avoid double-counting', () => {
  const now1100IST = Date.parse('2026-03-10T11:00:00+05:30');
  const intra: OHLCVCandle[] = [
    { timestamp: '09 Mar 2026, 15:15:00', timeUnix: Math.floor(Date.parse('2026-03-09T15:15:00+05:30') / 1000), open: 98, high: 101, low: 97, close: 100, volume: 9000 },
    { timestamp: '10 Mar 2026, 09:15:00', timeUnix: Math.floor(Date.parse('2026-03-10T09:15:00+05:30') / 1000), open: 101, high: 104, low: 100, close: 103, volume: 1200 },
    { timestamp: '10 Mar 2026, 09:30:00', timeUnix: Math.floor(Date.parse('2026-03-10T09:30:00+05:30') / 1000), open: 103, high: 106, low: 102, close: 105, volume: 800 }
  ];

  const devDaily = deriveDevelopingDailyCandleFromIntraday(intra, '2026-03-10', now1100IST, 'MARKET_OPEN');
  assert.ok(devDaily);
  assert.equal(devDaily.timestamp, '2026-03-10');
  assert.equal(devDaily.open, 101);
  assert.equal(devDaily.high, 106);
  assert.equal(devDaily.low, 100);
  assert.equal(devDaily.close, 105);
  assert.equal(devDaily.volume, 2000); // only today's bars, never yesterday's
  assert.equal(devDaily.isDeveloping, true);

  // Merge into existing same-week candle (Mon 2026-03-09 week)
  const weekly: OHLCVCandle[] = [
    {
      timestamp: '2026-03-09',
      timeUnix: Math.floor(Date.parse('2026-03-09T00:00:00+05:30') / 1000),
      open: 97,
      high: 102,
      low: 96,
      close: 100,
      volume: 15000
    }
  ];
  const mergedWeekly = mergeDevelopingDailyIntoWeekly(weekly, devDaily, 15000);
  assert.equal(mergedWeekly.length, 1);
  assert.equal(mergedWeekly[0].open, 97); // preserved weekly open
  assert.equal(mergedWeekly[0].high, 106);
  assert.equal(mergedWeekly[0].low, 96);
  assert.equal(mergedWeekly[0].close, 105);
  assert.equal(mergedWeekly[0].volume, 17000); // base 15000 + today 2000 (no double counting)
  assert.equal(mergedWeekly[0].isDeveloping, true);
});

test('Phase 10.2: detectOrderBlocks tags developing displacement candles as PROVISIONAL_INTRABAR', () => {
  const baseCandles: OHLCVCandle[] = [
    { timestamp: '2026-03-01', timeUnix: 1772303400, open: 100, high: 102, low: 98, close: 101, volume: 1000 },
    { timestamp: '2026-03-02', timeUnix: 1772389800, open: 101, high: 103, low: 99, close: 102, volume: 1000 },
    { timestamp: '2026-03-03', timeUnix: 1772476200, open: 102, high: 103, low: 99, close: 100, volume: 1000 },
    { timestamp: '2026-03-04', timeUnix: 1772562600, open: 100, high: 102, low: 97, close: 98, volume: 1100 }, // bearish OB bar
    { timestamp: '2026-03-05', timeUnix: 1772649000, open: 98, high: 118, low: 97, close: 117, volume: 3500 }, // strong displacement
    { timestamp: '2026-03-06', timeUnix: 1772735400, open: 117, high: 120, low: 115, close: 119, volume: 1500 }
  ];

  // All confirmed
  const confirmed = detectOrderBlocks(baseCandles, { symbol: 'TEST', timeframe: '1D', displacementMultiplier: 1.3 });
  assert.ok(confirmed.length > 0);
  assert.equal(confirmed[0].confirmationStatus, 'CONFIRMED');

  // Mark displacement candle (index 4) as still developing
  const provisionalSeries = baseCandles.map((c, idx) =>
    idx === 4 ? { ...c, isDeveloping: true, isComplete: false } : { ...c, isDeveloping: false, isComplete: true }
  );
  const provisional = detectOrderBlocks(provisionalSeries, { symbol: 'TEST', timeframe: '1D', displacementMultiplier: 1.3 });
  assert.ok(provisional.length > 0);
  assert.equal(provisional[0].confirmationStatus, 'PROVISIONAL_INTRABAR');
  assert.ok(provisional[0].explanation.includes('provisional'));
});

test('Phase 10.2: session transitions, holidays, Retry-After backoff, and API usage estimation', () => {
  // Transitions
  assert.equal(resolveSessionTransition('PRE_OPEN', 'MARKET_OPEN'), 'BECAME_OPEN');
  assert.equal(resolveSessionTransition('MARKET_OPEN', 'MARKET_CLOSED'), 'BECAME_CLOSED');
  assert.equal(resolveSessionTransition('MARKET_OPEN', 'HOLIDAY'), 'BECAME_CLOSED');
  assert.equal(resolveSessionTransition('MARKET_OPEN', 'OPEN'), 'UNCHANGED');

  // Official holiday overrides weekday open hours
  const holidayTue = new Date('2026-03-10T11:00:00+05:30');
  const info = getMarketSessionInfo(holidayTue, { holidays: { '2026-03-10': 'Test NSE Holiday' } });
  assert.equal(info.sessionState, 'HOLIDAY');
  assert.equal(info.isOpen, false);
  assert.equal(info.isHoliday, true);
  assert.equal(info.holidayName, 'Test NSE Holiday');

  // Retry-After parsing (numeric seconds and HTTP-date)
  assert.equal(parseRetryAfterSeconds('45'), 45);
  assert.equal(parseRetryAfterSeconds('999', Date.now(), 300), 300); // capped
  const futureDate = new Date(1773124200000 + 20000).toUTCString();
  assert.equal(parseRetryAfterSeconds(futureDate, 1773124200000), 20);
  assert.equal(parseRetryAfterSeconds(null), null);

  // Backoff honors Retry-After and bounds exponential delay
  assert.equal(computeBackoffDelayMs(0, { baseDelayMs: 15000, maxDelayMs: 300000 }), 15000);
  assert.equal(computeBackoffDelayMs(2, { baseDelayMs: 15000, maxDelayMs: 300000 }), 60000);
  assert.equal(computeBackoffDelayMs(0, { baseDelayMs: 15000, retryAfterSeconds: 45 }), 45000);
  assert.equal(computeBackoffDelayMs(20, { baseDelayMs: 15000, maxDelayMs: 300000 }), 300000);

  // annotateDevelopingCandles handles empty safely
  assert.deepEqual(annotateDevelopingCandles([], '15M', Date.now(), 'MARKET_OPEN'), []);

  // API usage estimate stays well under Cloudflare Workers Free 100k/day limit across all intervals
  for (const sec of [0, 5, 10, 15, 30, 60, 120]) {
    const est = estimateSessionApiUsage(sec);
    assert.equal(est.withinCloudflareFreeDailyLimit, true);
    assert.equal(est.withinUpstox30MinLimit, true);
    if (sec === 30) {
      assert.equal(est.quotePollCycles, 750);
    }
  }
});

test('Phase 10.2.1: refresh intervals, default 5s persistence, and multi-rate schedule', () => {
  assert.deepEqual([...REFRESH_INTERVAL_OPTIONS], [0, 5, 10, 15, 30, 60, 120]);
  assert.equal(DEFAULT_REFRESH_INTERVAL_SEC, 5);

  // Mock storage persistence
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); }
  };

  // Unset defaults to 5s
  assert.equal(loadSavedRefreshInterval(mockStorage), 5);
  // Invalid values fall back safely to 5s
  assert.equal(normalizeRefreshInterval('invalid'), 5);
  assert.equal(normalizeRefreshInterval(7), 5);
  assert.equal(normalizeRefreshInterval(-5), 5);

  // Persists explicit user choice including Off (0)
  assert.equal(saveRefreshInterval(0, mockStorage), 0);
  assert.equal(store.get(REFRESH_INTERVAL_STORAGE_KEY), '0');
  assert.equal(loadSavedRefreshInterval(mockStorage), 0);

  assert.equal(saveRefreshInterval(15, mockStorage), 15);
  assert.equal(loadSavedRefreshInterval(mockStorage), 15);

  // Multi-rate schedule checks
  assert.deepEqual(resolveRefreshSchedule(0), { priceSec: 0, candleSec: 0, breadthSec: 0, analyticsSec: 0 });
  assert.deepEqual(resolveRefreshSchedule(5), { priceSec: 5, candleSec: 10, breadthSec: 10, analyticsSec: 30 });
  assert.deepEqual(resolveRefreshSchedule(10), { priceSec: 10, candleSec: 10, breadthSec: 10, analyticsSec: 30 });
  assert.deepEqual(resolveRefreshSchedule(15), { priceSec: 15, candleSec: 15, breadthSec: 15, analyticsSec: 30 });
  assert.deepEqual(resolveRefreshSchedule(30), { priceSec: 30, candleSec: 30, breadthSec: 30, analyticsSec: 30 });
  assert.deepEqual(resolveRefreshSchedule(60), { priceSec: 60, candleSec: 60, breadthSec: 60, analyticsSec: 60 });
  assert.deepEqual(resolveRefreshSchedule(120), { priceSec: 120, candleSec: 120, breadthSec: 120, analyticsSec: 120 });
});

test('Phase 10.2.1: 5s price + 10s candle resource budget keeps >=25% headroom on Free plans', () => {
  const est5 = estimateSessionApiUsage(5);
  assert.equal(est5.intervalSeconds, 5);
  assert.equal(est5.candleIntervalSeconds, 10);
  assert.equal(est5.analyticsIntervalSeconds, 30);
  assert.equal(est5.quotePollCycles, 4500);
  assert.equal(est5.candlePollCycles, 2250);
  // Combined /api/market/snapshot uses 1 Worker invocation & 1 Upstox quote call per 5s tick
  assert.equal(est5.workerRequestsQuotesAndIndices, 4500);
  assert.equal(est5.upstoxSubrequestsQuotesAndIndices, 4500);
  assert.equal(est5.upstoxQuotesPer30Min, 360);
  assert.equal(est5.upstoxCandlesPer30Min, 180);
  assert.ok(est5.totalWorkerRequests < 10000); // <10% of 100,000/day free limit
  assert.ok(est5.upstoxCallsPer30Min < 600); // <30% of 2,000/30min limit
  assert.equal(est5.withinCloudflareFreeDailyLimit, true);
  assert.equal(est5.withinUpstox30MinLimit, true);
  assert.equal(est5.hasMinimumHeadroom, true);
  assert.ok(est5.cloudflareHeadroomPercent >= 90);
  assert.ok(est5.upstox30MinHeadroomPercent >= 70);
  assert.ok(est5.worstCaseUpstox30MinHeadroomPercent >= 25);

  const estOff = estimateSessionApiUsage(0);
  assert.equal(estOff.quotePollCycles, 0);
  assert.equal(estOff.candlePollCycles, 0);
  assert.equal(estOff.totalUpstoxCalls, 0);
});

test('Phase 11: intraday rollover accepts full revised OHLCV for newly closed 09:45 bar when prior isDeveloping=true', () => {
  const now1000IST = Date.parse('2026-03-10T10:00:00+05:30');
  const t0945 = Math.floor(Date.parse('2026-03-10T09:45:00+05:30') / 1000);
  const t1000 = Math.floor(Date.parse('2026-03-10T10:00:00+05:30') / 1000);

  // Prior cached 09:45 RELIANCE 15M bar still marked isDeveloping=true at rollover
  const cached0945: OHLCVCandle = {
    timestamp: '10 Mar 2026, 09:45:00',
    timeUnix: t0945,
    open: 1300,
    high: 1310,
    low: 1295,
    close: 1306,
    volume: 10000,
    isDeveloping: true,
    isComplete: false
  };
  // Authoritative correction changes ALL five fields (note open=1302 is inside new [1298, 1308])
  const revised0945: OHLCVCandle = {
    timestamp: '10 Mar 2026, 09:45:00',
    timeUnix: t0945,
    open: 1302,
    high: 1308,
    low: 1298,
    close: 1304,
    volume: 12500
  };
  const bar1000: OHLCVCandle = {
    timestamp: '10 Mar 2026, 10:00:00',
    timeUnix: t1000,
    open: 1304,
    high: 1307,
    low: 1303,
    close: 1305.5,
    volume: 800
  };

  // Case 1: allowCompletedCorrection=true, WITH 10:00 bar present
  const withNext = mergeCandlesPreserveCompleted(
    [cached0945],
    [revised0945, bar1000],
    '15M',
    { nowMs: now1000IST, sessionState: 'MARKET_OPEN', preserveDevelopingOpen: true, allowCompletedCorrection: true }
  );
  assert.equal(withNext.length, 2);
  assert.equal(withNext[0].open, 1302);
  assert.equal(withNext[0].high, 1308);
  assert.equal(withNext[0].low, 1298);
  assert.equal(withNext[0].close, 1304);
  assert.equal(withNext[0].volume, 12500);
  assert.equal(withNext[0].isDeveloping, false);
  assert.equal(withNext[0].isComplete, true);
  assert.equal(withNext[1].timeUnix, t1000);
  assert.equal(withNext[1].open, 1304);
  assert.equal(withNext[1].isDeveloping, true);

  // Case 2: allowCompletedCorrection=true, WITHOUT 10:00 bar yet
  const withoutNext = mergeCandlesPreserveCompleted(
    [cached0945],
    [revised0945],
    '15M',
    { nowMs: now1000IST, sessionState: 'MARKET_OPEN', preserveDevelopingOpen: true, allowCompletedCorrection: true }
  );
  assert.equal(withoutNext.length, 1);
  assert.equal(withoutNext[0].open, 1302);
  assert.equal(withoutNext[0].high, 1308);
  assert.equal(withoutNext[0].low, 1298);
  assert.equal(withoutNext[0].close, 1304);
  assert.equal(withoutNext[0].volume, 12500);
  assert.equal(withoutNext[0].isDeveloping, false);
  assert.equal(withoutNext[0].isComplete, true);

  // Case 3: still-developing bar (10:00 bar at 10:00 IST) preserves original open
  const updated1000 = mergeCandlesPreserveCompleted(
    withNext,
    [{ ...bar1000, open: 1304.5, high: 1309, low: 1302, close: 1308, volume: 1500 }],
    '15M',
    { nowMs: now1000IST, sessionState: 'MARKET_OPEN', preserveDevelopingOpen: true, allowCompletedCorrection: true }
  );
  assert.equal(updated1000[1].open, 1304);
  assert.equal(updated1000[1].high, 1309);
  assert.equal(updated1000[1].low, 1302);
  assert.equal(updated1000[1].close, 1308);
  assert.equal(updated1000[1].volume, 1500);
  assert.equal(updated1000[1].isDeveloping, true);

  // Case 4: allowCompletedCorrection=false preserves existing sticky-developing semantics
  const disabled = mergeCandlesPreserveCompleted(
    [cached0945],
    [revised0945],
    '15M',
    { nowMs: now1000IST, sessionState: 'MARKET_OPEN', preserveDevelopingOpen: true, allowCompletedCorrection: false }
  );
  assert.equal(disabled[0].open, 1300);
  assert.equal(disabled[0].high, 1308);
  assert.equal(disabled[0].low, 1298);
  assert.equal(disabled[0].close, 1304);
  assert.equal(disabled[0].volume, 12500);
  assert.equal(disabled[0].isDeveloping, false);
});
