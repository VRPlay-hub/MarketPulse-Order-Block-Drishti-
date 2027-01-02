import test from 'node:test';
import assert from 'node:assert/strict';
import type { OHLCVCandle, StockQuote } from '../types/market.ts';
import {
  aggregateCandlesToTimeframe,
  calculateMarketScore,
  calculateStrictRelativeVolume,
  deriveStockAnalyticsFromCandles,
  detectLiquidityLevels,
  detectOrderBlocks,
  evaluateFvgLifecycle,
  resolveDailyReferenceCandles,
  resolveRelativeVolumeBaseline
} from './calculations.ts';
import { calculateATR, runAdvancedBacktest } from './backtestEngine.ts';
import {
  buildLightweightChartSeries,
  buildScannerCsvContent,
  calculateMarketBreadthAndSentiment,
  hasValidRelativeVolume,
  isQuoteEligibleForAnalytics,
  isStockEligibleForActionableRanking,
  isStockEligibleForDeepAnalytics,
  mergeStockQuotesPreservingCandles,
  resolveScoreStatus,
  summarizeScannerEligibility
} from './marketFormat.ts';
import { detectChartOrderBlocks } from '../components/chart/chartOrderBlocks.ts';
import { awaitingIntradaySlot } from './marketSync.ts';

function dayCandle(dateISO: string, open: number, high: number, low: number, close: number, volume = 1000): OHLCVCandle {
  return {
    timestamp: dateISO,
    timeUnix: Math.floor(Date.parse(`${dateISO}T00:00:00+05:30`) / 1000),
    open,
    high,
    low,
    close,
    volume
  };
}

function intraCandle(iso: string, open: number, high: number, low: number, close: number, volume = 1000, developing = false): OHLCVCandle {
  return {
    timestamp: iso.replace('T', ' '),
    timeUnix: Math.floor(Date.parse(`${iso}+05:30`) / 1000),
    open,
    high,
    low,
    close,
    volume,
    isDeveloping: developing,
    isComplete: !developing
  };
}

test('SMA20 and SMA50 match independent hand-calculated closing means', () => {
  const baseMs = Date.parse('2026-01-01T00:00:00+05:30');
  const bars: OHLCVCandle[] = Array.from({ length: 55 }, (_, i) => {
    const close = 100 + i;
    const d = new Date(baseMs + i * 86400 * 1000).toISOString().slice(0, 10);
    return dayCandle(d, close, close + 1, close - 1, close, 1000);
  });

  const series = buildLightweightChartSeries(bars, '1D', [20, 50]);
  assert.equal(series.smas[20].length, 36);
  assert.equal(series.smas[20][0].value, 109.5); // mean(100..119)
  assert.equal(series.smas[20].at(-1)?.value, 144.5); // mean(135..154)
  assert.equal(series.smas[50].length, 6);
  assert.equal(series.smas[50][0].value, 124.5); // mean(100..149)
  assert.equal(series.smas[50].at(-1)?.value, 129.5); // mean(105..154)
});

test('ATR(3) matches hand-calculated TR and Wilder smoothing', () => {
  const bars = [
    dayCandle('2026-03-01', 101, 105, 100, 102), // TR = 5 -> avg 5.00
    dayCandle('2026-03-02', 109, 112, 108, 110), // TR = max(4, |112-102|=10, |108-102|=6) = 10 -> avg 7.50
    dayCandle('2026-03-03', 105, 107, 101, 104), // TR = max(6, |107-110|=3, |101-110|=9) = 9 -> SMA3 8.00
    dayCandle('2026-03-04', 104, 108, 102, 106)  // TR = max(6, |108-104|=4, |102-104|=2) = 6 -> (8*2+6)/3 = 7.33
  ];
  assert.deepEqual(calculateATR(bars, 3), [5, 7.5, 8, 7.33]);
});

test('strict relative volume handles valid, zero, and missing baselines', () => {
  assert.equal(calculateStrictRelativeVolume(1500, 1000), 1.5);
  assert.equal(calculateStrictRelativeVolume(0, 1000), 0);
  assert.equal(calculateStrictRelativeVolume(1000, 0), null);
  assert.equal(calculateStrictRelativeVolume(null, 1000), null);
  assert.equal(calculateStrictRelativeVolume(1000, undefined), null);
});

test('Order block wick-through reclaiming inside zone marks MITIGATED (not FRESH) for bull and bear', () => {
  // Bullish OB at index 2: open=102, close=100, high=103, low=100, MT=101.5
  const bullBase = [
    dayCandle('2026-03-01', 100, 101, 99.5, 100.5, 1000),
    dayCandle('2026-03-02', 100.5, 102, 100, 101.5, 1000),
    dayCandle('2026-03-03', 102, 103, 100, 100.2, 1000), // bearish OB [100, 103], MT=101.5
    dayCandle('2026-03-04', 100.2, 111, 100.1, 110.2, 2000), // +10 body displacement, BOS > 103
    dayCandle('2026-03-05', 110, 112, 108, 111, 1000) // FVG [103, 108] size 5
  ];

  // Wick pierces below low=100 to 98, reclaims and closes at 101.5 (>= low, not invalidated)
  const bullWickThrough = [
    ...bullBase,
    dayCandle('2026-03-06', 104, 104.5, 98, 101.5, 1200)
  ];
  const [bullZone] = detectOrderBlocks(bullWickThrough, { symbol: 'TEST', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(bullZone.direction, 'BULLISH_DEMAND');
  assert.deepEqual(bullZone.fairValueGap, {
    low: 103,
    high: 108,
    size: 5,
    status: 'FILLED',
    fillPercent: 100,
    isFilled: true,
    lastTouchTime: '2026-03-06',
    filledTime: '2026-03-06',
    gapThroughFilled: false
  });
  assert.equal(bullZone.retestCount, 1);
  assert.equal(bullZone.status, 'MITIGATED');

  // Bearish OB mirror: high=102, low=99, MT=100.5; later wick spikes above 102 to 104 and closes inside at 100.5
  const bearWickThrough = bullWickThrough.map(c => ({
    ...c,
    open: 202 - c.open,
    close: 202 - c.close,
    high: 202 - c.low,
    low: 202 - c.high
  }));
  const [bearZone] = detectOrderBlocks(bearWickThrough, { symbol: 'TEST', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(bearZone.direction, 'BEARISH_SUPPLY');
  assert.deepEqual(bearZone.fairValueGap, {
    low: 94,
    high: 99,
    size: 5,
    status: 'FILLED',
    fillPercent: 100,
    isFilled: true,
    lastTouchTime: '2026-03-06',
    filledTime: '2026-03-06',
    gapThroughFilled: false
  });
  assert.equal(bearZone.retestCount, 1);
  assert.equal(bearZone.status, 'MITIGATED');

  // Close strictly below Bull OB low -> INVALIDATED (omitted)
  const bullInvalidated = [...bullBase, dayCandle('2026-03-06', 102, 102.5, 98, 99, 1200)];
  assert.equal(detectOrderBlocks(bullInvalidated, { symbol: 'TEST', timeframe: '1D', displacementMultiplier: 1.4 }).length, 0);
});

test('Order block chart wrapper preserves PROV on missing next slot and keeps confirmed older bar intact', () => {
  const series = [
    intraCandle('2026-03-10T09:15:00', 100, 101, 99.5, 100.5),
    intraCandle('2026-03-10T09:30:00', 100.5, 101.5, 100, 101),
    intraCandle('2026-03-10T09:45:00', 101, 101.5, 99.5, 100),
    intraCandle('2026-03-10T10:00:00', 100, 109, 99.8, 108.5),
    intraCandle('2026-03-10T10:15:00', 108.5, 109.5, 107.5, 109)
  ];
  const checkedMs = Date.parse('2026-03-10T10:30:10+05:30');
  const awaiting = awaitingIntradaySlot('15M', series.at(-1)!.timeUnix, checkedMs, 'MARKET_OPEN');
  assert.equal(awaiting, '10:30');
  const [zone] = detectChartOrderBlocks(series, { symbol: 'REL', timeframe: '15M', displacementMultiplier: 1.4 }, awaiting);
  // Zone relies on 09:45/10:00, not last bar 10:15 -> remains CONFIRMED
  assert.equal(zone.confirmationStatus, 'CONFIRMED');
});

test('Liquidity distinguishes sweep vs touch and handles weekend/holiday PDH/PDL IST dates', () => {
  // Swing high at index 2 (110): exact touch at 110 is NOT swept; break/close above is NOT swept; wick above + close below IS swept
  const swingTouch = [
    dayCandle('2026-03-01', 100, 104, 99, 103),
    dayCandle('2026-03-02', 103, 107, 102, 106),
    dayCandle('2026-03-03', 106, 110, 105, 108), // SH=110
    dayCandle('2026-03-04', 108, 109, 104, 105),
    dayCandle('2026-03-05', 105, 110, 104, 107)  // exact touch at 110
  ];
  const shTouch = detectLiquidityLevels(swingTouch, 'T', 0.15, { includePrevBarAsPD: false }).find(l => l.levelType === 'SWING_HIGH');
  assert.equal(shTouch?.isSwept, false);

  const swingBreak = [...swingTouch.slice(0, 4), dayCandle('2026-03-05', 105, 112, 104, 111)];
  const shBreak = detectLiquidityLevels(swingBreak, 'T', 0.15, { includePrevBarAsPD: false }).find(l => l.levelType === 'SWING_HIGH');
  assert.equal(shBreak?.isSwept, false);

  const swingSweep = [...swingTouch.slice(0, 4), dayCandle('2026-03-05', 105, 112, 104, 109)];
  const shSweep = detectLiquidityLevels(swingSweep, 'T', 0.15, { includePrevBarAsPD: false }).find(l => l.levelType === 'SWING_HIGH');
  assert.equal(shSweep?.isSwept, true);

  // Weekend + holiday gap: Fri 2026-03-06 -> Mon 2026-03-09 (open, no Monday bar yet)
  const dailyFri = [
    dayCandle('2026-03-04', 100, 103, 99, 102),
    dayCandle('2026-03-05', 102, 105, 101, 104),
    dayCandle('2026-03-06', 104, 108, 103, 107)
  ];
  const refOpenNoBar = resolveDailyReferenceCandles(dailyFri, {
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-03-09'
  });
  assert.equal(refOpenNoBar.prevDayDateISO, '2026-03-06');
  assert.equal(refOpenNoBar.canEvaluateSweep, false);

  // Holiday gap: Wed 2026-03-11 -> Fri 2026-03-13 (Thu 2026-03-12 closed)
  const dailyHoliday = [
    dayCandle('2026-03-10', 100, 102, 99, 101),
    dayCandle('2026-03-11', 101, 109, 100, 108),
    dayCandle('2026-03-13', 108, 110, 106, 107) // sweeps Wed high 109
  ];
  const pd = detectLiquidityLevels(dailyHoliday, 'T', 0.15, {
    includePrevBarAsPD: true,
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-03-13'
  });
  const pdh = pd.find(l => l.levelType === 'PREV_DAY_HIGH');
  assert.equal(pdh?.price, 109);
  assert.equal(pdh?.timestamp, '2026-03-11');
  assert.equal(pdh?.isSwept, true);
});

test('Score components, clamping, completeness, eligibility, and timeframe separation match hand calculations', () => {
  const full = calculateMarketScore({
    changePercent: 2.5,
    relativeVolume: 1.5,
    trend: 'STRONG_UP',
    hasRecentBullishOB: true,
    hasRecentBearishOB: false,
    hasBullishSweep: true,
    hasBearishSweep: false,
    hasBOS: true,
    hasHistoricalCandles: true
  });
  // 50*0.25 + 80*0.20 + 100*0.20 + 90*0.15 + 85*0.10 + 75*0.10 = 78
  assert.equal(full.totalScore, 78);
  assert.equal(full.direction, 'BULLISH');
  assert.equal(full.dataCompleteness, 100);

  // Partial score currently divides by totalWeight (1.0), not availableWeight (0.25)
  const partial = calculateMarketScore({
    changePercent: 12, // clamped to +5 -> momentum=100
    relativeVolume: null,
    trend: null,
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: false
  });
  assert.equal(partial.momentumComponent, 100);
  assert.equal(partial.totalScore, 25);
  assert.equal(partial.dataCompleteness, 25);

  // Eligibility rejects stale and unavailable stocks
  const baseStock = {
    symbol: 'RELIANCE',
    lastPrice: 1200,
    dataAvailable: true,
    analyticsAvailable: true,
    feedStatus: 'LIVE',
    isDemoData: false
  } as StockQuote;
  assert.equal(isQuoteEligibleForAnalytics(baseStock), true);
  assert.equal(isStockEligibleForDeepAnalytics(baseStock), true);
  assert.equal(isStockEligibleForDeepAnalytics({ ...baseStock, feedStatus: 'STALE' }), false);
  assert.equal(isStockEligibleForDeepAnalytics({ ...baseStock, dataAvailable: false }), false);
  assert.equal(isStockEligibleForDeepAnalytics({ ...baseStock, analyticsAvailable: false }), false);

  // Timeframe separation: daily scanner produces 1D OBs; daily->intraday aggregation returns []
  const dailyBars = Array.from({ length: 6 }, (_, i) => dayCandle(`2026-03-0${i + 1}`, 100 + i, 102 + i, 99 + i, 101 + i));
  const derived = deriveStockAnalyticsFromCandles({ symbol: 'REL', currentVolume: 1000, changePercent: 1, candles: dailyBars });
  assert.ok(derived.activeOrderBlocks.every(ob => ob.timeframe === '1D'));
  assert.deepEqual(aggregateCandlesToTimeframe(dailyBars, '15M'), []);
  assert.deepEqual(aggregateCandlesToTimeframe(dailyBars, '1H'), []);
  assert.deepEqual(aggregateCandlesToTimeframe(dailyBars, '4H'), []);
});

test('Order block causality: formation, ratio, and backtest entries are invariant to future appends', () => {
  // Qualifying Bull OB: bodies [1, 1, 1, 5] -> prefix avg = 2.0, displacement ratio = 2.5x >= 1.6x
  const baseQualifying = [
    dayCandle('2026-03-01', 100, 101.5, 99.5, 101),
    dayCandle('2026-03-02', 101, 102.5, 100.5, 102),
    dayCandle('2026-03-03', 102, 102.5, 100.5, 101), // OB [100.5, 102.5]
    dayCandle('2026-03-04', 101, 106.5, 100.8, 106), // +5 body, BOS > 102.5
    dayCandle('2026-03-05', 106, 108, 105.5, 107)
  ];
  const [zoneBefore] = detectOrderBlocks(baseQualifying, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.6 });
  assert.ok(zoneBefore);
  assert.ok(zoneBefore.explanation.includes('2.5× average body'));

  // Append huge unrelated future bars staying well above OB (no retest/invalidation)
  const withHugeFuture = [
    ...baseQualifying,
    dayCandle('2026-03-06', 110, 141, 109, 140),
    dayCandle('2026-03-07', 140, 171, 139, 170),
    dayCandle('2026-03-08', 170, 201, 169, 200)
  ];
  const [zoneAfterHuge] = detectOrderBlocks(withHugeFuture, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.6 });
  assert.ok(zoneAfterHuge);
  assert.equal(zoneAfterHuge.high, zoneBefore.high);
  assert.equal(zoneAfterHuge.low, zoneBefore.low);
  assert.equal(zoneAfterHuge.qualityScore, zoneBefore.qualityScore);
  assert.equal(zoneAfterHuge.explanation, zoneBefore.explanation);

  // Borderline non-qualifying OB: bodies [2, 2, 2, 3.8] -> prefix avg = 2.45, ratio = 1.55 < 1.6
  const baseNonQualifying = [
    dayCandle('2026-03-01', 100, 102.5, 99.5, 102),
    dayCandle('2026-03-02', 102, 104.5, 101.5, 104),
    dayCandle('2026-03-03', 104, 104.5, 101.5, 102),
    dayCandle('2026-03-04', 102, 106.2, 101.8, 105.8),
    dayCandle('2026-03-05', 105.8, 107.8, 105.2, 107.8)
  ];
  assert.equal(detectOrderBlocks(baseNonQualifying, { symbol: 'REL', displacementMultiplier: 1.6 }).length, 0);

  // Append tiny future bars — must NOT retroactively create the zone
  const withTinyFuture = [
    ...baseNonQualifying,
    dayCandle('2026-03-06', 107.8, 108.0, 107.6, 107.9),
    dayCandle('2026-03-07', 107.9, 108.1, 107.7, 108.0),
    dayCandle('2026-03-08', 108.0, 108.2, 107.8, 108.1),
    dayCandle('2026-03-09', 108.1, 108.3, 107.9, 108.2),
    dayCandle('2026-03-10', 108.2, 108.4, 108.0, 108.3)
  ];
  assert.equal(detectOrderBlocks(withTinyFuture, { symbol: 'REL', displacementMultiplier: 1.6 }).length, 0);

  // Explicit lookback uses trailing window ending at confirmation bar i+1
  const [zoneLookback] = detectOrderBlocks(baseNonQualifying, {
    symbol: 'REL',
    displacementMultiplier: 1.6,
    lookback: 4
  });
  assert.equal(zoneLookback, undefined);

  // Backtest prefix invariance: earlier completed trade is unaffected by appending future bars
  const baseMs = Date.parse('2026-02-01T00:00:00+05:30');
  const btSeries: OHLCVCandle[] = Array.from({ length: 16 }, (_, idx) => {
    const d = new Date(baseMs + idx * 86400 * 1000).toISOString().slice(0, 10);
    if (idx === 8) return dayCandle(d, 103, 103.5, 100.5, 101, 1000);
    if (idx === 9) return dayCandle(d, 101, 109.5, 100.8, 109, 2500);
    if (idx === 10) return dayCandle(d, 109, 110, 108, 109.5, 1200);
    if (idx === 11) return dayCandle(d, 106, 107, 102, 106.5, 1500); // retest entry
    if (idx >= 12) return dayCandle(d, 106.5 + (idx - 12) * 3, 110 + (idx - 12) * 3, 106 + (idx - 12) * 3, 109.5 + (idx - 12) * 3, 1200);
    return dayCandle(d, 100 + idx * 0.2, 101 + idx * 0.2, 99.5 + idx * 0.2, 100.5 + idx * 0.2, 1000);
  });
  const btExtended = [
    ...btSeries,
    ...Array.from({ length: 6 }, (_, k) => {
      const d = new Date(baseMs + (16 + k) * 86400 * 1000).toISOString().slice(0, 10);
      return dayCandle(d, 130 + k * 40, 175 + k * 40, 129 + k * 40, 170 + k * 40, 5000);
    })
  ];
  const btParams = {
    symbol: 'REL',
    initialCapital: 200000,
    riskPerTradePercent: 1.5,
    targetMultiplier: 2.0,
    brokeragePerTrade: 40,
    slippagePercent: 0.05
  };
  const btShort = runAdvancedBacktest(btSeries, btParams);
  const btLong = runAdvancedBacktest(btExtended, btParams);
  assert.ok(btShort.trades.length >= 1);
  assert.deepEqual(btLong.trades[0], btShort.trades[0]);
});

test('Relative volume excludes measured session, developing/duplicate/invalid bars across IST states', () => {
  // 20 completed prior sessions (2026-02-12 .. 2026-03-12 skipping weekends conceptually via consecutive ISO dates)
  const make20Prior = (vol = 1000): OHLCVCandle[] => {
    const start = Date.UTC(2026, 1, 20);
    return Array.from({ length: 20 }, (_, i) => {
      const d = new Date(start + i * 86400 * 1000).toISOString().slice(0, 10);
      return dayCandle(d, 100, 102, 99, 101, vol);
    });
  };
  const prior20 = make20Prior(1000); // last date: 2026-03-11
  const mar12 = dayCandle('2026-03-12', 101, 105, 100, 104, 3000);

  // Market close on 2026-03-12: quoteTimestampMs is 2026-03-12 15:30 IST -> must exclude mar12 (3000/1000 = 3.0, not 2.73)
  const closeDerived = deriveStockAnalyticsFromCandles({
    symbol: 'REL',
    currentVolume: 3000,
    changePercent: 2,
    candles: [...prior20, mar12],
    nowMs: Date.parse('2026-03-12T16:00:00+05:30'),
    sessionState: 'MARKET_CLOSED',
    istDateISO: '2026-03-12',
    quoteTimestampMs: Date.parse('2026-03-12T15:30:00+05:30')
  });
  assert.equal(closeDerived.avgVolume20D, 1000);
  assert.equal(closeDerived.relativeVolume, 3.0);

  // Live open on 2026-03-13 with developing bar present -> excludes 2026-03-13 developing bar
  const mar13Dev = { ...dayCandle('2026-03-13', 104, 106, 103, 105, 250), isDeveloping: true, isComplete: false };
  const liveDerived = deriveStockAnalyticsFromCandles({
    symbol: 'REL',
    currentVolume: 250,
    changePercent: 1,
    candles: [...prior20.slice(1), mar12, mar13Dev],
    nowMs: Date.parse('2026-03-13T10:00:00+05:30'),
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-03-13',
    quoteTimestampMs: Date.parse('2026-03-13T09:59:50+05:30')
  });
  // Prior 20 sessions = 19 * 1000 + 1 * 3000 = 22000 / 20 = 1100
  assert.equal(liveDerived.avgVolume20D, 1100);
  assert.equal(liveDerived.relativeVolume, Number((250 / 1100).toFixed(2)));

  // Weekend (Sat 2026-03-14) with Fri 2026-03-13 quote timestamp -> excludes Fri bar
  const weekendBase = resolveRelativeVolumeBaseline([...prior20, { ...dayCandle('2026-03-13', 101, 104, 100, 103, 5000) }], {
    nowMs: Date.parse('2026-03-14T12:00:00+05:30'),
    sessionState: 'WEEKEND',
    istDateISO: '2026-03-14',
    quoteTimestampMs: Date.parse('2026-03-13T15:30:00+05:30')
  });
  assert.equal(weekendBase.avgVolume20D, 1000);
  assert.equal(weekendBase.excludedMeasuredSession, true);

  // Holiday (Thu 2026-03-12) with Wed 2026-03-11 quote timestamp -> excludes Wed bar (last of prior20)
  const holidayBase = resolveRelativeVolumeBaseline(prior20, {
    nowMs: Date.parse('2026-03-12T12:00:00+05:30'),
    sessionState: 'HOLIDAY',
    istDateISO: '2026-03-12',
    quoteTimestampMs: Date.parse('2026-03-11T15:30:00+05:30')
  });
  assert.equal(holidayBase.sessionCount, 19);
  assert.equal(holidayBase.avgVolume20D, 1000);

  // Pre-open with current-day quote timestamp & 0 volume -> keeps completed prior sessions, RVol = 0
  const preOpen = deriveStockAnalyticsFromCandles({
    symbol: 'REL',
    currentVolume: 0,
    changePercent: 0,
    candles: [...prior20, mar12],
    nowMs: Date.parse('2026-03-13T09:05:00+05:30'),
    sessionState: 'PRE_OPEN',
    istDateISO: '2026-03-13',
    quoteTimestampMs: Date.parse('2026-03-13T09:05:00+05:30')
  });
  assert.equal(preOpen.avgVolume20D, 1100);
  assert.equal(preOpen.relativeVolume, 0);

  // Prior-day stale quote during open market -> excludes measured prior date (2026-03-12)
  const staleBase = resolveRelativeVolumeBaseline([...prior20, mar12], {
    nowMs: Date.parse('2026-03-13T10:30:00+05:30'),
    sessionState: 'MARKET_OPEN',
    istDateISO: '2026-03-13',
    quoteTimestampMs: Date.parse('2026-03-12T15:30:00+05:30')
  });
  assert.equal(staleBase.measuredDateISO, '2026-03-12');
  assert.equal(staleBase.avgVolume20D, 1000);

  // Fewer than 20 sessions: averages over available valid sessions (never divides by 20)
  const shortBase = resolveRelativeVolumeBaseline([...prior20.slice(-5), mar12], {
    quoteTimestampMs: Date.parse('2026-03-12T15:30:00+05:30')
  });
  assert.equal(shortBase.sessionCount, 5);
  assert.equal(shortBase.avgVolume20D, 1000);

  // Duplicate IST dates & invalid/negative/NaN/zero volumes excluded
  const messyCandles: OHLCVCandle[] = [
    dayCandle('2026-03-08', 100, 101, 99, 100, 1000),
    dayCandle('2026-03-08', 100, 101, 99, 100, 2000), // duplicate date: latest (2000) wins
    dayCandle('2026-03-09', 100, 101, 99, 100, NaN),
    dayCandle('2026-03-10', 100, 101, 99, 100, -500),
    dayCandle('2026-03-11', 100, 101, 99, 100, 0),
    mar12
  ];
  const messyBase = resolveRelativeVolumeBaseline(messyCandles, {
    quoteTimestampMs: Date.parse('2026-03-12T15:30:00+05:30')
  });
  assert.equal(messyBase.sessionCount, 1);
  assert.equal(messyBase.avgVolume20D, 2000);
  assert.equal(messyBase.excludedInvalidCount, 3);

  // All-zero baseline yields 0 avg / 0 RVol (unavailable in score)
  const zeroDerived = deriveStockAnalyticsFromCandles({
    symbol: 'REL',
    currentVolume: 1000,
    changePercent: 1,
    candles: [...make20Prior(0), mar12],
    quoteTimestampMs: Date.parse('2026-03-12T15:30:00+05:30')
  });
  assert.equal(zeroDerived.avgVolume20D, 0);
  assert.equal(zeroDerived.relativeVolume, 0);
  assert.equal(zeroDerived.score.relativeVolumeComponent, 0);

  // IST midnight boundary: 2026-03-12T18:45:00Z is 2026-03-13T00:15:00+05:30
  const midnightBase = resolveRelativeVolumeBaseline([...prior20, mar12, mar13Dev], {
    quoteTimestampMs: Date.parse('2026-03-12T18:45:00Z')
  });
  assert.equal(midnightBase.measuredDateISO, '2026-03-13');
  assert.equal(midnightBase.avgVolume20D, 1100);
});

test('Scanner eligibility summary excludes stale/unavailable cached symbols and merge forwards quoteTimestampMs', () => {
  const sampleCandles = Array.from({ length: 6 }, (_, i) => dayCandle(`2026-03-0${i + 1}`, 100, 102, 99, 101, 1000));
  const base = {
    lastPrice: 1200,
    dataAvailable: true,
    analyticsAvailable: true,
    candlesAvailable: true,
    candles1D: sampleCandles,
    feedStatus: 'LIVE',
    isDemoData: false
  } as StockQuote;

  const summary = summarizeScannerEligibility([
    { ...base, symbol: 'ELIGIBLE' },
    { ...base, symbol: 'STALE_WITH_CACHE', feedStatus: 'STALE' },
    { ...base, symbol: 'UNAVAIL_WITH_CACHE', dataAvailable: false, feedStatus: 'UNAVAILABLE' },
    { ...base, symbol: 'SHORT_HIST', analyticsAvailable: false, candles1D: sampleCandles.slice(0, 2) }
  ]);
  assert.deepEqual(summary, {
    total: 4,
    eligible: 1,
    candlesLoaded: 4,
    excludedStale: 1,
    excludedUnavailable: 1,
    excludedInsufficientCandles: 1
  });

  // mergeStockQuotesPreservingCandles forwards parsed quoteTimestampMs from marketTimestamp
  const captured: Array<number | null | undefined> = [];
  mergeStockQuotesPreservingCandles(
    [{ ...base, symbol: 'RELIANCE' }],
    [{
      ...base,
      symbol: 'RELIANCE',
      candlesAvailable: false,
      candles1D: [],
      marketTimestamp: '2026-03-06T10:00:00.000Z'
    }],
    params => {
      captured.push(params.quoteTimestampMs);
      return deriveStockAnalyticsFromCandles(params);
    }
  );
  assert.deepEqual(captured, [Date.parse('2026-03-06T10:00:00.000Z')]);
});

test('FVG lifecycle: bull/bear touch, partial, full, gap-through, formation exclusion, developing bar, quality invariance, and chart awaitingSlot', () => {
  // Base 5-bar Bull OB: candle[2] high=103, candle[4] low=108 -> FVG [103, 108] size 5
  const bullFormation = [
    dayCandle('2026-03-01', 100, 101, 99.5, 100.5, 1000),
    dayCandle('2026-03-02', 100.5, 102, 100, 101.5, 1000),
    dayCandle('2026-03-03', 102, 103, 100, 100.2, 1000), // i=2: high=103
    dayCandle('2026-03-04', 100.2, 111, 100.1, 110.2, 2000), // i=3: displacement
    dayCandle('2026-03-05', 110, 112, 108, 111, 1000) // i=4: low=108 (formation bar — MUST NOT fill itself)
  ];

  // Formation exclusion: no j>=i+3 bars -> OPEN 0%, isFilled false
  const [obOpen] = detectOrderBlocks(bullFormation, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(obOpen.fairValueGap?.status, 'OPEN');
  assert.equal(obOpen.fairValueGap?.fillPercent, 0);
  assert.equal(obOpen.fairValueGap?.isFilled, false);
  const formationQuality = obOpen.qualityScore;

  // Bullish exact touch of upper edge (low=108) -> zero fill (OPEN)
  const bullTouch = [...bullFormation, dayCandle('2026-03-06', 111, 112, 108, 110, 1000)];
  const [obTouch] = detectOrderBlocks(bullTouch, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(obTouch.fairValueGap?.status, 'OPEN');
  assert.equal(obTouch.fairValueGap?.fillPercent, 0);
  assert.equal(obTouch.fairValueGap?.isFilled, false);

  // Bullish partial (low=105.5 -> (108-105.5)/5 = 50%), then later shallow bar stays monotonic at 50%
  const bullPartial = [
    ...bullFormation,
    dayCandle('2026-03-06', 110, 111, 105.5, 109, 1000),
    dayCandle('2026-03-07', 109, 112, 107.5, 111, 1000) // shallower bar must NOT lower fillPercent
  ];
  const [obPartial] = detectOrderBlocks(bullPartial, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(obPartial.fairValueGap?.status, 'PARTIAL');
  assert.equal(obPartial.fairValueGap?.fillPercent, 50);
  assert.equal(obPartial.fairValueGap?.isFilled, false);
  assert.equal(obPartial.fairValueGap?.lastTouchTime, '2026-03-06');
  assert.equal(obPartial.qualityScore, formationQuality); // formation quality bonus preserved

  // Bullish crossing far edge (low=102.5 <= 103, closes outside at 109) -> FILLED 100%, quality bonus preserved
  const bullFullCloseOutside = [...bullFormation, dayCandle('2026-03-06', 109, 110, 102.5, 109, 1000)];
  const [obFull] = detectOrderBlocks(bullFullCloseOutside, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(obFull.fairValueGap?.status, 'FILLED');
  assert.equal(obFull.fairValueGap?.fillPercent, 100);
  assert.equal(obFull.fairValueGap?.isFilled, true);
  assert.equal(obFull.fairValueGap?.gapThroughFilled, false);
  assert.equal(obFull.fairValueGap?.filledTime, '2026-03-06');
  assert.equal(obFull.qualityScore, formationQuality);

  // Bullish gap-through (open=102 < low=103) -> FILLED 100% with gapThroughFilled=true
  const bullGapThrough = evaluateFvgLifecycle(
    { high: 108, low: 103, size: 5 },
    'BULLISH',
    [dayCandle('2026-03-06', 102, 102.5, 100, 101, 1000)]
  );
  assert.equal(bullGapThrough.status, 'FILLED');
  assert.equal(bullGapThrough.fillPercent, 100);
  assert.equal(bullGapThrough.isFilled, true);
  assert.equal(bullGapThrough.gapThroughFilled, true);

  // Bearish mirror: FVG [94, 99], touch at 94 = OPEN 0%, high=96 = PARTIAL 40%, open=100 > 99 = gap-through FILLED
  assert.equal(
    evaluateFvgLifecycle({ high: 99, low: 94, size: 5 }, 'BEARISH', [dayCandle('2026-03-06', 92, 94, 91, 92)]).status,
    'OPEN'
  );
  const bearPartial = evaluateFvgLifecycle(
    { high: 99, low: 94, size: 5 },
    'BEARISH',
    [
      dayCandle('2026-03-06', 92, 96, 91, 93), // (96-94)/5 = 40%
      dayCandle('2026-03-07', 93, 95, 92, 93)  // shallower -> stays 40%
    ]
  );
  assert.equal(bearPartial.status, 'PARTIAL');
  assert.equal(bearPartial.fillPercent, 40);
  assert.equal(bearPartial.isFilled, false);
  const bearFullOutside = evaluateFvgLifecycle(
    { high: 99, low: 94, size: 5 },
    'BEARISH',
    [dayCandle('2026-03-06', 93, 100, 92, 93)] // wick crosses 99, closes at 93
  );
  assert.equal(bearFullOutside.status, 'FILLED');
  assert.equal(bearFullOutside.gapThroughFilled, false);
  const bearGapThrough = evaluateFvgLifecycle(
    { high: 99, low: 94, size: 5 },
    'BEARISH',
    [dayCandle('2026-03-06', 100, 101, 99.5, 100.5)]
  );
  assert.equal(bearGapThrough.status, 'FILLED');
  assert.equal(bearGapThrough.gapThroughFilled, true);

  // Developing bar must NOT become confirmed lifecycle evidence (only provisionalStatus/provisionalFillPercent)
  const devBar = { ...dayCandle('2026-03-06', 110, 111, 105, 109), isDeveloping: true, isComplete: false };
  const [obDev] = detectOrderBlocks([...bullFormation, devBar], { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.equal(obDev.fairValueGap?.status, 'OPEN');
  assert.equal(obDev.fairValueGap?.fillPercent, 0);
  assert.equal(obDev.fairValueGap?.isFilled, false);
  assert.equal(obDev.fairValueGap?.provisionalStatus, 'PARTIAL');
  assert.equal(obDev.fairValueGap?.provisionalFillPercent, 60);

  // Chart wrapper: while awaitingSlot reports missing next slot, last bar penetrating FVG remains provisional
  const intraBars = [
    intraCandle('2026-03-10T09:15:00', 100, 101, 99.5, 100.5),
    intraCandle('2026-03-10T09:30:00', 100.5, 102, 100, 101.5),
    intraCandle('2026-03-10T09:45:00', 102, 103, 100, 100.2),
    intraCandle('2026-03-10T10:00:00', 100.2, 111, 100.1, 110.2),
    intraCandle('2026-03-10T10:15:00', 110, 112, 108, 111),
    intraCandle('2026-03-10T10:30:00', 110, 111, 105.5, 109) // 50% penetration on last unconfirmed bar
  ];
  const checkedMs = Date.parse('2026-03-10T10:45:10+05:30');
  const awaiting = awaitingIntradaySlot('15M', intraBars.at(-1)!.timeUnix, checkedMs, 'MARKET_OPEN');
  assert.equal(awaiting, '10:45');
  const [chartOb] = detectChartOrderBlocks(intraBars, { symbol: 'REL', timeframe: '15M', displacementMultiplier: 1.4 }, awaiting);
  assert.equal(chartOb.fairValueGap?.status, 'OPEN');
  assert.equal(chartOb.fairValueGap?.provisionalStatus, 'PARTIAL');
  assert.equal(chartOb.fairValueGap?.provisionalFillPercent, 50);

  // Append invariance: once filled at 2026-03-06, appending later unrelated bars never reverts fill or filledTime
  const extended = [...bullFullCloseOutside, dayCandle('2026-03-07', 115, 120, 114, 119)];
  const [obExt] = detectOrderBlocks(extended, { symbol: 'REL', timeframe: '1D', displacementMultiplier: 1.4 });
  assert.deepEqual(obExt.fairValueGap, obFull.fairValueGap);
  assert.equal(obExt.qualityScore, obFull.qualityScore);
});

test('Incomplete scoring: conservative shrinkage, genuine zero, missing/invalid/disabled weights, and ranking exclusions', () => {
  // 1. Full complete neutral: 0% change, 0x genuine rvol, SIDEWAYS, no OB/BOS/sweep -> COMPLETE neutral supported
  const fullNeutral = calculateMarketScore({
    changePercent: 0,
    relativeVolume: 0, // genuine zero volume with valid baseline
    trend: 'SIDEWAYS',
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: true
  });
  assert.equal(fullNeutral.dataCompleteness, 100);
  assert.equal(fullNeutral.scoreStatus, 'COMPLETE');
  assert.equal(fullNeutral.isNeutralSupported, true);
  assert.equal(fullNeutral.totalScore, 0);
  assert.equal(fullNeutral.direction, 'NEUTRAL');

  // 2. Partial (missing rvol + trend): momentum=+100 (w=0.25), candles neutral (w=0.35), total=1.0 -> 25/1.0 = 25
  const partialShrink = calculateMarketScore({
    changePercent: 5,
    relativeVolume: null,
    trend: null,
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: true
  });
  assert.equal(partialShrink.availableWeight, 0.6);
  assert.equal(partialShrink.totalConfiguredWeight, 1);
  assert.equal(partialShrink.dataCompleteness, 60);
  assert.equal(partialShrink.scoreStatus, 'PARTIAL');
  assert.equal(partialShrink.isNeutralSupported, false);
  assert.equal(partialShrink.totalScore, 25); // NOT rescaled to 42

  // 3. Invalid momentum (NaN) with missing candles/trend/rvol -> UNAVAILABLE (0%), NOT NEUTRAL supported
  const allInvalid = calculateMarketScore({
    changePercent: NaN,
    relativeVolume: -1,
    trend: null,
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: false
  });
  assert.equal(allInvalid.dataCompleteness, 0);
  assert.equal(allInvalid.scoreStatus, 'UNAVAILABLE');
  assert.equal(allInvalid.isNeutralSupported, false);
  assert.equal(allInvalid.totalScore, 0);

  // 4. Disabled weights (0 / negative / NaN) do NOT count toward completeness or denominator
  // Only momentum (0.5) and trend (0.5) enabled -> both available = COMPLETE 100%, score = (100*0.5 + 100*0.5)/1.0 = 100
  const disabledWeights = calculateMarketScore(
    {
      changePercent: 5,
      relativeVolume: null,
      trend: 'STRONG_UP',
      hasRecentBullishOB: false,
      hasRecentBearishOB: false,
      hasBullishSweep: false,
      hasBearishSweep: false,
      hasBOS: false,
      hasHistoricalCandles: false
    },
    {
      momentumWeight: 0.5,
      relativeVolumeWeight: 0,
      trendWeight: 0.5,
      bosWeight: -0.1,
      orderBlockProximityWeight: NaN,
      liquiditySweepWeight: 0
    }
  );
  assert.equal(disabledWeights.totalConfiguredWeight, 1);
  assert.equal(disabledWeights.availableWeight, 1);
  assert.equal(disabledWeights.dataCompleteness, 100);
  assert.equal(disabledWeights.scoreStatus, 'COMPLETE');
  assert.equal(disabledWeights.totalScore, 100);

  // All weights disabled -> UNAVAILABLE
  const noWeights = calculateMarketScore(
    {
      changePercent: 2,
      relativeVolume: 1.5,
      trend: 'STRONG_UP',
      hasRecentBullishOB: true,
      hasRecentBearishOB: false,
      hasBullishSweep: true,
      hasBearishSweep: false,
      hasBOS: true
    },
    {
      momentumWeight: 0,
      relativeVolumeWeight: 0,
      trendWeight: 0,
      bosWeight: 0,
      orderBlockProximityWeight: 0,
      liquiditySweepWeight: 0
    }
  );
  assert.equal(noWeights.scoreStatus, 'UNAVAILABLE');
  assert.equal(noWeights.dataCompleteness, 0);
  assert.equal(noWeights.totalScore, 0);

  // 5. Ranking & breadth exclusions: partial scores excluded from actionable bias/neutral counts
  const baseStock = {
    lastPrice: 1200,
    change: 10,
    changePercent: 1,
    dataAvailable: true,
    analyticsAvailable: true,
    candlesAvailable: true,
    candles1D: [],
    feedStatus: 'LIVE',
    isDemoData: false
  } as unknown as StockQuote;
  const completeBull: StockQuote = {
    ...baseStock,
    symbol: 'BULL_FULL',
    bias: 'BULLISH',
    score: { ...disabledWeights, direction: 'BULLISH' }
  };
  const completeNeutral: StockQuote = {
    ...baseStock,
    symbol: 'NEUT_FULL',
    bias: 'NEUTRAL',
    score: fullNeutral
  };
  const partialBull: StockQuote = {
    ...baseStock,
    symbol: 'BULL_PARTIAL',
    bias: 'BULLISH',
    score: partialShrink
  };

  assert.equal(resolveScoreStatus(partialShrink), 'PARTIAL');
  assert.equal(isStockEligibleForActionableRanking(completeBull), true);
  assert.equal(isStockEligibleForActionableRanking(completeNeutral), true);
  assert.equal(isStockEligibleForActionableRanking(partialBull), false);

  const breadth = calculateMarketBreadthAndSentiment([completeBull, completeNeutral, partialBull]);
  assert.equal(breadth.withAnalytics, 3);
  assert.equal(breadth.partialAnalytics, 1);
  assert.equal(breadth.bullishBias, 1); // partialBull excluded!
  assert.equal(breadth.neutralBias, 1); // partialBull NOT counted as supported neutral!
  assert.equal(breadth.bearishBias, 0);
});

test('Directional RVol/BOS require finite changePercent even when momentum weight is disabled', () => {
  const onlyRvolBos = {
    momentumWeight: 0,
    relativeVolumeWeight: 0.6,
    trendWeight: 0,
    bosWeight: 0.4,
    orderBlockProximityWeight: 0,
    liquiditySweepWeight: 0
  };
  const baseInputs = {
    trend: null,
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasHistoricalCandles: true
  };

  // Missing (null) and NaN changePercent with rvol=1.5 and hasBOS=true -> UNAVAILABLE, zero contributions, no supporting signals
  for (const missingChange of [null, undefined, NaN]) {
    const res = calculateMarketScore(
      { ...baseInputs, changePercent: missingChange, relativeVolume: 1.5, hasBOS: true },
      onlyRvolBos
    );
    assert.equal(res.scoreStatus, 'UNAVAILABLE');
    assert.equal(res.availableWeight, 0);
    assert.equal(res.totalConfiguredWeight, 1);
    assert.equal(res.dataCompleteness, 0);
    assert.equal(res.relativeVolumeComponent, 0);
    assert.equal(res.bosComponent, 0);
    assert.equal(res.totalScore, 0);
    assert.equal(res.direction, 'NEUTRAL');
    assert.equal(res.isNeutralSupported, false);
    assert.deepEqual(res.supportingSignals, []);
  }

  // Boundary rvol=0.7 (directional) with no-BOS (known zero) and missing change -> PARTIAL (40%), NOT COMPLETE
  const mixedRvolMissing = calculateMarketScore(
    { ...baseInputs, changePercent: null, relativeVolume: 0.7, hasBOS: false },
    onlyRvolBos
  );
  assert.equal(mixedRvolMissing.scoreStatus, 'PARTIAL');
  assert.equal(mixedRvolMissing.availableWeight, 0.4);
  assert.equal(mixedRvolMissing.dataCompleteness, 40);
  assert.equal(mixedRvolMissing.totalScore, 0);
  assert.equal(mixedRvolMissing.isNeutralSupported, false);
  assert.deepEqual(mixedRvolMissing.supportingSignals, []);

  // Genuine rvol=0 (<0.7, known zero) with true BOS (directional, missing sign) -> PARTIAL (60%), NOT COMPLETE
  const mixedBosMissing = calculateMarketScore(
    { ...baseInputs, changePercent: NaN, relativeVolume: 0, hasBOS: true },
    onlyRvolBos
  );
  assert.equal(mixedBosMissing.scoreStatus, 'PARTIAL');
  assert.equal(mixedBosMissing.availableWeight, 0.6);
  assert.equal(mixedBosMissing.dataCompleteness, 60);
  assert.equal(mixedBosMissing.totalScore, 0);
  assert.equal(mixedBosMissing.isNeutralSupported, false);
  assert.deepEqual(mixedBosMissing.supportingSignals, []);

  // Both non-directional (genuine rvol=0 and no-BOS) with missing change -> COMPLETE neutral supported
  const bothKnownZero = calculateMarketScore(
    { ...baseInputs, changePercent: null, relativeVolume: 0, hasBOS: false },
    onlyRvolBos
  );
  assert.equal(bothKnownZero.scoreStatus, 'COMPLETE');
  assert.equal(bothKnownZero.availableWeight, 1);
  assert.equal(bothKnownZero.dataCompleteness, 100);
  assert.equal(bothKnownZero.totalScore, 0);
  assert.equal(bothKnownZero.isNeutralSupported, true);

  // Genuine 0% change preserves full-data directional evaluation: 80*0.6 + 90*0.4 = 84
  const genuineZero = calculateMarketScore(
    { ...baseInputs, changePercent: 0, relativeVolume: 1.5, hasBOS: true },
    onlyRvolBos
  );
  assert.equal(genuineZero.scoreStatus, 'COMPLETE');
  assert.equal(genuineZero.availableWeight, 1);
  assert.equal(genuineZero.dataCompleteness, 100);
  assert.equal(genuineZero.relativeVolumeComponent, 80);
  assert.equal(genuineZero.bosComponent, 90);
  assert.equal(genuineZero.totalScore, 84);
  assert.equal(genuineZero.direction, 'BULLISH');
  assert.equal(genuineZero.supportingSignals.length, 2);

  // Positive and negative finite changePercent match symmetric ±84
  const positive = calculateMarketScore(
    { ...baseInputs, changePercent: 1.5, relativeVolume: 1.5, hasBOS: true },
    onlyRvolBos
  );
  assert.equal(positive.scoreStatus, 'COMPLETE');
  assert.equal(positive.totalScore, 84);
  assert.equal(positive.direction, 'BULLISH');

  const negative = calculateMarketScore(
    { ...baseInputs, changePercent: -1.5, relativeVolume: 1.5, hasBOS: true },
    onlyRvolBos
  );
  assert.equal(negative.scoreStatus, 'COMPLETE');
  assert.equal(negative.relativeVolumeComponent, -80);
  assert.equal(negative.bosComponent, -90);
  assert.equal(negative.totalScore, -84);
  assert.equal(negative.direction, 'BEARISH');

  // Stale stock with analyticsAvailable=true still fails shared quote/deep/actionable eligibility gates
  const staleWithAnalytics = {
    symbol: 'STALE_CO',
    lastPrice: 1200,
    change: 12,
    changePercent: 1,
    dataAvailable: true,
    analyticsAvailable: true,
    feedStatus: 'STALE',
    isDemoData: false,
    bias: 'BULLISH',
    score: positive
  } as unknown as StockQuote;
  assert.equal(isQuoteEligibleForAnalytics(staleWithAnalytics), false);
  assert.equal(isStockEligibleForDeepAnalytics(staleWithAnalytics), false);
  assert.equal(isStockEligibleForActionableRanking(staleWithAnalytics), false);
});

test('hasValidRelativeVolume and buildScannerCsvContent handle genuine zero, partial, unavailable, and stale quotes honestly', () => {
  const fullScore = calculateMarketScore({
    changePercent: 2,
    relativeVolume: 1.5,
    trend: 'STRONG_UP',
    hasRecentBullishOB: true,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: true,
    hasHistoricalCandles: true
  });
  const zeroScore = calculateMarketScore({
    changePercent: 0,
    relativeVolume: 0,
    trend: 'SIDEWAYS',
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: true
  });
  const partialScore = calculateMarketScore({
    changePercent: 5,
    relativeVolume: null,
    trend: null,
    hasRecentBullishOB: false,
    hasRecentBearishOB: false,
    hasBullishSweep: false,
    hasBearishSweep: false,
    hasBOS: false,
    hasHistoricalCandles: true
  });

  const base = {
    sector: 'IT',
    lastPrice: 1000,
    change: 10,
    changePercent: 1,
    volume: 50000,
    volatilityPercent: 2.1,
    trend: 'STRONG_UP',
    dataAvailable: true,
    analyticsAvailable: true,
    feedStatus: 'LIVE',
    isDemoData: false
  } as unknown as StockQuote;

  const fullBull: StockQuote = { ...base, symbol: 'FULLBULL', companyName: 'Full, Corp', avgVolume20D: 1000, relativeVolume: 1.5, bias: 'BULLISH', score: fullScore };
  const fullZero: StockQuote = { ...base, symbol: 'FULLZERO', companyName: 'Zero Corp', volume: 0, change: 0, changePercent: 0, avgVolume20D: 1000, relativeVolume: 0, trend: 'SIDEWAYS', bias: 'NEUTRAL', score: zeroScore };
  const partialRow: StockQuote = { ...base, symbol: 'PARTONE', companyName: 'Partial Corp', avgVolume20D: 0, relativeVolume: 0, trend: 'SIDEWAYS', bias: 'BULLISH', score: partialScore };
  const staleRow: StockQuote = { ...base, symbol: 'STALEONE', companyName: 'Stale Corp', feedStatus: 'STALE', avgVolume20D: 1000, relativeVolume: 1.8, bias: 'BULLISH', score: fullScore };

  assert.equal(hasValidRelativeVolume(fullBull), true);
  assert.equal(hasValidRelativeVolume(fullZero), true); // genuine 0x with valid positive baseline
  assert.equal(hasValidRelativeVolume(partialRow), false); // avgVolume20D === 0 -> unavailable
  assert.equal(hasValidRelativeVolume(staleRow), false); // stale quote excluded

  const csv = buildScannerCsvContent([fullBull, fullZero, partialRow, staleRow]);
  const lines = csv.split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], 'Symbol,Company Name,Sector,Last Price,Change %,Volume,Relative Volume,Trend,Bias,Score Status,Data Completeness %,Score (-100 to 100),Volatility %');
  assert.equal(lines[1], `FULLBULL,"Full, Corp",IT,1000,1,50000,1.5,STRONG_UP,BULLISH,COMPLETE,100,${fullScore.totalScore},2.1`);
  assert.equal(lines[2], 'FULLZERO,Zero Corp,IT,1000,0,0,0,SIDEWAYS,NEUTRAL,COMPLETE,100,0,2.1');
  assert.equal(lines[3], `PARTONE,Partial Corp,IT,1000,1,50000,N/A,SIDEWAYS,PARTIAL,PARTIAL,60,${partialScore.totalScore},2.1`);
  assert.equal(lines[4], 'STALEONE,Stale Corp,IT,N/A,N/A,N/A,N/A,N/A,N/A,UNAVAILABLE,0,N/A,N/A');
});

