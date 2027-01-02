import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitingIntradaySlot, mergeCandlesPreserveCompleted, computeCandleUpdatePlan } from './marketSync.ts';
import { detectOrderBlocks } from './calculations.ts';

const ms = (time: string) => Date.parse('2026-03-10T' + time + '+05:30');
const start = ms('09:15:00') / 1000;

test('only report missing regular-session slots at the checked instant', () => {
  assert.equal(awaitingIntradaySlot('15M',start-86400,ms('09:15:00'),'OPEN'),'09:15');
  assert.equal(awaitingIntradaySlot('15M',start,ms('09:29:59'),'OPEN'),null);
  assert.equal(awaitingIntradaySlot('15M',start,ms('09:30:00'),'OPEN'),'09:30');
  assert.equal(awaitingIntradaySlot('15M',start+900,ms('09:31:19'),'OPEN'),null);
  assert.equal(awaitingIntradaySlot('1H',start,ms('15:29:59'),'OPEN'),'15:15');
  assert.equal(awaitingIntradaySlot('4H',start,ms('13:15:00'),'OPEN'),'13:15');
  assert.equal(awaitingIntradaySlot('4H',start,ms('15:30:00'),'OPEN'),null);
  for (const state of ['PRE_OPEN','CLOSED','HOLIDAY','WEEKEND','DATA_UNAVAILABLE'])
    assert.equal(awaitingIntradaySlot('15M',start,ms('11:15:00'),state),null);
  for (const tf of ['1D','1W'] as const)
    assert.equal(awaitingIntradaySlot(tf,start,ms('14:00:00'),'OPEN'),null);
});

const bar = (i: number, open: number, close: number) => ({
  timestamp: new Date((start+i*900)*1000).toISOString(), timeUnix:start+i*900,
  open, close, low:Math.min(open,close)-1, high:Math.max(open,close)+1, volume:100
});

test('late closing revisions change both price and volume without losing the next bar', () => {
  const previous = [bar(0,100,101)];
  const corrected = {...bar(0,100,102),volume:130};
  const current = bar(1,102,103);
  const merged = mergeCandlesPreserveCompleted(previous,[corrected,current],'15M',
    {nowMs:ms('09:31:19'),sessionState:'OPEN'});
  assert.deepEqual(merged.map(c=>[c.close,c.volume,c.isDeveloping]),[[102,130,false],[103,100,true]]);
  const point = (b: ReturnType<typeof bar>) => ({...b,time:b.timeUnix});
  assert.deepEqual(computeCandleUpdatePlan(previous.map(point),merged.map(point)),{type:'SET_DATA',reason:'history_changed'});
});

test('bullish and bearish gaps use wick boundaries and body displacement', () => {
  const bars = [bar(0,99,100),bar(1,100,101),bar(2,101,100),bar(3,100,110),bar(4,110,111)];
  // Causal prefix bodies [0..3] average 3.25 (excludes future bar 4); true ranges are deliberately different.
  for (const mirror of [false,true]) {
    const series = mirror ? bars.map(b=>({...b,open:200-b.open,close:200-b.close,high:200-b.low,low:200-b.high})) : bars;
    const [zone] = detectOrderBlocks(series);
    assert.equal(zone.direction,mirror?'BEARISH_SUPPLY':'BULLISH_DEMAND');
    assert.equal(zone.meanThreshold,mirror?99.5:100.5);
    assert.deepEqual(
      zone.fairValueGap,
      mirror
        ? { low: 91, high: 98, size: 7, status: 'OPEN', fillPercent: 0, isFilled: false }
        : { low: 102, high: 109, size: 7, status: 'OPEN', fillPercent: 0, isFilled: false }
    );
    assert.ok(zone.explanation.includes('3.1× average body'));
    assert.equal(detectOrderBlocks(series,{displacementMultiplier:3.1}).length,0);
  }
});
