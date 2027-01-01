import test from 'node:test';
import assert from 'node:assert/strict';
import type { OHLCVCandle } from '../../types/market.ts';
import { detectOrderBlocks } from '../../utils/calculations.ts';
import { awaitingIntradaySlot, mergeCandlesPreserveCompleted } from '../../utils/marketSync.ts';
import { detectChartOrderBlocks } from './chartOrderBlocks.ts';

const istMs = (iso: string) => Date.parse(`${iso}+05:30`);
const istUnix = (iso: string) => Math.floor(istMs(iso) / 1000);

function makeCandle(
  iso: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
  extra?: Partial<OHLCVCandle>
): OHLCVCandle {
  return {
    timestamp: iso.replace('T', ' '),
    timeUnix: istUnix(iso),
    open,
    high,
    low,
    close,
    volume,
    ...extra
  };
}

function buildBaseSeries(): OHLCVCandle[] {
  return [
    makeCandle('2026-03-09T14:15:00', 100, 101.5, 99.5, 101, 1000),
    makeCandle('2026-03-09T14:30:00', 101, 102.5, 100.5, 102, 1000),
    // Older independent Bull OB: 2026-03-09 14:45 formation + 15:00 displacement
    makeCandle('2026-03-09T14:45:00', 102, 102.5, 99.5, 100, 900),
    makeCandle('2026-03-09T15:00:00', 100, 108.5, 99.8, 108, 2200),
    makeCandle('2026-03-09T15:15:00', 108, 109.5, 107.5, 109, 1000),
    makeCandle('2026-03-10T09:15:00', 109, 110.5, 108.5, 110, 1000),
    // Latest Bull OB: 2026-03-10 09:30 formation + 09:45 displacement
    makeCandle('2026-03-10T09:30:00', 110, 110.5, 107.5, 108, 950),
    makeCandle('2026-03-10T09:45:00', 108, 116.5, 107.8, 116, 2500, { isDeveloping: true, isComplete: false })
  ];
}

test('Phase 11 chart OB: preserves PROV across awaiting 10:00 slot & revision, leaves older zone unchanged, restores on new bar', () => {
  const base = buildBaseSeries();
  const options = {
    symbol: 'RELIANCE',
    timeframe: '15M' as const,
    zoneType: 'FULL_CANDLE' as const,
    displacementMultiplier: 1.4,
    requireBreakOfStructure: true
  };

  // 1. 09:59:53 IST — 09:45 is still developing -> latest OB is PROV, older OB is CONFIRMED
  const at095953 = mergeCandlesPreserveCompleted(base, [], '15M', {
    nowMs: istMs('2026-03-10T09:59:53'),
    sessionState: 'MARKET_OPEN'
  });
  const awaiting095953 = awaitingIntradaySlot('15M', at095953.at(-1)!.timeUnix, istMs('2026-03-10T09:59:53'), 'MARKET_OPEN');
  assert.equal(awaiting095953, null);
  const obs095953 = detectChartOrderBlocks(at095953, options, awaiting095953);
  assert.equal(obs095953.length, 2);
  assert.equal(obs095953[0].confirmationStatus, 'CONFIRMED');
  assert.equal(obs095953[1].confirmationStatus, 'PROVISIONAL_INTRABAR');
  const olderSnapshot = structuredClone(obs095953[0]);

  // 2. 10:00:03 IST — 09:45 unchanged, 10:00 bar missing -> banner shows AWAITING 10:00 IST BAR
  const unchanged0945 = { ...base[base.length - 1], isDeveloping: undefined, isComplete: undefined };
  const at100003 = mergeCandlesPreserveCompleted(at095953, [unchanged0945], '15M', {
    nowMs: istMs('2026-03-10T10:00:03'),
    sessionState: 'MARKET_OPEN'
  });
  const beforeCandleSnapshot = structuredClone(at100003);
  const awaiting100003 = awaitingIntradaySlot('15M', at100003.at(-1)!.timeUnix, istMs('2026-03-10T10:00:03'), 'MARKET_OPEN');
  assert.equal(awaiting100003, '10:00');

  const rawObs100003 = detectOrderBlocks(at100003, options);
  assert.equal(rawObs100003[1].confirmationStatus, 'CONFIRMED'); // underlying scanner/detector untouched

  const obs100003 = detectChartOrderBlocks(at100003, options, awaiting100003);
  assert.deepEqual(at100003, beforeCandleSnapshot); // broker bars not mutated
  assert.deepEqual(obs100003[0], olderSnapshot); // older independent zone strictly unchanged
  assert.equal(obs100003[1].confirmationStatus, 'PROVISIONAL_INTRABAR');
  assert.ok(obs100003[1].explanation.includes('provisional BOS'));
  assert.ok(obs100003[1].explanation.includes('awaiting 10:00 IST bar'));

  // 3. 10:00:13 IST — 09:45 close and volume revised while 10:00 bar is still missing
  const revised0945 = makeCandle('2026-03-10T09:45:00', 108, 116.5, 107.8, 115.5, 3100);
  const at100013 = mergeCandlesPreserveCompleted(at100003, [revised0945], '15M', {
    nowMs: istMs('2026-03-10T10:00:13'),
    sessionState: 'MARKET_OPEN'
  });
  const awaiting100013 = awaitingIntradaySlot('15M', at100013.at(-1)!.timeUnix, istMs('2026-03-10T10:00:13'), 'MARKET_OPEN');
  assert.equal(awaiting100013, '10:00');

  const obs100013 = detectChartOrderBlocks(at100013, options, awaiting100013);
  assert.deepEqual(obs100013[0], olderSnapshot);
  assert.equal(obs100013[1].confirmationStatus, 'PROVISIONAL_INTRABAR');
  assert.equal(obs100013[1].volumeSpikeRatio, Number((3100 / 950).toFixed(2)));

  // 4. 10:00:23 IST — 10:00 bar arrives -> normal evaluation restores CONFIRMED on 09:30/09:45 OB
  const bar1000 = makeCandle('2026-03-10T10:00:00', 115.5, 117, 115, 116.2, 600);
  const at100023 = mergeCandlesPreserveCompleted(at100013, [revised0945, bar1000], '15M', {
    nowMs: istMs('2026-03-10T10:00:23'),
    sessionState: 'MARKET_OPEN'
  });
  const awaiting100023 = awaitingIntradaySlot('15M', at100023.at(-1)!.timeUnix, istMs('2026-03-10T10:00:23'), 'MARKET_OPEN');
  assert.equal(awaiting100023, null);

  const rawObs100023 = detectOrderBlocks(at100023, options);
  const obs100023 = detectChartOrderBlocks(at100023, options, awaiting100023);
  assert.deepEqual(obs100023[0], rawObs100023[0]);
  assert.equal(obs100023[0].confirmationStatus, 'CONFIRMED');
  assert.equal(obs100023[1].confirmationStatus, 'CONFIRMED');
  assert.ok(!obs100023[1].explanation.includes('awaiting 10:00 IST bar'));

  // 5. Same broker timestamp with non-open session -> awaitingSlot is null -> agrees with banner (CONFIRMED)
  const awaitingClosed = awaitingIntradaySlot('15M', at100003.at(-1)!.timeUnix, istMs('2026-03-10T10:00:03'), 'MARKET_CLOSED');
  assert.equal(awaitingClosed, null);
  const obsClosed = detectChartOrderBlocks(at100003, options, awaitingClosed);
  assert.equal(obsClosed[1].confirmationStatus, 'CONFIRMED');
});
