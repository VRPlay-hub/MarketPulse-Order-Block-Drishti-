import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatISTDateISO,
  formatISTTimestamp,
  formatISTChartCrosshairTime,
  formatISTChartTickMark,
  buildLightweightChartSeries,
  mergeStockQuotesPreservingCandles,
  parseUpstreamTimestampMs,
  getMarketSessionInfo,
  formatSignedPercent,
  formatSignedNumber,
  formatSignedCurrency,
  getPriceChangeColorClass,
  calculateMarketBreadthAndSentiment,
  deriveSectorsFromStocks,
  aggregateIntradayCandles
} from './marketFormat.ts';
import {
  aggregateCandlesToTimeframe,
  calculateStrictRelativeVolume,
  detectLiquidityLevels,
  deriveStockAnalyticsFromCandles
} from './calculations.ts';
import type { OHLCVCandle, StockQuote } from '../types/market.ts';

function makeStock(overrides: Partial<StockQuote>): StockQuote {
  return {
    symbol: 'TEST',
    companyName: 'Test Co',
    sector: 'IT',
    marketCapCr: 0,
    lastPrice: 1000,
    previousClose: 1000,
    open: 1000,
    dayHigh: 1010,
    dayLow: 990,
    change: 0,
    changePercent: 0,
    volume: 100000,
    avgVolume20D: 100000,
    relativeVolume: 1,
    volatilityPercent: 1,
    trend: 'SIDEWAYS',
    bias: 'NEUTRAL',
    score: {
      totalScore: 0,
      momentumComponent: 0,
      relativeVolumeComponent: 0,
      trendComponent: 0,
      bosComponent: 0,
      orderBlockComponent: 0,
      liquidityComponent: 0,
      direction: 'NEUTRAL',
      supportingSignals: [],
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
    feedStatus: 'LIVE',
    lastUpdated: 'Test',
    dataSource: 'Test',
    ...overrides
  };
}

test('formatSignedPercent/Number/Currency never emit double signs', () => {
  assert.equal(formatSignedPercent(1.79), '+1.79%');
  assert.equal(formatSignedPercent(-1.79), '-1.79%');
  assert.equal(formatSignedPercent(0), '0.00%');
  assert.equal(formatSignedPercent(-0), '0.00%');
  assert.equal(formatSignedPercent(null), 'N/A');
  assert.equal(formatSignedPercent(undefined), 'N/A');
  assert.equal(formatSignedPercent(NaN), 'N/A');
  assert.equal(formatSignedPercent(-1.79).includes('+-'), false);

  assert.equal(formatSignedNumber(-12.5, 2), '-12.50');
  assert.equal(formatSignedNumber(12.5, 2), '+12.50');
  assert.equal(formatSignedNumber(null), 'N/A');

  assert.equal(formatSignedCurrency(-1500.5), '-Rs. 1,500.50');
  assert.equal(formatSignedCurrency(1500.5), '+Rs. 1,500.50');
  assert.equal(formatSignedCurrency(0), 'Rs. 0.00');
});

test('getPriceChangeColorClass strictly follows numeric direction', () => {
  assert.equal(getPriceChangeColorClass(0.5), 'text-emerald-400');
  assert.equal(getPriceChangeColorClass(-0.01), 'text-rose-400');
  assert.equal(getPriceChangeColorClass(0), 'text-slate-400');
  assert.equal(getPriceChangeColorClass(null), 'text-slate-400');
});

test('IST date/time helpers convert strictly in Asia/Kolkata', () => {
  // 2026-03-09 19:00:00Z = 2026-03-10 00:30:00 IST (next day in IST!)
  const utcEvening = new Date('2026-03-09T19:00:00Z');
  assert.equal(formatISTDateISO(utcEvening), '2026-03-10');
  assert.ok(formatISTTimestamp(utcEvening).includes('IST'));

  // Upstream timestamp parsing
  assert.equal(parseUpstreamTimestampMs(1773124200000), 1773124200000);
  assert.equal(parseUpstreamTimestampMs('1773124200'), 1773124200000);
  assert.equal(parseUpstreamTimestampMs('invalid'), null);
  assert.equal(parseUpstreamTimestampMs(undefined), null);

  // Market session classification in IST
  assert.equal(getMarketSessionInfo(new Date('2026-03-10T03:35:00Z')).sessionState, 'PRE_OPEN'); // 09:05 IST Tue
  assert.equal(getMarketSessionInfo(new Date('2026-03-10T06:00:00Z')).sessionState, 'OPEN');     // 11:30 IST Tue
  assert.equal(getMarketSessionInfo(new Date('2026-03-10T11:00:00Z')).sessionState, 'CLOSED');   // 16:30 IST Tue
  assert.equal(getMarketSessionInfo(new Date('2026-03-14T06:00:00Z')).sessionState, 'WEEKEND');  // Saturday
});

test('calculateMarketBreadthAndSentiment computes real dynamic breadth and tone', () => {
  const bearish = calculateMarketBreadthAndSentiment([
    makeStock({ symbol: 'A', change: -15, changePercent: -1.5, bias: 'BEARISH' }),
    makeStock({ symbol: 'B', change: -12, changePercent: -1.2, bias: 'BEARISH' }),
    makeStock({ symbol: 'C', change: -8, changePercent: -0.8, bias: 'BEARISH' }),
    makeStock({ symbol: 'D', change: 4, changePercent: 0.4, bias: 'BULLISH' })
  ]);
  assert.equal(bearish.advances, 1);
  assert.equal(bearish.declines, 3);
  assert.equal(bearish.sentimentTone, 'BEARISH');
  assert.equal(bearish.averageChangePercent, -0.78);

  const unavailable = calculateMarketBreadthAndSentiment([
    makeStock({ symbol: 'A', dataAvailable: false, lastPrice: 0 }),
    makeStock({ symbol: 'B', dataAvailable: false, lastPrice: 0 })
  ]);
  assert.equal(unavailable.sentimentTone, 'UNAVAILABLE');
  assert.equal(unavailable.sentimentLabel, 'DATA UNAVAILABLE');
  assert.equal(unavailable.averageChangePercent, null);
});

test('deriveSectorsFromStocks derives metrics strictly from quoted stocks', () => {
  const sectors = deriveSectorsFromStocks([
    makeStock({ symbol: 'TCS', sector: 'IT', change: 20, changePercent: 1.0, relativeVolume: 1.4 }),
    makeStock({ symbol: 'INFY', sector: 'IT', change: -10, changePercent: -0.5, relativeVolume: 1.0 }),
    makeStock({ symbol: 'HDFCBANK', sector: 'Banking', change: -15, changePercent: -1.2, analyticsAvailable: false, relativeVolume: 0 }),
    makeStock({ symbol: 'DEAD', sector: 'Energy', dataAvailable: false, lastPrice: 0 })
  ]);
  assert.equal(sectors.length, 2); // Energy excluded (unavailable)
  const it = sectors.find(s => s.name === 'IT')!;
  assert.equal(it.changePercent, 0.25);
  assert.equal(it.advancing, 1);
  assert.equal(it.declining, 1);
  assert.equal(it.topGainer, 'TCS');
  assert.equal(it.topLoser, 'INFY');
});

test('aggregateCandlesToTimeframe never fabricates intraday bars from daily data', () => {
  const daily: OHLCVCandle[] = [
    { timestamp: '2026-03-09', timeUnix: Math.floor(Date.parse('2026-03-09T09:15:00+05:30') / 1000), open: 100, high: 105, low: 99, close: 104, volume: 1000 },
    { timestamp: '2026-03-10', timeUnix: Math.floor(Date.parse('2026-03-10T09:15:00+05:30') / 1000), open: 104, high: 108, low: 103, close: 107, volume: 1200 },
    { timestamp: '2026-03-16', timeUnix: Math.floor(Date.parse('2026-03-16T09:15:00+05:30') / 1000), open: 107, high: 112, low: 106, close: 110, volume: 1500 }
  ];

  assert.deepEqual(aggregateCandlesToTimeframe(daily, '15M'), []);
  assert.deepEqual(aggregateCandlesToTimeframe(daily, '1H'), []);
  assert.deepEqual(aggregateCandlesToTimeframe(daily, '4H'), []);

  const weekly = aggregateCandlesToTimeframe(daily, '1W');
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].open, 100);
  assert.equal(weekly[0].high, 108);
  assert.equal(weekly[0].low, 99);
  assert.equal(weekly[0].close, 107);
  assert.equal(weekly[0].volume, 2200);
  assert.equal(weekly[1].volume, 1500);
});

test('aggregateIntradayCandles groups real minute bars into NSE-aligned 15M buckets', () => {
  const t0 = Math.floor(Date.parse('2026-03-10T09:15:00+05:30') / 1000);
  const bars: OHLCVCandle[] = [
    { timestamp: '10 Mar 2026, 09:15:00', timeUnix: t0, open: 100, high: 102, low: 99, close: 101, volume: 500 },
    { timestamp: '10 Mar 2026, 09:20:00', timeUnix: t0 + 300, open: 101, high: 105, low: 100, close: 104, volume: 700 },
    { timestamp: '10 Mar 2026, 09:30:00', timeUnix: t0 + 900, open: 104, high: 106, low: 102, close: 103, volume: 400 }
  ];
  const agg = aggregateIntradayCandles(bars, 15);
  assert.equal(agg.length, 2);
  assert.equal(agg[0].high, 105);
  assert.equal(agg[0].close, 104);
  assert.equal(agg[0].volume, 1200);
  assert.equal(agg[1].open, 104);
  assert.equal(agg[1].volume, 400);
});

test('calculateStrictRelativeVolume returns null when baseline is unavailable', () => {
  assert.equal(calculateStrictRelativeVolume(150000, 100000), 1.5);
  assert.equal(calculateStrictRelativeVolume(150000, 0), null);
  assert.equal(calculateStrictRelativeVolume(null, 100000), null);
  assert.equal(calculateStrictRelativeVolume(undefined, undefined), null);
});

test('Phase 10.1: buildLightweightChartSeries emits numeric ascending UTCTimestamp for intraday and business dates for 1D/1W', () => {
  const t0 = Math.floor(Date.parse('2026-03-10T09:15:00+05:30') / 1000);
  const rawIntraday: OHLCVCandle[] = [
    // Out-of-order + duplicate timestamp + invalid high<low bar
    { timestamp: '10 Mar 2026, 09:30:00', timeUnix: t0 + 900, open: 102, high: 105, low: 101, close: 104, volume: 300 },
    { timestamp: '10 Mar 2026, 09:15:00', timeUnix: t0, open: 100, high: 103, low: 99, close: 102, volume: 500 },
    { timestamp: '10 Mar 2026, 09:15:00', timeUnix: t0, open: 100, high: 103, low: 99, close: 102, volume: 500 }, // duplicate
    { timestamp: '10 Mar 2026, 09:45:00', timeUnix: t0 + 1800, open: 104, high: 100, low: 106, close: 105, volume: 200 }, // invalid high < low
    { timestamp: '10 Mar 2026, 10:00:00', timeUnix: t0 + 2700, open: 104, high: 107, low: 103, close: 106, volume: 400 }
  ];

  const intraSeries = buildLightweightChartSeries(rawIntraday, '15M', [2]);
  assert.equal(intraSeries.isIntraday, true);
  assert.equal(intraSeries.candles.length, 3);
  assert.equal(intraSeries.volumes.length, 3);
  assert.equal(intraSeries.smas[2].length, 2);
  // Every time key MUST be finite numeric Unix seconds and strictly ascending
  for (let i = 0; i < intraSeries.candles.length; i++) {
    assert.equal(typeof intraSeries.candles[i].time, 'number');
    assert.equal(intraSeries.volumes[i].time, intraSeries.candles[i].time);
    if (i > 0) {
      assert.ok((intraSeries.candles[i].time as number) > (intraSeries.candles[i - 1].time as number));
    }
  }
  assert.equal(intraSeries.smas[2][0].time, intraSeries.candles[1].time);
  assert.equal(intraSeries.smas[2][0].value, 103);

  // IST display formatting must NOT shift Unix seconds
  const label = formatISTChartCrosshairTime(t0, '15M');
  assert.ok(label.includes('09:15') && label.includes('IST'));
  assert.ok(formatISTChartTickMark(t0, '15M').includes('09:15'));

  // Daily series preserves YYYY-MM-DD business date strings
  const rawDaily: OHLCVCandle[] = [
    { timestamp: '2026-03-09', timeUnix: t0 - 86400, open: 98, high: 101, low: 97, close: 100, volume: 1000 },
    { timestamp: '2026-03-10', timeUnix: t0, open: 100, high: 104, low: 99, close: 103, volume: 1200 }
  ];
  const dailySeries = buildLightweightChartSeries(rawDaily, '1D', [2]);
  assert.equal(dailySeries.isIntraday, false);
  assert.equal(dailySeries.candles[0].time, '2026-03-09');
  assert.equal(dailySeries.candles[1].time, '2026-03-10');
});

test('Phase 10.1: aggregateIntradayCandles never merges across IST trading days', () => {
  const day1 = Math.floor(Date.parse('2026-03-10T14:15:00+05:30') / 1000);
  const day2 = Math.floor(Date.parse('2026-03-11T09:15:00+05:30') / 1000);
  const bars: OHLCVCandle[] = [
    { timestamp: '10 Mar 2026, 14:15:00', timeUnix: day1, open: 100, high: 102, low: 99, close: 101, volume: 300 },
    { timestamp: '11 Mar 2026, 09:15:00', timeUnix: day2, open: 105, high: 108, low: 104, close: 107, volume: 700 }
  ];
  const agg4H = aggregateIntradayCandles(bars, 240);
  assert.equal(agg4H.length, 2);
  assert.equal(agg4H[0].close, 101);
  assert.equal(agg4H[1].open, 105);
});

test('Phase 10.1: mergeStockQuotesPreservingCandles survives stateless Worker batches and quote refreshes without mixing demo data', () => {
  const makeCandles = (base: number): OHLCVCandle[] => {
    const out: OHLCVCandle[] = [];
    const t0 = Math.floor(Date.parse('2026-02-01T00:00:00+05:30') / 1000);
    for (let i = 0; i < 20; i++) {
      out.push({
        timestamp: `2026-02-${String(i + 1).padStart(2, '0')}`,
        timeUnix: t0 + i * 86400,
        open: base + i,
        high: base + i + 3,
        low: base + i - 2,
        close: base + i + 1,
        volume: 100000
      });
    }
    return out;
  };

  const initial: StockQuote[] = [
    makeStock({ symbol: 'RELIANCE', candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 }),
    makeStock({ symbol: 'TCS', candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 }),
    makeStock({ symbol: 'TMPV', candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 })
  ];

  // Worker isolate batch 1 returns ONLY RELIANCE with candles
  const batch1 = [
    makeStock({ symbol: 'RELIANCE', lastPrice: 1320, volume: 200000, candlesAvailable: true, analyticsAvailable: true, candles1D: makeCandles(1280) })
  ];
  const afterBatch1 = mergeStockQuotesPreservingCandles(initial, batch1, deriveStockAnalyticsFromCandles);
  assert.equal(afterBatch1.length, 3);
  assert.equal(afterBatch1.find(s => s.symbol === 'RELIANCE')?.candlesAvailable, true);
  assert.equal(afterBatch1.find(s => s.symbol === 'TCS')?.candlesAvailable, false);

  // Worker isolate batch 2 returns TCS with candles (and does NOT wipe RELIANCE!)
  const batch2 = [
    makeStock({ symbol: 'TCS', lastPrice: 3800, volume: 150000, candlesAvailable: true, analyticsAvailable: true, candles1D: makeCandles(3750) })
  ];
  const afterBatch2 = mergeStockQuotesPreservingCandles(afterBatch1, batch2, deriveStockAnalyticsFromCandles);
  assert.equal(afterBatch2.find(s => s.symbol === 'RELIANCE')?.candlesAvailable, true);
  assert.equal(afterBatch2.find(s => s.symbol === 'TCS')?.candlesAvailable, true);

  // Regular quote refresh from a cold isolate omits candles -> existing valid candles MUST be preserved and RelVol recomputed!
  const coldRefresh = [
    makeStock({ symbol: 'RELIANCE', lastPrice: 1335, volume: 250000, changePercent: 1.5, candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 }),
    makeStock({ symbol: 'TCS', lastPrice: 3810, volume: 120000, changePercent: 0.4, candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 }),
    makeStock({ symbol: 'TATAMOTORS', lastPrice: 712, volume: 90000, changePercent: 0.2, candlesAvailable: false, analyticsAvailable: false, candles1D: [], relativeVolume: 0 })
  ];
  const afterRefresh = mergeStockQuotesPreservingCandles(afterBatch2, coldRefresh, deriveStockAnalyticsFromCandles);
  const rel = afterRefresh.find(s => s.symbol === 'RELIANCE')!;
  assert.equal(rel.lastPrice, 1335);
  assert.equal(rel.candlesAvailable, true);
  assert.equal(rel.candles1D.length, 20);
  assert.equal(rel.relativeVolume, 2.5); // 250000 / 100000

  // Demo mode quotes MUST NEVER inherit live Upstox candles
  const demoSwitch = [
    makeStock({ symbol: 'RELIANCE', isDemoData: true, candlesAvailable: false, analyticsAvailable: false, candles1D: [] })
  ];
  const afterDemoSwitch = mergeStockQuotesPreservingCandles(afterRefresh, demoSwitch, deriveStockAnalyticsFromCandles);
  assert.equal(afterDemoSwitch.find(s => s.symbol === 'RELIANCE')?.candlesAvailable, false);
});

test('Phase 10.1: detectLiquidityLevels skips PDH/PDL labels when includePrevBarAsPD is false for intraday bars', () => {
  const t0 = Math.floor(Date.parse('2026-03-10T09:15:00+05:30') / 1000);
  const intraday: OHLCVCandle[] = [
    { timestamp: '09:15', timeUnix: t0, open: 100, high: 103, low: 99, close: 102, volume: 100 },
    { timestamp: '09:30', timeUnix: t0 + 900, open: 102, high: 108, low: 101, close: 104, volume: 120 },
    { timestamp: '09:45', timeUnix: t0 + 1800, open: 104, high: 105, low: 98, close: 100, volume: 140 },
    { timestamp: '10:00', timeUnix: t0 + 2700, open: 100, high: 102, low: 99, close: 101, volume: 90 }
  ];
  const intraLevels = detectLiquidityLevels(intraday, 'RELIANCE', 0.15, { includePrevBarAsPD: false });
  assert.equal(intraLevels.some(l => l.levelType === 'PREV_DAY_HIGH' || l.levelType === 'PREV_DAY_LOW'), false);
  assert.ok(intraLevels.some(l => l.levelType === 'SWING_HIGH' || l.levelType === 'SWING_LOW'));
});

test('Session dates use the quote clock across the IST midnight boundary', () => {
  const original = Date.now;
  let now = Date.parse('2026-12-29T23:59:59+05:30');
  try {
    Date.now = () => now;
    assert.equal(getMarketSessionInfo().istDateISO, '2026-12-29');
    now += 1000;
    assert.equal(getMarketSessionInfo().istDateISO, '2026-12-30');
    assert.equal(getMarketSessionInfo(now - 1000).istDateISO, '2026-12-29');
  } finally {
    Date.now = original;
  }
});
