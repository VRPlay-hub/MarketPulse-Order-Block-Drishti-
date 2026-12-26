import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatISTDateISO,
  formatISTTimestamp,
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
  calculateStrictRelativeVolume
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
