import type {
  MarketDirection,
  MarketIndexSummary,
  OHLCVCandle,
  SectorSummary,
  StockQuote
} from '../types/market.ts';

export type MarketFeedState =
  | 'CONNECTED_UPSTOX'
  | 'LIVE_QUOTES'
  | 'PERIODICALLY_REFRESHED'
  | 'MARKET_CLOSED'
  | 'LAST_CLOSE'
  | 'STALE_DATA'
  | 'DATA_UNAVAILABLE'
  | 'DEMO_MODE'
  | 'CSV_DATASET';

export interface MarketSessionInfo {
  isOpen: boolean;
  isWeekend: boolean;
  isHolidayOrClosed: boolean;
  sessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND';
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

/**
 * Computes NSE regular session status in Asia/Kolkata.
 * NSE regular equity session: Mon-Fri, 09:15 to 15:30 IST (pre-open 09:00-09:15 IST).
 */
export function getMarketSessionInfo(nowInput: Date | number = new Date()): MarketSessionInfo {
  const date = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const p = getISTParts(date);
  const minuteOfDay = p.hour * 60 + p.minute;
  const isWeekend = p.weekday === 'Sat' || p.weekday === 'Sun';

  let sessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' = 'CLOSED';
  if (isWeekend) {
    sessionState = 'WEEKEND';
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
    sessionState,
    istDateISO: `${p.year}-${p.month}-${p.day}`,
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

/**
 * Computes real breadth and sentiment dynamically from the returned tracked securities.
 * Never hardcodes tone labels or returns synthetic fallback percentages.
 */
export function calculateMarketBreadthAndSentiment(stocks: StockQuote[]): MarketBreadthAndSentiment {
  const totalTracked = stocks.length;
  const quoted = stocks.filter(s => s.dataAvailable !== false && Number.isFinite(s.lastPrice) && s.lastPrice > 0);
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

  const analyzed = quoted.filter(s => s.analyticsAvailable !== false);
  const bullishBias = analyzed.filter(s => s.bias === 'BULLISH').length;
  const bearishBias = analyzed.filter(s => s.bias === 'BEARISH').length;
  const neutralBias = analyzed.length - bullishBias - bearishBias;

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
 * Derives dynamic sector performance strictly from the active securities list.
 * Never fabricates sector returns or NIFTY index weights.
 */
export function deriveSectorsFromStocks(stocks: StockQuote[]): SectorSummary[] {
  const quoted = stocks.filter(s => s.dataAvailable !== false && Number.isFinite(s.lastPrice) && s.lastPrice > 0);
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

    const rvolMembers = members.filter(m => Number.isFinite(m.relativeVolume) && m.relativeVolume > 0 && m.analyticsAvailable !== false);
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
 */
export function resolveCollectionFeedState(params: {
  dataSource: string;
  stocks: StockQuote[];
  indices: MarketIndexSummary[];
  feedState?: MarketFeedState;
  isPollingActive?: boolean;
}): MarketFeedState {
  if (params.dataSource === 'CSV_UPLOADED') return 'CSV_DATASET';
  if (params.dataSource === 'DEMO_SYNTHETIC') return 'DEMO_MODE';
  if (params.feedState && params.feedState !== 'DEMO_MODE') {
    if (params.feedState === 'LIVE_QUOTES' && params.isPollingActive) {
      return 'PERIODICALLY_REFRESHED';
    }
    return params.feedState;
  }

  const anyUnavailable =
    params.stocks.length > 0 && params.stocks.every(s => s.dataAvailable === false) &&
    params.indices.every(i => i.dataAvailable === false);
  if (anyUnavailable) return 'DATA_UNAVAILABLE';

  const anyStale = params.stocks.some(s => s.feedStatus === 'STALE') || params.indices.some(i => i.feedStatus === 'STALE');
  if (anyStale) return 'STALE_DATA';

  const anyClosed = params.stocks.some(s => s.feedStatus === 'MARKET_CLOSED') || params.indices.some(i => i.feedStatus === 'MARKET_CLOSED');
  if (anyClosed) return 'MARKET_CLOSED';

  const anyLive = params.stocks.some(s => s.feedStatus === 'LIVE' && s.isDemoData === false) ||
    params.indices.some(i => i.feedStatus === 'LIVE' && i.isDemoData === false);
  if (anyLive) {
    return params.isPollingActive ? 'PERIODICALLY_REFRESHED' : 'LIVE_QUOTES';
  }

  return 'CONNECTED_UPSTOX';
}

/**
 * Aggregates genuine lower-timeframe intraday OHLCV candles (e.g. 1minute or 30minute)
 * into higher intraday buckets (15M, 1H, 4H) anchored to IST trading session boundaries.
 * Never fabricates intraday bars from daily candles.
 */
export function aggregateIntradayCandles(
  candles: OHLCVCandle[],
  bucketMinutes: 15 | 60 | 240
): OHLCVCandle[] {
  if (!candles || candles.length === 0) return [];
  const buckets = new Map<string, OHLCVCandle[]>();

  for (const c of candles) {
    const p = getISTParts(c.timeUnix * 1000);
    const dateKey = `${p.year}-${p.month}-${p.day}`;
    const totalMin = p.hour * 60 + p.minute;
    // Align intraday buckets relative to NSE 09:15 IST (555 min)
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
