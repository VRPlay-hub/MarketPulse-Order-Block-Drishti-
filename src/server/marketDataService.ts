import type {
  OHLCVCandle,
  StockQuote,
  MarketIndexSummary,
  TimeFrame
} from '../types/market.ts';
import { MOCK_STOCKS, MOCK_INDICES } from '../data/mockMarketData.ts';
import {
  TRACKED_UNIVERSE_METADATA,
  TRACKED_UNIVERSE_BY_SYMBOL,
  TRACKED_INDEX_METADATA
} from '../data/trackedUniverse.ts';
import { deriveStockAnalyticsFromCandles } from '../utils/calculations.ts';
import {
  aggregateIntradayCandles,
  formatISTDateISO,
  formatISTTime,
  formatISTTimestamp,
  getMarketSessionInfo,
  parseUpstreamTimestampMs,
  type MarketFeedState
} from '../utils/marketFormat.ts';

export const DEMO_DATA_NOTICE = 'DEMO DATA — NOT LIVE MARKET DATA';

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
}

export class MarketCacheManager {
  private cache: Map<string, CacheEntry<unknown>> = new Map();
  private hits: number = 0;
  private misses: number = 0;

  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    this.hits++;
    return entry.value as T;
  }

  peek<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      return null;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlSeconds: number): void {
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000
    });
  }

  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }

  getStats(): CacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.cache.size
    };
  }
}

export const globalMarketCache = new MarketCacheManager();

// Module-level upstream telemetry so constructing a provider per request never fakes freshness
let lastUpstreamTickMs: number | null = null;
let lastServerCheckMs: number | null = null;
let lastUpstreamError: string | null = null;

export function resetProviderTelemetryForTests(): void {
  lastUpstreamTickMs = null;
  lastServerCheckMs = null;
  lastUpstreamError = null;
  globalMarketCache.clear();
}

/**
 * Validates candlestick series invariants and strict chronological order
 */
export function validateMarketCandles(candles: OHLCVCandle[]): {
  isValid: boolean;
  errors: string[];
  sanitized: OHLCVCandle[];
} {
  const errors: string[] = [];
  if (!candles || candles.length === 0) {
    return { isValid: false, errors: ['Candle array is empty.'], sanitized: [] };
  }

  const sanitized: OHLCVCandle[] = [];
  let previousTimeUnix = -Infinity;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const indexPrefix = `Candle[${i}] (${c.timestamp || 'unknown'}):`;

    if (isNaN(c.open) || isNaN(c.high) || isNaN(c.low) || isNaN(c.close)) {
      errors.push(`${indexPrefix} Contains NaN prices.`);
      continue;
    }

    if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0) {
      errors.push(`${indexPrefix} Prices must be strictly positive.`);
      continue;
    }

    if (c.high < c.low) {
      errors.push(`${indexPrefix} Invariant violation: High (${c.high}) < Low (${c.low}).`);
      continue;
    }

    const maxBody = Math.max(c.open, c.close);
    const minBody = Math.min(c.open, c.close);

    if (c.high < maxBody - 0.001) {
      errors.push(`${indexPrefix} High (${c.high}) is lower than max(Open, Close) (${maxBody}).`);
      continue;
    }

    if (c.low > minBody + 0.001) {
      errors.push(`${indexPrefix} Low (${c.low}) is higher than min(Open, Close) (${minBody}).`);
      continue;
    }

    if (c.volume < 0 || isNaN(c.volume)) {
      errors.push(`${indexPrefix} Volume cannot be negative or NaN.`);
      continue;
    }

    // Chronological order check
    if (c.timeUnix <= previousTimeUnix) {
      errors.push(`${indexPrefix} Chronological violation: Unix timestamp (${c.timeUnix}) is not strictly greater than previous (${previousTimeUnix}).`);
      continue;
    }

    previousTimeUnix = c.timeUnix;
    sanitized.push(c);
  }

  return {
    isValid: errors.length === 0,
    errors,
    sanitized
  };
}

/**
 * Checks feed staleness considering Indian Standard Time (Asia/Kolkata) market sessions.
 */
export function checkFeedStaleness(
  lastTimestampMs: number | null,
  currentDate: Date = new Date()
): {
  isStale: boolean;
  status: 'ACTIVE_LIVE' | 'SESSION_CLOSED' | 'FEED_STALE';
  latencyMs: number;
  lastTickTimeIST: string;
} {
  const session = getMarketSessionInfo(currentDate);

  if (lastTimestampMs === null || !Number.isFinite(lastTimestampMs) || lastTimestampMs <= 0) {
    return {
      isStale: session.isOpen,
      status: session.isOpen ? 'FEED_STALE' : 'SESSION_CLOSED',
      latencyMs: 0,
      lastTickTimeIST: 'Unavailable'
    };
  }

  const latencyMs = Math.max(0, currentDate.getTime() - lastTimestampMs);
  const lastTickTimeIST = formatISTTimestamp(lastTimestampMs);

  if (!session.isOpen) {
    return {
      isStale: false,
      status: 'SESSION_CLOSED',
      latencyMs,
      lastTickTimeIST
    };
  }

  // During regular market hours, any upstream tick older than 60 seconds is flagged stale
  const isStale = latencyMs > 60 * 1000;
  return {
    isStale,
    status: isStale ? 'FEED_STALE' : 'ACTIVE_LIVE',
    latencyMs,
    lastTickTimeIST
  };
}

export interface ProviderStatus {
  providerId: string;
  providerName: string;
  isConfigured: boolean;
  isRealTime: boolean;
  rateLimitRemaining: number;
  cacheHitRatePercent: number;
  feedHealth: 'HEALTHY' | 'STALE' | 'OFFLINE' | 'SYNTHETIC_SIMULATION' | 'MARKET_CLOSED';
  feedState?: MarketFeedState;
  marketSessionState?: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND';
  demoNotice: string;
  lastTickTime: string;
  lastMarketTimestamp?: string | null;
  serverCheckedAt?: string;
  lastError?: string | null;
  latencyMs: number;
  candlesCachedCount?: number;
  trackedUniverseCount?: number;
}

/**
 * Canonical Upstox Instrument Key mapping for NSE Equities and Benchmarks.
 * Upstox API v2 requires 'EXCHANGE|ISIN' format for equities and 'NSE_INDEX|IndexName' for indices.
 */
export const NSE_INSTRUMENT_MAP: Record<string, string> = {
  ...Object.fromEntries(TRACKED_UNIVERSE_METADATA.map(m => [m.symbol, m.instrumentKey])),
  MM: 'NSE_EQ|INE101A01026',
  NIFTY: 'NSE_INDEX|Nifty 50',
  BANKNIFTY: 'NSE_INDEX|Nifty Bank',
  VIX: 'NSE_INDEX|India VIX',
  'INDIA VIX': 'NSE_INDEX|India VIX'
};

export function getUpstoxInstrumentKey(symbol: string): string {
  const clean = symbol.toUpperCase().trim();
  if (clean.startsWith('NSE_EQ|') || clean.startsWith('NSE_INDEX|')) {
    return clean;
  }
  return NSE_INSTRUMENT_MAP[clean] || `NSE_EQ|${clean}`;
}

export interface GetQuotesOptions {
  hydrateCandles?: boolean;
  batchOffset?: number;
  batchLimit?: number;
  forceRefresh?: boolean;
}

export interface IMarketDataProvider {
  readonly providerId: string;
  readonly providerName: string;
  readonly isConfigured: boolean;
  getStatus(): ProviderStatus;
  getQuotes(symbols: string[], options?: GetQuotesOptions): Promise<StockQuote[]>;
  getCandles(symbol: string, timeframe: TimeFrame, count?: number): Promise<OHLCVCandle[]>;
  getIndices(): Promise<MarketIndexSummary[]>;
}

/**
 * Runs async tasks with bounded concurrency to respect Upstox rate limits and Cloudflare Workers limits.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  async function runWorker(): Promise<void> {
    while (nextIdx < items.length) {
      const current = nextIdx++;
      results[current] = await worker(items[current], current);
    }
  }

  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

function getCachedDailyCandlesCount(): number {
  let count = 0;
  for (const meta of TRACKED_UNIVERSE_METADATA) {
    const cached = globalMarketCache.peek<OHLCVCandle[]>(`upstox_daily_candles_${meta.symbol}`);
    if (cached && cached.length > 0) count++;
  }
  return count;
}

function buildUnavailableQuote(symbol: string, reason: string, serverCheckedAt: string): StockQuote {
  const meta = TRACKED_UNIVERSE_BY_SYMBOL[symbol];
  return {
    symbol,
    companyName: meta?.companyName || symbol,
    sector: meta?.sector || 'Unclassified',
    marketCapCr: 0,
    lastPrice: 0,
    previousClose: 0,
    open: 0,
    dayHigh: 0,
    dayLow: 0,
    change: 0,
    changePercent: 0,
    volume: 0,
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
      conflictingSignals: [reason],
      dataCompleteness: 0
    },
    activeOrderBlocks: [],
    liquidityLevels: [],
    candles1D: [],
    isDemoData: false,
    dataAvailable: false,
    analyticsAvailable: false,
    candlesAvailable: false,
    candleCount: 0,
    analyticsNotice: reason,
    feedStatus: 'UNAVAILABLE',
    lastUpdated: 'Unavailable',
    serverCheckedAt,
    dataSource: 'Upstox Developer API v2 (Unavailable)'
  };
}

function buildUnavailableIndex(
  meta: { symbol: string; name: string },
  reason: string,
  serverCheckedAt: string
): MarketIndexSummary {
  return {
    name: meta.name,
    symbol: meta.symbol,
    lastPrice: 0,
    change: 0,
    changePercent: 0,
    dayHigh: 0,
    dayLow: 0,
    advancingCount: 0,
    decliningCount: 0,
    unchangedCount: 0,
    isDemoData: false,
    dataAvailable: false,
    demoNotice: reason,
    feedStatus: 'UNAVAILABLE',
    lastUpdated: 'Unavailable',
    serverCheckedAt,
    dataSource: 'Upstox Developer API v2 (Unavailable)'
  };
}

/**
 * Formats an Upstox API candle array row ([isoTimestamp, o, h, l, c, v, oi?]) into OHLCVCandle.
 */
function parseUpstoxCandleRow(
  row: [string, number, number, number, number, number],
  isIntraday: boolean
): OHLCVCandle | null {
  if (!Array.isArray(row) || row.length < 6) return null;
  const ms = Date.parse(row[0]);
  if (!Number.isFinite(ms)) return null;

  const open = Number(row[1]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);

  if (![open, high, low, close].every(v => Number.isFinite(v) && v > 0)) return null;

  const timeUnix = Math.floor(ms / 1000);
  const timestamp = isIntraday ? formatISTTimestamp(ms).replace(' IST', '') : formatISTDateISO(ms);

  return {
    timestamp,
    timeUnix,
    open: Number(open.toFixed(2)),
    high: Number(high.toFixed(2)),
    low: Number(low.toFixed(2)),
    close: Number(close.toFixed(2)),
    volume: Number.isFinite(volume) && volume >= 0 ? Math.round(volume) : 0
  };
}

/**
 * Computes date range in Asia/Kolkata calendar dates with sufficient weekend/holiday buffer.
 */
function buildISTDateRange(timeframe: TimeFrame, count: number, now: Date = new Date()): {
  toDate: string;
  fromDate: string;
} {
  const safeCount = Math.max(5, Math.min(365, count));
  let calendarDaysBack = 90;
  if (timeframe === '1D') {
    calendarDaysBack = Math.max(90, Math.ceil(safeCount * 1.65) + 14);
  } else if (timeframe === '1W') {
    calendarDaysBack = Math.max(180, safeCount * 7 + 28);
  } else {
    // Intraday lookback bounded for Upstox v2 minute endpoints
    calendarDaysBack = Math.min(30, Math.max(7, Math.ceil(safeCount / 10) + 5));
  }

  const toDate = formatISTDateISO(now);
  const fromDate = formatISTDateISO(now.getTime() - calendarDaysBack * 24 * 60 * 60 * 1000);
  return { toDate, fromDate };
}

/**
 * Synthetic Demonstration Provider
 * Default zero-config provider running locally with clearly labelled synthetic data.
 * Completely isolated from production UpstoxMarketProvider results.
 */
export class DemonstrationMarketProvider implements IMarketDataProvider {
  readonly providerId = 'synthetic_demo';
  readonly providerName = 'Synthetic Demonstration Provider';
  readonly isConfigured = true;

  getStatus(): ProviderStatus {
    const cacheStats = globalMarketCache.getStats();
    const totalReq = cacheStats.hits + cacheStats.misses;
    const hitRate = totalReq > 0 ? Number(((cacheStats.hits / totalReq) * 100).toFixed(1)) : 0;
    const session = getMarketSessionInfo();

    return {
      providerId: this.providerId,
      providerName: this.providerName,
      isConfigured: true,
      isRealTime: false,
      rateLimitRemaining: 99999,
      cacheHitRatePercent: hitRate,
      feedHealth: 'SYNTHETIC_SIMULATION',
      feedState: 'DEMO_MODE',
      marketSessionState: session.sessionState,
      demoNotice: DEMO_DATA_NOTICE,
      lastTickTime: formatISTTime(Date.now()) + ' (Simulated)',
      lastMarketTimestamp: null,
      serverCheckedAt: formatISTTimestamp(Date.now()),
      lastError: null,
      latencyMs: 0,
      candlesCachedCount: 0,
      trackedUniverseCount: MOCK_STOCKS.length
    };
  }

  async getQuotes(symbols: string[]): Promise<StockQuote[]> {
    const nowTime = formatISTTime(Date.now()) + ' (Simulated)';
    const checkedAt = formatISTTimestamp(Date.now());
    if (!symbols || symbols.length === 0) {
      return MOCK_STOCKS.map(q => ({
        ...q,
        isDemoData: true,
        dataAvailable: true,
        analyticsAvailable: true,
        candlesAvailable: q.candles1D.length > 0,
        candleCount: q.candles1D.length,
        demoNotice: DEMO_DATA_NOTICE,
        feedStatus: 'SIMULATED' as const,
        lastUpdated: nowTime,
        serverCheckedAt: checkedAt,
        dataSource: 'Synthetic Demonstration Provider'
      }));
    }

    return symbols.map(sym => {
      const existing = MOCK_STOCKS.find(s => s.symbol === sym);
      const base = existing || MOCK_STOCKS[0];
      return {
        ...base,
        symbol: sym,
        companyName: existing ? existing.companyName : `${sym} (Demonstration)`,
        isDemoData: true,
        dataAvailable: true,
        analyticsAvailable: true,
        candlesAvailable: base.candles1D.length > 0,
        candleCount: base.candles1D.length,
        demoNotice: DEMO_DATA_NOTICE,
        feedStatus: 'SIMULATED' as const,
        lastUpdated: nowTime,
        serverCheckedAt: checkedAt,
        dataSource: 'Synthetic Demonstration Provider'
      };
    });
  }

  async getCandles(symbol: string, _timeframe: TimeFrame, count = 60): Promise<OHLCVCandle[]> {
    const stock = MOCK_STOCKS.find(s => s.symbol === symbol) || MOCK_STOCKS[0];
    return stock.candles1D.slice(-count);
  }

  async getIndices(): Promise<MarketIndexSummary[]> {
    const nowTime = formatISTTime(Date.now()) + ' (Simulated)';
    const checkedAt = formatISTTimestamp(Date.now());
    return MOCK_INDICES.map(i => ({
      ...i,
      isDemoData: true,
      dataAvailable: true,
      demoNotice: DEMO_DATA_NOTICE,
      feedStatus: 'SIMULATED' as const,
      lastUpdated: nowTime,
      serverCheckedAt: checkedAt,
      dataSource: 'Synthetic Demonstration Provider'
    }));
  }
}

/**
 * Upstox Developer API v2 Provider Implementation
 * Strictly separates genuine market data from synthetic demonstration mode.
 * When configured, NEVER inherits mock prices, mock scores, mock order blocks, mock candles, or simulated VIX.
 */
export class UpstoxMarketProvider implements IMarketDataProvider {
  readonly providerId = 'upstox';
  readonly providerName = 'Upstox Developer API v2';
  private accessToken: string | undefined;

  constructor(token?: string) {
    this.accessToken =
      token ||
      UpstoxSessionManager.getToken() ||
      (typeof process !== 'undefined' ? process.env?.UPSTOX_ACCESS_TOKEN : undefined);
  }

  get isConfigured(): boolean {
    return Boolean(this.accessToken && this.accessToken.trim() !== '');
  }

  getStatus(): ProviderStatus {
    const cacheStats = globalMarketCache.getStats();
    const totalReq = cacheStats.hits + cacheStats.misses;
    const hitRate = totalReq > 0 ? Number(((cacheStats.hits / totalReq) * 100).toFixed(1)) : 0;
    const session = getMarketSessionInfo();
    const staleness = checkFeedStaleness(lastUpstreamTickMs);
    const candlesCachedCount = getCachedDailyCandlesCount();

    if (!this.isConfigured) {
      return {
        providerId: this.providerId,
        providerName: this.providerName,
        isConfigured: false,
        isRealTime: false,
        rateLimitRemaining: 0,
        cacheHitRatePercent: hitRate,
        feedHealth: 'SYNTHETIC_SIMULATION',
        feedState: 'DEMO_MODE',
        marketSessionState: session.sessionState,
        demoNotice: DEMO_DATA_NOTICE,
        lastTickTime: 'Unavailable',
        lastMarketTimestamp: null,
        serverCheckedAt: lastServerCheckMs ? formatISTTimestamp(lastServerCheckMs) : undefined,
        lastError: lastUpstreamError,
        latencyMs: 0,
        candlesCachedCount: 0,
        trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length
      };
    }

    let feedHealth: ProviderStatus['feedHealth'] = 'HEALTHY';
    let feedState: MarketFeedState = 'CONNECTED_UPSTOX';

    if (lastUpstreamError) {
      feedHealth = 'OFFLINE';
      feedState = 'DATA_UNAVAILABLE';
    } else if (!session.isOpen) {
      feedHealth = 'MARKET_CLOSED';
      feedState = 'MARKET_CLOSED';
    } else if (lastUpstreamTickMs === null) {
      feedHealth = 'HEALTHY';
      feedState = 'CONNECTED_UPSTOX';
    } else if (staleness.isStale) {
      feedHealth = 'STALE';
      feedState = 'STALE_DATA';
    } else {
      feedHealth = 'HEALTHY';
      feedState = 'LIVE_QUOTES';
    }

    return {
      providerId: this.providerId,
      providerName: this.providerName,
      isConfigured: true,
      isRealTime: !lastUpstreamError && session.isOpen && !staleness.isStale && lastUpstreamTickMs !== null,
      rateLimitRemaining: 50,
      cacheHitRatePercent: hitRate,
      feedHealth,
      feedState,
      marketSessionState: session.sessionState,
      demoNotice: lastUpstreamError
        ? `Upstox Error: ${lastUpstreamError}`
        : !session.isOpen
        ? 'NSE MARKET CLOSED — SHOWING LAST AVAILABLE UPSTOX PRICES'
        : staleness.isStale
        ? 'UPSTOX DATA STALE'
        : 'CONNECTED TO UPSTOX API v2 (CACHED POLLING)',
      lastTickTime: lastUpstreamTickMs ? formatISTTimestamp(lastUpstreamTickMs) : 'Awaiting first quote',
      lastMarketTimestamp: lastUpstreamTickMs ? new Date(lastUpstreamTickMs).toISOString() : null,
      serverCheckedAt: lastServerCheckMs ? formatISTTimestamp(lastServerCheckMs) : formatISTTimestamp(Date.now()),
      lastError: lastUpstreamError,
      latencyMs: lastUpstreamTickMs ? staleness.latencyMs : 0,
      candlesCachedCount,
      trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length
    };
  }

  private async fetchJsonWithHandling(url: string): Promise<{ ok: true; json: any } | { ok: false; status: number; error: string }> {
    const res = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${this.accessToken}`
      }
    });

    if (res.status === 401) {
      const error = 'HTTP 401: Invalid or expired Upstox access token';
      lastUpstreamError = error;
      return { ok: false, status: 401, error };
    }

    if (res.status === 429) {
      const error = 'HTTP 429: Upstox API rate limit reached';
      lastUpstreamError = error;
      return { ok: false, status: 429, error };
    }

    if (!res.ok) {
      let details = '';
      try {
        const errBody = await res.json();
        details = errBody.message || (errBody.errors && JSON.stringify(errBody.errors)) || '';
      } catch {
        details = res.statusText;
      }
      const error = `Upstox API returned status ${res.status}: ${details || res.statusText}`;
      return { ok: false, status: res.status, error };
    }

    const json = await res.json();
    return { ok: true, json };
  }

  /**
   * Fetches and caches genuine Upstox daily OHLCV candles for a single symbol.
   * Returns empty array if unavailable (never substitutes synthetic demo candles).
   */
  private async fetchDailyCandlesForSymbol(symbol: string, count = 80): Promise<OHLCVCandle[]> {
    const cacheKey = `upstox_daily_candles_${symbol}`;
    const cached = globalMarketCache.get<OHLCVCandle[]>(cacheKey);
    if (cached && cached.length > 0) {
      return cached.slice(-count);
    }

    const session = getMarketSessionInfo();
    const ttlSeconds = session.isOpen ? 1800 : 21600; // 30m during session, 6h when closed

    const instrumentKey = getUpstoxInstrumentKey(symbol);
    const { toDate, fromDate } = buildISTDateRange('1D', count);
    const url = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/day/${toDate}/${fromDate}`;

    try {
      const resp = await this.fetchJsonWithHandling(url);
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 429) {
          throw new Error(resp.error);
        }
        return [];
      }

      const rawCandles: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
      const parsed = rawCandles
        .map(row => parseUpstoxCandleRow(row, false))
        .filter((c): c is OHLCVCandle => c !== null)
        .reverse();

      const validation = validateMarketCandles(parsed);
      if (validation.sanitized.length > 0) {
        globalMarketCache.set(cacheKey, validation.sanitized, ttlSeconds);
        return validation.sanitized.slice(-count);
      }
      return [];
    } catch (err) {
      console.warn(`Upstox daily candle fetch failed for ${symbol}:`, err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  async getQuotes(symbols: string[], options: GetQuotesOptions = {}): Promise<StockQuote[]> {
    if (!this.isConfigured) {
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getQuotes(symbols);
    }

    const targetSymbols =
      symbols && symbols.length > 0
        ? symbols.map(s => s.toUpperCase().trim()).filter(Boolean)
        : TRACKED_UNIVERSE_METADATA.map(s => s.symbol);

    const session = getMarketSessionInfo();
    const quoteTtl = session.isOpen ? 15 : 180; // 15s during market hours, 3m when closed
    const cacheKey = `upstox_quotes_raw_${targetSymbols.slice().sort().join('_')}`;
    const serverCheckedAt = formatISTTimestamp(Date.now());
    lastServerCheckMs = Date.now();

    let rawDataObj: Record<string, any> | null = options.forceRefresh
      ? null
      : globalMarketCache.get<Record<string, any>>(cacheKey);

    if (!rawDataObj) {
      // Filter to valid Upstox keys
      const validEncodedKeys: string[] = [];
      for (const sym of targetSymbols) {
        const key = getUpstoxInstrumentKey(sym);
        if (NSE_INSTRUMENT_MAP[sym] || /^NSE_(EQ\|INE[A-Z0-9]{9}|INDEX\|.+)$/.test(key)) {
          validEncodedKeys.push(encodeURIComponent(key));
        }
      }

      if (validEncodedKeys.length === 0) {
        return targetSymbols.map(sym =>
          buildUnavailableQuote(sym, 'Symbol is not mapped to a verified Upstox NSE instrument key.', serverCheckedAt)
        );
      }

      try {
        // 1 batched subrequest for all quotes
        const instrumentParam = validEncodedKeys.join(',');
        const resp = await this.fetchJsonWithHandling(
          `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${instrumentParam}`
        );

        if (!resp.ok) {
          lastUpstreamError = resp.error;
          return targetSymbols.map(sym => buildUnavailableQuote(sym, resp.error, serverCheckedAt));
        }

        rawDataObj = resp.json?.data || {};
        lastUpstreamError = null;
        globalMarketCache.set(cacheKey, rawDataObj, quoteTtl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error contacting Upstox API';
        lastUpstreamError = msg;
        return targetSymbols.map(sym => buildUnavailableQuote(sym, msg, serverCheckedAt));
      }
    }

    // Optional bounded candle hydration batch (default max 8 symbols/request to stay well under Cloudflare Free 50 subrequest limit)
    if (options.hydrateCandles) {
      const offset = Math.max(0, options.batchOffset ?? 0);
      const limit = Math.max(1, Math.min(12, options.batchLimit ?? 8));
      const slice = targetSymbols.slice(offset, offset + limit);
      const uncachedSlice = slice.filter(sym => !globalMarketCache.peek(`upstox_daily_candles_${sym}`));

      if (uncachedSlice.length > 0) {
        await mapWithConcurrency(uncachedSlice, 4, async sym => {
          await this.fetchDailyCandlesForSymbol(sym, 80);
        });
      }
    }

    const quotesData: Record<string, any> = rawDataObj || {};
    let newestUpstreamMs: number | null = null;
    const results: StockQuote[] = [];

    for (const symbol of targetSymbols) {
      const meta = TRACKED_UNIVERSE_BY_SYMBOL[symbol];
      const isinKey = getUpstoxInstrumentKey(symbol).replace('|', ':');
      const symKey = `NSE_EQ:${symbol}`;
      const item = quotesData[isinKey] || quotesData[symKey];

      if (!item || typeof item.last_price !== 'number' || !Number.isFinite(item.last_price) || item.last_price <= 0) {
        results.push(
          buildUnavailableQuote(symbol, 'Quote missing or invalid in Upstox API response.', serverCheckedAt)
        );
        continue;
      }

      const lastPrice = Number(item.last_price);
      const netChange = typeof item.net_change === 'number' && Number.isFinite(item.net_change) ? item.net_change : null;
      const ohlcClose = typeof item.ohlc?.close === 'number' && item.ohlc.close > 0 ? item.ohlc.close : null;

      const prevClose = ohlcClose ?? (netChange !== null ? Number((lastPrice - netChange).toFixed(2)) : 0);
      const change = netChange !== null
        ? Number(netChange.toFixed(2))
        : prevClose > 0
        ? Number((lastPrice - prevClose).toFixed(2))
        : 0;
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      const open = typeof item.ohlc?.open === 'number' && item.ohlc.open > 0 ? Number(item.ohlc.open) : 0;
      const dayHigh = typeof item.ohlc?.high === 'number' && item.ohlc.high > 0 ? Number(item.ohlc.high) : 0;
      const dayLow = typeof item.ohlc?.low === 'number' && item.ohlc.low > 0 ? Number(item.ohlc.low) : 0;
      const volume = typeof item.volume === 'number' && Number.isFinite(item.volume) && item.volume >= 0 ? Math.round(item.volume) : 0;

      // Extract genuine upstream timestamp (never substitute server clock silently)
      const upstreamMs =
        parseUpstreamTimestampMs(item.last_trade_time) ??
        parseUpstreamTimestampMs(item.timestamp);

      if (upstreamMs !== null && (newestUpstreamMs === null || upstreamMs > newestUpstreamMs)) {
        newestUpstreamMs = upstreamMs;
      }

      const staleness = checkFeedStaleness(upstreamMs);
      let feedStatus: StockQuote['feedStatus'] = 'LIVE';
      if (!session.isOpen) {
        feedStatus = 'MARKET_CLOSED';
      } else if (staleness.isStale) {
        feedStatus = 'STALE';
      }

      // Compute ALL analytical fields strictly from genuine cached historical candles
      const cachedCandles = globalMarketCache.peek<OHLCVCandle[]>(`upstox_daily_candles_${symbol}`) || [];
      const analytics = deriveStockAnalyticsFromCandles({
        symbol,
        currentVolume: volume,
        changePercent,
        candles: cachedCandles
      });

      results.push({
        symbol,
        companyName: meta?.companyName || symbol,
        sector: meta?.sector || 'Unclassified',
        marketCapCr: 0, // Not provided by Upstox quote endpoint
        lastPrice: Number(lastPrice.toFixed(2)),
        previousClose: Number(prevClose.toFixed(2)),
        open: Number(open.toFixed(2)),
        dayHigh: Number(dayHigh.toFixed(2)),
        dayLow: Number(dayLow.toFixed(2)),
        change,
        changePercent,
        volume,
        avgVolume20D: analytics.avgVolume20D,
        relativeVolume: analytics.relativeVolume,
        volatilityPercent: analytics.volatilityPercent,
        trend: analytics.trend,
        bias: analytics.bias,
        score: analytics.score,
        activeOrderBlocks: analytics.activeOrderBlocks,
        liquidityLevels: analytics.liquidityLevels,
        candles1D: cachedCandles,
        isDemoData: false,
        dataAvailable: true,
        analyticsAvailable: analytics.analyticsAvailable,
        candlesAvailable: analytics.candlesAvailable,
        candleCount: analytics.candleCount,
        analyticsNotice: analytics.analyticsNotice,
        feedStatus,
        lastUpdated: upstreamMs ? formatISTTimestamp(upstreamMs) : 'Timestamp unavailable',
        marketTimestamp: upstreamMs ? new Date(upstreamMs).toISOString() : undefined,
        serverCheckedAt,
        dataSource: 'Upstox Developer API v2 (NSE)'
      });
    }

    if (newestUpstreamMs !== null) {
      lastUpstreamTickMs = newestUpstreamMs;
    }

    return results;
  }

  async getCandles(symbol: string, timeframe: TimeFrame, count = 60): Promise<OHLCVCandle[]> {
    if (!this.isConfigured) {
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getCandles(symbol, timeframe, count);
    }

    const cleanSym = symbol.toUpperCase().trim();
    if (timeframe === '1D') {
      return this.fetchDailyCandlesForSymbol(cleanSym, count);
    }

    const cacheKey = `upstox_candles_${cleanSym}_${timeframe}_${count}`;
    const cached = globalMarketCache.get<OHLCVCandle[]>(cacheKey);
    if (cached) return cached;

    const session = getMarketSessionInfo();
    const instrumentKey = getUpstoxInstrumentKey(cleanSym);

    try {
      if (timeframe === '1W') {
        const { toDate, fromDate } = buildISTDateRange('1W', count);
        const url = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/week/${toDate}/${fromDate}`;
        const resp = await this.fetchJsonWithHandling(url);
        if (!resp.ok) return [];

        const raw: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
        const parsed = raw
          .map(row => parseUpstoxCandleRow(row, false))
          .filter((c): c is OHLCVCandle => c !== null)
          .reverse();
        const validation = validateMarketCandles(parsed);
        if (validation.sanitized.length > 0) {
          const ttl = session.isOpen ? 1800 : 21600;
          globalMarketCache.set(cacheKey, validation.sanitized, ttl);
          return validation.sanitized.slice(-count);
        }
        return [];
      }

      // Sub-daily genuine intervals (15M, 1H, 4H) from Upstox v2 supported intervals ('1minute' / '30minute')
      const baseInterval = timeframe === '15M' ? '1minute' : '30minute';
      const { toDate, fromDate } = buildISTDateRange(timeframe, count);
      const histUrl = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/${baseInterval}/${toDate}/${fromDate}`;
      const intradayUrl = `https://api.upstox.com/v2/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/${baseInterval}`;

      const [histResp, intradayResp] = await Promise.all([
        this.fetchJsonWithHandling(histUrl),
        this.fetchJsonWithHandling(intradayUrl)
      ]);

      const combinedMap = new Map<number, OHLCVCandle>();
      const ingest = (resp: { ok: true; json: any } | { ok: false; status: number; error: string }) => {
        if (!resp.ok) return;
        const rows: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
        for (const row of rows) {
          const parsed = parseUpstoxCandleRow(row, true);
          if (parsed) {
            combinedMap.set(parsed.timeUnix, parsed);
          }
        }
      };

      ingest(histResp);
      ingest(intradayResp);

      const baseBars = Array.from(combinedMap.values()).sort((a, b) => a.timeUnix - b.timeUnix);
      if (baseBars.length === 0) {
        return [];
      }

      const bucketMinutes: 15 | 60 | 240 = timeframe === '15M' ? 15 : timeframe === '1H' ? 60 : 240;
      const aggregated = aggregateIntradayCandles(baseBars, bucketMinutes);
      const validation = validateMarketCandles(aggregated);

      if (validation.sanitized.length > 0) {
        const ttl = session.isOpen ? 300 : 3600;
        globalMarketCache.set(cacheKey, validation.sanitized, ttl);
        return validation.sanitized.slice(-count);
      }

      return [];
    } catch (err) {
      console.warn(`Upstox candle fetch failed for ${cleanSym} (${timeframe}):`, err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  async getIndices(): Promise<MarketIndexSummary[]> {
    if (!this.isConfigured) {
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getIndices();
    }

    const session = getMarketSessionInfo();
    const serverCheckedAt = formatISTTimestamp(Date.now());
    lastServerCheckMs = Date.now();
    const cacheKey = 'upstox_indices_snapshot';
    const cached = globalMarketCache.get<MarketIndexSummary[]>(cacheKey);
    if (cached) return cached;

    try {
      const encodedKeys = TRACKED_INDEX_METADATA.map(idx => encodeURIComponent(idx.instrumentKey)).join(',');
      const resp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodedKeys}`
      );

      if (!resp.ok) {
        lastUpstreamError = resp.error;
        return TRACKED_INDEX_METADATA.map(meta => buildUnavailableIndex(meta, resp.error, serverCheckedAt));
      }

      const dataObj = resp.json?.data || {};
      lastUpstreamError = null;
      let newestUpstreamMs: number | null = null;

      const results: MarketIndexSummary[] = TRACKED_INDEX_METADATA.map(meta => {
        const colonKey = meta.instrumentKey.replace('|', ':');
        // Handle potential casing variations from Upstox API response
        const item =
          dataObj[colonKey] ||
          Object.entries(dataObj).find(([k]) => k.toLowerCase() === colonKey.toLowerCase())?.[1];

        if (!item || typeof item.last_price !== 'number' || !Number.isFinite(item.last_price) || item.last_price <= 0) {
          return buildUnavailableIndex(meta, `${meta.name} quote unavailable from Upstox API.`, serverCheckedAt);
        }

        const lastPrice = Number(item.last_price);
        const netChange = typeof item.net_change === 'number' && Number.isFinite(item.net_change) ? item.net_change : null;
        const ohlcClose = typeof item.ohlc?.close === 'number' && item.ohlc.close > 0 ? item.ohlc.close : null;

        const prevClose = ohlcClose ?? (netChange !== null ? Number((lastPrice - netChange).toFixed(2)) : 0);
        const change = netChange !== null
          ? Number(netChange.toFixed(2))
          : prevClose > 0
          ? Number((lastPrice - prevClose).toFixed(2))
          : 0;
        const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

        const upstreamMs =
          parseUpstreamTimestampMs(item.last_trade_time) ??
          parseUpstreamTimestampMs(item.timestamp);

        if (upstreamMs !== null && (newestUpstreamMs === null || upstreamMs > newestUpstreamMs)) {
          newestUpstreamMs = upstreamMs;
        }

        const staleness = checkFeedStaleness(upstreamMs);
        let feedStatus: MarketIndexSummary['feedStatus'] = 'LIVE';
        if (!session.isOpen) feedStatus = 'MARKET_CLOSED';
        else if (staleness.isStale) feedStatus = 'STALE';

        return {
          name: meta.name,
          symbol: meta.symbol,
          lastPrice: Number(lastPrice.toFixed(2)),
          change,
          changePercent,
          dayHigh: typeof item.ohlc?.high === 'number' && item.ohlc.high > 0 ? Number(item.ohlc.high) : 0,
          dayLow: typeof item.ohlc?.low === 'number' && item.ohlc.low > 0 ? Number(item.ohlc.low) : 0,
          advancingCount: 0, // Official index A/D not returned by Upstox quote endpoint
          decliningCount: 0,
          unchangedCount: 0,
          isDemoData: false,
          dataAvailable: true,
          feedStatus,
          lastUpdated: upstreamMs ? formatISTTimestamp(upstreamMs) : 'Timestamp unavailable',
          marketTimestamp: upstreamMs ? new Date(upstreamMs).toISOString() : undefined,
          serverCheckedAt,
          dataSource: 'Upstox Developer API v2 (NSE)'
        };
      });

      if (newestUpstreamMs !== null) {
        lastUpstreamTickMs = newestUpstreamMs;
      }

      const ttl = session.isOpen ? 15 : 180;
      globalMarketCache.set(cacheKey, results, ttl);
      return results;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error contacting Upstox API';
      lastUpstreamError = msg;
      return TRACKED_INDEX_METADATA.map(meta => buildUnavailableIndex(meta, msg, serverCheckedAt));
    }
  }
}

export interface UpstoxSessionStatus {
  isConnected: boolean;
  source: 'memory_session' | 'env_variable' | 'none';
  connectedAt: string | null;
  error: string | null;
  verifiedSymbol?: string;
  samplePrice?: number;
}

/**
 * Server-side volatile memory session manager for Upstox Access Token.
 * Held strictly in server process memory — never written to disk, database, or client storage.
 */
export class UpstoxSessionManager {
  private static memoryToken: string | null = null;
  private static tokenConnectedAt: string | null = null;
  private static lastVerificationError: string | null = null;
  private static verifiedSymbol: string | null = null;
  private static samplePrice: number | null = null;

  static setToken(token: string, verifiedSymbol = 'RELIANCE', samplePrice?: number): void {
    UpstoxSessionManager.memoryToken = token.trim();
    UpstoxSessionManager.tokenConnectedAt = new Date().toISOString();
    UpstoxSessionManager.lastVerificationError = null;
    UpstoxSessionManager.verifiedSymbol = verifiedSymbol;
    UpstoxSessionManager.samplePrice = samplePrice ?? null;
    lastUpstreamError = null;
    globalMarketCache.clear();
  }

  static clearToken(): void {
    UpstoxSessionManager.memoryToken = null;
    UpstoxSessionManager.tokenConnectedAt = null;
    UpstoxSessionManager.lastVerificationError = null;
    UpstoxSessionManager.verifiedSymbol = null;
    UpstoxSessionManager.samplePrice = null;
    lastUpstreamTickMs = null;
    lastServerCheckMs = null;
    lastUpstreamError = null;
    globalMarketCache.clear();
  }

  static getToken(fallbackToken?: string): string | null {
    if (UpstoxSessionManager.memoryToken && UpstoxSessionManager.memoryToken.trim() !== '') {
      return UpstoxSessionManager.memoryToken;
    }
    const token = fallbackToken || (typeof process !== 'undefined' ? process.env?.UPSTOX_ACCESS_TOKEN : undefined);
    if (token && token.trim() !== '') {
      return token.trim();
    }
    return null;
  }

  static isConnected(fallbackToken?: string): boolean {
    const token = UpstoxSessionManager.getToken(fallbackToken);
    return Boolean(token && token.length >= 10);
  }

  static getStatusInfo(fallbackToken?: string): UpstoxSessionStatus {
    if (UpstoxSessionManager.memoryToken) {
      return {
        isConnected: true,
        source: 'memory_session',
        connectedAt: UpstoxSessionManager.tokenConnectedAt,
        error: UpstoxSessionManager.lastVerificationError,
        verifiedSymbol: UpstoxSessionManager.verifiedSymbol || undefined,
        samplePrice: UpstoxSessionManager.samplePrice || undefined
      };
    }
    const token = fallbackToken || (typeof process !== 'undefined' ? process.env?.UPSTOX_ACCESS_TOKEN : undefined);
    if (token && token.trim() !== '') {
      return {
        isConnected: true,
        source: 'env_variable',
        connectedAt: null,
        error: lastUpstreamError,
        verifiedSymbol: 'RELIANCE'
      };
    }
    return {
      isConnected: false,
      source: 'none',
      connectedAt: null,
      error: UpstoxSessionManager.lastVerificationError
    };
  }

  static setVerificationError(err: string): void {
    UpstoxSessionManager.lastVerificationError = err;
  }
}

/**
 * Validates and verifies an Upstox access token against the live Upstox API v2.
 * Redacts tokens from all error messages and diagnostics.
 */
export async function verifyUpstoxToken(token: string): Promise<{
  success: boolean;
  message: string;
  sampleData?: { symbol: string; lastPrice: number; dayHigh: number; dayLow: number };
}> {
  if (!token || typeof token !== 'string' || token.trim().length < 10) {
    return {
      success: false,
      message: 'Token verification failed: Token is empty or too short to be a valid Upstox Access Token.'
    };
  }

  const cleanToken = token.trim();

  try {
    const instrumentKey = getUpstoxInstrumentKey('RELIANCE');
    const res = await fetch(`https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(instrumentKey)}`, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${cleanToken}`
      }
    });

    if (res.status === 401) {
      return {
        success: false,
        message: 'Upstox verification failed (HTTP 401 Unauthorized): Invalid, expired, or revoked access token.'
      };
    }

    if (res.status === 429) {
      return {
        success: false,
        message: 'Upstox rate limit reached (HTTP 429). Please wait a few seconds and retry.'
      };
    }

    if (!res.ok) {
      return {
        success: false,
        message: `Upstox API responded with HTTP status ${res.status}: ${res.statusText}`
      };
    }

    const json = await res.json();
    const dataObj = json.data || {};
    const item = dataObj['NSE_EQ:INE002A01018'] || dataObj['NSE_EQ:RELIANCE'];

    if (!item || typeof item.last_price !== 'number') {
      return {
        success: false,
        message: 'Upstox API responded, but quote data format was invalid or missing expected price fields.'
      };
    }

    return {
      success: true,
      message: 'Verified successfully! Active connection established to Upstox Developer API v2 (NSE).',
      sampleData: {
        symbol: 'RELIANCE',
        lastPrice: item.last_price,
        dayHigh: item.ohlc?.high || item.last_price,
        dayLow: item.ohlc?.low || item.last_price
      }
    };
  } catch (err) {
    const rawError = err instanceof Error ? err.message : String(err);
    const sanitizedError = rawError.split(cleanToken).join('[REDACTED_TOKEN]');
    return {
      success: false,
      message: `Connection test failed: ${sanitizedError}`
    };
  }
}

export interface ServerEnvironmentConfig {
  UPSTOX_ACCESS_TOKEN?: string;
  MARKET_DATA_PROVIDER?: string;
}

/**
 * Returns market data provider instance.
 * Dynamically prioritizes in-memory Upstox session, then environment variable, defaulting to Demonstration Provider.
 */
export function getMarketDataProvider(env?: ServerEnvironmentConfig): IMarketDataProvider {
  const token = UpstoxSessionManager.getToken(env?.UPSTOX_ACCESS_TOKEN);

  if (token && token.trim() !== '') {
    return new UpstoxMarketProvider(token);
  }

  return new DemonstrationMarketProvider();
}
