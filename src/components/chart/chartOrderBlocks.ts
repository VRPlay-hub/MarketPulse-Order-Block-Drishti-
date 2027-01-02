import type { OHLCVCandle, OrderBlockZone, TimeFrame } from '../../types/market.ts';
import {
  detectOrderBlocks,
  evaluateFvgLifecycle,
  type OrderBlockDetectionOptions
} from '../../utils/calculations.ts';

/**
 * Chart-only wrapper that preserves PROVISIONAL_INTRABAR on order blocks whose
 * formation or displacement relies on the last available intraday candle while
 * awaitingIntradaySlot reports a missing next slot. Also prevents that last bar
 * from producing confirmed FVG lifecycle transitions until the next slot arrives.
 * Uses the caller's exact awaitingSlot state (same broker timestamp and session
 * as the chart status banner). Never mutates broker bars, scanner output, or
 * detection thresholds.
 */
export function detectChartOrderBlocks(
  candles: OHLCVCandle[],
  options: OrderBlockDetectionOptions & { timeframe: TimeFrame },
  awaitingSlot: string | null
): OrderBlockZone[] {
  const zones = detectOrderBlocks(candles, options);
  if (!awaitingSlot || candles.length === 0 || zones.length === 0) {
    return zones;
  }

  const lastCandle = candles[candles.length - 1];
  const indexByTimestamp = new Map<string, number>();
  for (let i = 0; i < candles.length; i++) {
    indexByTimestamp.set(candles[i].timestamp, i);
  }

  return zones.map(ob => {
    let nextOb = ob;

    if (
      ob.fairValueGap &&
      (ob.fairValueGap.lastTouchTime === lastCandle.timestamp ||
        ob.fairValueGap.filledTime === lastCandle.timestamp)
    ) {
      const formationIdx = indexByTimestamp.get(ob.formationTime);
      if (formationIdx !== undefined && formationIdx + 3 < candles.length) {
        const fvgDirection = ob.direction === 'BULLISH_DEMAND' ? 'BULLISH' : 'BEARISH';
        nextOb = {
          ...nextOb,
          fairValueGap: evaluateFvgLifecycle(
            { high: ob.fairValueGap.high, low: ob.fairValueGap.low, size: ob.fairValueGap.size },
            fvgDirection,
            candles.slice(formationIdx + 3),
            { treatLastBarAsDeveloping: true }
          )
        };
      }
    }

    if (
      nextOb.confirmationStatus === 'PROVISIONAL_INTRABAR' ||
      (nextOb.formationTime !== lastCandle.timestamp && nextOb.confirmationTime !== lastCandle.timestamp)
    ) {
      return nextOb;
    }

    return {
      ...nextOb,
      confirmationStatus: 'PROVISIONAL_INTRABAR',
      explanation: nextOb.explanation
        .replace(' confirmed ', ' provisional ')
        .replace(/\.$/, ` (awaiting ${awaitingSlot} IST bar — last bar may still change).`)
    };
  });
}
