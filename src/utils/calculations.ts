import type {
  OHLCVCandle,
  OrderBlockZone,
  OrderBlockType,
  OrderBlockFvg,
  FvgLifecycleStatus,
  ScoreStatus,
  LiquidityLevel,
  ScoringWeights,
  StockScoreBreakdown,
  MarketDirection,
  JournalTrade,
  TimeFrame
} from '../types/market.js';
import { formatISTDateISO } from './marketFormat.ts';
import { normalizeSessionLifecycleState } from './marketSync.ts';

/**
 * Calculates percentage change between current price and previous close.
 * Returns 0 if previousClose is invalid or zero.
 */
export function calculatePercentageChange(currentPrice: number, previousClose: number): number {
  if (!previousClose || previousClose <= 0 || isNaN(currentPrice) || isNaN(previousClose)) {
    return 0;
  }
  const pct = ((currentPrice - previousClose) / previousClose) * 100;
  return Number(pct.toFixed(2));
}

/**
 * Calculates relative volume compared to a historical baseline.
 */
export function calculateRelativeVolume(currentVolume: number, avgHistoricalVolume: number): number {
  if (!avgHistoricalVolume || avgHistoricalVolume <= 0 || !currentVolume || currentVolume <= 0) {
    return 1.0;
  }
  const rvol = currentVolume / avgHistoricalVolume;
  return Number(rvol.toFixed(2));
}

/**
 * Strict relative volume for production analytics.
 * Returns null when volume or historical baseline is missing/invalid instead of substituting 1.0.
 */
export function calculateStrictRelativeVolume(
  currentVolume: number | null | undefined,
  avgHistoricalVolume: number | null | undefined
): number | null {
  if (
    currentVolume === null ||
    currentVolume === undefined ||
    avgHistoricalVolume === null ||
    avgHistoricalVolume === undefined ||
    !Number.isFinite(currentVolume) ||
    !Number.isFinite(avgHistoricalVolume) ||
    avgHistoricalVolume <= 0 ||
    currentVolume < 0
  ) {
    return null;
  }
  return Number((currentVolume / avgHistoricalVolume).toFixed(2));
}

export interface OrderBlockDetectionOptions {
  lookback?: number;
  displacementMultiplier?: number; // threshold compared to average absolute candle body size
  requireBreakOfStructure?: boolean;
  zoneType?: 'BODY_ONLY' | 'FULL_CANDLE' | 'FULL_RANGE';
  symbol?: string;
  timeframe?: TimeFrame;
}

function fvgRatioToStatusAndPercent(ratio: number): { status: FvgLifecycleStatus; fillPercent: number } {
  if (ratio <= 0) return { status: 'OPEN', fillPercent: 0 };
  if (ratio >= 1) return { status: 'FILLED', fillPercent: 100 };
  return {
    status: 'PARTIAL',
    fillPercent: Math.min(99.99, Math.max(0.01, Number((ratio * 100).toFixed(2))))
  };
}

/**
 * Evaluates Fair Value Gap (FVG) lifecycle strictly from subsequent bars (j >= i + 3).
 * - Monotonic directional wick penetration:
 *   - BULLISH: retraces down from `high` toward `low` (`low` touching `high` = 0% / OPEN; reaching/crossing `low` = 100% / FILLED).
 *   - BEARISH: retraces up from `low` toward `high` (`high` touching `low` = 0% / OPEN; reaching/crossing `high` = 100% / FILLED).
 * - Gap-through policy: a bar opening strictly past the far edge (bullish `open < low`, bearish `open > high`)
 *   is treated as FILLED (`fillPercent = 100`, `gapThroughFilled = true`) because price bypassed the entire imbalance.
 * - Developing bars (`isDeveloping === true` or last bar when `treatLastBarAsDeveloping` is set) never become
 *   confirmed lifecycle evidence; they surface only via `provisionalStatus` / `provisionalFillPercent` when deeper.
 */
export function evaluateFvgLifecycle(
  bounds: { high: number; low: number; size: number },
  direction: 'BULLISH' | 'BEARISH',
  subsequentCandles: OHLCVCandle[],
  options?: { treatLastBarAsDeveloping?: boolean }
): OrderBlockFvg {
  const size = Number((bounds.high - bounds.low).toFixed(2));
  const safeSize = bounds.size > 0 ? bounds.size : size;
  const span = bounds.high - bounds.low;

  if (span <= 0 || !subsequentCandles || subsequentCandles.length === 0) {
    return {
      high: bounds.high,
      low: bounds.low,
      size: safeSize,
      status: 'OPEN',
      fillPercent: 0,
      isFilled: false
    };
  }

  let maxConfirmedRatio = 0;
  let maxProvisionalRatio = 0;
  let lastTouchTime: string | undefined;
  let filledTime: string | undefined;
  let gapThroughFilled = false;

  for (let idx = 0; idx < subsequentCandles.length; idx++) {
    const bar = subsequentCandles[idx];
    const isDeveloping =
      bar.isDeveloping === true ||
      Boolean(options?.treatLastBarAsDeveloping && idx === subsequentCandles.length - 1);

    let ratio = 0;
    let barGapThrough = false;

    if (direction === 'BULLISH') {
      if (bar.open < bounds.low) {
        ratio = 1;
        barGapThrough = true;
      } else if (bar.low <= bounds.low) {
        ratio = 1;
      } else if (bar.low < bounds.high) {
        ratio = (bounds.high - bar.low) / span;
      }
    } else {
      if (bar.open > bounds.high) {
        ratio = 1;
        barGapThrough = true;
      } else if (bar.high >= bounds.high) {
        ratio = 1;
      } else if (bar.high > bounds.low) {
        ratio = (bar.high - bounds.low) / span;
      }
    }

    if (ratio > maxProvisionalRatio) {
      maxProvisionalRatio = ratio;
    }

    if (!isDeveloping && ratio > 0) {
      if (ratio >= 1 && maxConfirmedRatio < 1) {
        filledTime = bar.timestamp;
        gapThroughFilled = barGapThrough;
      }
      if (ratio > maxConfirmedRatio) {
        maxConfirmedRatio = ratio;
        lastTouchTime = bar.timestamp;
      }
    }
  }

  const confirmed = fvgRatioToStatusAndPercent(maxConfirmedRatio);
  const result: OrderBlockFvg = {
    high: bounds.high,
    low: bounds.low,
    size: safeSize,
    status: confirmed.status,
    fillPercent: confirmed.fillPercent,
    isFilled: confirmed.status === 'FILLED',
    ...(lastTouchTime ? { lastTouchTime } : {}),
    ...(filledTime ? { filledTime } : {}),
    ...(confirmed.status === 'FILLED' ? { gapThroughFilled } : {})
  };

  if (maxProvisionalRatio > maxConfirmedRatio) {
    const prov = fvgRatioToStatusAndPercent(maxProvisionalRatio);
    result.provisionalStatus = prov.status;
    result.provisionalFillPercent = prov.fillPercent;
  }

  return result;
}

/**
 * Pure rule-based Order Block detection algorithm.
 * Avoids look-ahead bias by calculating confirmations sequentially.
 */
export function detectOrderBlocks(
  candles: OHLCVCandle[],
  options: OrderBlockDetectionOptions = {}
): OrderBlockZone[] {
  if (!candles || candles.length < 5) {
    return [];
  }

  const {
    displacementMultiplier = 1.6,
    requireBreakOfStructure = true,
    zoneType = 'FULL_CANDLE',
    symbol = 'SECURITY',
    timeframe = '1D'
  } = options;

  // Causal baseline policy: at confirmation bar (i + 1), average absolute body sizes
  // ONLY over candles[0 .. i + 1] (or trailing `options.lookback` candles ending at i + 1
  // when explicitly provided). Candles after confirmation bar i + 1 are never inspected
  // for formation, displacement ratio, or BOS decisions.
  const bodySizes = candles.map(c => Math.abs(c.close - c.open));
  const prefixBodySums = new Array<number>(bodySizes.length + 1).fill(0);
  for (let k = 0; k < bodySizes.length; k++) {
    prefixBodySums[k + 1] = prefixBodySums[k] + bodySizes[k];
  }
  const hasExplicitLookback =
    typeof options.lookback === 'number' && Number.isFinite(options.lookback) && options.lookback >= 1;
  const lookbackCount = hasExplicitLookback ? Math.floor(options.lookback!) : 0;

  const getCausalAvgBody = (confirmIdx: number): number => {
    const endExclusive = confirmIdx + 1;
    const startIdx = hasExplicitLookback ? Math.max(0, endExclusive - lookbackCount) : 0;
    const count = endExclusive - startIdx;
    return count > 0 ? (prefixBodySums[endExclusive] - prefixBodySums[startIdx]) / count : 0;
  };

  const zones: OrderBlockZone[] = [];

  for (let i = 2; i < candles.length - 1; i++) {
    const obCandle = candles[i];
    const prevCandle = candles[i - 1];
    const nextCandle = candles[i + 1];
    const forwardCandle2 = i + 2 < candles.length ? candles[i + 2] : null;
    const avgBody = getCausalAvgBody(i + 1);

    // 1. Bullish OB Candidate:
    // A bearish candle (close < open) followed by a sharp bullish displacement candle (close > open)
    const isBearish = obCandle.close < obCandle.open;
    const isNextBullish = nextCandle.close > nextCandle.open;
    const nextCandleDisplacement = (nextCandle.close - nextCandle.open);
    const displacementRatio = avgBody > 0 ? nextCandleDisplacement / avgBody : 1;

    if (isBearish && isNextBullish && displacementRatio >= displacementMultiplier) {
      // Check structure break
      const prevHigh = Math.max(prevCandle.high, obCandle.high);
      const brokeStructure = nextCandle.close > prevHigh;

      if (!requireBreakOfStructure || brokeStructure) {
        const high = zoneType === 'BODY_ONLY' ? Math.max(obCandle.open, obCandle.close) : obCandle.high;
        const low = zoneType === 'BODY_ONLY' ? Math.min(obCandle.open, obCandle.close) : obCandle.low;
        const meanThreshold = Number(((high + low) / 2).toFixed(2));

        // Detect Fair Value Gap (Candle 1 High < Candle 3 Low) and evaluate lifecycle strictly on j >= i + 3
        let fvg: OrderBlockFvg | undefined = undefined;
        if (forwardCandle2 && forwardCandle2.low > obCandle.high) {
          const fvgSize = Number((forwardCandle2.low - obCandle.high).toFixed(2));
          if (fvgSize > 0) {
            fvg = evaluateFvgLifecycle(
              { high: forwardCandle2.low, low: obCandle.high, size: fvgSize },
              'BULLISH',
              candles.slice(i + 3)
            );
          }
        }

        // Structure classification: BOS vs CHOCH
        const isReversal = prevCandle.close < prevCandle.open && prevCandle.low < obCandle.low;
        const structureType = isReversal ? 'CHOCH' : 'BOS';

        // Check if later candles retested or invalidated this zone
        let status: 'FRESH' | 'TESTED' | 'MITIGATED' | 'INVALIDATED' = 'FRESH';
        let retestCount = 0;

        for (let j = i + 2; j < candles.length; j++) {
          const testCandle = candles[j];
          // Invalidation: candle closes strictly below low of bullish OB
          if (testCandle.close < low) {
            status = 'INVALIDATED';
            break;
          }
          // Penetration test (includes full-zone wick-through that reclaims at/above low)
          if (testCandle.low <= high && testCandle.high >= low) {
            retestCount++;
            if (testCandle.low <= meanThreshold) {
              status = 'MITIGATED';
            } else if (status === 'FRESH') {
              status = 'TESTED';
            }
          }
        }

        if (status !== 'INVALIDATED') {
          const volSpike = Number((nextCandle.volume / (obCandle.volume || 1)).toFixed(2));

          // Quality Score: 0 - 100
          let quality = 50;
          if (fvg) quality += 15;
          if (brokeStructure) quality += 15;
          if (volSpike >= 1.5) quality += 10;
          if (displacementRatio >= 2.0) quality += 10;
          if (retestCount >= 2) quality -= 15;
          quality = Math.max(10, Math.min(99, quality));

          const isProvisional = Boolean(obCandle.isDeveloping || nextCandle.isDeveloping);
          zones.push({
            id: `OB-${symbol}-${obCandle.timestamp}-BULL`,
            symbol,
            timeframe,
            direction: 'BULLISH_DEMAND',
            high: Number(high.toFixed(2)),
            low: Number(low.toFixed(2)),
            meanThreshold,
            formationTime: obCandle.timestamp,
            confirmationTime: nextCandle.timestamp,
            status,
            retestCount,
            displacementPercent: Number(((nextCandle.close - obCandle.close) / obCandle.close * 100).toFixed(2)),
            hasBreakOfStructure: brokeStructure,
            structureType,
            qualityScore: quality,
            zoneBasis: zoneType,
            fairValueGap: fvg,
            volumeSpikeRatio: volSpike,
            ruleVersion: 'v2.0-fvg-structure',
            confirmationStatus: isProvisional ? 'PROVISIONAL_INTRABAR' : 'CONFIRMED',
            explanation: `Bearish candle preceding ${displacementRatio.toFixed(1)}× average body upward displacement with ${brokeStructure ? (isProvisional ? 'provisional ' : 'confirmed ') + structureType : 'momentum expansion'}${fvg ? ' & Fair Value Gap (Rs.' + fvg.size + ')' : ''}${isProvisional ? ' (developing candle — awaiting bar close).' : '.'}`
          });
        }
      }
    }

    // 2. Bearish OB Candidate:
    // A bullish candle (close > open) followed by a sharp bearish displacement candle (close < open)
    const isBullish = obCandle.close > obCandle.open;
    const isNextBearish = nextCandle.close < nextCandle.open;
    const nextDownDisplacement = (nextCandle.open - nextCandle.close);
    const downDisplacementRatio = avgBody > 0 ? nextDownDisplacement / avgBody : 1;

    if (isBullish && isNextBearish && downDisplacementRatio >= displacementMultiplier) {
      const prevLow = Math.min(prevCandle.low, obCandle.low);
      const brokeStructure = nextCandle.close < prevLow;

      if (!requireBreakOfStructure || brokeStructure) {
        const high = zoneType === 'BODY_ONLY' ? Math.max(obCandle.open, obCandle.close) : obCandle.high;
        const low = zoneType === 'BODY_ONLY' ? Math.min(obCandle.open, obCandle.close) : obCandle.low;
        const meanThreshold = Number(((high + low) / 2).toFixed(2));

        // Detect Fair Value Gap (Candle 3 High < Candle 1 Low) and evaluate lifecycle strictly on j >= i + 3
        let fvg: OrderBlockFvg | undefined = undefined;
        if (forwardCandle2 && forwardCandle2.high < obCandle.low) {
          const fvgSize = Number((obCandle.low - forwardCandle2.high).toFixed(2));
          if (fvgSize > 0) {
            fvg = evaluateFvgLifecycle(
              { high: obCandle.low, low: forwardCandle2.high, size: fvgSize },
              'BEARISH',
              candles.slice(i + 3)
            );
          }
        }

        const isReversal = prevCandle.close > prevCandle.open && prevCandle.high > obCandle.high;
        const structureType = isReversal ? 'CHOCH' : 'BOS';

        let status: 'FRESH' | 'TESTED' | 'MITIGATED' | 'INVALIDATED' = 'FRESH';
        let retestCount = 0;

        for (let j = i + 2; j < candles.length; j++) {
          const testCandle = candles[j];
          // Invalidation: candle closes above high of bearish OB
          if (testCandle.close > high) {
            status = 'INVALIDATED';
            break;
          }
          // Penetration test (includes full-zone wick-through that reclaims at/below high)
          if (testCandle.high >= low && testCandle.low <= high) {
            retestCount++;
            if (testCandle.high >= meanThreshold) {
              status = 'MITIGATED';
            } else if (status === 'FRESH') {
              status = 'TESTED';
            }
          }
        }

        if (status !== 'INVALIDATED') {
          const volSpike = Number((nextCandle.volume / (obCandle.volume || 1)).toFixed(2));

          let quality = 50;
          if (fvg) quality += 15;
          if (brokeStructure) quality += 15;
          if (volSpike >= 1.5) quality += 10;
          if (downDisplacementRatio >= 2.0) quality += 10;
          if (retestCount >= 2) quality -= 15;
          quality = Math.max(10, Math.min(99, quality));

          const isProvisional = Boolean(obCandle.isDeveloping || nextCandle.isDeveloping);
          zones.push({
            id: `OB-${symbol}-${obCandle.timestamp}-BEAR`,
            symbol,
            timeframe,
            direction: 'BEARISH_SUPPLY',
            high: Number(high.toFixed(2)),
            low: Number(low.toFixed(2)),
            meanThreshold,
            formationTime: obCandle.timestamp,
            confirmationTime: nextCandle.timestamp,
            status,
            retestCount,
            displacementPercent: Number(((obCandle.close - nextCandle.close) / obCandle.close * 100).toFixed(2)),
            hasBreakOfStructure: brokeStructure,
            structureType,
            qualityScore: quality,
            zoneBasis: zoneType,
            fairValueGap: fvg,
            volumeSpikeRatio: volSpike,
            ruleVersion: 'v2.0-fvg-structure',
            confirmationStatus: isProvisional ? 'PROVISIONAL_INTRABAR' : 'CONFIRMED',
            explanation: `Bullish candle preceding ${downDisplacementRatio.toFixed(1)}× average body downward displacement with ${brokeStructure ? (isProvisional ? 'provisional ' : 'confirmed ') + structureType : 'momentum drop'}${fvg ? ' & Fair Value Gap (Rs.' + fvg.size + ')' : ''}${isProvisional ? ' (developing candle — awaiting bar close).' : '.'}`
          });
        }
      }
    }
  }

  return zones;
}

export interface DailyReferenceResolution {
  prevDayCandle: OHLCVCandle | null;
  currentSessionCandle: OHLCVCandle | null;
  referenceLabel: 'PREV_COMPLETED_SESSION' | 'LATEST_COMPLETED_SESSION_NO_LIVE_BAR' | 'PRIOR_TO_LATEST_SESSION';
  prevDayDateISO: string | null;
  currentSessionDateISO: string | null;
  /** True only when a genuine current-session candle exists to evaluate sweeps against prevDayCandle. */
  canEvaluateSweep: boolean;
}

function extractCandleISTDateISO(candle: OHLCVCandle | null | undefined): string | null {
  if (!candle) return null;
  if (typeof candle.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp.trim())) {
    return candle.timestamp.trim();
  }
  if (typeof candle.timeUnix === 'number' && Number.isFinite(candle.timeUnix) && candle.timeUnix > 0) {
    const iso = formatISTDateISO(candle.timeUnix * 1000);
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  }
  if (typeof candle.timestamp === 'string' && candle.timestamp.trim() !== '') {
    const parsed = Date.parse(candle.timestamp);
    if (Number.isFinite(parsed) && parsed > 0) {
      const iso = formatISTDateISO(parsed);
      return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
    }
  }
  return null;
}

/**
 * Selects the genuine Previous Day High/Low (PDH/PDL) reference candle using IST trading dates.
 * Handles weekends, exchange holidays, missing trading days, and developing vs completed sessions:
 * - Active open session with today's developing candle: uses latest completed session before today, sweeps evaluated against today.
 * - Active open session without today's developing candle: uses latest completed session before today, does NOT reuse prior day's sweep.
 * - Pre-open session: uses latest completed session prior to today, does NOT evaluate sweeps.
 * - Closed/weekend/holiday session: anchors PDH/PDL consistently to the session prior to the chart's latest trading session.
 */
export function resolveDailyReferenceCandles(
  candles: OHLCVCandle[],
  options?: {
    nowMs?: number;
    sessionState?: string | null;
    istDateISO?: string;
  }
): DailyReferenceResolution {
  if (!candles || candles.length === 0) {
    return {
      prevDayCandle: null,
      currentSessionCandle: null,
      referenceLabel: 'PRIOR_TO_LATEST_SESSION',
      prevDayDateISO: null,
      currentSessionDateISO: null,
      canEvaluateSweep: false
    };
  }

  const normalizedState = options?.sessionState ? normalizeSessionLifecycleState(options.sessionState) : null;
  const isActiveOpen = normalizedState === 'MARKET_OPEN';
  const todayIST = options?.istDateISO && /^\d{4}-\d{2}-\d{2}$/.test(options.istDateISO)
    ? options.istDateISO
    : options?.nowMs !== undefined && Number.isFinite(options.nowMs)
    ? formatISTDateISO(options.nowMs)
    : null;

  const dated = candles
    .map(candle => ({ candle, dateISO: extractCandleISTDateISO(candle) }))
    .filter((entry): entry is { candle: OHLCVCandle; dateISO: string } => entry.dateISO !== null)
    .sort((a, b) => a.dateISO.localeCompare(b.dateISO));

  if (dated.length === 0) {
    const latest = candles[candles.length - 1] ?? null;
    const prev = candles.length >= 2 ? candles[candles.length - 2] : null;
    return {
      prevDayCandle: prev,
      currentSessionCandle: latest,
      referenceLabel: 'PRIOR_TO_LATEST_SESSION',
      prevDayDateISO: null,
      currentSessionDateISO: null,
      canEvaluateSweep: Boolean(prev && latest)
    };
  }

  // Deduplicate by IST trading date, preserving the latest candle per trading date
  const byDate = new Map<string, OHLCVCandle>();
  for (const entry of dated) {
    byDate.set(entry.dateISO, entry.candle);
  }
  const uniqueDates = Array.from(byDate.keys()).sort();

  // Active OPEN session: never fall back to candles[length - 2] when today's developing bar is absent
  if (isActiveOpen && todayIST) {
    const todayCandle = byDate.get(todayIST) ?? null;
    const priorDates = uniqueDates.filter(d => d < todayIST);
    const prevDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : null;
    const prevDayCandle = prevDate ? byDate.get(prevDate) ?? null : null;

    if (todayCandle) {
      return {
        prevDayCandle,
        currentSessionCandle: todayCandle,
        referenceLabel: 'PREV_COMPLETED_SESSION',
        prevDayDateISO: prevDate,
        currentSessionDateISO: todayIST,
        canEvaluateSweep: Boolean(prevDayCandle && todayCandle)
      };
    }

    return {
      prevDayCandle,
      currentSessionCandle: null,
      referenceLabel: 'LATEST_COMPLETED_SESSION_NO_LIVE_BAR',
      prevDayDateISO: prevDate,
      currentSessionDateISO: null,
      canEvaluateSweep: false
    };
  }

  // Pre-open session: reference the latest completed session prior to today; no live sweep evaluation
  if (normalizedState === 'PRE_OPEN' && todayIST) {
    const priorDates = uniqueDates.filter(d => d < todayIST);
    const latestCompleted = priorDates.length > 0 ? priorDates[priorDates.length - 1] : null;
    return {
      prevDayCandle: latestCompleted ? byDate.get(latestCompleted) ?? null : null,
      currentSessionCandle: null,
      referenceLabel: 'LATEST_COMPLETED_SESSION_NO_LIVE_BAR',
      prevDayDateISO: latestCompleted,
      currentSessionDateISO: null,
      canEvaluateSweep: false
    };
  }

  // Closed / weekend / holiday / unspecified: consistently reference session prior to chart's latest trading session
  if (uniqueDates.length < 2) {
    const onlyDate = uniqueDates[0] ?? null;
    return {
      prevDayCandle: null,
      currentSessionCandle: onlyDate ? byDate.get(onlyDate) ?? null : null,
      referenceLabel: 'PRIOR_TO_LATEST_SESSION',
      prevDayDateISO: null,
      currentSessionDateISO: onlyDate,
      canEvaluateSweep: false
    };
  }

  const latestDate = uniqueDates[uniqueDates.length - 1];
  const prevDate = uniqueDates[uniqueDates.length - 2];
  const latestCandle = byDate.get(latestDate) ?? null;
  const prevDayCandle = byDate.get(prevDate) ?? null;

  return {
    prevDayCandle,
    currentSessionCandle: latestCandle,
    referenceLabel: 'PRIOR_TO_LATEST_SESSION',
    prevDayDateISO: prevDate,
    currentSessionDateISO: latestDate,
    canEvaluateSweep: Boolean(prevDayCandle && latestCandle)
  };
}

/**
 * Detects liquidity reference levels: Swing Highs/Lows, Previous Day High/Low (IST trading-date-aware), and Sweeps.
 */
export function detectLiquidityLevels(
  candles: OHLCVCandle[],
  symbol: string = 'SECURITY',
  tolerancePct: number = 0.15,
  options?: {
    includePrevBarAsPD?: boolean;
    nowMs?: number;
    sessionState?: string | null;
    istDateISO?: string;
  }
): LiquidityLevel[] {
  if (!candles || candles.length < 3) return [];

  const includePrevBarAsPD = options?.includePrevBarAsPD ?? true;
  const levels: LiquidityLevel[] = [];

  // Previous Day High & Low (only on daily reference series, resolved by IST trading date)
  if (includePrevBarAsPD) {
    const ref = resolveDailyReferenceCandles(candles, {
      nowMs: options?.nowMs,
      sessionState: options?.sessionState,
      istDateISO: options?.istDateISO
    });
    const prevDay = ref.prevDayCandle;
    const currentCandle = ref.currentSessionCandle;

    if (prevDay) {
      const isPdhSwept = Boolean(
        ref.canEvaluateSweep &&
        currentCandle &&
        currentCandle.high > prevDay.high &&
        currentCandle.close <= prevDay.high
      );
      const isPdlSwept = Boolean(
        ref.canEvaluateSweep &&
        currentCandle &&
        currentCandle.low < prevDay.low &&
        currentCandle.close >= prevDay.low
      );

      const dateTag = ref.prevDayDateISO ? ` — ${ref.prevDayDateISO}` : '';
      const sessionSuffix =
        ref.referenceLabel === 'LATEST_COMPLETED_SESSION_NO_LIVE_BAR'
          ? ' (awaiting current session candle)'
          : ref.referenceLabel === 'PRIOR_TO_LATEST_SESSION' && ref.currentSessionDateISO
          ? ` (prior to ${ref.currentSessionDateISO})`
          : '';
      const prefix =
        ref.referenceLabel === 'PRIOR_TO_LATEST_SESSION'
          ? 'Prior session'
          : 'Previous day';

      levels.push({
        id: `LIQ-PDH-${symbol}`,
        symbol,
        levelType: 'PREV_DAY_HIGH',
        price: prevDay.high,
        timestamp: ref.prevDayDateISO || prevDay.timestamp,
        isSwept: isPdhSwept,
        sweptTimestamp: isPdhSwept && currentCandle ? (ref.currentSessionDateISO || currentCandle.timestamp) : undefined,
        description: `${prefix} high (PDH${dateTag}) resistance zone at Rs. ${prevDay.high.toFixed(2)}${sessionSuffix}`,
        status: isPdhSwept ? 'SWEPT' : 'ACTIVE'
      });

      levels.push({
        id: `LIQ-PDL-${symbol}`,
        symbol,
        levelType: 'PREV_DAY_LOW',
        price: prevDay.low,
        timestamp: ref.prevDayDateISO || prevDay.timestamp,
        isSwept: isPdlSwept,
        sweptTimestamp: isPdlSwept && currentCandle ? (ref.currentSessionDateISO || currentCandle.timestamp) : undefined,
        description: `${prefix} low (PDL${dateTag}) buy-side liquidity zone at Rs. ${prevDay.low.toFixed(2)}${sessionSuffix}`,
        status: isPdlSwept ? 'SWEPT' : 'ACTIVE'
      });
    }
  }

  // Scan for swing highs and lows (3-candle pivot)
  for (let i = 2; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];
    const next = candles[i + 1];

    // Swing High
    if (curr.high > prev.high && curr.high > next.high) {
      // Check if price swept this swing high
      let swept = false;
      let sweptTime: string | undefined;
      for (let j = i + 2; j < candles.length; j++) {
        if (candles[j].high > curr.high && candles[j].close < curr.high) {
          swept = true;
          sweptTime = candles[j].timestamp;
          break;
        }
      }

      levels.push({
        id: `LIQ-SH-${curr.timestamp}`,
        symbol,
        levelType: 'SWING_HIGH',
        price: curr.high,
        timestamp: curr.timestamp,
        isSwept: swept,
        sweptTimestamp: sweptTime,
        description: `Swing High at Rs. ${curr.high.toFixed(2)}`,
        status: swept ? 'SWEPT' : 'ACTIVE'
      });
    }

    // Swing Low
    if (curr.low < prev.low && curr.low < next.low) {
      let swept = false;
      let sweptTime: string | undefined;
      for (let j = i + 2; j < candles.length; j++) {
        if (candles[j].low < curr.low && candles[j].close > curr.low) {
          swept = true;
          sweptTime = candles[j].timestamp;
          break;
        }
      }

      levels.push({
        id: `LIQ-SL-${curr.timestamp}`,
        symbol,
        levelType: 'SWING_LOW',
        price: curr.low,
        timestamp: curr.timestamp,
        isSwept: swept,
        sweptTimestamp: sweptTime,
        description: `Swing Low at Rs. ${curr.low.toFixed(2)}`,
        status: swept ? 'SWEPT' : 'ACTIVE'
      });
    }
  }

  return levels;
}

/**
 * Calculates a transparent, rule-based stock strength score (-100 to +100).
 * Incomplete scoring policy: conservative shrinkage toward zero — divides weightedSum by
 * total enabled positive configured weight (no rescaling of partial inputs).
 * Disabled weights (<= 0 or non-finite) are excluded from both numerator and denominator.
 * Genuine zero values (0% momentum, 0x relative volume with valid baseline) count as available.
 */
export function calculateMarketScore(
  params: {
    changePercent: number | null | undefined;
    relativeVolume: number | null | undefined;
    trend: 'STRONG_UP' | 'MODERATE_UP' | 'SIDEWAYS' | 'MODERATE_DOWN' | 'STRONG_DOWN' | null | undefined;
    hasRecentBullishOB: boolean;
    hasRecentBearishOB: boolean;
    hasBullishSweep: boolean;
    hasBearishSweep: boolean;
    hasBOS: boolean;
    hasHistoricalCandles?: boolean;
  },
  weights: ScoringWeights = {
    momentumWeight: 0.25,
    relativeVolumeWeight: 0.20,
    trendWeight: 0.20,
    bosWeight: 0.15,
    orderBlockProximityWeight: 0.10,
    liquiditySweepWeight: 0.10,
  }
): StockScoreBreakdown {
  const supporting: string[] = [];
  const conflicting: string[] = [];

  const positiveWeight = (v: number | null | undefined): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

  const wMomentum = positiveWeight(weights.momentumWeight);
  const wRelVol = positiveWeight(weights.relativeVolumeWeight);
  const wTrend = positiveWeight(weights.trendWeight);
  const wBos = positiveWeight(weights.bosWeight);
  const wOb = positiveWeight(weights.orderBlockProximityWeight);
  const wLiq = positiveWeight(weights.liquiditySweepWeight);

  const hasMomentum = typeof params.changePercent === 'number' && Number.isFinite(params.changePercent);
  const hasCandles = params.hasHistoricalCandles !== false;
  const hasRelVolInput =
    typeof params.relativeVolume === 'number' &&
    Number.isFinite(params.relativeVolume) &&
    params.relativeVolume >= 0;
  const hasTrend = params.trend !== null && params.trend !== undefined;

  // 1. Momentum score (-100 to +100); genuine 0% change is valid and neutral (0)
  const safeChange = hasMomentum ? (params.changePercent as number) : 0;
  let momentumComponent = 0;
  if (hasMomentum) {
    const clampedMomentum = Math.max(-5, Math.min(5, safeChange));
    momentumComponent = (clampedMomentum / 5) * 100;
    if (momentumComponent > 20) supporting.push(`Positive price change (+${Math.abs(safeChange).toFixed(2)}%)`);
    else if (momentumComponent < -20) conflicting.push(`Negative price change (-${Math.abs(safeChange).toFixed(2)}%)`);
  } else {
    conflicting.push('Price change unavailable for momentum scoring');
  }

  // 2. Relative Volume (-100 to +100); genuine <0.7x (incl. 0x) with valid baseline is known zero even without changePercent.
  // Directional RVol (>=0.7x) requires finite changePercent irrespective of momentum weight.
  let rvolScore = 0;
  let rvolAvailable = false;
  if (hasRelVolInput) {
    const rv = params.relativeVolume as number;
    if (rv < 0.7) {
      rvolAvailable = true;
      rvolScore = 0;
      conflicting.push(`Subdued trading volume (${rv}x 20D avg)`);
    } else if (!hasMomentum) {
      rvolAvailable = false;
      rvolScore = 0;
      if (wRelVol > 0) {
        conflicting.push('Price change unavailable to determine relative volume direction');
      }
    } else if (rv > 1.2) {
      rvolAvailable = true;
      rvolScore = safeChange >= 0 ? 80 : -80;
      if (safeChange >= 0) {
        supporting.push(`Elevated relative volume (${rv}x 20D avg)`);
      } else {
        conflicting.push(`Elevated downside volume (${rv}x 20D avg)`);
      }
    } else {
      rvolAvailable = true;
      rvolScore = safeChange >= 0 ? 20 : -20;
    }
  } else if (wRelVol > 0) {
    conflicting.push('20-day volume baseline unavailable');
  }

  // 3. Trend Component
  let trendScore = 0;
  if (hasTrend && params.trend) {
    switch (params.trend) {
      case 'STRONG_UP':
        trendScore = 100;
        supporting.push('Strong structural uptrend (SMA alignment)');
        break;
      case 'MODERATE_UP':
        trendScore = 50;
        supporting.push('Moderate upward trajectory');
        break;
      case 'SIDEWAYS':
        trendScore = 0;
        break;
      case 'MODERATE_DOWN':
        trendScore = -50;
        conflicting.push('Moderate downward slope');
        break;
      case 'STRONG_DOWN':
        trendScore = -100;
        conflicting.push('Strong structural downtrend (SMA alignment)');
        break;
    }
  } else if (wTrend > 0) {
    conflicting.push('Historical candles unavailable for trend classification');
  }

  // 4. BOS (Break of structure): no-BOS with valid candles is known zero even without changePercent.
  // True BOS requires finite changePercent irrespective of momentum weight.
  let bosScore = 0;
  let bosAvailable = false;
  if (hasCandles) {
    if (!params.hasBOS) {
      bosAvailable = true;
      bosScore = 0;
    } else if (!hasMomentum) {
      bosAvailable = false;
      bosScore = 0;
      if (wBos > 0) {
        conflicting.push('Price change unavailable to determine BOS direction');
      }
    } else {
      bosAvailable = true;
      bosScore = safeChange >= 0 ? 90 : -90;
      if (safeChange >= 0) supporting.push('Confirmed rule-based break of structure (BOS)');
      else conflicting.push('Bearish break of structure context (BOS)');
    }
  }

  // 5. Order Block component
  let obScore = 0;
  if (hasCandles) {
    if (params.hasRecentBullishOB && !params.hasRecentBearishOB) {
      obScore = 85;
      supporting.push('Active rule-based demand zone candidate below price');
    } else if (params.hasRecentBearishOB && !params.hasRecentBullishOB) {
      obScore = -85;
      conflicting.push('Active rule-based supply zone candidate above price');
    }
  }

  // 6. Liquidity sweep component
  let liqScore = 0;
  if (hasCandles) {
    if (params.hasBullishSweep) {
      liqScore = 75;
      supporting.push('Bullish swing-low sweep and reclaim');
    } else if (params.hasBearishSweep) {
      liqScore = -75;
      conflicting.push('Bearish swing-high sweep and rejection');
    }
  }

  // Compute genuine data completeness strictly across enabled positive weights
  let availableWeight = 0;
  if (hasMomentum) availableWeight += wMomentum;
  if (rvolAvailable) availableWeight += wRelVol;
  if (hasTrend) availableWeight += wTrend;
  if (bosAvailable) availableWeight += wBos;
  if (hasCandles) availableWeight += wOb + wLiq;

  const totalWeight = wMomentum + wRelVol + wTrend + wBos + wOb + wLiq;
  const dataCompleteness = totalWeight > 0 ? Math.round((availableWeight / totalWeight) * 100) : 0;

  const scoreStatus: ScoreStatus =
    totalWeight <= 0 || availableWeight <= 0
      ? 'UNAVAILABLE'
      : availableWeight >= totalWeight - 1e-9
      ? 'COMPLETE'
      : 'PARTIAL';

  // Conservative shrinkage toward zero: divide weightedSum by total configured positive weight
  // (partial scores are NOT rescaled to ±100 when enabled inputs are missing/invalid).
  const weightedSum =
    (hasMomentum ? momentumComponent * wMomentum : 0) +
    (rvolAvailable ? rvolScore * wRelVol : 0) +
    (hasTrend ? trendScore * wTrend : 0) +
    (bosAvailable ? bosScore * wBos : 0) +
    (hasCandles ? obScore * wOb : 0) +
    (hasCandles ? liqScore * wLiq : 0);

  const normalizedScore = totalWeight > 0 && availableWeight > 0 ? weightedSum / totalWeight : 0;
  const totalScore = Math.max(-100, Math.min(100, Math.round(normalizedScore)));

  let direction: MarketDirection = 'NEUTRAL';
  if (scoreStatus !== 'UNAVAILABLE') {
    if (totalScore >= 20) direction = 'BULLISH';
    else if (totalScore <= -20) direction = 'BEARISH';
  }

  return {
    totalScore,
    momentumComponent: Math.round(momentumComponent),
    relativeVolumeComponent: Math.round(rvolScore),
    trendComponent: Math.round(trendScore),
    bosComponent: Math.round(bosScore),
    orderBlockComponent: Math.round(obScore),
    liquidityComponent: Math.round(liqScore),
    direction,
    supportingSignals: supporting,
    conflictingSignals: conflicting,
    dataCompleteness,
    scoreStatus,
    isNeutralSupported: scoreStatus === 'COMPLETE' && direction === 'NEUTRAL',
    availableWeight: Number(availableWeight.toFixed(4)),
    totalConfiguredWeight: Number(totalWeight.toFixed(4))
  };
}

/**
 * Classifies price trend strictly from genuine historical closing prices.
 */
export function deriveTrendFromCandles(
  candles: OHLCVCandle[]
): 'STRONG_UP' | 'MODERATE_UP' | 'SIDEWAYS' | 'MODERATE_DOWN' | 'STRONG_DOWN' | null {
  if (!candles || candles.length < 10) return null;

  const closes = candles.map(c => c.close);
  const latestClose = closes[closes.length - 1];
  const smaShortPeriod = Math.min(10, closes.length);
  const smaLongPeriod = Math.min(20, closes.length);

  const smaShort = closes.slice(-smaShortPeriod).reduce((s, v) => s + v, 0) / smaShortPeriod;
  const smaLong = closes.slice(-smaLongPeriod).reduce((s, v) => s + v, 0) / smaLongPeriod;

  if (smaLong <= 0) return null;

  const priceVsLong = ((latestClose - smaLong) / smaLong) * 100;
  const shortVsLong = ((smaShort - smaLong) / smaLong) * 100;

  if (latestClose > smaShort && smaShort > smaLong && priceVsLong >= 2.5 && shortVsLong >= 0.8) {
    return 'STRONG_UP';
  }
  if (latestClose > smaLong && shortVsLong >= 0) {
    return 'MODERATE_UP';
  }
  if (latestClose < smaShort && smaShort < smaLong && priceVsLong <= -2.5 && shortVsLong <= -0.8) {
    return 'STRONG_DOWN';
  }
  if (latestClose < smaLong && shortVsLong <= 0) {
    return 'MODERATE_DOWN';
  }
  return 'SIDEWAYS';
}

/**
 * Calculates daily range volatility percentage (average (high-low)/close * 100) from real candles.
 */
export function calculateHistoricalVolatilityPercent(candles: OHLCVCandle[], lookback = 14): number {
  if (!candles || candles.length < 2) return 0;
  const slice = candles.slice(-Math.min(lookback, candles.length));
  const sum = slice.reduce((acc, c) => acc + (c.close > 0 ? ((c.high - c.low) / c.close) * 100 : 0), 0);
  return Number((sum / slice.length).toFixed(2));
}

export interface DerivedCandleAnalytics {
  analyticsAvailable: boolean;
  candlesAvailable: boolean;
  candleCount: number;
  avgVolume20D: number;
  relativeVolume: number;
  volatilityPercent: number;
  trend: 'STRONG_UP' | 'MODERATE_UP' | 'SIDEWAYS' | 'MODERATE_DOWN' | 'STRONG_DOWN';
  bias: MarketDirection;
  score: StockScoreBreakdown;
  activeOrderBlocks: OrderBlockZone[];
  liquidityLevels: LiquidityLevel[];
  analyticsNotice?: string;
}

export interface RelativeVolumeBaselineResult {
  avgVolume20D: number;
  sessionCount: number;
  measuredDateISO: string | null;
  excludedMeasuredSession: boolean;
  excludedInvalidCount: number;
}

/**
 * Resolves the trailing up-to-20 completed trading-session volume baseline using IST trading dates.
 * - Deduplicates daily candles by IST date (latest entry wins).
 * - Excludes the measured session itself (from quoteTimestampMs in IST, active session date, or latest bar).
 * - Excludes developing bars and invalid/non-finite/non-positive volumes without manufacturing zeros.
 */
export function resolveRelativeVolumeBaseline(
  candles: OHLCVCandle[],
  options?: {
    nowMs?: number;
    sessionState?: string | null;
    istDateISO?: string;
    quoteTimestampMs?: number | null;
  }
): RelativeVolumeBaselineResult {
  if (!candles || candles.length === 0) {
    return {
      avgVolume20D: 0,
      sessionCount: 0,
      measuredDateISO: null,
      excludedMeasuredSession: false,
      excludedInvalidCount: 0
    };
  }

  const normalizedState = options?.sessionState ? normalizeSessionLifecycleState(options.sessionState) : null;
  const todayIST =
    options?.istDateISO && /^\d{4}-\d{2}-\d{2}$/.test(options.istDateISO)
      ? options.istDateISO
      : options?.nowMs !== undefined && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? formatISTDateISO(options.nowMs)
      : null;

  const quoteDateISO =
    typeof options?.quoteTimestampMs === 'number' &&
    Number.isFinite(options.quoteTimestampMs) &&
    options.quoteTimestampMs > 0
      ? (() => {
          const iso = formatISTDateISO(options.quoteTimestampMs);
          return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
        })()
      : null;

  const dated = candles
    .map(candle => ({ candle, dateISO: extractCandleISTDateISO(candle) }))
    .filter((entry): entry is { candle: OHLCVCandle; dateISO: string } => entry.dateISO !== null)
    .sort((a, b) => a.dateISO.localeCompare(b.dateISO));

  let candidateCandles: OHLCVCandle[];
  let measuredDateISO: string | null = quoteDateISO || todayIST;
  let excludedMeasuredSession = false;

  if (dated.length > 0) {
    const byDate = new Map<string, OHLCVCandle>();
    for (const entry of dated) {
      byDate.set(entry.dateISO, entry.candle);
    }
    const uniqueDates = Array.from(byDate.keys()).sort();
    const latestDate = uniqueDates[uniqueDates.length - 1];

    measuredDateISO =
      quoteDateISO ||
      ((normalizedState === 'MARKET_OPEN' || normalizedState === 'PRE_OPEN') && todayIST
        ? todayIST
        : latestDate);

    const priorDates = uniqueDates.filter(d => d < measuredDateISO!);
    excludedMeasuredSession = uniqueDates.some(d => d >= measuredDateISO!);
    candidateCandles = priorDates.map(d => byDate.get(d)!).filter(c => c.isDeveloping !== true);
  } else {
    candidateCandles = candles.filter(c => c.isDeveloping !== true);
  }

  let excludedInvalidCount = 0;
  const validCompletedVolumes: number[] = [];
  for (const c of candidateCandles) {
    if (typeof c.volume === 'number' && Number.isFinite(c.volume) && c.volume > 0) {
      validCompletedVolumes.push(c.volume);
    } else {
      excludedInvalidCount++;
    }
  }

  const volSlice = validCompletedVolumes.slice(-20);
  const avgVolRaw =
    volSlice.length > 0 ? volSlice.reduce((acc, v) => acc + v, 0) / volSlice.length : 0;

  return {
    avgVolume20D: Math.round(avgVolRaw),
    sessionCount: volSlice.length,
    measuredDateISO,
    excludedMeasuredSession,
    excludedInvalidCount
  };
}

/**
 * Shared pure analytical engine used identically for historical analysis, CSV imports, and live production quotes.
 * Never fabricates mock metrics when candles are missing or insufficient.
 */
export function deriveStockAnalyticsFromCandles(params: {
  symbol: string;
  currentVolume: number;
  changePercent: number;
  candles: OHLCVCandle[];
  nowMs?: number;
  sessionState?: string | null;
  istDateISO?: string;
  quoteTimestampMs?: number | null;
}): DerivedCandleAnalytics {
  const { symbol, currentVolume, changePercent, candles, nowMs, sessionState, istDateISO, quoteTimestampMs } = params;

  if (!candles || candles.length === 0) {
    return {
      analyticsAvailable: false,
      candlesAvailable: false,
      candleCount: 0,
      avgVolume20D: 0,
      relativeVolume: 0,
      volatilityPercent: 0,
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
        conflictingSignals: ['Historical candles unavailable — structural analytics withheld'],
        dataCompleteness: 0,
        scoreStatus: 'UNAVAILABLE',
        isNeutralSupported: false,
        availableWeight: 0,
        totalConfiguredWeight: 1
      },
      activeOrderBlocks: [],
      liquidityLevels: [],
      analyticsNotice: 'Historical OHLCV candles unavailable; scores, order blocks, and liquidity levels are not computed.'
    };
  }

  const volumeBaseline = resolveRelativeVolumeBaseline(candles, {
    nowMs,
    sessionState,
    istDateISO,
    quoteTimestampMs
  });
  const avgVolume20D = volumeBaseline.avgVolume20D;
  const strictRelVol = calculateStrictRelativeVolume(currentVolume, avgVolume20D);
  const volatilityPercent = calculateHistoricalVolatilityPercent(candles, 14);
  const trendRaw = deriveTrendFromCandles(candles);

  const activeOrderBlocks = detectOrderBlocks(candles, { symbol, timeframe: '1D' });
  const liquidityLevels = detectLiquidityLevels(candles, symbol, 0.15, {
    includePrevBarAsPD: true,
    nowMs,
    sessionState,
    istDateISO
  });

  const hasBullOB = activeOrderBlocks.some(o => o.direction === 'BULLISH_DEMAND' && o.status !== 'INVALIDATED');
  const hasBearOB = activeOrderBlocks.some(o => o.direction === 'BEARISH_SUPPLY' && o.status !== 'INVALIDATED');
  const hasBullSweep = liquidityLevels.some(l => l.isSwept && l.levelType.includes('LOW'));
  const hasBearSweep = liquidityLevels.some(l => l.isSwept && l.levelType.includes('HIGH'));
  const hasBOS = activeOrderBlocks.some(o => o.hasBreakOfStructure);

  const score = calculateMarketScore({
    changePercent,
    relativeVolume: strictRelVol,
    trend: trendRaw,
    hasRecentBullishOB: hasBullOB,
    hasRecentBearishOB: hasBearOB,
    hasBullishSweep: hasBullSweep,
    hasBearishSweep: hasBearSweep,
    hasBOS,
    hasHistoricalCandles: candles.length >= 5
  });

  const analyticsAvailable = candles.length >= 5;

  return {
    analyticsAvailable,
    candlesAvailable: true,
    candleCount: candles.length,
    avgVolume20D,
    relativeVolume: strictRelVol ?? 0,
    volatilityPercent,
    trend: trendRaw ?? 'SIDEWAYS',
    bias: analyticsAvailable ? score.direction : 'NEUTRAL',
    score,
    activeOrderBlocks,
    liquidityLevels,
    analyticsNotice: analyticsAvailable
      ? undefined
      : `Only ${candles.length} historical candle(s) available; minimum 5 required for order block & trend analytics.`
  };
}

/**
 * Calculates trade performance metrics with zero-division protection.
 */
export function calculateJournalMetrics(trades: JournalTrade[]) {
  if (!trades || trades.length === 0) {
    return {
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      breakevenTrades: 0,
      winRate: 0,
      grossPnL: 0,
      netPnL: 0,
      totalBrokerage: 0,
      averageWin: 0,
      averageLoss: 0,
      profitFactor: 0,
      maxDrawdownPercent: 0,
      winLossRatio: 0
    };
  }

  let totalGross = 0;
  let totalNet = 0;
  let totalBrokerage = 0;
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfitSum = 0;
  let grossLossSum = 0;

  // Track equity curve for max drawdown
  let runningNet = 0;
  let peakEquity = 0;
  let maxDrawdownAmount = 0;

  for (const t of trades) {
    totalGross += t.grossPnL;
    totalNet += t.netPnL;
    totalBrokerage += t.brokerageFees;

    if (t.netPnL > 0) {
      wins++;
      grossProfitSum += t.netPnL;
    } else if (t.netPnL < 0) {
      losses++;
      grossLossSum += Math.abs(t.netPnL);
    } else {
      breakeven++;
    }

    runningNet += t.netPnL;
    if (runningNet > peakEquity) {
      peakEquity = runningNet;
    }
    const currentDrawdown = peakEquity - runningNet;
    if (currentDrawdown > maxDrawdownAmount) {
      maxDrawdownAmount = currentDrawdown;
    }
  }

  const winRate = trades.length > 0 ? Number(((wins / trades.length) * 100).toFixed(1)) : 0;
  const averageWin = wins > 0 ? Number((grossProfitSum / wins).toFixed(2)) : 0;
  const averageLoss = losses > 0 ? Number((grossLossSum / losses).toFixed(2)) : 0;
  const profitFactor = grossLossSum > 0 ? Number((grossProfitSum / grossLossSum).toFixed(2)) : (grossProfitSum > 0 ? 999 : 0);
  const winLossRatio = averageLoss > 0 ? Number((averageWin / averageLoss).toFixed(2)) : 0;

  // Drawdown percentage relative to peak or 100k nominal portfolio
  const baseCapital = 100000;
  const maxDrawdownPercent = Number(((maxDrawdownAmount / (baseCapital + Math.max(0, peakEquity))) * 100).toFixed(2));

  return {
    totalTrades: trades.length,
    winningTrades: wins,
    losingTrades: losses,
    breakevenTrades: breakeven,
    winRate,
    grossPnL: Number(totalGross.toFixed(2)),
    netPnL: Number(totalNet.toFixed(2)),
    totalBrokerage: Number(totalBrokerage.toFixed(2)),
    averageWin,
    averageLoss,
    profitFactor,
    maxDrawdownPercent,
    winLossRatio
  };
}

/**
 * Calculates a single trade outcome and gross/net profit.
 */
export function calculateTradePnL(
  direction: 'LONG' | 'SHORT',
  entryPrice: number,
  exitPrice: number,
  quantity: number,
  brokerageFees: number
): { grossPnL: number; netPnL: number; returnPercent: number; outcome: 'WIN' | 'LOSS' | 'BREAKEVEN' } {
  if (entryPrice <= 0 || quantity <= 0) {
    return { grossPnL: 0, netPnL: 0, returnPercent: 0, outcome: 'BREAKEVEN' };
  }

  const priceDiff = direction === 'LONG' ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
  const grossPnL = Number((priceDiff * quantity).toFixed(2));
  const netPnL = Number((grossPnL - (brokerageFees || 0)).toFixed(2));
  const capitalDeployed = entryPrice * quantity;
  const returnPercent = capitalDeployed > 0 ? Number(((netPnL / capitalDeployed) * 100).toFixed(2)) : 0;

  let outcome: 'WIN' | 'LOSS' | 'BREAKEVEN' = 'BREAKEVEN';
  if (netPnL > 1) outcome = 'WIN';
  else if (netPnL < -1) outcome = 'LOSS';

  return { grossPnL, netPnL, returnPercent, outcome };
}

/**
 * Aggregates daily candles to higher timeframes (1D -> 1W).
 * Never fabricates synthetic intraday candles (15M, 1H, 4H) from daily data; returns [] for sub-daily targets.
 */
export function aggregateCandlesToTimeframe(
  candles: OHLCVCandle[],
  targetTimeframe: TimeFrame
): OHLCVCandle[] {
  if (!candles || candles.length === 0) return [];
  if (targetTimeframe === '1D') return [...candles];

  // Weekly Aggregation using deterministic UTC calendar week numbers
  if (targetTimeframe === '1W') {
    const weeklyCandles: OHLCVCandle[] = [];
    let currentWeekKey = '';
    let tempCandles: OHLCVCandle[] = [];

    const getISOWeekKey = (date: Date) => {
      const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
      const dayNum = d.getUTCDay() || 7;
      d.setUTCDate(d.getUTCDate() + 4 - dayNum);
      const isoYear = d.getUTCFullYear();
      const yearStart = new Date(Date.UTC(isoYear, 0, 1));
      const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
      return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
    };

    const flushWeek = (group: OHLCVCandle[]) => {
      if (group.length === 0) return;
      const first = group[0];
      const last = group[group.length - 1];
      let high = -Infinity;
      let low = Infinity;
      let vol = 0;
      for (const tc of group) {
        if (tc.high > high) high = tc.high;
        if (tc.low < low) low = tc.low;
        vol += tc.volume;
      }
      weeklyCandles.push({
        timestamp: first.timestamp,
        timeUnix: first.timeUnix,
        open: first.open,
        high: Number(high.toFixed(2)),
        low: Number(low.toFixed(2)),
        close: last.close,
        volume: vol
      });
    };

    for (const c of candles) {
      const parsed = c.timeUnix ? new Date(c.timeUnix * 1000) : new Date(c.timestamp);
      const weekKey = getISOWeekKey(parsed);
      if (!currentWeekKey) currentWeekKey = weekKey;

      if (weekKey !== currentWeekKey && tempCandles.length > 0) {
        flushWeek(tempCandles);
        tempCandles = [c];
        currentWeekKey = weekKey;
      } else {
        tempCandles.push(c);
      }
    }

    flushWeek(tempCandles);
    return weeklyCandles;
  }

  // Sub-daily timeframes (4H, 1H, 15M) MUST come from genuine intraday candle feeds.
  // Never fabricate intraday candles from daily OHLCV data.
  return [];
}
