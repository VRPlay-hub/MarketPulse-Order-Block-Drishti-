import { test, expect } from 'bun:test';
import { awaitingIntradaySlot, mergeCandlesPreserveCompleted, computeCandleUpdatePlan } from './marketSync.ts';
import { detectOrderBlocks } from './calculations.ts';

const ms = (time: string) => Date.parse('2026-03-10T' + time + '+05:30');
const start = ms('09:15:00') / 1000;

test('only report missing regular-session slots at the checked instant', () => {
  expect(awaitingIntradaySlot('15M',start-86400,ms('09:15:00'),'OPEN')).toBe('09:15');
  expect(awaitingIntradaySlot('15M',start,ms('09:29:59'),'OPEN')).toBeNull();
  expect(awaitingIntradaySlot('15M',start,ms('09:30:00'),'OPEN')).toBe('09:30');
  expect(awaitingIntradaySlot('15M',start+900,ms('09:31:19'),'OPEN')).toBeNull();
  expect(awaitingIntradaySlot('1H',start,ms('15:29:59'),'OPEN')).toBe('15:15');
  expect(awaitingIntradaySlot('4H',start,ms('13:15:00'),'OPEN')).toBe('13:15');
  expect(awaitingIntradaySlot('4H',start,ms('15:30:00'),'OPEN')).toBeNull();
  for (const state of ['PRE_OPEN','CLOSED','HOLIDAY','WEEKEND','DATA_UNAVAILABLE'])
    expect(awaitingIntradaySlot('15M',start,ms('11:15:00'),state)).toBeNull();
  for (const tf of ['1D','1W'] as const)
    expect(awaitingIntradaySlot(tf,start,ms('14:00:00'),'OPEN')).toBeNull();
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
  expect(merged.map(c=>[c.close,c.volume,c.isDeveloping])).toEqual([[102,130,false],[103,100,true]]);
  const point = (b: ReturnType<typeof bar>) => ({...b,time:b.timeUnix});
  expect(computeCandleUpdatePlan(previous.map(point),merged.map(point))).toEqual({type:'SET_DATA',reason:'history_changed'});
});

test('bullish and bearish gaps use wick boundaries and body displacement', () => {
  const bars = [bar(0,99,100),bar(1,100,101),bar(2,101,100),bar(3,100,110),bar(4,110,111)];
  // Bodies average 2.8. True ranges are deliberately different.
  for (const mirror of [false,true]) {
    const series = mirror ? bars.map(b=>({...b,open:200-b.open,close:200-b.close,high:200-b.low,low:200-b.high})) : bars;
    const [zone] = detectOrderBlocks(series);
    expect(zone.direction).toBe(mirror?'BEARISH_SUPPLY':'BULLISH_DEMAND');
    expect(zone.meanThreshold).toBe(mirror?99.5:100.5);
    expect(zone.fairValueGap).toEqual(mirror?{low:91,high:98,size:7}:{low:102,high:109,size:7});
    expect(zone.explanation).toContain('3.6× average body');
    expect(detectOrderBlocks(series,{displacementMultiplier:3.6})).toHaveLength(0);
  }
});
