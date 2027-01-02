import type {
  MarketDirection,
  MarketIndexSummary,
  OHLCVCandle,
  ScoreStatus,
  SectorSummary,
  StockQuote,
  StockScoreBreakdown,
  TimeFrame
} from '../types/market.ts';
import { resolveCanonicalSymbol } from '../data/trackedUniverse.ts';

export type MarketFeedState =
  | 'CONNECTED_UPSTOX'
  | 'LIVE_QUOTES'
  | 'LIVE_QUOTES_WITH_ANALYTICS'
  | 'LIVE_QUOTES_CANDLES_RATE_LIMITED'
  | 'PARTIAL_DATA'
  | 'CACHED_MANUAL_MODE'
  | 'PERIODICALLY_REFRESHED'
  | 'MARKET_CLOSED'
  | 'LAST_CLOSE'
  | 'STALE_DATA'
  | 'AUTH_EXPIRED'
  | 'DATA_UNAVAILABLE'
  | 'DEMO_MODE'
  | 'CSV_DATASET';

export interface MarketSessionInfo {
  isOpen: boolean;
  isWeekend: boolean;
  isHolidayOrClosed: boolean;
  isHoliday?: boolean;
  holidayName?: string;
  sessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY';
  istDateISO: string; // YYYY-MM-DD in Asia/Kolkata
  istTimeDisplay: string; // HH:mm:ss IST
  istFullDisplay: string; // DD MMM YYYY, HH:mm:ss IST
  minuteOfDayIST: number;
  weekdayShort: string;
}

const IST_TIMEZONE = 'Asia/Kolkata';

const istDatePartsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

const istReadableFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

const istTimeOnlyFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

/**
 * Extracts explicit Asia/Kolkata calendar and clock components for a given Date/epoch.
 */
function getISTParts(input: Date | number | string): {
  year: string;
  month: string;
  day: string;
  weekday: string;
  hour: number;
  minute: number;
  second: number;
} {
  const date = input instanceof Date ? input : new Date(input);
  const parts = istDatePartsFormatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  // Intl hour12:false can emit "24" for midnight in some runtimes
  const rawHour = parseInt(map.hour || '0', 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  return {
    year: map.year || '1970',
    month: map.month || '01',
    day: map.day || '01',
    weekday: map.weekday || 'Thu',
    hour,
    minute: parseInt(map.minute || '0', 10),
    second: parseInt(map.second || '0', 10)
  };
}

/**
 * Converts a timestamp (Date, ms epoch, or ISO string) to YYYY-MM-DD in Asia/Kolkata.
 */
export function formatISTDateISO(input: Date | number | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  const p = getISTParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Formats a timestamp strictly in Asia/Kolkata (HH:mm:ss IST).
 */
export function formatISTTime(input: Date | number | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return 'Unavailable';
  return `${istTimeOnlyFormatter.format(date)} IST`;
}

/**
 * Formats a full timestamp strictly in Asia/Kolkata (DD MMM YYYY, HH:mm:ss IST).
 */
export function formatISTTimestamp(input: Date | number | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return 'Unavailable';
  return `${istReadableFormatter.format(date)} IST`;
}

/**
 * Parses an upstream Upstox timestamp (ms number, numeric string, seconds number, or ISO string) to epoch ms.
 * Returns null when missing or invalid so callers never substitute server clock silently.
 */
export function parseUpstreamTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Upstox sends ms epochs (13 digits); convert seconds (10 digits) if encountered
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return trimmed.length <= 10 ? num * 1000 : num;
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export interface MarketSessionOptions {
  holidays?: Set<string> | Record<string, string>;
  nowOverride?: Date | number;
}

/**
 * Computes NSE regular session status in Asia/Kolkata.
 * NSE regular equity session: Mon-Fri, 09:15 to 15:30 IST (pre-open 09:00-09:15 IST).
 * Supports official Upstox holiday calendars when provided.
 */
export function getMarketSessionInfo(
  nowInput: Date | number = Date.now(),
  options: MarketSessionOptions = {}
): MarketSessionInfo {
  const date = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const p = getISTParts(date);
  const istDateISO = `${p.year}-${p.month}-${p.day}`;
  const minuteOfDay = p.hour * 60 + p.minute;
  const isWeekend = p.weekday === 'Sat' || p.weekday === 'Sun';

  let isHoliday = false;
  let holidayName: string | undefined;
  if (options.holidays) {
    if (options.holidays instanceof Set) {
      isHoliday = options.holidays.has(istDateISO);
    } else if (options.holidays[istDateISO]) {
      isHoliday = true;
      holidayName = options.holidays[istDateISO];
    }
  }

  let sessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY' = 'CLOSED';
  if (isWeekend) {
    sessionState = 'WEEKEND';
  } else if (isHoliday) {
    sessionState = 'HOLIDAY';
  } else if (minuteOfDay >= 540 && minuteOfDay < 555) {
    sessionState = 'PRE_OPEN';
  } else if (minuteOfDay >= 555 && minuteOfDay <= 930) {
    sessionState = 'OPEN';
  } else {
    sessionState = 'CLOSED';
  }

  return {
    isOpen: sessionState === 'OPEN',
    isWeekend,
    isHolidayOrClosed: sessionState !== 'OPEN',
    isHoliday,
    holidayName,
    sessionState,
    istDateISO,
    istTimeDisplay: formatISTTime(date),
    istFullDisplay: formatISTTimestamp(date),
    minuteOfDayIST: minuteOfDay,
    weekdayShort: p.weekday
  };
}

/**
 * Formats a signed percentage strictly preventing double signs like "+-1.79%".
 * Returns "N/A" when value is null/undefined/NaN.
 */
export function formatSignedPercent(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'N/A';
  }
  const normalized = Object.is(value, -0) || Math.abs(value) < Math.pow(10, -(decimals + 1)) ? 0 : value;
  const formatted = Math.abs(normalized).toFixed(decimals);
  if (normalized > 0) return `+${formatted}%`;
  if (normalized < 0) return `-${formatted}%`;
  return `${formatted}%`;
}

/**
 * Formats a signed number strictly preventing double signs like "+-12.50".
 */
export function formatSignedNumber(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'N/A';
  }
  const normalized = Object.is(value, -0) || Math.abs(value) < Math.pow(10, -(decimals + 1)) ? 0 : value;
  const formatted = Math.abs(normalized).toFixed(decimals);
  if (normalized > 0) return `+${formatted}`;
  if (normalized < 0) return `-${formatted}`;
  return formatted;
}

/**
 * Formats a signed INR rupee value safely without double signs.
 */
export function formatSignedCurrency(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'N/A';
  }
  const normalized = Object.is(value, -0) || Math.abs(value) < Math.pow(10, -(decimals + 1)) ? 0 : value;
  const absText = Math.abs(normalized).toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
  if (normalized > 0) return `+Rs. ${absText}`;
  if (normalized < 0) return `-Rs. ${absText}`;
  return `Rs. ${absText}`;
}

/**
 * Formats a price safely; displays "N/A" when missing or invalid.
 */
export function formatPriceINR(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return 'N/A';
  }
  return `Rs. ${value.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })}`;
}

/**
 * Returns semantic Tailwind color class strictly by numeric price change direction:
 * positive -> emerald, negative -> rose, zero/missing -> slate.
 * Never influenced by analytical bias.
 */
export function getPriceChangeColorClass(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) {
    return 'text-slate-400';
  }
  return value > 0 ? 'text-emerald-400' : 'text-rose-400';
}

export function getScoreColorClass(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) {
    return 'text-slate-400';
  }
  return value > 0 ? 'text-emerald-400' : 'text-rose-400';
}

export interface MarketBreadthAndSentiment {
  totalTracked: number;
  withQuotes: number;
  withAnalytics: number;
  partialAnalytics?: number;
  advances: number;
  declines: number;
  unchanged: number;
  unavailableCount: number;
  bullishBias: number;
  neutralBias: number;
  bearishBias: number;
  averageChangePercent: number | null;
  sentimentLabel: string;
  sentimentTone: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';
}

export interface QuoteEligibilityOptions {
  /** When true, quotes tagged MARKET_CLOSED are excluded from live-session analytics. */
  isMarketOpen?: boolean;
}

/**
 * Shared eligibility gate for quote-level market analytics (breadth, sentiment, sectors, X-Ray, scanners).
 * Excludes unavailable, invalid, and genuinely stale quotes while preserving valid last-close prices
 * during closed/weekend/holiday sessions (and demo/CSV datasets).
 */
export function isQuoteEligibleForAnalytics(
  stock: StockQuote | null | undefined,
  options?: QuoteEligibilityOptions
): boolean {
  if (!stock) return false;
  if (stock.dataAvailable === false) return false;
  if (!Number.isFinite(stock.lastPrice) || stock.lastPrice <= 0) return false;
  if (stock.feedStatus === 'STALE' || stock.feedStatus === 'UNAVAILABLE') return false;
  if (options?.isMarketOpen === true && stock.feedStatus === 'MARKET_CLOSED' && stock.isDemoData === false) {
    return false;
  }
  return true;
}

/**
 * Shared eligibility gate for candle-derived deep analytics (scores, relative volume, order blocks,
 * liquidity rankings, sweep scanners).
 */
export function isStockEligibleForDeepAnalytics(
  stock: StockQuote | null | undefined,
  options?: QuoteEligibilityOptions
): boolean {
  return isQuoteEligibleForAnalytics(stock, options) && Boolean(stock && stock.analyticsAvailable !== false);
}

/**
 * Shared classifier distinguishing complete, partial (conservative shrinkage), and unavailable scores.
 */
export function resolveScoreStatus(score: StockScoreBreakdown | null | undefined): ScoreStatus {
  if (!score) return 'UNAVAILABLE';
  if (score.scoreStatus) return score.scoreStatus;
  if (!Number.isFinite(score.dataCompleteness) || score.dataCompleteness <= 0) return 'UNAVAILABLE';
  if (score.dataCompleteness >= 100) return 'COMPLETE';
  return 'PARTIAL';
}

/**
 * Actionable ranking / directional bias gate: requires eligible live/closed quote, deep analytics,
 * AND a COMPLETE score (all enabled positive weights backed by valid inputs).
 */
export function isStockEligibleForActionableRanking(
  stock: StockQuote | null | undefined,
  options?: QuoteEligibilityOptions
): boolean {
  if (!isStockEligibleForDeepAnalytics(stock, options)) return false;
  return resolveScoreStatus(stock?.score) === 'COMPLETE';
}

/**
 * True only when a stock has eligible deep analytics AND a genuine positive 20D volume baseline.
 * Distinguishes genuine 0x volume from unavailable (avgVolume20D === 0 / missing).
 */
export function hasValidRelativeVolume(
  stock: StockQuote | null | undefined,
  options?: QuoteEligibilityOptions
): boolean {
  if (!isStockEligibleForDeepAnalytics(stock, options)) return false;
  if (!stock) return false;
  return (
    typeof stock.avgVolume20D === 'number' &&
    Number.isFinite(stock.avgVolume20D) &&
    stock.avgVolume20D > 0 &&
    typeof stock.relativeVolume === 'number' &&
    Number.isFinite(stock.relativeVolume) &&
    stock.relativeVolume >= 0
  );
}

/**
 * Formats scanner CSV rows using shared eligibility and score-status helpers so stale,
 * unavailable, and partial stocks are never exported as complete directional/neutral bias.
 */
export function buildScannerCsvContent(stocks: StockQuote[]): string {
  const headers = [
    'Symbol',
    'Company Name',
    'Sector',
    'Last Price',
    'Change %',
    'Volume',
    'Relative Volume',
    'Trend',
    'Bias',
    'Score Status',
    'Data Completeness %',
    'Score (-100 to 100)',
    'Volatility %'
  ];

  const csvCell = (val: string | number) => {
    const s = String(val);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const rows = stocks.map(s => {
    const hasQuote = isQuoteEligibleForAnalytics(s);
    const hasAnalytics = isStockEligibleForDeepAnalytics(s);
    const hasRvol = hasValidRelativeVolume(s);
    const sStatus = hasAnalytics ? resolveScoreStatus(s.score) : 'UNAVAILABLE';
    const biasLabel =
      sStatus === 'COMPLETE'
        ? s.bias
        : sStatus === 'PARTIAL'
        ? 'PARTIAL'
        : 'N/A';
    const scoreVal = sStatus === 'UNAVAILABLE' ? 'N/A' : s.score.totalScore;
    const completenessVal = hasAnalytics && Number.isFinite(s.score?.dataCompleteness) ? s.score.dataCompleteness : 0;

    return [
      csvCell(s.symbol),
      csvCell(s.companyName),
      csvCell(s.sector),
      hasQuote ? s.lastPrice : 'N/A',
      hasQuote && Number.isFinite(s.changePercent) ? s.changePercent : 'N/A',
      hasQuote && Number.isFinite(s.volume) && s.volume >= 0 ? s.volume : 'N/A',
      hasRvol ? s.relativeVolume : 'N/A',
      hasAnalytics && s.trend ? csvCell(s.trend) : 'N/A',
      biasLabel,
      sStatus,
      completenessVal,
      scoreVal,
      hasAnalytics && Number.isFinite(s.volatilityPercent) ? s.volatilityPercent : 'N/A'
    ];
  });

  return [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
}

export interface ScannerEligibilitySummary {
  total: number;
  eligible: number;
  candlesLoaded: number;
  excludedStale: number;
  excludedUnavailable: number;
  excludedInsufficientCandles: number;
}

/**
 * Summarizes genuine eligibility counts for scanner/board banners so stale or unavailable
 * stocks with retained historical candles are never counted as eligible analytics.
 */
export function summarizeScannerEligibility(
  stocks: StockQuote[],
  options?: QuoteEligibilityOptions
): ScannerEligibilitySummary {
  let eligible = 0;
  let candlesLoaded = 0;
  let excludedStale = 0;
  let excludedUnavailable = 0;
  let excludedInsufficientCandles = 0;

  for (const s of stocks) {
    const hasCandles = Boolean(s.candlesAvailable && s.candles1D && s.candles1D.length > 0);
    if (hasCandles) candlesLoaded++;

    if (isStockEligibleForDeepAnalytics(s, options)) {
      eligible++;
      continue;
    }

    if (
      s.feedStatus === 'STALE' ||
      (options?.isMarketOpen === true && s.feedStatus === 'MARKET_CLOSED' && s.isDemoData === false)
    ) {
      excludedStale++;
    } else if (
      s.dataAvailable === false ||
      s.feedStatus === 'UNAVAILABLE' ||
      !Number.isFinite(s.lastPrice) ||
      s.lastPrice <= 0
    ) {
      excludedUnavailable++;
    } else if (s.analyticsAvailable === false) {
      excludedInsufficientCandles++;
    }
  }

  return {
    total: stocks.length,
    eligible,
    candlesLoaded,
    excludedStale,
    excludedUnavailable,
    excludedInsufficientCandles
  };
}

/**
 * Marks previously displayed live (non-demo, non-closed, non-unavailable) quotes as STALE
 * after a snapshot refresh fails so UI never leaves failed quotes misleadingly labeled LIVE.
 * Preserves the last genuine price and original upstream market timestamp for display.
 */
export function markQuotesStaleAfterRefreshFailure(
  stocks: StockQuote[],
  reason = 'Snapshot refresh failed — showing last genuine price (stale).',
  checkedAt?: string
): StockQuote[] {
  return stocks.map(s => {
    if (s.isDemoData !== false) return s;
    if (s.dataAvailable === false || s.feedStatus === 'UNAVAILABLE') return s;
    if (s.feedStatus === 'MARKET_CLOSED') return s;
    if (s.feedStatus === 'STALE') return s;
    return {
      ...s,
      feedStatus: 'STALE',
      analyticsAvailable: false,
      serverCheckedAt: checkedAt || s.serverCheckedAt,
      analyticsNotice: reason
    };
  });
}

/**
 * Marks previously displayed live indices as STALE after a snapshot refresh fails.
 * Preserves the last genuine price and original upstream market timestamp for display.
 */
export function markIndicesStaleAfterRefreshFailure(
  indices: MarketIndexSummary[],
  checkedAt?: string
): MarketIndexSummary[] {
  return indices.map(idx => {
    if (idx.isDemoData !== false) return idx;
    if (idx.dataAvailable === false || idx.feedStatus === 'UNAVAILABLE') return idx;
    if (idx.feedStatus === 'MARKET_CLOSED') return idx;
    if (idx.feedStatus === 'STALE') return idx;
    return {
      ...idx,
      feedStatus: 'STALE',
      serverCheckedAt: checkedAt || idx.serverCheckedAt
    };
  });
}

/**
 * Computes real breadth and sentiment dynamically from the returned tracked securities.
 * Never hardcodes tone labels, excludes stale/unavailable quotes, and preserves valid last-close prices when closed.
 */
export function calculateMarketBreadthAndSentiment(
  stocks: StockQuote[],
  options?: QuoteEligibilityOptions
): MarketBreadthAndSentiment {
  const totalTracked = stocks.length;
  const quoted = stocks.filter(s => isQuoteEligibleForAnalytics(s, options));
  const unavailableCount = totalTracked - quoted.length;

  let advances = 0;
  let declines = 0;
  let unchanged = 0;
  let changeSum = 0;
  let changeCount = 0;

  for (const s of quoted) {
    if (s.change > 0) advances++;
    else if (s.change < 0) declines++;
    else unchanged++;

    if (Number.isFinite(s.changePercent)) {
      changeSum += s.changePercent;
      changeCount++;
    }
  }

  const analyzed = quoted.filter(s => isStockEligibleForDeepAnalytics(s, options));
  const completeAnalyzed = analyzed.filter(s => isStockEligibleForActionableRanking(s, options));
  const partialAnalytics = analyzed.length - completeAnalyzed.length;
  const bullishBias = completeAnalyzed.filter(s => s.bias === 'BULLISH').length;
  const bearishBias = completeAnalyzed.filter(s => s.bias === 'BEARISH').length;
  const neutralBias = completeAnalyzed.length - bullishBias - bearishBias;

  const averageChangePercent = changeCount > 0 ? Number((changeSum / changeCount).toFixed(2)) : null;

  let sentimentLabel = 'DATA UNAVAILABLE';
  let sentimentTone: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE' = 'UNAVAILABLE';

  if (quoted.length > 0 && averageChangePercent !== null) {
    const advanceRatio = advances / quoted.length;
    const declineRatio = declines / quoted.length;

    if (averageChangePercent >= 1.0 && advanceRatio >= 0.65) {
      sentimentLabel = 'STRONGLY BULLISH';
      sentimentTone = 'BULLISH';
    } else if (averageChangePercent >= 0.25 && advances > declines) {
      sentimentLabel = 'MODERATELY BULLISH';
      sentimentTone = 'BULLISH';
    } else if (averageChangePercent <= -1.0 && declineRatio >= 0.65) {
      sentimentLabel = 'STRONGLY BEARISH';
      sentimentTone = 'BEARISH';
    } else if (averageChangePercent <= -0.25 && declines > advances) {
      sentimentLabel = 'MODERATELY BEARISH';
      sentimentTone = 'BEARISH';
    } else if (advances > declines && averageChangePercent > 0) {
      sentimentLabel = 'SLIGHTLY BULLISH';
      sentimentTone = 'BULLISH';
    } else if (declines > advances && averageChangePercent < 0) {
      sentimentLabel = 'SLIGHTLY BEARISH';
      sentimentTone = 'BEARISH';
    } else {
      sentimentLabel = 'MIXED / NEUTRAL';
      sentimentTone = 'NEUTRAL';
    }
  }

  return {
    totalTracked,
    withQuotes: quoted.length,
    withAnalytics: analyzed.length,
    partialAnalytics,
    advances,
    declines,
    unchanged,
    unavailableCount,
    bullishBias,
    neutralBias,
    bearishBias,
    averageChangePercent,
    sentimentLabel,
    sentimentTone
  };
}

/**
 * Derives dynamic sector performance strictly from eligible active securities.
 * Never fabricates sector returns or NIFTY index weights; excludes stale/unavailable quotes.
 */
export function deriveSectorsFromStocks(
  stocks: StockQuote[],
  options?: QuoteEligibilityOptions
): SectorSummary[] {
  const quoted = stocks.filter(s => isQuoteEligibleForAnalytics(s, options));
  if (quoted.length === 0) return [];

  const groups = new Map<string, StockQuote[]>();
  for (const s of quoted) {
    const key = s.sector || 'Unclassified';
    const arr = groups.get(key) || [];
    arr.push(s);
    groups.set(key, arr);
  }

  const summaries: SectorSummary[] = [];
  for (const [sectorName, members] of groups.entries()) {
    const avgChange = members.reduce((sum, m) => sum + (Number.isFinite(m.changePercent) ? m.changePercent : 0), 0) / members.length;
    const advancing = members.filter(m => m.change > 0).length;
    const declining = members.filter(m => m.change < 0).length;
    const sorted = [...members].sort((a, b) => b.changePercent - a.changePercent);
    const topGainer = sorted[0];
    const topLoser = sorted[sorted.length - 1];

    const rvolMembers = members.filter(m => Number.isFinite(m.relativeVolume) && m.relativeVolume > 0 && isStockEligibleForDeepAnalytics(m, options));
    const avgRvol = rvolMembers.length > 0
      ? Number((rvolMembers.reduce((sum, m) => sum + m.relativeVolume, 0) / rvolMembers.length).toFixed(2))
      : 0;

    let sentiment: MarketDirection = 'NEUTRAL';
    if (avgChange >= 0.35 && advancing >= declining) sentiment = 'BULLISH';
    else if (avgChange <= -0.35 && declining >= advancing) sentiment = 'BEARISH';

    const symbol = sectorName
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 16);

    summaries.push({
      name: sectorName,
      symbol,
      changePercent: Number(avgChange.toFixed(2)),
      advancing,
      declining,
      topGainer: topGainer.symbol,
      topGainerChange: topGainer.changePercent,
      topLoser: topLoser.symbol,
      topLoserChange: topLoser.changePercent,
      avgVolumeMultiplier: avgRvol,
      sentiment,
      // Weight represents share of tracked universe (not official NSE index weight)
      weightInNifty: Number(((members.length / quoted.length) * 100).toFixed(1)),
      constituentCount: members.length
    });
  }

  return summaries.sort((a, b) => b.changePercent - a.changePercent);
}

/**
 * Returns user-facing label and tone metadata for a feed state.
 */
export function getFeedStateDisplay(state: MarketFeedState): {
  badge: string;
  description: string;
  tone: 'emerald' | 'sky' | 'amber' | 'rose' | 'slate';
} {
  switch (state) {
    case 'LIVE_QUOTES_WITH_ANALYTICS':
      return {
        badge: 'LIVE QUOTES — ANALYTICS AVAILABLE',
        description: 'Connected to Upstox API. Live NSE quotes and cached historical candle analytics are available.',
        tone: 'emerald'
      };
    case 'LIVE_QUOTES':
      return {
        badge: 'LIVE QUOTES (UPSTOX)',
        description: 'Connected to Upstox API v2. Quotes retrieved from NSE during active market hours via cached server proxy (not streaming).',
        tone: 'emerald'
      };
    case 'PERIODICALLY_REFRESHED':
      return {
        badge: 'PERIODICALLY REFRESHED',
        description: 'Connected to Upstox API v2. Quotes refresh periodically via server proxy during market hours (pauses when tab is hidden or market is closed).',
        tone: 'emerald'
      };
    case 'LIVE_QUOTES_CANDLES_RATE_LIMITED':
      return {
        badge: 'LIVE QUOTES — CANDLES RATE LIMITED',
        description: 'Live NSE quotes and indices remain active, while some Upstox candle requests are paused during a rate-limit cooldown.',
        tone: 'amber'
      };
    case 'PARTIAL_DATA':
      return {
        badge: 'PARTIAL DATA AVAILABLE',
        description: 'Some NSE quotes or historical candle analytics are currently unavailable. Displaying genuine available data without synthetic fill-ins.',
        tone: 'amber'
      };
    case 'CACHED_MANUAL_MODE':
      return {
        badge: 'CACHED DATA — MANUAL MODE',
        description: 'Automatic polling is Off. Showing the latest retrieved NSE prices and cached candles until you manually refresh.',
        tone: 'sky'
      };
    case 'CONNECTED_UPSTOX':
      return {
        badge: 'CONNECTED TO UPSTOX',
        description: 'Authenticated Upstox API v2 session active. Waiting for quote freshness confirmation.',
        tone: 'sky'
      };
    case 'MARKET_CLOSED':
      return {
        badge: 'MARKET CLOSED',
        description: 'NSE regular trading session is closed (Mon–Fri, 09:15–15:30 IST). Showing last available prices from Upstox.',
        tone: 'sky'
      };
    case 'LAST_CLOSE':
      return {
        badge: 'LAST AVAILABLE CLOSE',
        description: 'Showing last available closing prices retrieved from Upstox API v2.',
        tone: 'sky'
      };
    case 'STALE_DATA':
      return {
        badge: 'STALE DATA',
        description: 'Connected to Upstox API v2, but the latest upstream market timestamp is older than the freshness threshold.',
        tone: 'amber'
      };
    case 'AUTH_EXPIRED':
      return {
        badge: 'AUTHENTICATION EXPIRED',
        description: 'Upstox rejected credentials (HTTP 401/403). Market polling is paused until the server token is refreshed.',
        tone: 'rose'
      };
    case 'DATA_UNAVAILABLE':
      return {
        badge: 'DATA UNAVAILABLE',
        description: 'Upstox is configured, but genuine market data could not be retrieved right now. Synthetic fallback values are disabled in production mode.',
        tone: 'rose'
      };
    case 'CSV_DATASET':
      return {
        badge: 'CUSTOM CSV DATASET',
        description: 'User-uploaded historical OHLCV dataset loaded. Rule-based analytics computed locally.',
        tone: 'sky'
      };
    case 'DEMO_MODE':
    default:
      return {
        badge: 'DEMO DATA — NOT LIVE MARKET DATA',
        description: 'Operating in Demonstration Mode with synthetic data for educational testing. No live NSE quotes are active.',
        tone: 'amber'
      };
  }
}

/**
 * Helper to check whether a stock or index collection represents real Upstox data vs unavailable vs demo.
 * Accurately surfaces candle rate limits, partial data, auth expiry, and manual (Off) mode.
 */
export function resolveCollectionFeedState(params: {
  dataSource: string;
  stocks: StockQuote[];
  indices: MarketIndexSummary[];
  feedState?: MarketFeedState;
  isPollingActive?: boolean;
  authExpired?: boolean;
  candleRateLimited?: boolean;
  manualMode?: boolean;
  candlesLoadedCount?: number;
}): MarketFeedState {
  if (params.dataSource === 'CSV_UPLOADED') return 'CSV_DATASET';
  if (params.dataSource === 'DEMO_SYNTHETIC') return 'DEMO_MODE';
  if (params.authExpired || params.feedState === 'AUTH_EXPIRED') return 'AUTH_EXPIRED';

  const anyUnavailable =
    params.stocks.length > 0 && params.stocks.every(s => s.dataAvailable === false) &&
    params.indices.every(i => i.dataAvailable === false);
  const someStocksUnavailable =
    params.stocks.length > 0 &&
    params.stocks.some(s => s.dataAvailable === false) &&
    params.stocks.some(s => s.dataAvailable !== false);
  const anyStale = params.stocks.some(s => s.feedStatus === 'STALE') || params.indices.some(i => i.feedStatus === 'STALE');
  const anyClosed = params.stocks.some(s => s.feedStatus === 'MARKET_CLOSED') || params.indices.some(i => i.feedStatus === 'MARKET_CLOSED');
  const anyLive =
    params.stocks.some(s => s.feedStatus === 'LIVE' && s.isDemoData === false) ||
    params.indices.some(i => i.feedStatus === 'LIVE' && i.isDemoData === false);
  const totalStocks = params.stocks.length;
  const loadedCandles =
    typeof params.candlesLoadedCount === 'number'
      ? params.candlesLoadedCount
      : params.stocks.filter(s => s.candlesAvailable === true).length;
  const hasCompleteCandles = totalStocks > 0 && loadedCandles >= totalStocks;

  if (anyUnavailable) return 'DATA_UNAVAILABLE';
  if (anyStale) {
    if (
      !params.feedState ||
      params.feedState === 'LIVE_QUOTES' ||
      params.feedState === 'LIVE_QUOTES_WITH_ANALYTICS' ||
      params.feedState === 'PERIODICALLY_REFRESHED' ||
      params.feedState === 'CONNECTED_UPSTOX'
    ) {
      return 'STALE_DATA';
    }
  }

  // Surface independent historical candle rate-limit clearly while quotes remain healthy
  if (params.candleRateLimited && (anyLive || !anyClosed)) {
    return 'LIVE_QUOTES_CANDLES_RATE_LIMITED';
  }

  // Explicit manual mode (refresh = Off) must NEVER show PERIODICALLY_REFRESHED
  if (params.manualMode && (anyLive || anyClosed || params.feedState === 'LIVE_QUOTES' || params.feedState === 'PERIODICALLY_REFRESHED' || params.feedState === 'MARKET_CLOSED' || params.feedState === 'CACHED_MANUAL_MODE')) {
    if (someStocksUnavailable) return 'PARTIAL_DATA';
    if (anyClosed && !anyLive) return 'MARKET_CLOSED';
    return 'CACHED_MANUAL_MODE';
  }

  if (anyLive) {
    if (someStocksUnavailable) return 'PARTIAL_DATA';
    if (totalStocks > 0 && loadedCandles < totalStocks && params.candlesLoadedCount !== undefined) {
      return 'PARTIAL_DATA';
    }
    if (params.isPollingActive) {
      return hasCompleteCandles ? 'PERIODICALLY_REFRESHED' : 'LIVE_QUOTES';
    }
    return hasCompleteCandles ? 'LIVE_QUOTES_WITH_ANALYTICS' : 'LIVE_QUOTES';
  }

  if (params.feedState && params.feedState !== 'DEMO_MODE') {
    if (params.feedState === 'PERIODICALLY_REFRESHED' && !params.isPollingActive) {
      return 'CACHED_MANUAL_MODE';
    }
    if (params.feedState === 'LIVE_QUOTES' && params.isPollingActive) {
      return 'PERIODICALLY_REFRESHED';
    }
    return params.feedState;
  }

  if (anyClosed) return 'MARKET_CLOSED';
  return 'CONNECTED_UPSTOX';
}

/**
 * Returns true for sub-daily timeframes where Lightweight Charts requires numeric Unix epoch seconds.
 */
export function isIntradayTimeframe(timeframe: TimeFrame): boolean {
  return timeframe === '15M' || timeframe === '1H' || timeframe === '4H';
}

const istShortDateFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  day: '2-digit',
  month: 'short'
});

const istTimeHMFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const istDateTimeShortFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

/**
 * Formats a Lightweight Charts time value strictly in Asia/Kolkata without shifting Unix epoch seconds.
 */
export function formatISTChartCrosshairTime(time: string | number, timeframe: TimeFrame): string {
  if (typeof time === 'string') {
    return time;
  }
  if (!Number.isFinite(time) || time <= 0) return '';
  const date = new Date(time * 1000);
  if (Number.isNaN(date.getTime())) return '';
  if (isIntradayTimeframe(timeframe)) {
    return `${istDateTimeShortFormatter.format(date)} IST`;
  }
  return formatISTDateISO(date);
}

/**
 * Formats a Lightweight Charts timeScale tick mark strictly in Asia/Kolkata.
 */
export function formatISTChartTickMark(time: string | number, timeframe: TimeFrame): string {
  if (typeof time === 'string') {
    return time;
  }
  if (!Number.isFinite(time) || time <= 0) return '';
  const date = new Date(time * 1000);
  if (Number.isNaN(date.getTime())) return '';
  if (isIntradayTimeframe(timeframe)) {
    const hm = istTimeHMFormatter.format(date);
    // Highlight session open with date so multi-day intraday ranges remain easy to scan
    if (hm === '09:15') {
      return `${istShortDateFormatter.format(date)} ${hm}`;
    }
    return hm;
  }
  return istShortDateFormatter.format(date);
}

export interface NormalizedChartCandle {
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface LightweightChartSeriesPayload {
  isIntraday: boolean;
  candles: Array<{ time: string | number; open: number; high: number; low: number; close: number; volume: number }>;
  volumes: Array<{ time: string | number; value: number; color: string }>;
  smas: Record<number, Array<{ time: string | number; value: number }>>;
}

/**
 * Normalizes OHLCV candles into strictly ascending, unique-timestamp Lightweight Charts series.
 * - Intraday (15M, 1H, 4H): validated numeric Unix epoch seconds (never human-readable strings).
 * - Daily / Weekly (1D, 1W): ISO business date strings ("YYYY-MM-DD").
 * Keeps candlesticks, volume histogram, and SMA overlays aligned to identical time keys.
 */
export function buildLightweightChartSeries(
  rawCandles: OHLCVCandle[],
  timeframe: TimeFrame,
  smaPeriods: number[] = [20, 50]
): LightweightChartSeriesPayload {
  const intraday = isIntradayTimeframe(timeframe);
  if (!rawCandles || rawCandles.length === 0) {
    const emptySmas: Record<number, Array<{ time: string | number; value: number }>> = {};
    for (const p of smaPeriods) emptySmas[p] = [];
    return { isIntraday: intraday, candles: [], volumes: [], smas: emptySmas };
  }

  // Deduplicate by canonical sort key and validate finite positive OHLC values
  const dedupMap = new Map<string | number, NormalizedChartCandle & { sortKey: number }>();

  for (const c of rawCandles) {
    if (!c) continue;
    const { open, high, low, close, volume } = c;
    if (![open, high, low, close].every(v => typeof v === 'number' && Number.isFinite(v) && v > 0)) {
      continue;
    }
    if (high < low) continue;

    let timeUnix = typeof c.timeUnix === 'number' && Number.isFinite(c.timeUnix) && c.timeUnix > 0
      ? Math.floor(c.timeUnix)
      : 0;

    if (timeUnix === 0 && typeof c.timestamp === 'string' && c.timestamp.trim() !== '') {
      const parsed = Date.parse(c.timestamp);
      if (Number.isFinite(parsed) && parsed > 0) {
        timeUnix = Math.floor(parsed / 1000);
      }
    }

    if (intraday) {
      if (timeUnix <= 0) continue;
      dedupMap.set(timeUnix, {
        time: timeUnix,
        sortKey: timeUnix,
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0
      });
    } else {
      let businessDate = '';
      if (typeof c.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.timestamp.trim())) {
        businessDate = c.timestamp.trim();
      } else if (timeUnix > 0) {
        businessDate = formatISTDateISO(timeUnix * 1000);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) continue;
      const sortKey = timeUnix > 0 ? timeUnix : Date.parse(`${businessDate}T00:00:00Z`) / 1000;
      dedupMap.set(businessDate, {
        time: businessDate,
        sortKey,
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0
      });
    }
  }

  const ordered = Array.from(dedupMap.values()).sort((a, b) => a.sortKey - b.sortKey);

  // Guarantee strictly ascending keys (guards against equal businessDate or integer seconds)
  const strict: NormalizedChartCandle[] = [];
  for (const row of ordered) {
    const prev = strict[strict.length - 1];
    if (prev && prev.time === row.time) continue;
    if (intraday && prev && typeof prev.time === 'number' && typeof row.time === 'number' && row.time <= prev.time) {
      continue;
    }
    strict.push({
      time: row.time,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume
    });
  }

  const candles = strict.map(c => ({
    time: c.time,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume
  }));

  const volumes = strict.map(c => ({
    time: c.time,
    value: c.volume,
    color: c.close >= c.open ? 'rgba(16, 185, 129, 0.35)' : 'rgba(244, 63, 94, 0.35)'
  }));

  const smas: Record<number, Array<{ time: string | number; value: number }>> = {};
  for (const period of smaPeriods) {
    const pts: Array<{ time: string | number; value: number }> = [];
    if (period > 0 && strict.length >= period) {
      for (let i = period - 1; i < strict.length; i++) {
        let sum = 0;
        for (let j = 0; j < period; j++) {
          sum += strict[i - j].close;
        }
        pts.push({
          time: strict[i].time,
          value: Number((sum / period).toFixed(2))
        });
      }
    }
    smas[period] = pts;
  }

  return { isIntraday: intraday, candles, volumes, smas };
}

/**
 * Merges incoming quotes into previous state per-symbol immutably so progressive candle hydration
 * across stateless/isolated Cloudflare Worker requests (and regular quote refreshes) never wipes out
 * previously loaded genuine historical candles or derived analytics.
 *
 * Strictly prevents cross-provider contamination (e.g. never merges demo candles into Upstox quotes).
 */
export function mergeStockQuotesPreservingCandles(
  prev: StockQuote[],
  incoming: StockQuote[],
  recomputeFromCandles?: (params: {
    symbol: string;
    currentVolume: number;
    changePercent: number;
    candles: OHLCVCandle[];
    quoteTimestampMs?: number | null;
  }) => {
    avgVolume20D: number;
    relativeVolume: number;
    volatilityPercent: number;
    trend: StockQuote['trend'];
    bias: StockQuote['bias'];
    score: StockQuote['score'];
    activeOrderBlocks: StockQuote['activeOrderBlocks'];
    liquidityLevels: StockQuote['liquidityLevels'];
    analyticsAvailable: boolean;
    candlesAvailable: boolean;
    candleCount: number;
    analyticsNotice?: string;
  }
): StockQuote[] {
  if (!incoming || incoming.length === 0) return prev;
  if (!prev || prev.length === 0) return incoming.map(q => ({ ...q }));

  const prevBySymbol = new Map<string, StockQuote>();
  for (const item of prev) {
    prevBySymbol.set(resolveCanonicalSymbol(item.symbol), item);
  }

  const seen = new Set<string>();
  const merged: StockQuote[] = [];

  for (const next of incoming) {
    const key = resolveCanonicalSymbol(next.symbol);
    seen.add(key);
    const old = prevBySymbol.get(key);

    if (!old) {
      merged.push({ ...next });
      continue;
    }

    // Never mix demo candles with live Upstox quotes or vice versa
    const sameMode = Boolean(old.isDemoData) === Boolean(next.isDemoData);
    const incomingHasCandles = Boolean(next.candlesAvailable && next.candles1D && next.candles1D.length > 0);
    const oldHasCandles = Boolean(old.candlesAvailable && old.candles1D && old.candles1D.length > 0);

    // If quote refresh or another Worker isolate batch omits candles, preserve previously loaded valid candles
    if (sameMode && !incomingHasCandles && oldHasCandles) {
      const nextHasValidQuote = isQuoteEligibleForAnalytics(next);
      const nextIsStaleOrUnavailable =
        next.feedStatus === 'STALE' ||
        next.feedStatus === 'UNAVAILABLE' ||
        next.dataAvailable === false;
      const baseVolume = nextHasValidQuote ? next.volume : old.volume;
      const baseChangePct = nextHasValidQuote ? next.changePercent : old.changePercent;

      if (recomputeFromCandles && nextHasValidQuote) {
        const parsedQuoteMs = next.marketTimestamp ? Date.parse(next.marketTimestamp) : NaN;
        const analytics = recomputeFromCandles({
          symbol: next.symbol,
          currentVolume: baseVolume,
          changePercent: baseChangePct,
          candles: old.candles1D,
          quoteTimestampMs: Number.isFinite(parsedQuoteMs) && parsedQuoteMs > 0 ? parsedQuoteMs : null
        });
        merged.push({
          ...next,
          candles1D: old.candles1D,
          avgVolume20D: analytics.avgVolume20D,
          relativeVolume: analytics.relativeVolume,
          volatilityPercent: analytics.volatilityPercent,
          trend: analytics.trend,
          bias: analytics.bias,
          score: analytics.score,
          activeOrderBlocks: analytics.activeOrderBlocks,
          liquidityLevels: analytics.liquidityLevels,
          analyticsAvailable: analytics.analyticsAvailable,
          candlesAvailable: analytics.candlesAvailable,
          candleCount: analytics.candleCount,
          analyticsNotice: analytics.analyticsNotice
        });
      } else {
        merged.push({
          ...next,
          candles1D: old.candles1D,
          avgVolume20D: old.avgVolume20D,
          relativeVolume: old.relativeVolume,
          volatilityPercent: old.volatilityPercent,
          trend: old.trend,
          bias: old.bias,
          score: old.score,
          activeOrderBlocks: old.activeOrderBlocks,
          liquidityLevels: old.liquidityLevels,
          // Never resurrect analyticsAvailable=true on a stale or unavailable incoming quote
          analyticsAvailable: nextIsStaleOrUnavailable ? false : old.analyticsAvailable,
          candlesAvailable: old.candlesAvailable,
          candleCount: old.candleCount,
          analyticsNotice: next.analyticsNotice || old.analyticsNotice
        });
      }
      continue;
    }

    // Incoming quote itself is a partial unavailable failure during refresh — retain previous valid quote fields?
    // NO: keep genuine unavailability status honest, only preserve historical candles when sameMode & oldHasCandles (handled above).
    merged.push({ ...next });
  }

  // Retain previously known symbols only when incoming was a partial subset (e.g. single-batch update)
  if (incoming.length < prev.length) {
    for (const old of prev) {
      const key = resolveCanonicalSymbol(old.symbol);
      if (!seen.has(key)) {
        merged.push({ ...old });
      }
    }
  }

  return merged;
}

/**
 * Aggregates genuine lower-timeframe intraday OHLCV candles (e.g. 1minute or 30minute or 1hour)
 * into higher intraday buckets (15M, 1H, 4H) strictly within each IST trading day, anchored to 09:15 IST.
 * Never aggregates across trading-day boundaries and retains shortened final session candles.
 * Never fabricates intraday bars from daily candles.
 */
export function aggregateIntradayCandles(
  candles: OHLCVCandle[],
  bucketMinutes: 15 | 60 | 240
): OHLCVCandle[] {
  if (!candles || candles.length === 0) return [];
  const deduped = new Map<number, OHLCVCandle>();
  for (const c of candles) {
    if (Number.isFinite(c.timeUnix) && c.timeUnix > 0) {
      deduped.set(Math.floor(c.timeUnix), c);
    }
  }

  const buckets = new Map<string, OHLCVCandle[]>();
  for (const c of deduped.values()) {
    const p = getISTParts(c.timeUnix * 1000);
    const dateKey = `${p.year}-${p.month}-${p.day}`;
    const totalMin = p.hour * 60 + p.minute;
    // Align intraday buckets strictly relative to NSE 09:15 IST (555 min) within the same IST date
    const offset = Math.max(0, totalMin - 555);
    const bucketIdx = Math.floor(offset / bucketMinutes);
    const key = `${dateKey}_${bucketIdx}`;
    const arr = buckets.get(key) || [];
    arr.push(c);
    buckets.set(key, arr);
  }

  const out: OHLCVCandle[] = [];
  for (const group of buckets.values()) {
    group.sort((a, b) => a.timeUnix - b.timeUnix);
    const first = group[0];
    const last = group[group.length - 1];
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    for (const bar of group) {
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
      volume += bar.volume;
    }
    out.push({
      timestamp: first.timestamp,
      timeUnix: first.timeUnix,
      open: Number(first.open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(last.close.toFixed(2)),
      volume: Math.round(volume)
    });
  }

  return out.sort((a, b) => a.timeUnix - b.timeUnix);
}
