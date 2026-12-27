import type { OHLCVCandle, TimeFrame } from '../types/market.ts';
import { formatISTDateISO, isIntradayTimeframe } from './marketFormat.ts';

export type SessionLifecycleState =
  | 'PRE_OPEN'
  | 'MARKET_OPEN'
  | 'MARKET_CLOSED'
  | 'WEEKEND'
  | 'HOLIDAY'
  | 'DATA_UNAVAILABLE';

export type SessionTransition = 'BECAME_OPEN' | 'BECAME_CLOSED' | 'UNCHANGED';

export interface ChartCandlePoint {
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type CandleUpdatePlan =
  | { type: 'NONE' }
  | { type: 'UPDATE_LAST'; index: number }
  | { type: 'APPEND_LAST'; index: number }
  | { type: 'SET_DATA'; reason: 'initial' | 'length_changed' | 'history_changed' | 'empty' };

/**
 * Duration of one regular candle interval in seconds.
 */
export function getCandleIntervalSeconds(timeframe: TimeFrame): number {
  switch (timeframe) {
    case '15M':
      return 900;
    case '1H':
      return 3600;
    case '4H':
      return 14400;
    case '1D':
      return 86400;
    case '1W':
      return 604800;
  }
}

/**
 * Computes deterministic ISO calendar week key (e.g. "2026-W52") in Asia/Kolkata calendar date.
 */
export function getISTISOWeekKey(dateInput: Date | number | string): string {
  const isoDate = formatISTDateISO(dateInput);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return '';
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Normalizes internal or broker session state strings to the unified lifecycle enum.
 */
export function normalizeSessionLifecycleState(
  rawState?: string | null
): SessionLifecycleState {
  switch (rawState) {
    case 'OPEN':
    case 'MARKET_OPEN':
    case 'NORMAL_OPEN':
      return 'MARKET_OPEN';
    case 'PRE_OPEN':
    case 'PRE_OPEN_START':
    case 'PRE_OPEN_END':
      return 'PRE_OPEN';
    case 'WEEKEND':
      return 'WEEKEND';
    case 'HOLIDAY':
      return 'HOLIDAY';
    case 'CLOSED':
    case 'MARKET_CLOSED':
    case 'NORMAL_CLOSE':
    case 'CLOSING_START':
    case 'CLOSING_END':
      return 'MARKET_CLOSED';
    default:
      return 'DATA_UNAVAILABLE';
  }
}

/**
 * Resolves meaningful open/close transitions so the scheduler can:
 * - auto-start polling on PRE_OPEN / CLOSED -> MARKET_OPEN
 * - trigger one final revalidation & stop polling on MARKET_OPEN -> closed/holiday/weekend
 */
export function resolveSessionTransition(
  prevState: string | null | undefined,
  nextState: string | null | undefined
): SessionTransition {
  const prev = normalizeSessionLifecycleState(prevState);
  const next = normalizeSessionLifecycleState(nextState);
  const wasOpen = prev === 'MARKET_OPEN';
  const isOpen = next === 'MARKET_OPEN';
  if (!wasOpen && isOpen) return 'BECAME_OPEN';
  if (wasOpen && !isOpen) return 'BECAME_CLOSED';
  return 'UNCHANGED';
}

/**
 * Determines whether a genuine candle is still developing (open) or completed (closed)
 * based on its timeframe, IST timestamp, current clock, and market session state.
 */
export function isCandleDeveloping(
  candle: Pick<OHLCVCandle, 'timestamp' | 'timeUnix'>,
  timeframe: TimeFrame,
  nowMs: number,
  sessionState: string | null | undefined
): boolean {
  const lifecycle = normalizeSessionLifecycleState(sessionState);
  if (lifecycle !== 'MARKET_OPEN') {
    return false;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const todayIST = formatISTDateISO(nowMs);

  if (timeframe === '1D') {
    const candleDate = /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp)
      ? candle.timestamp
      : candle.timeUnix > 0
      ? formatISTDateISO(candle.timeUnix * 1000)
      : '';
    return candleDate !== '' && candleDate === todayIST;
  }

  if (timeframe === '1W') {
    const candleWeek = getISTISOWeekKey(
      /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp)
        ? `${candle.timestamp}T12:00:00+05:30`
        : candle.timeUnix * 1000
    );
    return candleWeek !== '' && candleWeek === getISTISOWeekKey(nowMs);
  }

  if (!Number.isFinite(candle.timeUnix) || candle.timeUnix <= 0) {
    return false;
  }

  const candleDate = formatISTDateISO(candle.timeUnix * 1000);
  if (candleDate !== todayIST) {
    return false;
  }

  const intervalSec = getCandleIntervalSeconds(timeframe);
  return nowSec >= candle.timeUnix && nowSec < candle.timeUnix + intervalSec;
}

/**
 * Returns a copy of the candles array with explicit isDeveloping / isComplete flags on every bar.
 */
export function annotateDevelopingCandles(
  candles: OHLCVCandle[],
  timeframe: TimeFrame,
  nowMs: number,
  sessionState: string | null | undefined
): OHLCVCandle[] {
  if (!candles || candles.length === 0) return [];
  return candles.map((c, idx) => {
    const isLast = idx === candles.length - 1;
    const developing = isLast ? isCandleDeveloping(c, timeframe, nowMs, sessionState) : false;
    return {
      ...c,
      isDeveloping: developing,
      isComplete: !developing
    };
  });
}

function getCandleMergeKey(candle: OHLCVCandle, timeframe: TimeFrame): string {
  if (isIntradayTimeframe(timeframe)) {
    return String(Math.floor(candle.timeUnix));
  }
  if (typeof candle.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp.trim())) {
    return candle.timestamp.trim();
  }
  return formatISTDateISO(candle.timeUnix * 1000);
}

function isValidOHLCV(c: OHLCVCandle | null | undefined): c is OHLCVCandle {
  if (!c) return false;
  if (![c.open, c.high, c.low, c.close].every(v => typeof v === 'number' && Number.isFinite(v) && v > 0)) {
    return false;
  }
  if (c.high < c.low) return false;
  if (!Number.isFinite(c.timeUnix) || c.timeUnix <= 0) return false;
  if (!Number.isFinite(c.volume) || c.volume < 0) return false;
  return true;
}

/**
 * Merges incoming genuine Upstox candles into an existing candle series safely:
 * - Preserves completed historical candles unless upstream explicitly supplies a corrected record
 *   and `allowCompletedCorrection` is true.
 * - For the developing current candle: preserves its original `open` price when merging partial updates,
 *   updates `high` / `low` / `close` / `volume` strictly from genuine broker values (never invents OHLC).
 * - Appends a new candle on interval rollover without duplicating timestamps.
 * - Sorts strictly ascending by Unix timestamp in seconds and deduplicates identically keyed bars.
 */
export function mergeCandlesPreserveCompleted(
  existing: OHLCVCandle[],
  incoming: OHLCVCandle[],
  timeframe: TimeFrame,
  options: {
    nowMs?: number;
    sessionState?: string | null;
    preserveDevelopingOpen?: boolean;
    allowCompletedCorrection?: boolean;
    maxCount?: number;
  } = {}
): OHLCVCandle[] {
  const nowMs = options.nowMs ?? Date.now();
  const sessionState = options.sessionState ?? 'OPEN';
  const preserveDevelopingOpen = options.preserveDevelopingOpen ?? true;
  const allowCompletedCorrection = options.allowCompletedCorrection ?? true;

  const map = new Map<string, OHLCVCandle>();
  const existingKeys = new Set<string>();

  for (const raw of existing || []) {
    if (!isValidOHLCV(raw)) continue;
    const key = getCandleMergeKey(raw, timeframe);
    map.set(key, { ...raw });
    existingKeys.add(key);
  }

  for (const raw of incoming || []) {
    if (!isValidOHLCV(raw)) continue;
    const key = getCandleMergeKey(raw, timeframe);
    const prev = map.get(key);

    if (!prev) {
      map.set(key, { ...raw });
      continue;
    }

    const developing = prev.isDeveloping === true || isCandleDeveloping(raw, timeframe, nowMs, sessionState);
    if (developing) {
      const open = preserveDevelopingOpen ? prev.open : raw.open;
      // Incoming broker candle is authoritative for high/low/close/volume; ensure invariant high/low still encloses open/close
      const high = Math.max(raw.high, open, raw.close);
      const low = Math.min(raw.low, open, raw.close);
      const volume = Math.max(0, Math.round(raw.volume));
      map.set(key, {
        ...prev,
        ...raw,
        open: Number(open.toFixed(2)),
        high: Number(high.toFixed(2)),
        low: Number(low.toFixed(2)),
        close: Number(raw.close.toFixed(2)),
        volume,
        isDeveloping: isCandleDeveloping(raw, timeframe, nowMs, sessionState),
        isComplete: !isCandleDeveloping(raw, timeframe, nowMs, sessionState)
      });
    } else if (allowCompletedCorrection) {
      map.set(key, {
        ...raw,
        open: Number(raw.open.toFixed(2)),
        high: Number(raw.high.toFixed(2)),
        low: Number(raw.low.toFixed(2)),
        close: Number(raw.close.toFixed(2)),
        volume: Math.max(0, Math.round(raw.volume)),
        isDeveloping: false,
        isComplete: true
      });
    }
  }

  // Strictly ascending order and deduplication by integer timeUnix
  const ordered = Array.from(map.values()).sort((a, b) => a.timeUnix - b.timeUnix);
  const strict: OHLCVCandle[] = [];
  for (const bar of ordered) {
    const prev = strict[strict.length - 1];
    if (prev && bar.timeUnix <= prev.timeUnix) {
      // Same timestamp: keep newer merged value
      if (getCandleMergeKey(prev, timeframe) === getCandleMergeKey(bar, timeframe)) {
        strict[strict.length - 1] = bar;
      }
      continue;
    }
    strict.push(bar);
  }

  const annotated = annotateDevelopingCandles(strict, timeframe, nowMs, sessionState);
  if (typeof options.maxCount === 'number' && options.maxCount > 0 && annotated.length > options.maxCount) {
    return annotated.slice(-options.maxCount);
  }
  return annotated;
}

/**
 * Derives a developing 1D candle strictly from genuine same-day Upstox intraday bars.
 * Never fabricates OHLC from LTP-only polls and never mixes cumulative daily quote volume into intraday bars.
 */
export function deriveDevelopingDailyCandleFromIntraday(
  intradayBars: OHLCVCandle[],
  istDateISO: string,
  nowMs: number,
  sessionState: string | null | undefined
): OHLCVCandle | null {
  if (!intradayBars || intradayBars.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(istDateISO)) {
    return null;
  }

  const todayBars = intradayBars
    .filter(isValidOHLCV)
    .filter(c => formatISTDateISO(c.timeUnix * 1000) === istDateISO)
    .sort((a, b) => a.timeUnix - b.timeUnix);

  if (todayBars.length === 0) {
    return null;
  }

  const first = todayBars[0];
  const last = todayBars[todayBars.length - 1];
  let high = -Infinity;
  let low = Infinity;
  let volume = 0;

  for (const b of todayBars) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    volume += b.volume;
  }

  const open = first.open;
  const close = last.close;
  high = Math.max(high, open, close);
  low = Math.min(low, open, close);

  const dayStartMs = Date.parse(`${istDateISO}T00:00:00+05:30`);
  const timeUnix = Number.isFinite(dayStartMs) ? Math.floor(dayStartMs / 1000) : first.timeUnix;
  const developing = normalizeSessionLifecycleState(sessionState) === 'MARKET_OPEN' && formatISTDateISO(nowMs) === istDateISO;

  return {
    timestamp: istDateISO,
    timeUnix,
    open: Number(open.toFixed(2)),
    high: Number(high.toFixed(2)),
    low: Number(low.toFixed(2)),
    close: Number(close.toFixed(2)),
    volume: Math.max(0, Math.round(volume)),
    isDeveloping: developing,
    isComplete: !developing
  };
}

/**
 * Merges today's genuine developing daily candle into a completed weekly candle series
 * strictly without double-counting OHLCV volume.
 * - If the latest weekly candle belongs to the same ISO week (IST):
 *   preserves original weekly open, expands high/low, updates close, and avoids double-counting today's volume.
 * - If today starts a new ISO week: appends a new weekly candle strictly from today's genuine daily bar.
 */
export function mergeDevelopingDailyIntoWeekly(
  weeklyCandles: OHLCVCandle[],
  dailyBar: OHLCVCandle | null,
  priorWeekBaseVolume?: number | null
): OHLCVCandle[] {
  if (!dailyBar || !isValidOHLCV(dailyBar)) {
    return weeklyCandles ? [...weeklyCandles] : [];
  }
  if (!weeklyCandles || weeklyCandles.length === 0) {
    return [{ ...dailyBar }];
  }

  const out = weeklyCandles.map(c => ({ ...c }));
  const dailyWeekKey = getISTISOWeekKey(
    /^\d{4}-\d{2}-\d{2}$/.test(dailyBar.timestamp)
      ? `${dailyBar.timestamp}T12:00:00+05:30`
      : dailyBar.timeUnix * 1000
  );

  const last = out[out.length - 1];
  const lastWeekKey = getISTISOWeekKey(
    /^\d{4}-\d{2}-\d{2}$/.test(last.timestamp)
      ? `${last.timestamp}T12:00:00+05:30`
      : last.timeUnix * 1000
  );

  if (dailyWeekKey !== '' && dailyWeekKey === lastWeekKey) {
    const high = Math.max(last.high, dailyBar.high);
    const low = Math.min(last.low, dailyBar.low);
    const close = dailyBar.close;
    // Only add daily volume onto known completed prior-days-in-week base volume to prevent double-counting
    const volume =
      typeof priorWeekBaseVolume === 'number' && Number.isFinite(priorWeekBaseVolume) && priorWeekBaseVolume >= 0
        ? Math.round(priorWeekBaseVolume + dailyBar.volume)
        : Math.max(last.volume, Math.round(dailyBar.volume));

    out[out.length - 1] = {
      ...last,
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume,
      isDeveloping: dailyBar.isDeveloping,
      isComplete: dailyBar.isComplete
    };
    return out;
  }

  // New ISO week started — append today's bar as the developing weekly candle
  if (dailyBar.timeUnix > last.timeUnix) {
    out.push({
      ...dailyBar,
      isDeveloping: dailyBar.isDeveloping,
      isComplete: dailyBar.isComplete
    });
  }
  return out;
}

/**
 * Determines the safest minimal Lightweight Charts update operation so the user's
 * zoom, scroll position, and visible historical range are preserved across refreshes.
 */
export function computeCandleUpdatePlan(
  prev: ChartCandlePoint[],
  next: ChartCandlePoint[]
): CandleUpdatePlan {
  if (!next || next.length === 0) {
    return prev && prev.length > 0 ? { type: 'SET_DATA', reason: 'empty' } : { type: 'NONE' };
  }
  if (!prev || prev.length === 0) {
    return { type: 'SET_DATA', reason: 'initial' };
  }

  const samePoint = (a: ChartCandlePoint, b: ChartCandlePoint) =>
    a.time === b.time &&
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close;

  // Same length: check if only the last bar changed (developing candle update)
  if (next.length === prev.length) {
    for (let i = 0; i < prev.length - 1; i++) {
      if (!samePoint(prev[i], next[i])) {
        return { type: 'SET_DATA', reason: 'history_changed' };
      }
    }
    const lastIdx = next.length - 1;
    if (prev[lastIdx].time !== next[lastIdx].time) {
      return { type: 'SET_DATA', reason: 'history_changed' };
    }
    if (samePoint(prev[lastIdx], next[lastIdx])) {
      return { type: 'NONE' };
    }
    return { type: 'UPDATE_LAST', index: lastIdx };
  }

  // Exactly one new bar appended (interval rollover)
  if (next.length === prev.length + 1) {
    for (let i = 0; i < prev.length - 1; i++) {
      if (!samePoint(prev[i], next[i])) {
        return { type: 'SET_DATA', reason: 'history_changed' };
      }
    }
    const prevLast = prev[prev.length - 1];
    const nextPrevLast = next[prev.length - 1];
    if (prevLast.time !== nextPrevLast.time) {
      return { type: 'SET_DATA', reason: 'history_changed' };
    }
    // If previous bar also changed right at close, re-apply cleanly without resetting viewport
    if (!samePoint(prevLast, nextPrevLast)) {
      return { type: 'SET_DATA', reason: 'history_changed' };
    }
    return { type: 'APPEND_LAST', index: next.length - 1 };
  }

  return { type: 'SET_DATA', reason: 'length_changed' };
}

/**
 * Parses an HTTP Retry-After header (delay seconds or HTTP-date) into bounded seconds.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxSeconds = 300
): number | null {
  if (!headerValue || !headerValue.trim()) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Math.ceil(Number(trimmed));
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxSeconds, secs);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - nowMs) / 1000);
    return Math.min(maxSeconds, Math.max(0, diffSec));
  }
  return null;
}

/**
 * Computes bounded exponential backoff delay in milliseconds, always honoring Retry-After when present.
 */
export function computeBackoffDelayMs(
  attempt: number,
  options: {
    retryAfterSeconds?: number | null;
    baseDelayMs?: number;
    maxDelayMs?: number;
  } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? 15000;
  const maxDelayMs = options.maxDelayMs ?? 300000;
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt));

  if (
    typeof options.retryAfterSeconds === 'number' &&
    Number.isFinite(options.retryAfterSeconds) &&
    options.retryAfterSeconds > 0
  ) {
    return Math.min(maxDelayMs, Math.max(exp, options.retryAfterSeconds * 1000));
  }

  return exp;
}

export const REFRESH_INTERVAL_OPTIONS = [0, 5, 10, 15, 30, 60, 120] as const;
export type RefreshIntervalOption = (typeof REFRESH_INTERVAL_OPTIONS)[number];
export const DEFAULT_REFRESH_INTERVAL_SEC: RefreshIntervalOption = 5;
export const REFRESH_INTERVAL_STORAGE_KEY = 'marketpulse_refresh_interval_sec';

export interface MultiRateRefreshSchedule {
  priceSec: number;
  candleSec: number;
  breadthSec: number;
  analyticsSec: number;
}

/**
 * Validates any raw input against the supported refresh intervals.
 * Falls back to the default 5-second price refresh interval when unset or invalid.
 */
export function normalizeRefreshInterval(raw: unknown): RefreshIntervalOption {
  if (raw === null || raw === undefined || raw === '') {
    return DEFAULT_REFRESH_INTERVAL_SEC;
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return DEFAULT_REFRESH_INTERVAL_SEC;
  if ((REFRESH_INTERVAL_OPTIONS as readonly number[]).includes(num)) {
    return num as RefreshIntervalOption;
  }
  return DEFAULT_REFRESH_INTERVAL_SEC;
}

/**
 * Loads the persisted refresh interval preference from storage (defaults to 5s when unset).
 */
export function loadSavedRefreshInterval(
  storage: Pick<Storage, 'getItem'> | null | undefined =
    typeof window !== 'undefined' ? window.localStorage : null
): RefreshIntervalOption {
  if (!storage) return DEFAULT_REFRESH_INTERVAL_SEC;
  try {
    const saved = storage.getItem(REFRESH_INTERVAL_STORAGE_KEY);
    return normalizeRefreshInterval(saved);
  } catch {
    return DEFAULT_REFRESH_INTERVAL_SEC;
  }
}

/**
 * Persists the user's selected refresh interval preference safely.
 */
export function saveRefreshInterval(
  intervalSec: number,
  storage: Pick<Storage, 'setItem'> | null | undefined =
    typeof window !== 'undefined' ? window.localStorage : null
): RefreshIntervalOption {
  const normalized = normalizeRefreshInterval(intervalSec);
  if (storage) {
    try {
      storage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(normalized));
    } catch {
      // Ignore storage quota or restricted-mode errors
    }
  }
  return normalized;
}

/**
 * Resolves the coordinated multi-rate refresh cadences for a selected price refresh interval.
 * - Off (0): pauses all automatic polling (manual-only).
 * - 5s mode: prices & indices 5s, developing chart candle & breadth 10s, analytical score recalc 30s.
 * - Slower intervals (10s–120s): never silently polls faster than the user selected.
 */
export function resolveRefreshSchedule(priceIntervalSec: number): MultiRateRefreshSchedule {
  const safe = normalizeRefreshInterval(priceIntervalSec);
  if (safe === 0) {
    return { priceSec: 0, candleSec: 0, breadthSec: 0, analyticsSec: 0 };
  }
  if (safe === 5) {
    return { priceSec: 5, candleSec: 10, breadthSec: 10, analyticsSec: 30 };
  }
  return {
    priceSec: safe,
    candleSec: Math.max(10, safe),
    breadthSec: Math.max(10, safe),
    analyticsSec: Math.max(30, safe)
  };
}

export interface SessionApiUsageEstimate {
  intervalSeconds: number;
  candleIntervalSeconds: number;
  analyticsIntervalSeconds: number;
  label: string;
  quotePollCycles: number;
  candlePollCycles: number;
  workerRequestsQuotesAndIndices: number;
  workerRequestsWithActiveChart: number;
  workerRequestsInitialHydration: number;
  workerRequestsAuthVerify: number;
  upstoxSubrequestsQuotesAndIndices: number;
  upstoxSubrequestsWithActiveChart: number;
  upstoxSubrequestsInitialHydration: number;
  upstoxSubrequestsSessionStatus: number;
  sessionStatusChecks: number;
  totalWorkerRequests: number;
  totalUpstoxCalls: number;
  upstoxCallsPer30Min: number;
  upstoxQuotesPer30Min: number;
  upstoxCandlesPer30Min: number;
  worstCaseColdCacheWorkerRequests: number;
  worstCaseColdCacheUpstoxCalls: number;
  worstCaseColdCacheUpstoxPer30Min: number;
  cloudflareHeadroomPercent: number;
  upstox30MinHeadroomPercent: number;
  worstCaseUpstox30MinHeadroomPercent: number;
  withinCloudflareFreeDailyLimit: boolean;
  withinUpstox30MinLimit: boolean;
  hasMinimumHeadroom: boolean;
}

export const CLOUDFLARE_FREE_DAILY_WORKER_LIMIT = 100000;
export const UPSTOX_STANDARD_30MIN_LIMIT = 2000;
export const UPSTOX_STANDARD_MIN_LIMIT = 500;
export const UPSTOX_STANDARD_SEC_LIMIT = 50;

/**
 * Estimates Worker and Upstox API usage across a single full NSE regular session
 * (09:15–15:30 IST = 375 minutes = 22,500 seconds), assuming 1 active browser tab viewing a chart.
 *
 * Uses the Phase 10.2.1 combined /api/market/snapshot endpoint (1 Worker invocation + 1 batched
 * Upstox v2 quote call for all 24 equities + 3 indices) and coordinated 10s developing chart refreshes
 * in 5s mode.
 */
export function estimateSessionApiUsage(
  intervalSeconds: number,
  sessionMinutes = 375
): SessionApiUsageEstimate {
  const sessionSeconds = sessionMinutes * 60;
  const schedule = resolveRefreshSchedule(normalizeRefreshInterval(intervalSeconds));
  const safeInterval = schedule.priceSec;
  const label = safeInterval === 0 ? 'Off (manual only)' : `${safeInterval}s`;

  if (safeInterval === 0) {
    return {
      intervalSeconds: 0,
      candleIntervalSeconds: 0,
      analyticsIntervalSeconds: 0,
      label,
      quotePollCycles: 0,
      candlePollCycles: 0,
      workerRequestsQuotesAndIndices: 0,
      workerRequestsWithActiveChart: 0,
      workerRequestsInitialHydration: 0,
      workerRequestsAuthVerify: 1,
      upstoxSubrequestsQuotesAndIndices: 0,
      upstoxSubrequestsWithActiveChart: 0,
      upstoxSubrequestsInitialHydration: 0,
      upstoxSubrequestsSessionStatus: 0,
      sessionStatusChecks: 0,
      totalWorkerRequests: 1,
      totalUpstoxCalls: 0,
      upstoxCallsPer30Min: 0,
      upstoxQuotesPer30Min: 0,
      upstoxCandlesPer30Min: 0,
      worstCaseColdCacheWorkerRequests: 1,
      worstCaseColdCacheUpstoxCalls: 0,
      worstCaseColdCacheUpstoxPer30Min: 0,
      cloudflareHeadroomPercent: 100,
      upstox30MinHeadroomPercent: 100,
      worstCaseUpstox30MinHeadroomPercent: 100,
      withinCloudflareFreeDailyLimit: true,
      withinUpstox30MinLimit: true,
      hasMinimumHeadroom: true
    };
  }

  const quotePollCycles = Math.ceil(sessionSeconds / safeInterval);
  const candlePollCycles = Math.ceil(sessionSeconds / schedule.candleSec);
  const thirtyMinWindows = Math.max(1, sessionMinutes / 30);

  // Combined GET /api/market/snapshot = 1 Worker invocation + 1 Upstox v2 quote call (24 equities + 3 indices)
  const workerQuotesAndIndices = quotePollCycles;
  const upstoxQuotesAndIndices = quotePollCycles;

  // Developing intraday candle refresh for ONLY the actively viewed chart
  const workerChartCalls = candlePollCycles;
  const upstoxChartCalls = candlePollCycles + 2; // +2 amortized initial/timeframe loads

  // Initial candle hydration once per session for 24 stocks in batches of 8 (3 Worker calls, 24 Upstox v3 calls)
  const workerRequestsInitialHydration = 3;
  const upstoxSubrequestsInitialHydration = 24;

  // Session status checked roughly every 120s (mostly cached)
  const sessionStatusChecks = Math.ceil(sessionSeconds / 120);
  const upstoxSubrequestsSessionStatus = 6; // ~6 uncached session/holiday lookups per session

  // Auth verification happens once on login/load (cached client-side, never every 5s)
  const workerRequestsAuthVerify = 2;

  const totalWorkerRequests =
    workerQuotesAndIndices +
    workerChartCalls +
    sessionStatusChecks +
    workerRequestsInitialHydration +
    workerRequestsAuthVerify;

  const totalUpstoxCalls =
    upstoxQuotesAndIndices +
    upstoxChartCalls +
    upstoxSubrequestsInitialHydration +
    upstoxSubrequestsSessionStatus;

  const upstoxQuotesPer30Min = Math.ceil(upstoxQuotesAndIndices / thirtyMinWindows);
  const upstoxCandlesPer30Min = Math.ceil(candlePollCycles / thirtyMinWindows);
  const upstoxCallsPer30Min = Math.ceil(totalUpstoxCalls / thirtyMinWindows);

  // Worst-case cold-cache estimate:
  // - Combined quote call falls back to separate index call on every tick (2× Upstox quote calls)
  // - Every session check hits Upstox uncached (no isolate memory persistence)
  // - 5 extra timeframe switches/hydrations during the session
  const worstCaseColdCacheWorkerRequests =
    totalWorkerRequests + Math.ceil(sessionStatusChecks * 0.25) + 15;
  const worstCaseColdCacheUpstoxCalls =
    quotePollCycles * 2 + // fallback separate equity + index batched calls
    candlePollCycles +
    upstoxSubrequestsInitialHydration +
    sessionStatusChecks +
    20; // extra cold-cache timeframe switches & holiday checks
  const worstCaseColdCacheUpstoxPer30Min = Math.ceil(worstCaseColdCacheUpstoxCalls / thirtyMinWindows);

  const cloudflareHeadroomPercent = Number(
    (((CLOUDFLARE_FREE_DAILY_WORKER_LIMIT - totalWorkerRequests) / CLOUDFLARE_FREE_DAILY_WORKER_LIMIT) * 100).toFixed(1)
  );
  const upstox30MinHeadroomPercent = Number(
    (((UPSTOX_STANDARD_30MIN_LIMIT - upstoxCallsPer30Min) / UPSTOX_STANDARD_30MIN_LIMIT) * 100).toFixed(1)
  );
  const worstCaseUpstox30MinHeadroomPercent = Number(
    (((UPSTOX_STANDARD_30MIN_LIMIT - worstCaseColdCacheUpstoxPer30Min) / UPSTOX_STANDARD_30MIN_LIMIT) * 100).toFixed(1)
  );

  return {
    intervalSeconds: safeInterval,
    candleIntervalSeconds: schedule.candleSec,
    analyticsIntervalSeconds: schedule.analyticsSec,
    label,
    quotePollCycles,
    candlePollCycles,
    workerRequestsQuotesAndIndices: workerQuotesAndIndices,
    workerRequestsWithActiveChart: workerChartCalls,
    workerRequestsInitialHydration,
    workerRequestsAuthVerify,
    upstoxSubrequestsQuotesAndIndices: upstoxQuotesAndIndices,
    upstoxSubrequestsWithActiveChart: upstoxChartCalls,
    upstoxSubrequestsInitialHydration,
    upstoxSubrequestsSessionStatus,
    sessionStatusChecks,
    totalWorkerRequests,
    totalUpstoxCalls,
    upstoxCallsPer30Min,
    upstoxQuotesPer30Min,
    upstoxCandlesPer30Min,
    worstCaseColdCacheWorkerRequests,
    worstCaseColdCacheUpstoxCalls,
    worstCaseColdCacheUpstoxPer30Min,
    cloudflareHeadroomPercent,
    upstox30MinHeadroomPercent,
    worstCaseUpstox30MinHeadroomPercent,
    withinCloudflareFreeDailyLimit: totalWorkerRequests < CLOUDFLARE_FREE_DAILY_WORKER_LIMIT,
    withinUpstox30MinLimit: upstoxCallsPer30Min < UPSTOX_STANDARD_30MIN_LIMIT,
    hasMinimumHeadroom:
      cloudflareHeadroomPercent >= 25 &&
      upstox30MinHeadroomPercent >= 25 &&
      worstCaseUpstox30MinHeadroomPercent >= 25
  };
}
