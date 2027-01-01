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
  volume?: number;
}

export type SessionCacheBucket = 'open' | 'preopen' | 'closed';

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
 * Returns a strict cache isolation bucket so closed/pre-open responses
 * (especially empty pre-open developing arrays) can never contaminate open-session reads.
 */
export function getSessionCacheBucket(state?: string | null): SessionCacheBucket {
  const normalized = normalizeSessionLifecycleState(state);
  if (normalized === 'MARKET_OPEN') return 'open';
  if (normalized === 'PRE_OPEN') return 'preopen';
  return 'closed';
}

/**
 * Computes IST minute-of-day (0..1439) and ISO weekday (1=Mon .. 7=Sun) for any epoch ms.
 */
export function getISTClockParts(nowMs: number): {
  istDateISO: string;
  minuteOfDayIST: number;
  isoWeekday: number;
} {
  const istDateISO = formatISTDateISO(nowMs);
  const [y, m, d] = istDateISO.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
  const isoWeekday = utcDate.getUTCDay() || 7;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(nowMs));
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
  return { istDateISO, minuteOfDayIST: hour * 60 + minute, isoWeekday };
}

/**
 * Returns true if the given IST timestamp is within a short session transition window:
 * - Opening window: 09:14 to 09:20 IST on weekdays
 * - Closing window: 15:29 to 15:35 IST on weekdays
 */
export function isSessionTransitionWindow(nowMs: number): 'OPENING' | 'CLOSING' | null {
  const { minuteOfDayIST, isoWeekday } = getISTClockParts(nowMs);
  if (isoWeekday >= 6) return null;
  if (minuteOfDayIST >= 554 && minuteOfDayIST <= 560) return 'OPENING';
  if (minuteOfDayIST >= 929 && minuteOfDayIST <= 935) return 'CLOSING';
  return null;
}

/**
 * Determines whether the frontend should immediately force-revalidate /api/market/session?refresh=1
 * on a local clock boundary (09:15 IST open, 15:30 IST close, or overnight IST date rollover),
 * while respecting confirmed official holidays (never declaring market open purely from local clock).
 */
export function shouldRevalidateSessionBoundary(params: {
  prevClockState: SessionLifecycleState;
  nextClockState: SessionLifecycleState;
  prevIstDateISO: string;
  nextIstDateISO: string;
  officialIsHoliday?: boolean;
  officialDateISO?: string | null;
}): { shouldRevalidate: boolean; reason: 'DATE_ROLLOVER' | 'OPEN_BOUNDARY' | 'CLOSE_BOUNDARY' | null } {
  if (params.prevIstDateISO && params.nextIstDateISO && params.prevIstDateISO !== params.nextIstDateISO) {
    return { shouldRevalidate: true, reason: 'DATE_ROLLOVER' };
  }
  const sameOfficialDay = !params.officialDateISO || params.officialDateISO === params.nextIstDateISO;
  if (params.officialIsHoliday && sameOfficialDay) {
    return { shouldRevalidate: false, reason: null };
  }
  const transition = resolveSessionTransition(params.prevClockState, params.nextClockState);
  if (transition === 'BECAME_OPEN') {
    return { shouldRevalidate: true, reason: 'OPEN_BOUNDARY' };
  }
  if (transition === 'BECAME_CLOSED') {
    return { shouldRevalidate: true, reason: 'CLOSE_BOUNDARY' };
  }
  return { shouldRevalidate: false, reason: null };
}

/**
 * Returns true if the current IST trading week still has remaining regular trading sessions
 * (accounting for known holidays), so a mid-week evening weekly candle remains marked developing/incomplete.
 */
export function hasRemainingTradingSessionsInWeek(
  nowMs: number,
  holidays?: Record<string, string>
): boolean {
  const { istDateISO, minuteOfDayIST, isoWeekday } = getISTClockParts(nowMs);
  if (isoWeekday >= 6) return false; // Saturday/Sunday: trading week is over

  const [y, m, d] = istDateISO.split('-').map(Number);
  // Check if today itself hasn't closed yet (and isn't a holiday)
  const todayIsHoliday = Boolean(holidays && holidays[istDateISO]);
  if (!todayIsHoliday && minuteOfDayIST < 930) {
    return true;
  }
  // Check remaining weekdays in this ISO week (through Friday = 5)
  for (let offset = 1; offset <= 5 - isoWeekday; offset++) {
    const dt = new Date(Date.UTC(y, m - 1, d + offset));
    const dateKey = dt.toISOString().slice(0, 10);
    if (!holidays || !holidays[dateKey]) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether a genuine candle is still developing (open) or completed (closed)
 * based on its timeframe, IST timestamp, current clock, and market session state.
 */
export function isCandleDeveloping(
  candle: Pick<OHLCVCandle, 'timestamp' | 'timeUnix'>,
  timeframe: TimeFrame,
  nowMs: number,
  sessionState: string | null | undefined,
  options?: { holidays?: Record<string, string> }
): boolean {
  const lifecycle = normalizeSessionLifecycleState(sessionState);
  const nowSec = Math.floor(nowMs / 1000);
  const todayIST = formatISTDateISO(nowMs);

  if (timeframe === '1W') {
    const candleWeek = getISTISOWeekKey(
      /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp)
        ? `${candle.timestamp}T12:00:00+05:30`
        : candle.timeUnix * 1000
    );
    if (!candleWeek || candleWeek !== getISTISOWeekKey(nowMs)) {
      return false;
    }
    if (lifecycle === 'MARKET_OPEN') {
      return true;
    }
    // Keep mid-week candle marked incomplete/developing when regular sessions remain in the week
    if (lifecycle === 'MARKET_CLOSED' || lifecycle === 'PRE_OPEN' || lifecycle === 'HOLIDAY') {
      return hasRemainingTradingSessionsInWeek(nowMs, options?.holidays);
    }
    return false;
  }

  if (lifecycle !== 'MARKET_OPEN') {
    return false;
  }

  if (timeframe === '1D') {
    const candleDate = /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp)
      ? candle.timestamp
      : candle.timeUnix > 0
      ? formatISTDateISO(candle.timeUnix * 1000)
      : '';
    return candleDate !== '' && candleDate === todayIST;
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
  sessionState: string | null | undefined,
  options?: { holidays?: Record<string, string> }
): OHLCVCandle[] {
  if (!candles || candles.length === 0) return [];
  return candles.map((c, idx) => {
    const isLast = idx === candles.length - 1;
    const developing = isLast ? isCandleDeveloping(c, timeframe, nowMs, sessionState, options) : false;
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

    const rawDeveloping = isCandleDeveloping(raw, timeframe, nowMs, sessionState);
    const developing = isIntradayTimeframe(timeframe) && allowCompletedCorrection
      ? rawDeveloping
      : prev.isDeveloping === true || rawDeveloping;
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

export interface MergeWeeklyOptions {
  priorWeekBaseVolume?: number | null;
  completedWeekDailyBars?: OHLCVCandle[] | null;
  nowMs?: number;
  sessionState?: string | null;
  holidays?: Record<string, string>;
}

function getCandleISTDateKey(candle: OHLCVCandle): string {
  if (typeof candle.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(candle.timestamp.trim())) {
    return candle.timestamp.trim();
  }
  return formatISTDateISO(candle.timeUnix * 1000);
}

/**
 * Merges today's genuine developing daily candle into a completed weekly candle series
 * strictly without double-counting OHLCV volume.
 * - Preferred path: pass `completedWeekDailyBars` (authoritative completed daily candles from broker);
 *   computes weekly OHLCV strictly from completed prior daily bars in the same IST ISO week + `dailyBar`
 *   (excluding `dailyBar`'s IST date to prevent double-counting, naturally handling shortened holiday weeks).
 * - Compatible fallback: pass numeric `priorWeekBaseVolume` or `{ priorWeekBaseVolume }`.
 * - Keeps the weekly candle marked developing/incomplete while the trading week still has remaining sessions.
 */
export function mergeDevelopingDailyIntoWeekly(
  weeklyCandles: OHLCVCandle[],
  dailyBar: OHLCVCandle | null,
  priorWeekOrOptions?: number | null | MergeWeeklyOptions
): OHLCVCandle[] {
  if (!dailyBar || !isValidOHLCV(dailyBar)) {
    return weeklyCandles ? [...weeklyCandles] : [];
  }

  const opts: MergeWeeklyOptions =
    typeof priorWeekOrOptions === 'object' && priorWeekOrOptions !== null
      ? priorWeekOrOptions
      : { priorWeekBaseVolume: priorWeekOrOptions ?? null };

  const dailyDateKey = getCandleISTDateKey(dailyBar);
  const dailyWeekKey = getISTISOWeekKey(
    /^\d{4}-\d{2}-\d{2}$/.test(dailyDateKey)
      ? `${dailyDateKey}T12:00:00+05:30`
      : dailyBar.timeUnix * 1000
  );

  // Determine whether the current IST week is still developing (either today is live or sessions remain)
  const weekStillDeveloping =
    Boolean(dailyBar.isDeveloping) ||
    (typeof opts.nowMs === 'number'
      ? isCandleDeveloping(dailyBar, '1W', opts.nowMs, opts.sessionState ?? 'MARKET_CLOSED', {
          holidays: opts.holidays
        })
      : false);

  // Authoritative aggregation from same-week completed daily candles (zero double-counting)
  const completedSameWeekBars = (opts.completedWeekDailyBars || [])
    .filter(isValidOHLCV)
    .filter(b => {
      const bDate = getCandleISTDateKey(b);
      if (bDate === dailyDateKey) return false; // Exclude today's date so developing bar is never double-counted
      const bWeek = getISTISOWeekKey(
        /^\d{4}-\d{2}-\d{2}$/.test(bDate) ? `${bDate}T12:00:00+05:30` : b.timeUnix * 1000
      );
      return bWeek !== '' && bWeek === dailyWeekKey;
    })
    .sort((a, b) => a.timeUnix - b.timeUnix);

  // Deduplicate completed same-week bars by IST calendar date
  const dedupCompletedMap = new Map<string, OHLCVCandle>();
  for (const bar of completedSameWeekBars) {
    dedupCompletedMap.set(getCandleISTDateKey(bar), bar);
  }
  const uniqueCompletedPrior = Array.from(dedupCompletedMap.values()).sort((a, b) => a.timeUnix - b.timeUnix);

  const buildWeeklyFromDaily = (baseWeekly?: OHLCVCandle): OHLCVCandle => {
    const allWeekBars = [...uniqueCompletedPrior, dailyBar].sort((a, b) => a.timeUnix - b.timeUnix);
    const first = allWeekBars[0];
    const open = first.open;
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const b of allWeekBars) {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      volume += Math.round(b.volume);
    }
    high = Math.max(high, open, dailyBar.close);
    low = Math.min(low, open, dailyBar.close);
    return {
      ...(baseWeekly || first),
      timestamp: baseWeekly?.timestamp || first.timestamp,
      timeUnix: baseWeekly?.timeUnix ?? first.timeUnix,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(dailyBar.close.toFixed(2)),
      volume: Math.max(0, Math.round(volume)),
      isDeveloping: weekStillDeveloping,
      isComplete: !weekStillDeveloping
    };
  };

  if (!weeklyCandles || weeklyCandles.length === 0) {
    return [
      uniqueCompletedPrior.length > 0
        ? buildWeeklyFromDaily()
        : {
            ...dailyBar,
            isDeveloping: weekStillDeveloping,
            isComplete: !weekStillDeveloping
          }
    ];
  }

  const out = weeklyCandles.map(c => ({ ...c }));
  const last = out[out.length - 1];
  const lastDateKey = getCandleISTDateKey(last);
  const lastWeekKey = getISTISOWeekKey(
    /^\d{4}-\d{2}-\d{2}$/.test(lastDateKey)
      ? `${lastDateKey}T12:00:00+05:30`
      : last.timeUnix * 1000
  );

  if (dailyWeekKey !== '' && dailyWeekKey === lastWeekKey) {
    if (uniqueCompletedPrior.length > 0) {
      out[out.length - 1] = buildWeeklyFromDaily(last);
      return out;
    }

    const high = Math.max(last.high, dailyBar.high);
    const low = Math.min(last.low, dailyBar.low);
    const close = dailyBar.close;
    const volume =
      typeof opts.priorWeekBaseVolume === 'number' &&
      Number.isFinite(opts.priorWeekBaseVolume) &&
      opts.priorWeekBaseVolume >= 0
        ? Math.round(opts.priorWeekBaseVolume + dailyBar.volume)
        : Math.max(last.volume, Math.round(dailyBar.volume));

    out[out.length - 1] = {
      ...last,
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume,
      isDeveloping: weekStillDeveloping,
      isComplete: !weekStillDeveloping
    };
    return out;
  }

  // New ISO week started — append authoritative weekly bar built strictly from current week bars
  if (dailyBar.timeUnix > last.timeUnix) {
    out.push(
      uniqueCompletedPrior.length > 0
        ? buildWeeklyFromDaily()
        : {
            ...dailyBar,
            isDeveloping: weekStillDeveloping,
            isComplete: !weekStillDeveloping
          }
    );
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
    a.close === b.close &&
    (a.volume ?? null) === (b.volume ?? null);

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

const MAX_SANITY_RETRY_AFTER_SEC = 86400; // 24h overflow guard only — never shortens realistic broker Retry-After values

/**
 * Parses an HTTP Retry-After header (delay seconds or HTTP-date) into full seconds.
 * When `maxSeconds` is omitted, respects the complete broker-provided duration (guarded only at 24h
 * against corrupt headers) instead of clamping to 300 seconds.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxSeconds?: number
): number | null {
  if (!headerValue || !headerValue.trim()) return null;
  const trimmed = headerValue.trim();
  const cap =
    typeof maxSeconds === 'number' && Number.isFinite(maxSeconds) && maxSeconds > 0
      ? maxSeconds
      : MAX_SANITY_RETRY_AFTER_SEC;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Math.ceil(Number(trimmed));
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(cap, secs);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - nowMs) / 1000);
    return Math.min(cap, Math.max(0, diffSec));
  }
  return null;
}

/**
 * Computes bounded exponential backoff delay in milliseconds when no Retry-After is provided,
 * and ALWAYS honors the complete broker-provided Retry-After duration without shortening it.
 * Optional positive jitter (`jitterFraction`, e.g. 0.1) is strictly additive so we never retry early.
 */
export function computeBackoffDelayMs(
  attempt: number,
  options: {
    retryAfterSeconds?: number | null;
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterFraction?: number;
    randomFn?: () => number;
  } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? 15000;
  const maxDelayMs = options.maxDelayMs ?? 300000;
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const jitterFraction =
    typeof options.jitterFraction === 'number' && Number.isFinite(options.jitterFraction) && options.jitterFraction > 0
      ? Math.min(0.5, options.jitterFraction)
      : 0;
  const rand = options.randomFn ?? Math.random;
  const addPositiveJitter = (ms: number): number => {
    if (jitterFraction <= 0) return ms;
    return Math.ceil(ms + ms * jitterFraction * Math.max(0, Math.min(1, rand())));
  };

  if (
    typeof options.retryAfterSeconds === 'number' &&
    Number.isFinite(options.retryAfterSeconds) &&
    options.retryAfterSeconds > 0
  ) {
    // Explicit broker Retry-After is a hard floor: NEVER clamp it down with maxDelayMs
    const retryMs = Math.ceil(options.retryAfterSeconds * 1000);
    const expUncapped = Math.min(Math.max(maxDelayMs, retryMs), baseDelayMs * Math.pow(2, safeAttempt));
    const floorMs = Math.max(retryMs, Math.min(maxDelayMs, expUncapped));
    return addPositiveJitter(floorMs);
  }

  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt));
  return addPositiveJitter(exp);
}

/**
 * Formats remaining cooldown seconds cleanly for UI countdown badges (e.g. "14m 58s" or "42s").
 */
export function formatCooldownDuration(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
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

/**
 * Stable polling scheduler that invokes a callback ref on a fixed cadence without ever
 * resetting the timer when parent components re-render or callback identities change.
 */
export function startStableInterval(
  intervalMs: number,
  tickRef: { current: () => void },
  timerApi: {
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (id: unknown) => void;
  } = {
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>)
  }
): () => void {
  const safeMs = Math.max(5000, intervalMs);
  const id = timerApi.setInterval(() => {
    tickRef.current();
  }, safeMs);
  return () => {
    timerApi.clearInterval(id);
  };
}

export const ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY = 'marketpulse_isolated_diagnostic_mode_v1';

/**
 * Reads persisted Isolated Diagnostic Mode preference (defaults to false).
 * Must be read synchronously BEFORE initial market data fetching on app boot.
 */
export function loadIsolatedDiagnosticMode(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const store = storage !== undefined
      ? storage
      : typeof window !== 'undefined'
      ? window.localStorage
      : null;
    if (!store) return false;
    return store.getItem(ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * Persists Isolated Diagnostic Mode preference across reloads and sessions.
 */
export function saveIsolatedDiagnosticMode(
  enabled: boolean,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  try {
    const store = storage !== undefined
      ? storage
      : typeof window !== 'undefined'
      ? window.localStorage
      : null;
    if (!store) return;
    if (enabled) {
      store.setItem(ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY, 'true');
    } else {
      store.removeItem(ISOLATED_DIAGNOSTIC_MODE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota/privacy restrictions
  }
}

/** Expected regular-session slot at the last successful check, independent of quote ticks.
 * A missing slot says nothing about whether trades occurred. Never invent a bar. */
export function awaitingIntradaySlot(
  timeframe: TimeFrame, latestUnix: number, checkedMs: number, session: string
): string | null {
  if (normalizeSessionLifecycleState(session) !== 'MARKET_OPEN' ||
      !['15M', '1H', '4H'].includes(timeframe) ||
      !Number.isFinite(latestUnix) || latestUnix <= 0 || !Number.isFinite(checkedMs)) return null;
  const { istDateISO, minuteOfDayIST } = getISTClockParts(checkedMs);
  const start = 9 * 60 + 15;
  if (minuteOfDayIST < start || minuteOfDayIST >= 15 * 60 + 30) return null;
  const step = getCandleIntervalSeconds(timeframe) / 60;
  const slot = start + Math.floor((minuteOfDayIST - start) / step) * step;
  const label = [Math.floor(slot / 60), slot % 60].map(n => String(n).padStart(2, '0')).join(':');
  return latestUnix * 1000 < Date.parse(istDateISO + 'T' + label + ':00+05:30') ? label : null;
}
