import type { OHLCVCandle, OrderBlockZone, TimeFrame } from '../../types/market.ts';
import { detectOrderBlocks, type OrderBlockDetectionOptions } from '../../utils/calculations.ts';

/**
 * Chart-only wrapper that preserves PROVISIONAL_INTRABAR on order blocks whose
 * formation or displacement relies on the last available intraday candle while
 * awaitingIntradaySlot reports a missing next slot.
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
  return zones.map(ob => {
    if (
      ob.confirmationStatus === 'PROVISIONAL_INTRABAR' ||
      (ob.formationTime !== lastCandle.timestamp && ob.confirmationTime !== lastCandle.timestamp)
    ) {
      return ob;
    }
    return {
      ...ob,
      confirmationStatus: 'PROVISIONAL_INTRABAR',
      explanation: ob.explanation
        .replace(' confirmed ', ' provisional ')
        .replace(/\.$/, ` (awaiting ${awaitingSlot} IST bar — last bar may still change).`)
    };
  });
}
