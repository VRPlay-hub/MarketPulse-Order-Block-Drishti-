import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateMarketScore, deriveStockAnalyticsFromCandles, detectOrderBlocks, isSessionSweep, structureInputs
} from './calculations.ts';

function bar(day:number, open:number, close:number, low = Math.min(open,close)-1, high = Math.max(open,close)+1) {
  const timestamp = '2026-03-' + String(day).padStart(2,'0');
  return { timestamp, timeUnix:Date.parse(timestamp+'T00:00:00+05:30')/1000, open,close,low,high,volume:900 };
}
const demand = [bar(2,99,100),bar(3,100,101),bar(4,101,100),bar(5,100,110),bar(6,110,111)];
const supply = demand.map(b=>({...b,open:200-b.open,close:200-b.close,high:200-b.low,low:200-b.high}));

test('a later large move cannot remove an untouched zone or revise its displacement',()=>{
  for (const [bars,extra] of [[demand,bar(9,111,240)],[supply,bar(9,89,5)]] as const) {
    const [before] = detectOrderBlocks(bars);
    assert.ok(before);
    assert.deepEqual(detectOrderBlocks([...bars,extra]).find(z=>z.id===before.id),before);
  }
  assert.equal(detectOrderBlocks(demand)[0].displacementPercent,10);
  assert.equal(detectOrderBlocks(supply)[0].displacementPercent,-10);
});

test('quiet future bars cannot qualify a weak break retrospectively',()=>{
  const bars = [bar(2,90,100),bar(3,90,100),bar(4,101,100),bar(5,100,105),bar(6,105,106)];
  const quiet = Array.from({length:12},(_,i)=>bar(i+7,107,107));
  assert.equal(detectOrderBlocks([...bars,...quiet]).length,0);
});

test('history older than the 20 bodies ending at the break cannot change a recent signal',()=>{
  const prior = Array.from({length:16},(_,i)=>bar(i+1,99,100));
  const recent = demand.map((b,i)=>bar(17+i,b.open,b.close));
  const base = detectOrderBlocks([...prior,...recent]);
  assert.equal(base.length,1);
  prior[0] = bar(1,1,200);
  // Insert one extra preceding bar so the outlier is before the trailing window.
  const shifted = [...prior,bar(16,99,100),...recent].map((b,i)=>bar(i+1,b.open,b.close));
  assert.equal(detectOrderBlocks(shifted).at(-1)?.explanation,base[0].explanation);
});

test('wick through an entire zone with recovery is mitigated, a closing breach invalidates',()=>{
  for (const [bars,reclaim,breach] of [[demand,bar(9,111,105,95,112),bar(9,111,95)],
    [supply,bar(9,89,95,88,105),bar(9,89,105)]] as const) {
    const [zone] = detectOrderBlocks([...bars,reclaim]);
    assert.equal(zone.status,'MITIGATED');
    assert.equal(zone.retestCount,1);
    assert.ok(!detectOrderBlocks([...bars,breach]).some(z=>z.id===zone.id));
  }
});

test('structural direction follows confirmed breaks even when the daily change has the opposite sign',()=>{
  const [bull] = detectOrderBlocks(demand);
  const [bear] = detectOrderBlocks(supply);
  const score = (zones:ReturnType<typeof detectOrderBlocks>, changePercent:number) => calculateMarketScore({
    changePercent,relativeVolume:1,trend:'SIDEWAYS',...structureInputs(zones,[])
  });
  assert.equal(score([bull],-1).bosComponent,90);
  assert.equal(score([bear],1).bosComponent,-90);
  const pending = {...bear,confirmationStatus:'PROVISIONAL_INTRABAR' as const};
  assert.equal(score([pending],1).bosComponent,0);
  assert.equal(score([pending],1).orderBlockComponent,0);
  assert.equal(score([bull,pending],-1).bosComponent,90);
});

const swept = [bar(2,100,100),bar(3,100,100,95,101),bar(4,100,100),bar(5,100,100),
  bar(6,100,100,94,101)];
const analyze = (candles:typeof swept,istDateISO:string,sessionState='MARKET_OPEN') =>
  deriveStockAnalyticsFromCandles({symbol:'TEST',candles,istDateISO,sessionState,currentVolume:900,changePercent:0});

test('sweeps remain in history but expire from live scores when a new session starts',()=>{
  const friday = analyze(swept,'2026-03-06');
  assert.equal(friday.score.liquidityComponent,75);
  assert.ok(friday.liquidityLevels.some(l=>l.levelType==='SWING_LOW' && isSessionSweep(l)));
  assert.equal(analyze(swept,'2026-03-07','WEEKEND').score.liquidityComponent,75);
  for (const result of [analyze(swept,'2026-03-09','PRE_OPEN'),analyze(swept,'2026-03-09'),
      analyze([...swept,bar(9,100,100)],'2026-03-09')]) {
    assert.ok(result.liquidityLevels.some(l=>l.isSwept));
    assert.ok(!result.liquidityLevels.some(isSessionSweep));
    assert.equal(result.score.liquidityComponent,0);
  }
});

test('two-sided session stays visible but is neutral, high-only rejection is bearish',()=>{
  const both = analyze([...swept,bar(9,100,100,92,105)],'2026-03-09');
  assert.ok(both.liquidityLevels.filter(isSessionSweep).length>=2);
  assert.equal(both.score.liquidityComponent,0);
  const highOnly = analyze([...swept,bar(9,100,100,99,105)],'2026-03-09');
  assert.equal(highOnly.score.liquidityComponent,-75);
});
