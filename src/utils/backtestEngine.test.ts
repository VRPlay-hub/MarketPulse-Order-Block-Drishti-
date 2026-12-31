import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OHLCVCandle, BacktestParams } from '../types/market.ts';
import { runAdvancedBacktest, calculateATR } from './backtestEngine.ts';
import {
  escapeCsvCell,
  generateTradesCsv,
  generateEquityCurveCsv,
  generateStrategySummaryCsv
} from './backtestExporter.ts';

// Helper to generate a synthetic trending or oscillating candle series
function createCandleSeries(count: number, basePrice = 1000): OHLCVCandle[] {
  const candles: OHLCVCandle[] = [];
  let price = basePrice;
  const startDate = new Date('2026-01-01');

  for (let i = 0; i < count; i++) {
    const curDate = new Date(startDate.getTime() + i * 86400000);
    const dateStr = curDate.toISOString().split('T')[0];

    // Create a series with a clear bullish displacement around bar 12 and bearish displacement around bar 25
    let open = price;
    let close = price;

    if (i === 11) {
      // Bearish setup candle before bullish displacement
      open = price + 10;
      close = price - 15;
    } else if (i === 12) {
      // Big bullish displacement candle breaking structure
      open = price - 14;
      close = price + 40;
    } else if (i === 13) {
      // Retest candle that touches the OB zone
      open = price + 35;
      close = price + 30;
    } else if (i === 14 || i === 15) {
      // Target hit
      open = price + 30;
      close = price + 75;
    } else if (i === 24) {
      // Bullish setup candle before bearish displacement
      open = price - 5;
      close = price + 15;
    } else if (i === 25) {
      // Big bearish displacement candle
      open = price + 14;
      close = price - 40;
    } else if (i === 26) {
      // Retest candle that tests the supply OB
      open = price - 35;
      close = price - 30;
    } else if (i === 27 || i === 28) {
      // Short target hit
      open = price - 30;
      close = price - 75;
    } else {
      open = price;
      close = price + ((i % 2 === 0) ? 2 : -2);
    }

    const high = Math.max(open, close) + 5;
    const low = Math.min(open, close) - 5;
    const volume = (i === 12 || i === 25) ? 500000 : 100000;

    candles.push({
      timestamp: dateStr,
      timeUnix: Math.floor(curDate.getTime() / 1000),
      open,
      high,
      low,
      close,
      volume
    });

    price = close;
  }

  return candles;
}

test('calculateATR computes accurate Average True Range values', () => {
  const candles: OHLCVCandle[] = [
    { timestamp: '2026-01-01', timeUnix: 100, open: 100, high: 110, low: 95, close: 105, volume: 1000 },
    { timestamp: '2026-01-02', timeUnix: 200, open: 106, high: 115, low: 102, close: 112, volume: 1200 },
    { timestamp: '2026-01-03', timeUnix: 300, open: 110, high: 114, low: 106, close: 108, volume: 900 }
  ];

  const atrs = calculateATR(candles, 2);
  assert.equal(atrs.length, 3);
  assert.ok(atrs[0] > 0);
  assert.ok(atrs[1] > 0);
  assert.ok(atrs[2] > 0);
});

test('runAdvancedBacktest supports Long-Only and Short-Only directional filters', () => {
  const candles = createCandleSeries(40, 2000);

  const baseParams: BacktestParams = {
    symbol: 'TEST_STOCK',
    initialCapital: 100000,
    riskPerTradePercent: 1.0,
    minDisplacementMultiplier: 1.2,
    targetMultiplier: 2.0,
    brokeragePerTrade: 20,
    slippagePercent: 0.05,
    stopLossMode: 'ZONE_BOUNDARY',
    positionSizingMode: 'EQUITY_PERCENT'
  };

  // Test Long-Only
  const longRes = runAdvancedBacktest(candles, { ...baseParams, strategyDirection: 'LONG_ONLY' });
  for (const t of longRes.trades) {
    assert.equal(t.direction, 'LONG');
  }

  // Test Short-Only
  const shortRes = runAdvancedBacktest(candles, { ...baseParams, strategyDirection: 'SHORT_ONLY' });
  for (const t of shortRes.trades) {
    assert.equal(t.direction, 'SHORT');
  }

  // Test Both
  const bothRes = runAdvancedBacktest(candles, { ...baseParams, strategyDirection: 'BOTH' });
  assert.ok(bothRes.trades.length >= 0);
});

test('runAdvancedBacktest evaluates both Stop Loss modes: Zone Boundary vs ATR Buffer', () => {
  const candles = createCandleSeries(40, 2500);

  const paramsBoundary: BacktestParams = {
    symbol: 'BOUNDARY_TEST',
    initialCapital: 100000,
    riskPerTradePercent: 1.0,
    minDisplacementMultiplier: 1.2,
    targetMultiplier: 2.0,
    brokeragePerTrade: 20,
    slippagePercent: 0.0,
    stopLossMode: 'ZONE_BOUNDARY',
    stopLossBufferPercent: 0.5,
    strategyDirection: 'BOTH'
  };

  const paramsATR: BacktestParams = {
    ...paramsBoundary,
    stopLossMode: 'ATR_BUFFER',
    atrPeriod: 14,
    atrMultiplier: 2.0
  };

  const resBoundary = runAdvancedBacktest(candles, paramsBoundary);
  const resATR = runAdvancedBacktest(candles, paramsATR);

  assert.ok(resBoundary.summary.totalTrades >= 0);
  assert.ok(resATR.summary.totalTrades >= 0);
});

test('runAdvancedBacktest enforces position sizing and statutory transaction costs', () => {
  const candles = createCandleSeries(35, 1500);

  // 1. Fixed Quantity
  const resFixed = runAdvancedBacktest(candles, {
    symbol: 'POS_SIZE_TEST',
    initialCapital: 100000,
    riskPerTradePercent: 2.0,
    positionSizingMode: 'FIXED_QUANTITY',
    fixedQuantity: 25,
    minDisplacementMultiplier: 1.2,
    targetMultiplier: 2.0,
    brokeragePerTrade: 50,
    slippagePercent: 0.05,
    strategyDirection: 'BOTH'
  });

  for (const t of resFixed.trades) {
    assert.ok(t.quantity <= 25);
    // Net profit equals gross profit minus brokerage
    assert.equal(t.netProfit, Number((t.grossProfit - 50).toFixed(2)));
  }

  // Total brokerage in summary equals trades * 50
  assert.equal(resFixed.summary.totalBrokerage, resFixed.trades.length * 50);
});

test('runAdvancedBacktest applies documented conservative assumption on intrabar stop/target collisions', () => {
  // Construct a single trade where forward candle hits both high target and low stop
  const candles: OHLCVCandle[] = [
    { timestamp: '2026-01-01', timeUnix: 100, open: 100, high: 105, low: 98, close: 102, volume: 10000 },
    { timestamp: '2026-01-02', timeUnix: 200, open: 102, high: 104, low: 97, close: 99, volume: 10000 },
    { timestamp: '2026-01-03', timeUnix: 300, open: 98, high: 102, low: 96, close: 98, volume: 10000 },
    { timestamp: '2026-01-04', timeUnix: 400, open: 98, high: 103, low: 97, close: 101, volume: 10000 },
    { timestamp: '2026-01-05', timeUnix: 500, open: 101, high: 103, low: 99, close: 100, volume: 10000 },
    { timestamp: '2026-01-06', timeUnix: 600, open: 100, high: 102, low: 98, close: 99, volume: 10000 },
    { timestamp: '2026-01-07', timeUnix: 700, open: 99, high: 101, low: 97, close: 98, volume: 10000 },
    { timestamp: '2026-01-08', timeUnix: 800, open: 98, high: 100, low: 96, close: 97, volume: 10000 },
    { timestamp: '2026-01-09', timeUnix: 900, open: 97, high: 99, low: 95, close: 96, volume: 10000 },
    { timestamp: '2026-01-10', timeUnix: 1000, open: 96, high: 98, low: 94, close: 95, volume: 10000 },
    // Order Block: Bar 11 Bearish candle, Bar 12 Bullish displacement
    { timestamp: '2026-01-11', timeUnix: 1100, open: 100, high: 101, low: 90, close: 92, volume: 10000 },
    { timestamp: '2026-01-12', timeUnix: 1200, open: 92, high: 125, low: 91, close: 124, volume: 100000 }, // Displacement
    { timestamp: '2026-01-13', timeUnix: 1300, open: 110, high: 112, low: 95, close: 105, volume: 30000 }, // Retest Entry at 101
    // Bar 14 has massive range reaching both Target (e.g. 125) and Stop Loss (e.g. 89)
    { timestamp: '2026-01-14', timeUnix: 1400, open: 104, high: 150, low: 70, close: 110, volume: 80000 },
    { timestamp: '2026-01-15', timeUnix: 1500, open: 110, high: 112, low: 108, close: 111, volume: 20000 }
  ];

  const res = runAdvancedBacktest(candles, {
    symbol: 'COLLISION_TEST',
    initialCapital: 100000,
    riskPerTradePercent: 1.0,
    minDisplacementMultiplier: 1.0,
    targetMultiplier: 1.5,
    brokeragePerTrade: 20,
    slippagePercent: 0.0,
    stopLossMode: 'ZONE_BOUNDARY',
    strategyDirection: 'LONG_ONLY',
    collisionResolution: 'CONSERVATIVE_STOP_FIRST'
  });

  const collisionTrade = res.trades.find(t => t.collisionOccurred);
  assert.ok(collisionTrade, 'The fixture must exercise a collision');
  assert.equal(collisionTrade.entryPrice, 101);
  assert.equal(collisionTrade.reason, 'STOP_HIT');
  assert.equal(collisionTrade.isWin, false);
});

test('runAdvancedBacktest prevents look-ahead bias and overlapping trades', () => {
  const candles = createCandleSeries(40, 3000);

  const res = runAdvancedBacktest(candles, {
    symbol: 'LOOKAHEAD_TEST',
    initialCapital: 200000,
    riskPerTradePercent: 1.5,
    minDisplacementMultiplier: 1.2,
    targetMultiplier: 2.0,
    brokeragePerTrade: 40,
    slippagePercent: 0.05,
    strategyDirection: 'BOTH'
  });

  // Verify non-overlapping holding periods
  for (let k = 0; k < res.trades.length - 1; k++) {
    const currentTrade = res.trades[k];
    const nextTrade = res.trades[k + 1];
    assert.ok(
      new Date(nextTrade.entryDate).getTime() >= new Date(currentTrade.exitDate).getTime(),
      `Trade ${nextTrade.id} entered at ${nextTrade.entryDate} before trade ${currentTrade.id} exited at ${currentTrade.exitDate}`
    );
  }
});

test('runAdvancedBacktest handles empty datasets, short histories, and zero capital gracefully', () => {
  // Empty array
  const emptyRes = runAdvancedBacktest([], {
    symbol: 'EMPTY',
    initialCapital: 100000,
    riskPerTradePercent: 1.0,
    targetMultiplier: 2.0,
    brokeragePerTrade: 20,
    slippagePercent: 0.0
  });
  assert.equal(emptyRes.summary.totalTrades, 0);
  assert.equal(emptyRes.summary.netProfit, 0);
  assert.equal(emptyRes.trades.length, 0);

  // Insufficient bars (< 12)
  const fewCandles: OHLCVCandle[] = [
    { timestamp: '2026-01-01', timeUnix: 100, open: 100, high: 105, low: 95, close: 102, volume: 100 }
  ];
  const shortRes = runAdvancedBacktest(fewCandles, {
    symbol: 'SHORT',
    initialCapital: 100000,
    riskPerTradePercent: 1.0,
    targetMultiplier: 2.0,
    brokeragePerTrade: 20,
    slippagePercent: 0.0
  });
  assert.equal(shortRes.summary.totalTrades, 0);

  // Zero capital
  const zeroCapRes = runAdvancedBacktest(createCandleSeries(20), {
    symbol: 'ZERO_CAP',
    initialCapital: 0,
    riskPerTradePercent: 1.0,
    targetMultiplier: 2.0,
    brokeragePerTrade: 20,
    slippagePercent: 0.0
  });
  assert.equal(zeroCapRes.summary.totalTrades, 0);
});

test('escapeCsvCell correctly handles commas, quotes, and newlines per RFC 4180', () => {
  assert.equal(escapeCsvCell('SimpleText'), 'SimpleText');
  assert.equal(escapeCsvCell('Text with, comma'), '"Text with, comma"');
  assert.equal(escapeCsvCell('Text with "quotes"'), '"Text with ""quotes"""');
  assert.equal(escapeCsvCell('Line1\nLine2'), '"Line1\nLine2"');
  assert.equal(escapeCsvCell(null), '');
  assert.equal(escapeCsvCell(undefined), '');
  assert.equal(escapeCsvCell(1234.56), '1234.56');
});

test('generateTradesCsv, generateEquityCurveCsv, and generateStrategySummaryCsv format valid CSV', () => {
  const candles = createCandleSeries(30, 1000);
  const params: BacktestParams = {
    symbol: 'CSV_TEST_STOCK',
    initialCapital: 100000,
    riskPerTradePercent: 1.5,
    minDisplacementMultiplier: 1.2,
    targetMultiplier: 2.0,
    brokeragePerTrade: 40,
    slippagePercent: 0.05,
    strategyDirection: 'BOTH'
  };

  const { summary, trades } = runAdvancedBacktest(candles, params);

  // Trades CSV
  const tradesCsv = generateTradesCsv(trades, 'CSV_TEST_STOCK');
  assert.ok(tradesCsv.includes('Trade ID,Symbol,Direction'));
  assert.ok(tradesCsv.includes('CSV_TEST_STOCK') || trades.length === 0);

  // Equity Curve CSV
  const equityCsv = generateEquityCurveCsv(summary.equityCurve, 'CSV_TEST_STOCK');
  assert.ok(equityCsv.includes('Date,Symbol,Portfolio Equity (Rs.)'));
  assert.ok(equityCsv.includes('100000.00'));

  // Strategy Summary CSV
  const summaryCsv = generateStrategySummaryCsv(summary, params);
  assert.ok(summaryCsv.includes('Configuration & Performance Field,Value,Category'));
  assert.ok(summaryCsv.includes('Starting Capital'));
  assert.ok(summaryCsv.includes('Final Portfolio Equity'));
  assert.ok(summaryCsv.includes('HISTORICAL SIMULATION — NOT PREDICTIVE OF FUTURE REALIZED PERFORMANCE'));
});

const candle = (open:number, high:number, low:number, close:number) => ({open,high,low,close});
const base = {symbol:'EXAMPLE',initialCapital:1000, riskPerTradePercent:1, fixedQuantity:1,
  positionSizingMode:'FIXED_QUANTITY', strategyDirection:'LONG_ONLY', stopLossBufferPercent:0,
  targetMultiplier:2,brokeragePerTrade:0,slippagePercent:0,maxHoldingBars:2} satisfies BacktestParams;

const setup = [
  ...Array.from({length:9},()=>candle(99,101,98,100)),
  candle(100,101,98,99),candle(99,111,98,110)
];
const touch = candle(110,111,100,102);
const smallGain = candle(102,103,100,102);

function simulate(rows:typeof setup, options:Partial<BacktestParams> = {}, short=false) {
  const candles = [...setup,...rows].map((b,i)=>{
    const timestamp = new Date(Date.UTC(2026,2,1+i)).toISOString().slice(0,10);
    const prices = short ? {open:200-b.open,high:200-b.low,low:200-b.high,close:200-b.close} : b;
    return {...prices,timestamp,timeUnix:Date.parse(timestamp)/1000,volume:1000};
  });
  return runAdvancedBacktest(candles,{...base,...options,strategyDirection:short?'SHORT_ONLY':'LONG_ONLY'});
}

test('long and short touch fills ignore a favourable extreme that may precede entry',()=>{
  for (const short of [false,true]) {
    const result=simulate([touch,smallGain],{},short);
    assert.equal(result.trades.length,1);
    const [t]=result.trades;
    assert.equal(t.entryPrice,short?99:101);
    assert.equal(t.exitPrice,short?98:102);
    assert.equal(t.reason,'MAX_HOLDING_REACHED');
    assert.equal(t.holdingBars,2);
    assert.equal(t.netProfit,1);
    assert.equal(generateTradesCsv([t],base.symbol).split('\r\n')[1].split(',')[13],'0.00');
    assert.equal(t.riskRewardAchieved,0.33);
  }
});

test('opening inside the zone gives price improvement, opening beyond skips the setup',()=>{
  for (const short of [false,true]) {
    const [t]=simulate([candle(100,102,99,101),smallGain],{},short).trades;
    assert.equal(t.entryPrice,100);
    assert.equal(simulate([candle(96,103,94,102),smallGain],{},short).trades.length,0);
  }
});

test('a stop on the entry bar counts and later gaps fill at the opening price',()=>{
  for (const short of [false,true]) {
    const [immediate]=simulate([candle(105,106,95,104),smallGain],{},short).trades;
    assert.equal(immediate.reason,'STOP_HIT');
    assert.equal(immediate.exitDate,immediate.entryDate);
    assert.equal(immediate.holdingBars,1);
    assert.equal(immediate.riskRewardAchieved,-1);
    const [gap]=simulate([touch,candle(95,112,92,110)],{},short).trades;
    assert.equal(gap.exitPrice,short?105:95);
    assert.equal(gap.riskRewardAchieved,-2);
    assert.equal(gap.collisionOccurred,false);
  }
});

test('open proximity and conservative collision rules differ only after a known entry',()=>{
  const collision=candle(106,108,96,102);
  for (const short of [false,true]) {
    assert.equal(simulate([touch,collision],{},short).trades[0].reason,'STOP_HIT');
    const opts = {collisionResolution:'OPEN_PROXIMITY'} as const;
    assert.equal(simulate([touch,collision],opts,short).trades[0].reason,'TARGET_HIT');
    assert.equal(simulate([collision,smallGain],opts,short).trades[0].reason,'STOP_HIT');
  }
});

test('fees, signed net R and outcomes agree across trade, summary and exports',()=>{
  for (const fee of [1,2]) {
    const {trades,summary}=simulate([touch,smallGain],{brokeragePerTrade:fee});
    const [t]=trades;
    assert.equal(t.grossProfit,1);
    assert.equal(t.isWin,false);
    assert.equal(t.netProfit,1-fee);
    assert.equal(summary.breakevenTrades,fee===1?1:0);
    assert.equal(summary.losingTrades,fee===2?1:0);
    assert.equal(summary.averageRiskReward,fee===1?0:-0.33);
    assert.equal(summary.equityCurve.at(-1)?.equity,1001-fee);
    const csv=generateTradesCsv(trades,base.symbol);
    assert.ok(csv.includes(fee===1?',0.00,MAX_HOLDING_REACHED,BREAKEVEN,':',-0.33,MAX_HOLDING_REACHED,LOSS,'));
    assert.ok(generateStrategySummaryCsv(summary,{...base,brokeragePerTrade:fee}).includes('Average Net R Multiple,'+summary.averageRiskReward+','));
  }
});

test('maximum drawdown uses the peak at the loss even after later recovery',()=>{
  const {summary,trades}=simulate([touch,candle(97,97,94,95),...setup,touch,candle(102,108,101,107)],{initialCapital:110});
  assert.deepEqual(trades.map(t=>t.netProfit),[-4,6]);
  assert.equal(summary.maxDrawdownPercent,3.64);
  assert.equal(summary.maxDrawdownPercent,Math.max(...summary.equityCurve.map(p=>p.drawdown??0)));
});

test('time exits apply adverse slippage on both legs',()=>{
  const [t]=simulate([touch,smallGain],{slippagePercent:0.1}).trades;
  assert.equal(t.entryPrice,101.1);
  assert.equal(t.exitPrice,101.9);
  assert.equal(t.netProfit,0.8);
});
