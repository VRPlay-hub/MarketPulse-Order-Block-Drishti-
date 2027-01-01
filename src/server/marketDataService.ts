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
  TRACKED_INDEX_METADATA,
  LEGACY_SYMBOL_ALIASES,
  resolveCanonicalSymbol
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
import {
  annotateDevelopingCandles,
  deriveDevelopingDailyCandleFromIntraday,
  getISTISOWeekKey,
  getSessionCacheBucket,
  mergeCandlesPreserveCompleted,
  mergeDevelopingDailyIntoWeekly,
  normalizeSessionLifecycleState,
  parseRetryAfterSeconds,
  type SessionLifecycleState
} from '../utils/marketSync.ts';

export const DEMO_DATA_NOTICE = 'DEMO DATA — NOT LIVE MARKET DATA';

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  storedAtMs?: number;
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

  getEntry<T>(key: string): CacheEntry<T> | null {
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
    return entry as CacheEntry<T>;
  }

  get<T>(key: string): T | null {
    const entry = this.getEntry<T>(key);
    return entry ? entry.value : null;
  }

  peekEntry<T>(key: string): CacheEntry<T> | null {
    const entry = this.cache.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      return null;
    }
    return entry as CacheEntry<T>;
  }

  peek<T>(key: string): T | null {
    const entry = this.peekEntry<T>(key);
    return entry ? entry.value : null;
  }

  set<T>(key: string, value: T, ttlSeconds: number): void {
    const nowMs = Date.now();
    this.cache.set(key, {
      value,
      expiresAt: nowMs + ttlSeconds * 1000,
      storedAtMs: nowMs
    });
  }

  deleteByPrefix(prefix: string): number {
    let removed = 0;
    for (const key of Array.from(this.cache.keys())) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
        removed++;
      }
    }
    return removed;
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

export type UpstoxApiCategory =
  | 'quotes'
  | 'historical_candles'
  | 'intraday_candles'
  | 'market_info';

export type RateLimitCause =
  | 'CONFIRMED_UPSTOX_RATE_LIMIT'
  | 'SUSPECTED_GATEWAY_THROTTLING'
  | 'UNKNOWN_HTTP_429';

export type ResponseBodyFormat = 'JSON' | 'HTML' | 'TEXT' | 'EMPTY';
export type ClassificationConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface UpstreamResponseMetadata {
  httpStatus: number | null;
  contentType: string | null;
  responseFormat: ResponseBodyFormat;
  upstreamErrorCode: string | null;
  errorReason: string | null;
  rawRetryAfter: string | null;
  retryAfterSeconds: number | null;
  serverHeader: string | null;
  cfRayPresent: boolean;
  upstreamRequestId: string | null;
  latencyMs: number;
  category: UpstoxApiCategory;
  upstreamRequestSent: boolean;
  classificationConfidence: ClassificationConfidence;
  classificationReason: string;
}

export type IsolatedDiagnosticTarget =
  | 'reliance_quote'
  | 'reliance_daily'
  | 'reliance_intraday_15m';

export interface IsolatedDiagnosticResult {
  target: IsolatedDiagnosticTarget;
  label: string;
  category: UpstoxApiCategory;
  status: 'PASS' | 'RATE_LIMITED' | 'SKIPPED_COOLDOWN' | 'AUTH_EXPIRED' | 'FAILED' | 'UNAVAILABLE' | 'DEMO_MODE';
  upstreamRequestSent: boolean;
  skippedReason: string | null;
  latencyMs: number;
  checkedAtIST: string;
  marketDataTimestampIST: string | null;
  summary: string;
  samplePrice?: number | null;
  candleCount?: number | null;
  latestCandleTimestamp?: string | null;
  cooldownRemainingSeconds?: number | null;
  nextRetryAtIST?: string | null;
  cause: RateLimitCause | null;
  responseMetadata: UpstreamResponseMetadata;
  requestCounts: {
    requestsLast1m: number;
    requestsLast30m: number;
  };
}

interface CategoryRateLimitState {
  cooldownUntilMs: number | null;
  originalRetryAfterSeconds: number | null;
  lastError: string | null;
  lastErrorCode: UpstoxErrorCode | null;
  lastHttpStatus: number | null;
  lastCause: RateLimitCause | null;
  lastSanitizedUpstreamCode: string | null;
  lastResponseMetadata: UpstreamResponseMetadata | null;
}

const ALL_API_CATEGORIES: UpstoxApiCategory[] = [
  'quotes',
  'historical_candles',
  'intraday_candles',
  'market_info'
];

function createEmptyCategoryState(): CategoryRateLimitState {
  return {
    cooldownUntilMs: null,
    originalRetryAfterSeconds: null,
    lastError: null,
    lastErrorCode: null,
    lastHttpStatus: null,
    lastCause: null,
    lastSanitizedUpstreamCode: null,
    lastResponseMetadata: null
  };
}

// Module-level upstream telemetry (strictly per-isolate on Cloudflare Workers)
let lastUpstreamTickMs: number | null = null;
let lastServerCheckMs: number | null = null;
let lastUpstreamError: string | null = null;
let upstoxAuthExpired = false;
let upstoxAuthExpiredTokenFingerprint: string | null = null;
const manualRefreshThrottleMs = new Map<string, number>();

const categoryRateLimits = new Map<UpstoxApiCategory, CategoryRateLimitState>(
  ALL_API_CATEGORIES.map(cat => [cat, createEmptyCategoryState()])
);
const categoryRequestTimestamps = new Map<UpstoxApiCategory, number[]>(
  ALL_API_CATEGORIES.map(cat => [cat, []])
);
const inFlightUpstreamRequests = new Map<string, Promise<unknown>>();

function getCategoryState(category: UpstoxApiCategory): CategoryRateLimitState {
  let state = categoryRateLimits.get(category);
  if (!state) {
    state = createEmptyCategoryState();
    categoryRateLimits.set(category, state);
  }
  return state;
}

function classifyUpstoxApiCategory(url: string): UpstoxApiCategory {
  if (url.includes('/v3/historical-candle/intraday/')) return 'intraday_candles';
  if (url.includes('/v3/historical-candle/')) return 'historical_candles';
  if (url.includes('/v2/market-quote/')) return 'quotes';
  return 'market_info';
}

function recordCategoryRequest(category: UpstoxApiCategory, nowMs: number = Date.now()): void {
  const cutoff = nowMs - 30 * 60 * 1000;
  const list = categoryRequestTimestamps.get(category) ?? [];
  const pruned = list.filter(ts => ts >= cutoff);
  pruned.push(nowMs);
  categoryRequestTimestamps.set(category, pruned);
}

function getCategoryRequestCounts(
  category: UpstoxApiCategory,
  nowMs: number = Date.now()
): { requestsLast1m: number; requestsLast30m: number } {
  const cutoff30m = nowMs - 30 * 60 * 1000;
  const cutoff1m = nowMs - 60 * 1000;
  const list = categoryRequestTimestamps.get(category) ?? [];
  const pruned = list.filter(ts => ts >= cutoff30m);
  categoryRequestTimestamps.set(category, pruned);
  let last1m = 0;
  for (const ts of pruned) {
    if (ts >= cutoff1m) last1m++;
  }
  return { requestsLast1m: last1m, requestsLast30m: pruned.length };
}

export function isCategoryInCooldown(category: UpstoxApiCategory, nowMs: number = Date.now()): boolean {
  const until = getCategoryState(category).cooldownUntilMs;
  return Boolean(until && nowMs < until);
}

function resetAllCategoryRateLimits(): void {
  for (const cat of ALL_API_CATEGORIES) {
    categoryRateLimits.set(cat, createEmptyCategoryState());
    categoryRequestTimestamps.set(cat, []);
  }
}

export interface CategoryRateLimitSnapshot {
  category: UpstoxApiCategory;
  isLimited: boolean;
  cooldownUntilMs: number | null;
  remainingSeconds: number;
  originalRetryAfterSeconds: number | null;
  nextRetryAtIST: string | null;
  cause: RateLimitCause | null;
  lastErrorCode: UpstoxErrorCode | null;
  lastHttpStatus: number | null;
  lastSanitizedUpstreamCode: string | null;
  lastResponseMetadata: UpstreamResponseMetadata | null;
  requestsLast1m: number;
  requestsLast30m: number;
}

export function getCategoryRateLimitSnapshot(
  category: UpstoxApiCategory,
  nowMs: number = Date.now()
): CategoryRateLimitSnapshot {
  const state = getCategoryState(category);
  const active = Boolean(state.cooldownUntilMs && nowMs < state.cooldownUntilMs);
  const remainingSeconds = active && state.cooldownUntilMs
    ? Math.max(1, Math.ceil((state.cooldownUntilMs - nowMs) / 1000))
    : 0;
  const counts = getCategoryRequestCounts(category, nowMs);
  return {
    category,
    isLimited: active,
    cooldownUntilMs: active ? state.cooldownUntilMs : null,
    remainingSeconds,
    originalRetryAfterSeconds: active ? state.originalRetryAfterSeconds : null,
    nextRetryAtIST: active && state.cooldownUntilMs ? formatISTTimestamp(state.cooldownUntilMs) : null,
    cause: active ? state.lastCause : null,
    lastErrorCode: state.lastErrorCode,
    lastHttpStatus: state.lastHttpStatus,
    lastSanitizedUpstreamCode: state.lastSanitizedUpstreamCode,
    lastResponseMetadata: state.lastResponseMetadata,
    requestsLast1m: counts.requestsLast1m,
    requestsLast30m: counts.requestsLast30m
  };
}

export function getAllRateLimitSnapshots(nowMs: number = Date.now()): Record<UpstoxApiCategory, CategoryRateLimitSnapshot> {
  return {
    quotes: getCategoryRateLimitSnapshot('quotes', nowMs),
    historical_candles: getCategoryRateLimitSnapshot('historical_candles', nowMs),
    intraday_candles: getCategoryRateLimitSnapshot('intraday_candles', nowMs),
    market_info: getCategoryRateLimitSnapshot('market_info', nowMs)
  };
}

// https://upstox.com/developer/api-documentation/rate-limiting/
const CONFIRMED_UPSTOX_RATE_LIMIT_CODES = new Set(['UDAPI10005']);

const SAFE_ERROR_REASON_ALLOWLIST: Array<{ test: RegExp; reason: string }> = [
  { test: /too many request sent/i, reason: 'Too Many Request Sent' },
  { test: /too many requests/i, reason: 'Too Many Requests' },
  { test: /rate limit exceeded/i, reason: 'Rate limit exceeded' },
  { test: /quota exceeded/i, reason: 'Quota exceeded' },
  { test: /unauthorized|invalid token|expired/i, reason: 'Unauthorized' },
  { test: /forbidden/i, reason: 'Forbidden' },
  { test: /bad request/i, reason: 'Bad Request' },
  { test: /not found/i, reason: 'Not Found' },
  { test: /service unavailable/i, reason: 'Service Unavailable' },
  { test: /gateway timeout/i, reason: 'Gateway Timeout' },
  { test: /internal server error/i, reason: 'Internal Server Error' },
  { test: /access denied/i, reason: 'Access Denied' },
  { test: /attention required/i, reason: 'Gateway Challenge Page' }
];

function sanitizeContentType(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.split(';')[0].trim().toLowerCase().replace(/[^a-z0-9.+/-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeServerHeader(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._/-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeRawRetryAfter(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9,: .-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeUpstreamRequestId(headers: Headers): string | null {
  const candidates = [
    headers.get('x-request-id'),
    headers.get('x-amzn-requestid'),
    headers.get('x-correlation-id'),
    headers.get('x-apigw-requestid')
  ];
  for (const val of candidates) {
    if (!val) continue;
    const cleaned = val.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}

function allowlistErrorReason(rawText: string, responseFormat: ResponseBodyFormat): string | null {
  if (responseFormat === 'EMPTY') return 'Empty response body';
  // Match only an explicit plain-text error marker. Never return the response body.
  if (responseFormat === 'TEXT' && /^\s*error\s+code\s*:\s*1015\s*$/i.test(rawText)) {
    return 'Edge rate limit (1015)';
  }
  if (responseFormat === 'HTML') {
    for (const rule of SAFE_ERROR_REASON_ALLOWLIST) {
      if (rule.test.test(rawText)) return `${rule.reason} (HTML)`;
    }
    return 'HTML error response received';
  }
  for (const rule of SAFE_ERROR_REASON_ALLOWLIST) {
    if (rule.test.test(rawText)) return rule.reason;
  }
  return null;
}

function detectResponseFormat(contentType: string | null, rawText: string): ResponseBodyFormat {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return 'EMPTY';
  if (contentType?.includes('application/json') || contentType?.includes('+json')) {
    return 'JSON';
  }
  if (
    contentType?.includes('text/html') ||
    trimmed.toLowerCase().startsWith('<!doctype html') ||
    trimmed.toLowerCase().startsWith('<html')
  ) {
    return 'HTML';
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'JSON';
    } catch {
      return 'TEXT';
    }
  }
  return 'TEXT';
}

function classifyRateLimitCause(params: {
  sanitizedCode: string | null;
  errorReason: string | null;
  responseFormat: ResponseBodyFormat;
  serverHeader: string | null;
  cfRayPresent: boolean;
}): {
  cause: RateLimitCause;
  confidence: ClassificationConfidence;
  reason: string;
} {
  const upperCode = (params.sanitizedCode || '').toUpperCase();
  const isConfirmedUpstoxCode = CONFIRMED_UPSTOX_RATE_LIMIT_CODES.has(upperCode);

  if (params.responseFormat === 'JSON' && isConfirmedUpstoxCode) {
    return {
      cause: 'CONFIRMED_UPSTOX_RATE_LIMIT',
      confidence: 'HIGH',
      reason: `Structured JSON response contained confirmed Upstox error code ${upperCode}.`
    };
  }

  const serverLower = (params.serverHeader || '').toLowerCase();
  const reasonLower = (params.errorReason || '').toLowerCase();
  if (reasonLower === 'edge rate limit (1015)' && serverLower === 'cloudflare') {
    return {
      cause: 'SUSPECTED_GATEWAY_THROTTLING',
      confidence: 'MEDIUM',
      reason: 'Cloudflare returned error code 1015. The rule and its scope are unknown.'
    };
  }
  const hasGatewayServer =
    serverLower.includes('akamai') ||
    serverLower.includes('cloudfront') ||
    serverLower.includes('varnish') ||
    serverLower.includes('envoy') ||
    serverLower.includes('waf') ||
    serverLower.includes('fastly');

  if (params.responseFormat === 'HTML') {
    return {
      cause: 'SUSPECTED_GATEWAY_THROTTLING',
      confidence: 'MEDIUM',
      reason: 'HTTP 429 returned an HTML body instead of Upstox JSON, suggesting an intermediary edge or gateway.'
    };
  }

  if (hasGatewayServer || reasonLower.includes('gateway challenge')) {
    return {
      cause: 'SUSPECTED_GATEWAY_THROTTLING',
      confidence: 'MEDIUM',
      reason: 'HTTP 429 included intermediary gateway/WAF response metadata without an Upstox error code.'
    };
  }

  const cfNote = params.cfRayPresent
    ? ' CF-Ray header is present, which alone does not establish Cloudflare as the limiter.'
    : '';
  return {
    cause: 'UNKNOWN_HTTP_429',
    confidence: 'LOW',
    reason:
      params.responseFormat === 'EMPTY'
        ? `HTTP 429 returned an empty body without a confirmed Upstox error code.${cfNote}`
        : `HTTP 429 lacked a confirmed Upstox JSON error code (generic messages do not prove account quota exhaustion).${cfNote}`
  };
}

function sanitizeUpstreamCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  return cleaned.length > 0 ? cleaned : null;
}

export const CACHE_TTL_SECONDS = {
  QUOTES_OPEN: 3, // 3s TTL ensures 5s price polls always fetch a fresh broker snapshot
  INDICES_OPEN: 3, // 3s TTL aligned with combined 5s snapshot polling
  QUOTES_CLOSED: 180,
  HISTORICAL_OPEN: 21600, // 6h for immutable completed prior-day bars
  HISTORICAL_CLOSED: 86400, // 24h outside regular market hours
  DEVELOPING_OPEN: 8, // 8s TTL ensures 10s developing chart refreshes in 5s mode stay fresh
  DEVELOPING_CLOSED: 21600, // 6h outside regular market hours
  SESSION_STATUS_TRANSITION: 60, // pre-open / transition windows
  SESSION_STATUS_OPEN: 120,
  SESSION_STATUS_CLOSED: 300,
  HOLIDAYS: 86400, // 24h calendar cache
  MANUAL_REFRESH_COOLDOWN: 3, // minimum 3s guard between forced refreshes per symbol
  CANDLE_HYDRATION_CONCURRENCY: 2 // conservative concurrency to avoid historical candle burst 429s
} as const;

function getTokenFingerprint(token?: string | null): string | null {
  if (!token || token.trim().length < 6) return null;
  const clean = token.trim();
  // Non-reversible short length+tail tag strictly for in-memory change detection (never returned/logged)
  return `${clean.length}:${clean.slice(-4)}`;
}

let lastObservedSessionBucket: 'open' | 'preopen' | 'closed' | null = null;
let lastObservedSessionDateISO: string | null = null;

/**
 * Invalidates session-sensitive live caches (developing intraday bars, raw quotes, snapshots, indices)
 * when transitioning into MARKET_OPEN or rolling over to a new IST trading day.
 * Explicitly preserves completed historical candle caches (`upstox_v3_hist_*`).
 */
export function invalidateSessionSensitiveCaches(): number {
  let removed = 0;
  removed += globalMarketCache.deleteByPrefix('upstox_v3_intra_');
  removed += globalMarketCache.deleteByPrefix('upstox_quotes_raw_');
  removed += globalMarketCache.deleteByPrefix('upstox_snapshot_raw_');
  removed += globalMarketCache.deleteByPrefix('upstox_indices_snapshot');
  return removed;
}

export function resetProviderTelemetryForTests(): void {
  lastUpstreamTickMs = null;
  lastServerCheckMs = null;
  lastUpstreamError = null;
  upstoxAuthExpired = false;
  upstoxAuthExpiredTokenFingerprint = null;
  resetAllCategoryRateLimits();
  inFlightUpstreamRequests.clear();
  lastObservedSessionBucket = null;
  lastObservedSessionDateISO = null;
  manualRefreshThrottleMs.clear();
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

export interface FeedStalenessOptions {
  /** Upstream broker response timestamp (e.g. Upstox `item.timestamp`) to distinguish inactive same-day instruments from stale feeds. */
  brokerResponseTimestampMs?: number | null;
  /** Optional override matching cached official session status. */
  isMarketOpen?: boolean;
  /** Optional IST trading date override (YYYY-MM-DD). */
  istDateISO?: string;
}

/**
 * Checks feed staleness considering Indian Standard Time (Asia/Kolkata) market sessions.
 * - Flags previous-IST-trading-day ticks during an open session as STALE regardless of broker response time.
 * - Distinguishes same-day inactive instruments (older `last_trade_time`, fresh same-day `item.timestamp`) from stale broker responses.
 */
export function checkFeedStaleness(
  lastTimestampMs: number | null,
  currentDate: Date = new Date(Date.now()),
  options?: FeedStalenessOptions
): {
  isStale: boolean;
  isInactiveInstrument?: boolean;
  status: 'ACTIVE_LIVE' | 'SESSION_CLOSED' | 'FEED_STALE';
  latencyMs: number;
  lastTickTimeIST: string;
} {
  const session = getMarketSessionInfo(currentDate);
  const isOpen = options?.isMarketOpen ?? session.isOpen;
  const currentISTDate = options?.istDateISO || session.istDateISO;

  if (lastTimestampMs === null || !Number.isFinite(lastTimestampMs) || lastTimestampMs <= 0) {
    return {
      isStale: isOpen,
      status: isOpen ? 'FEED_STALE' : 'SESSION_CLOSED',
      latencyMs: 0,
      lastTickTimeIST: 'Unavailable'
    };
  }

  const latencyMs = Math.max(0, currentDate.getTime() - lastTimestampMs);
  const lastTickTimeIST = formatISTTimestamp(lastTimestampMs);

  if (!isOpen) {
    return {
      isStale: false,
      status: 'SESSION_CLOSED',
      latencyMs,
      lastTickTimeIST
    };
  }

  const tickISTDate = formatISTDateISO(lastTimestampMs);
  // A quote from a previous IST trading day during an active open session is ALWAYS stale
  if (tickISTDate && currentISTDate && tickISTDate < currentISTDate) {
    return {
      isStale: true,
      isInactiveInstrument: false,
      status: 'FEED_STALE',
      latencyMs,
      lastTickTimeIST
    };
  }

  // Distinguish an inactive same-day instrument from a stale broker response when item.timestamp is present
  const brokerMs = options?.brokerResponseTimestampMs;
  if (typeof brokerMs === 'number' && Number.isFinite(brokerMs) && brokerMs > 0) {
    const brokerISTDate = formatISTDateISO(brokerMs);
    const brokerLatencyMs = Math.max(0, currentDate.getTime() - brokerMs);
    if (brokerISTDate === currentISTDate && brokerLatencyMs <= 60 * 1000 && tickISTDate === currentISTDate) {
      const inactive = latencyMs > 60 * 1000;
      return {
        isStale: false,
        isInactiveInstrument: inactive,
        status: 'ACTIVE_LIVE',
        latencyMs: inactive ? brokerLatencyMs : latencyMs,
        lastTickTimeIST
      };
    }
  }

  // During regular market hours, any upstream tick older than 60 seconds without a fresh same-day broker timestamp is stale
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
  authHealth?: 'AUTHENTICATED' | 'EXPIRED' | 'UNCONFIGURED' | 'DEMO';
  quoteHealth?: 'HEALTHY' | 'RATE_LIMITED' | 'DEGRADED' | 'STALE' | 'MARKET_CLOSED' | 'OFFLINE' | 'DEMO';
  historicalCandleHealth?: 'HEALTHY' | 'RATE_LIMITED' | 'PARTIAL' | 'UNAVAILABLE' | 'UNKNOWN' | 'DEMO';
  intradayCandleHealth?: 'HEALTHY' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'UNKNOWN' | 'DEMO';
  analyticsAvailability?: 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE' | 'DEMO';
  overallHealth?: 'HEALTHY' | 'DEGRADED' | 'FAILED' | 'MARKET_CLOSED' | 'DEMO';
  feedState?: MarketFeedState;
  marketSessionState?: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY';
  lifecycleState?: SessionLifecycleState;
  isHoliday?: boolean;
  holidayName?: string;
  authExpired?: boolean;
  /** Active quote-category rate-limit cooldown epoch ms (independent of historical candle cooldowns). */
  rateLimitUntilMs?: number | null;
  /** Active historical candle cooldown epoch ms (does not pause live quotes). */
  candleRateLimitUntilMs?: number | null;
  /** Active intraday candle cooldown epoch ms (independent of quotes and daily historical candles). */
  intradayRateLimitUntilMs?: number | null;
  /** Scoped per-category cooldown & per-isolate request telemetry. */
  rateLimitsByCategory?: Record<UpstoxApiCategory, CategoryRateLimitSnapshot>;
  requestMetricsScope?: 'per_isolate';
  demoNotice: string;
  lastTickTime: string;
  lastMarketTimestamp?: string | null;
  serverCheckedAt?: string;
  lastError?: string | null;
  latencyMs: number;
  candlesCachedCount?: number;
  trackedUniverseCount?: number;
}

export interface MarketSessionStatus {
  state: SessionLifecycleState;
  sessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY';
  isOpen: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  holidayName?: string;
  istDateISO: string;
  istTimeDisplay: string;
  istFullDisplay: string;
  source: 'upstox_api' | 'time_fallback';
  rawBrokerStatus?: string;
  checkedAtIST: string;
  nextPollHintMs: number;
}

export type UpstoxErrorCode =
  | 'HTTP_401'
  | 'HTTP_403'
  | 'HTTP_429'
  | 'MISSING_TOKEN'
  | 'INVALID_INSTRUMENT'
  | 'EMPTY_RESPONSE'
  | 'NETWORK_ERROR'
  | 'VALIDATION_ERROR'
  | 'UPSTREAM_ERROR';

export interface GetCandlesOptions {
  /** The caller can merge session-only updates into its full intraday window. */
  baselineDate?: string;
  forceRefresh?: boolean;
  mode?: 'full' | 'incremental';
}

export interface CandleResponseMeta {
  symbol: string;
  timeframe: TimeFrame;
  mode: 'full' | 'incremental';
  marketSessionState: SessionLifecycleState;
  sessionSource: 'upstox_api' | 'time_fallback' | 'demo';
  isDevelopingLastCandle: boolean;
  developingBarStatus: 'DEVELOPING' | 'CONFIRMED' | 'UNAVAILABLE';
  latestCandleTimeUnix: number | null;
  latestCandleTimestampIST: string | null;
  serverFetchedAtIST: string;
  serverFetchedAtMs: number;
  /** Actual time displayed candle data was fetched from upstream (retained across cache hits/stale fallbacks; null if unknown). */
  upstreamFetchedAtIST?: string | null;
  upstreamFetchedAtMs?: number | null;
  /** Result and timestamp of the last developing intraday probe (distinguishes empty/error probes from displayed bars). */
  intradayProbeStatus?: 'DATA' | 'EMPTY' | 'CACHE' | 'STALE' | 'ERROR' | 'SKIPPED' | null;
  intradayProbeAtIST?: string | null;
  intradayProbeAtMs?: number | null;
  cacheTier: 'live_developing' | 'cached_developing' | 'cached_historical' | 'full_fetch' | 'stale_preserved' | 'demo' | 'unavailable';
  historicalCached: boolean;
  staleWarning?: string;
  errorCode?: UpstoxErrorCode | 'RATE_LIMITED_COOLDOWN';
  retryAfterSeconds?: number;
  authExpired?: boolean;
}

export interface CandlesWithMetaResult {
  candles: OHLCVCandle[];
  meta: CandleResponseMeta;
}

export type FeedDiagnosticStatus =
  | 'PASS'
  | 'WARN'
  | 'FAIL'
  | 'FAILED'
  | 'RATE_LIMITED'
  | 'SKIPPED_COOLDOWN'
  | 'AUTH_EXPIRED'
  | 'STALE'
  | 'UNAVAILABLE';

export interface FeedDiagnosticCheck {
  id: string;
  label: string;
  status: FeedDiagnosticStatus;
  latencyMs: number;
  code?: UpstoxErrorCode | 'DEMO_MODE' | 'RATE_LIMITED_COOLDOWN';
  detail: string;
  count?: number;
  category?: UpstoxApiCategory;
  httpStatus?: number | null;
  upstreamErrorCode?: string | null;
  rateLimitCause?: RateLimitCause | null;
  originalRetryAfterSeconds?: number | null;
  remainingCooldownSeconds?: number | null;
  nextRetryAtIST?: string | null;
  upstreamRequestSent?: boolean;
  cacheStatus?: 'HIT' | 'MISS' | 'BYPASSED' | 'NOT_APPLICABLE';
  requestsLast1m?: number;
  requestsLast30m?: number;
  responseMetadata?: UpstreamResponseMetadata | null;
}

export interface FeedDiagnosticsReport {
  overallStatus: 'HEALTHY' | 'DEGRADED' | 'FAILED' | 'DEMO_MODE';
  providerId: string;
  providerName: string;
  marketSessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY';
  checkedAtIST: string;
  totalLatencyMs: number;
  lastMarketTimestampIST: string | null;
  lastMarketTimestampISO: string | null;
  candlesCachedCount: number;
  trackedUniverseCount: number;
  availableInstruments: string[];
  unavailableInstruments: Array<{ symbol: string; instrumentKey: string; reason: string }>;
  checks: FeedDiagnosticCheck[];
  requestStats?: {
    scope: 'per_isolate';
    note: string;
    categories: Record<UpstoxApiCategory, CategoryRateLimitSnapshot>;
  };
}

/**
 * Canonical Upstox Instrument Key mapping for NSE Equities and Benchmarks.
 * Upstox APIs require 'EXCHANGE|ISIN' format for equities and 'NSE_INDEX|IndexName' for indices.
 * Includes legacy aliases (e.g. TATAMOTORS -> TMPV) for backwards compatibility with saved watchlists/journal entries.
 */
export const NSE_INSTRUMENT_MAP: Record<string, string> = {
  ...Object.fromEntries(TRACKED_UNIVERSE_METADATA.map(m => [m.symbol, m.instrumentKey])),
  ...Object.fromEntries(
    Object.entries(LEGACY_SYMBOL_ALIASES)
      .map(([alias, canonical]) => {
        const meta = TRACKED_UNIVERSE_BY_SYMBOL[canonical];
        return meta ? [alias, meta.instrumentKey] : null;
      })
      .filter((entry): entry is [string, string] => entry !== null)
  ),
  NIFTY: 'NSE_INDEX|Nifty 50',
  BANKNIFTY: 'NSE_INDEX|Nifty Bank',
  VIX: 'NSE_INDEX|India VIX',
  'INDIA VIX': 'NSE_INDEX|India VIX'
};

export function getUpstoxInstrumentKey(symbol: string): string {
  const clean = (symbol || '').toUpperCase().trim();
  if (clean.startsWith('NSE_EQ|') || clean.startsWith('NSE_INDEX|')) {
    return clean;
  }
  const canonical = resolveCanonicalSymbol(clean);
  return NSE_INSTRUMENT_MAP[canonical] || NSE_INSTRUMENT_MAP[clean] || `NSE_EQ|${canonical}`;
}

export interface GetQuotesOptions {
  hydrateCandles?: boolean;
  batchOffset?: number;
  batchLimit?: number;
  forceRefresh?: boolean;
}

export interface MarketSnapshotResult {
  quotes: StockQuote[];
  indices: MarketIndexSummary[];
  status: ProviderStatus;
  session: Pick<MarketSessionStatus, 'state' | 'sessionState' | 'isOpen' | 'isWeekend' | 'isHoliday' | 'holidayName' | 'istDateISO' | 'istTimeDisplay' | 'istFullDisplay' | 'source' | 'checkedAtIST'>;
  batchedUpstoxCalls: number;
  usedIndexFallback: boolean;
  fromCache: boolean;
  serverCheckedAt: string;
}

export interface IMarketDataProvider {
  readonly providerId: string;
  readonly providerName: string;
  readonly isConfigured: boolean;
  getStatus(): ProviderStatus;
  getMarketSessionStatus(options?: { forceRefresh?: boolean }): Promise<MarketSessionStatus>;
  getQuotes(symbols: string[], options?: GetQuotesOptions): Promise<StockQuote[]>;
  getSnapshot(symbols?: string[], options?: GetQuotesOptions): Promise<MarketSnapshotResult>;
  getCandles(symbol: string, timeframe: TimeFrame, count?: number, options?: GetCandlesOptions): Promise<OHLCVCandle[]>;
  getCandlesWithMeta(symbol: string, timeframe: TimeFrame, count?: number, options?: GetCandlesOptions): Promise<CandlesWithMetaResult>;
  getIndices(): Promise<MarketIndexSummary[]>;
  runDiagnostics(): Promise<FeedDiagnosticsReport>;
  runIsolatedDiagnostic(target: IsolatedDiagnosticTarget): Promise<IsolatedDiagnosticResult>;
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

function getDailyCandleCacheKey(canonical: string, istDateISO: string): string {
  return `upstox_v3_hist_${canonical}_1D_${istDateISO}`;
}

function getCachedDailyCandlesCount(): number {
  const istDateISO = formatISTDateISO(Date.now());
  let count = 0;
  for (const meta of TRACKED_UNIVERSE_METADATA) {
    const cached =
      globalMarketCache.peek<OHLCVCandle[]>(getDailyCandleCacheKey(meta.symbol, istDateISO)) ||
      globalMarketCache.peek<OHLCVCandle[]>(`upstox_v3_daily_candles_${meta.symbol}`);
    if (cached && cached.length > 0) count++;
  }
  return count;
}

/**
 * Indexes an Upstox market-quote response map by response key, normalized pipe/colon key,
 * and returned item.instrument_token so quotes match reliably regardless of Upstox key format.
 */
function buildQuoteLookupIndex(quotesData: Record<string, any>): Map<string, any> {
  const index = new Map<string, any>();
  for (const [key, item] of Object.entries(quotesData || {})) {
    if (!item || typeof item !== 'object') continue;
    const upperKey = key.toUpperCase();
    index.set(upperKey, item);
    index.set(upperKey.replace('|', ':'), item);
    index.set(upperKey.replace(':', '|'), item);
    if (typeof item.instrument_token === 'string' && item.instrument_token.trim() !== '') {
      const tok = item.instrument_token.toUpperCase().trim();
      index.set(tok, item);
      index.set(tok.replace('|', ':'), item);
      index.set(tok.replace(':', '|'), item);
    }
  }
  return index;
}

function lookupQuoteItem(index: Map<string, any>, symbol: string): any {
  const canonical = resolveCanonicalSymbol(symbol);
  const instrumentKey = getUpstoxInstrumentKey(canonical).toUpperCase();
  const candidates = [
    instrumentKey,
    instrumentKey.replace('|', ':'),
    `NSE_EQ:${canonical}`,
    `NSE_EQ|${canonical}`,
    `NSE_EQ:${symbol.toUpperCase().trim()}`,
    `NSE_EQ|${symbol.toUpperCase().trim()}`
  ];
  for (const key of candidates) {
    const found = index.get(key);
    if (found) return found;
  }
  return undefined;
}

function redactSecret(text: string, secret?: string): string {
  if (!secret || secret.trim().length < 4) return text;
  return text.split(secret.trim()).join('[REDACTED]');
}

function classifyUpstoxStatusCode(status: number, details: string): UpstoxErrorCode {
  if (status === 401) return 'HTTP_401';
  if (status === 403) return 'HTTP_403';
  if (status === 429) return 'HTTP_429';
  if (status === 400 && /invalid.*instrument|not found|udapi/i.test(details)) {
    return 'INVALID_INSTRUMENT';
  }
  return 'UPSTREAM_ERROR';
}

function buildUnavailableQuote(symbol: string, reason: string, serverCheckedAt: string): StockQuote {
  const canonical = resolveCanonicalSymbol(symbol);
  const meta = TRACKED_UNIVERSE_BY_SYMBOL[canonical];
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
 * Computes date range in Asia/Kolkata calendar dates adhering strictly to Upstox API v3 limits:
 * - minutes (1..15): max 1 month (clamped to 28 calendar days)
 * - hours (1..5): max 1 quarter (clamped to 85 calendar days)
 * - days (1): max 1 decade (sufficient buffer for requested bars across weekends/holidays)
 * - weeks (1): unlimited
 */
function buildISTDateRange(timeframe: TimeFrame, count: number, now: Date = new Date()): {
  toDate: string;
  fromDate: string;
} {
  const safeCount = Math.max(5, Math.min(365, count));
  let calendarDaysBack = 90;
  if (timeframe === '1D') {
    calendarDaysBack = Math.max(120, Math.ceil(safeCount * 1.65) + 21);
  } else if (timeframe === '1W') {
    calendarDaysBack = Math.max(240, safeCount * 7 + 35);
  } else if (timeframe === '15M') {
    // Upstox v3 limits 15-minute historical lookups to 1 month
    calendarDaysBack = Math.min(28, Math.max(10, Math.ceil(safeCount / 18) + 6));
  } else if (timeframe === '1H') {
    // Upstox v3 limits hourly historical lookups to 1 quarter
    calendarDaysBack = Math.min(85, Math.max(21, Math.ceil(safeCount / 5) + 10));
  } else {
    // 4H aggregates 1-hour bars strictly per IST day (2 bars/day); use generous quarterly window
    calendarDaysBack = Math.min(85, Math.max(45, Math.ceil(safeCount / 1.5) + 14));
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
      authHealth: 'DEMO',
      quoteHealth: 'DEMO',
      historicalCandleHealth: 'DEMO',
      intradayCandleHealth: 'DEMO',
      analyticsAvailability: 'DEMO',
      overallHealth: 'DEMO',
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

  async getMarketSessionStatus(): Promise<MarketSessionStatus> {
    const now = Date.now();
    const session = getMarketSessionInfo(now);
    return {
      state: normalizeSessionLifecycleState(session.sessionState),
      sessionState: session.sessionState,
      isOpen: session.isOpen,
      isWeekend: session.isWeekend,
      isHoliday: Boolean(session.isHoliday),
      holidayName: session.holidayName,
      istDateISO: session.istDateISO,
      istTimeDisplay: session.istTimeDisplay,
      istFullDisplay: session.istFullDisplay,
      source: 'time_fallback',
      checkedAtIST: formatISTTimestamp(now),
      nextPollHintMs: session.isOpen ? 120000 : session.sessionState === 'PRE_OPEN' ? 30000 : 300000
    };
  }

  async getCandles(symbol: string, _timeframe: TimeFrame, count = 60): Promise<OHLCVCandle[]> {
    const stock = MOCK_STOCKS.find(s => s.symbol === symbol) || MOCK_STOCKS[0];
    return stock.candles1D.slice(-count);
  }

  async getCandlesWithMeta(
    symbol: string,
    timeframe: TimeFrame,
    count = 60,
    options: GetCandlesOptions = {}
  ): Promise<CandlesWithMetaResult> {
    const now = Date.now();
    const session = getMarketSessionInfo(now);
    const candles = await this.getCandles(symbol, timeframe, count);
    const last = candles[candles.length - 1];
    return {
      candles,
      meta: {
        symbol: resolveCanonicalSymbol(symbol),
        timeframe,
        mode: options.mode || 'full',
        marketSessionState: normalizeSessionLifecycleState(session.sessionState),
        sessionSource: 'demo',
        isDevelopingLastCandle: false,
        developingBarStatus: candles.length > 0 ? 'CONFIRMED' : 'UNAVAILABLE',
        latestCandleTimeUnix: last?.timeUnix ?? null,
        latestCandleTimestampIST: last?.timestamp ?? null,
        serverFetchedAtIST: formatISTTimestamp(now),
        serverFetchedAtMs: now,
        upstreamFetchedAtIST: null,
        upstreamFetchedAtMs: null,
        cacheTier: 'demo',
        historicalCached: true
      }
    };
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

  async getSnapshot(symbols: string[] = []): Promise<MarketSnapshotResult> {
    const [quotes, indices, session] = await Promise.all([
      this.getQuotes(symbols),
      this.getIndices(),
      this.getMarketSessionStatus()
    ]);
    return {
      quotes,
      indices,
      status: this.getStatus(),
      session: {
        state: session.state,
        sessionState: session.sessionState,
        isOpen: session.isOpen,
        isWeekend: session.isWeekend,
        isHoliday: session.isHoliday,
        holidayName: session.holidayName,
        istDateISO: session.istDateISO,
        istTimeDisplay: session.istTimeDisplay,
        istFullDisplay: session.istFullDisplay,
        source: session.source,
        checkedAtIST: session.checkedAtIST
      },
      batchedUpstoxCalls: 0,
      usedIndexFallback: false,
      fromCache: false,
      serverCheckedAt: formatISTTimestamp(Date.now())
    };
  }

  async runDiagnostics(): Promise<FeedDiagnosticsReport> {
    const session = getMarketSessionInfo();
    return {
      overallStatus: 'DEMO_MODE',
      providerId: this.providerId,
      providerName: this.providerName,
      marketSessionState: session.sessionState,
      checkedAtIST: formatISTTimestamp(Date.now()),
      totalLatencyMs: 0,
      lastMarketTimestampIST: null,
      lastMarketTimestampISO: null,
      candlesCachedCount: 0,
      trackedUniverseCount: MOCK_STOCKS.length,
      availableInstruments: MOCK_STOCKS.map(s => s.symbol),
      unavailableInstruments: [],
      checks: [
        {
          id: 'token_config',
          label: 'Upstox Credentials',
          status: 'WARN',
          latencyMs: 0,
          code: 'DEMO_MODE',
          detail: 'UPSTOX_ACCESS_TOKEN is not configured; running isolated Synthetic Demonstration Mode.'
        }
      ]
    };
  }

  async runIsolatedDiagnostic(target: IsolatedDiagnosticTarget): Promise<IsolatedDiagnosticResult> {
    const category: UpstoxApiCategory =
      target === 'reliance_quote'
        ? 'quotes'
        : target === 'reliance_daily'
        ? 'historical_candles'
        : 'intraday_candles';
    const label =
      target === 'reliance_quote'
        ? 'RELIANCE Quote (v2)'
        : target === 'reliance_daily'
        ? 'RELIANCE Daily Candle (v3)'
        : 'RELIANCE Intraday 15M Candle (v3)';
    return {
      target,
      label,
      category,
      status: 'DEMO_MODE',
      upstreamRequestSent: false,
      skippedReason: 'Upstox credentials are not configured; running in Demonstration Mode.',
      latencyMs: 0,
      checkedAtIST: formatISTTimestamp(Date.now()),
      marketDataTimestampIST: null,
      summary: 'No upstream request sent because Upstox credentials are not configured.',
      cause: null,
      responseMetadata: {
        httpStatus: null,
        contentType: null,
        responseFormat: 'EMPTY',
        upstreamErrorCode: null,
        errorReason: 'Credentials not configured',
        rawRetryAfter: null,
        retryAfterSeconds: null,
        serverHeader: null,
        cfRayPresent: false,
        upstreamRequestId: null,
        latencyMs: 0,
        category,
        upstreamRequestSent: false,
        classificationConfidence: 'LOW',
        classificationReason: 'No upstream request was sent.'
      },
      requestCounts: { requestsLast1m: 0, requestsLast30m: 0 }
    };
  }
}

/**
 * Upstox Developer API v2 Provider Implementation
 * Strictly separates genuine market data from synthetic demonstration mode.
 * When configured, NEVER inherits mock prices, mock scores, mock order blocks, mock candles, or simulated VIX.
 */
export interface UpstoxMarketProviderOptions {
  allowDemoFallback?: boolean;
}

export class UpstoxMarketProvider implements IMarketDataProvider {
  readonly providerId = 'upstox';
  readonly providerName = 'Upstox Developer API v2';
  private accessToken: string | undefined;
  private readonly allowDemoFallback: boolean;

  constructor(token?: string, options?: UpstoxMarketProviderOptions) {
    this.allowDemoFallback = options?.allowDemoFallback ?? true;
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
    const nowMs = Date.now();
    const session = getMarketSessionInfo(nowMs);
    const staleness = checkFeedStaleness(lastUpstreamTickMs, new Date(nowMs), {
      isMarketOpen: session.isOpen,
      istDateISO: session.istDateISO
    });
    const candlesCachedCount = getCachedDailyCandlesCount();

    if (!this.isConfigured) {
      if (!this.allowDemoFallback) {
        return {
          providerId: this.providerId,
          providerName: this.providerName,
          isConfigured: false,
          isRealTime: false,
          rateLimitRemaining: 0,
          cacheHitRatePercent: hitRate,
          feedHealth: 'OFFLINE',
          feedState: 'DATA_UNAVAILABLE',
          marketSessionState: session.sessionState,
          lifecycleState: normalizeSessionLifecycleState(session.sessionState),
          authExpired: false,
          rateLimitUntilMs: null,
          demoNotice: 'UPSTOX_ACCESS_TOKEN is not configured on the server — live market data unavailable (demo fallback disabled).',
          lastTickTime: 'Unavailable',
          lastMarketTimestamp: null,
          serverCheckedAt: lastServerCheckMs ? formatISTTimestamp(lastServerCheckMs) : formatISTTimestamp(Date.now()),
          lastError: 'UPSTOX_ACCESS_TOKEN is missing while MARKET_DATA_PROVIDER=upstox.',
          latencyMs: 0,
          candlesCachedCount: 0,
          trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length
        };
      }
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

    const tokenFp = getTokenFingerprint(this.accessToken);
    const isAuthExpired = upstoxAuthExpired && upstoxAuthExpiredTokenFingerprint === tokenFp;
    const rateLimits = getAllRateLimitSnapshots(nowMs);
    const quotesLimited = rateLimits.quotes.isLimited;
    const histLimited = rateLimits.historical_candles.isLimited;
    const intraLimited = rateLimits.intraday_candles.isLimited;
    const histLastFailed = Boolean(rateLimits.historical_candles.lastErrorCode && !histLimited);
    const intraLastFailed = Boolean(rateLimits.intraday_candles.lastErrorCode && !intraLimited);

    const authHealth: NonNullable<ProviderStatus['authHealth']> = isAuthExpired ? 'EXPIRED' : 'AUTHENTICATED';
    const quoteHealth: NonNullable<ProviderStatus['quoteHealth']> = isAuthExpired
      ? 'OFFLINE'
      : quotesLimited
      ? 'RATE_LIMITED'
      : lastUpstreamError && lastUpstreamTickMs === null
      ? 'OFFLINE'
      : !session.isOpen
      ? 'MARKET_CLOSED'
      : lastUpstreamTickMs !== null && staleness.isStale
      ? 'STALE'
      : 'HEALTHY';
    const historicalCandleHealth: NonNullable<ProviderStatus['historicalCandleHealth']> = histLimited
      ? 'RATE_LIMITED'
      : histLastFailed && candlesCachedCount === 0
      ? 'UNAVAILABLE'
      : candlesCachedCount >= TRACKED_UNIVERSE_METADATA.length
      ? 'HEALTHY'
      : candlesCachedCount > 0
      ? 'PARTIAL'
      : 'UNKNOWN';
    const intradayCandleHealth: NonNullable<ProviderStatus['intradayCandleHealth']> = intraLimited
      ? 'RATE_LIMITED'
      : intraLastFailed
      ? 'UNAVAILABLE'
      : rateLimits.intraday_candles.lastHttpStatus === 200
      ? 'HEALTHY'
      : 'UNKNOWN';
    const analyticsAvailability: NonNullable<ProviderStatus['analyticsAvailability']> =
      candlesCachedCount >= TRACKED_UNIVERSE_METADATA.length
        ? 'AVAILABLE'
        : candlesCachedCount > 0
        ? 'PARTIAL'
        : 'UNAVAILABLE';

    const candlesDegraded = histLimited || intraLimited || histLastFailed || intraLastFailed;
    const overallHealth: NonNullable<ProviderStatus['overallHealth']> = isAuthExpired
      ? 'FAILED'
      : quoteHealth === 'OFFLINE'
      ? 'FAILED'
      : !session.isOpen && !candlesDegraded
      ? 'MARKET_CLOSED'
      : quoteHealth === 'RATE_LIMITED' || quoteHealth === 'STALE' || candlesDegraded
      ? 'DEGRADED'
      : 'HEALTHY';

    let feedHealth: ProviderStatus['feedHealth'] = 'HEALTHY';
    let feedState: MarketFeedState = 'CONNECTED_UPSTOX';

    if (isAuthExpired) {
      feedHealth = 'OFFLINE';
      feedState = 'AUTH_EXPIRED';
    } else if (lastUpstreamError && lastUpstreamTickMs === null) {
      feedHealth = 'OFFLINE';
      feedState = 'DATA_UNAVAILABLE';
    } else if (!session.isOpen) {
      feedHealth = candlesDegraded ? 'STALE' : 'MARKET_CLOSED';
      feedState = 'MARKET_CLOSED';
    } else if (lastUpstreamTickMs === null) {
      feedHealth = quotesLimited ? 'STALE' : 'HEALTHY';
      feedState = quotesLimited ? 'DATA_UNAVAILABLE' : 'CONNECTED_UPSTOX';
    } else if (staleness.isStale) {
      feedHealth = 'STALE';
      feedState = 'STALE_DATA';
    } else if (histLimited || intraLimited) {
      feedHealth = 'HEALTHY';
      feedState = 'LIVE_QUOTES_CANDLES_RATE_LIMITED';
    } else if (candlesCachedCount > 0 && candlesCachedCount < TRACKED_UNIVERSE_METADATA.length) {
      feedHealth = 'HEALTHY';
      feedState = 'PARTIAL_DATA';
    } else if (candlesCachedCount >= TRACKED_UNIVERSE_METADATA.length) {
      feedHealth = 'HEALTHY';
      feedState = 'LIVE_QUOTES_WITH_ANALYTICS';
    } else {
      feedHealth = 'HEALTHY';
      feedState = 'LIVE_QUOTES';
    }

    const cachedHolidayMap = globalMarketCache.peek<Record<string, string>>(`upstox_market_holidays_${session.istDateISO.slice(0, 4)}`);
    const sessionWithHolidays = cachedHolidayMap ? getMarketSessionInfo(nowMs, { holidays: cachedHolidayMap }) : session;

    return {
      providerId: this.providerId,
      providerName: this.providerName,
      isConfigured: true,
      isRealTime: !isAuthExpired && !quotesLimited && sessionWithHolidays.isOpen && !staleness.isStale && lastUpstreamTickMs !== null,
      rateLimitRemaining: quotesLimited ? 0 : 50,
      cacheHitRatePercent: hitRate,
      feedHealth,
      authHealth,
      quoteHealth,
      historicalCandleHealth,
      intradayCandleHealth,
      analyticsAvailability,
      overallHealth,
      feedState,
      marketSessionState: sessionWithHolidays.sessionState,
      lifecycleState: normalizeSessionLifecycleState(sessionWithHolidays.sessionState),
      isHoliday: Boolean(sessionWithHolidays.isHoliday),
      holidayName: sessionWithHolidays.holidayName,
      authExpired: isAuthExpired,
      rateLimitUntilMs: rateLimits.quotes.cooldownUntilMs,
      candleRateLimitUntilMs: rateLimits.historical_candles.cooldownUntilMs,
      intradayRateLimitUntilMs: rateLimits.intraday_candles.cooldownUntilMs,
      rateLimitsByCategory: rateLimits,
      requestMetricsScope: 'per_isolate',
      demoNotice: isAuthExpired
        ? 'UPSTOX CREDENTIALS EXPIRED — RECONNECT OR ROTATE TOKEN'
        : histLimited || intraLimited
        ? `LIVE QUOTES ACTIVE — CANDLE API RESTRICTED (retry in ${Math.max(rateLimits.historical_candles.remainingSeconds, rateLimits.intraday_candles.remainingSeconds)}s)`
        : lastUpstreamError
        ? `Upstox Error: ${lastUpstreamError}`
        : sessionWithHolidays.isHoliday
        ? `NSE HOLIDAY${sessionWithHolidays.holidayName ? ` (${sessionWithHolidays.holidayName})` : ''} — SHOWING LAST AVAILABLE UPSTOX PRICES`
        : !sessionWithHolidays.isOpen
        ? 'NSE MARKET CLOSED — SHOWING LAST AVAILABLE UPSTOX PRICES'
        : staleness.isStale
        ? 'UPSTOX DATA STALE'
        : 'CONNECTED TO UPSTOX API (CACHED PROXY)',
      lastTickTime: lastUpstreamTickMs ? formatISTTimestamp(lastUpstreamTickMs) : 'Awaiting first quote',
      lastMarketTimestamp: lastUpstreamTickMs ? new Date(lastUpstreamTickMs).toISOString() : null,
      serverCheckedAt: lastServerCheckMs ? formatISTTimestamp(lastServerCheckMs) : formatISTTimestamp(nowMs),
      lastError: lastUpstreamError,
      latencyMs: lastUpstreamTickMs ? staleness.latencyMs : 0,
      candlesCachedCount,
      trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length
    };
  }

  private async fetchJsonWithHandling(
    url: string,
    options: { maxRetries?: number; category?: UpstoxApiCategory } = {}
  ): Promise<
    | {
        ok: true;
        json: any;
        latencyMs: number;
        category: UpstoxApiCategory;
        httpStatus: number;
        upstreamRequestSent: boolean;
        responseMetadata: UpstreamResponseMetadata;
      }
    | {
        ok: false;
        status: number;
        code: UpstoxErrorCode;
        error: string;
        latencyMs: number;
        retryAfterSeconds?: number | null;
        originalRetryAfterSeconds?: number | null;
        nextRetryAtIST?: string | null;
        category: UpstoxApiCategory;
        upstreamErrorCode?: string | null;
        rateLimitCause?: RateLimitCause | null;
        upstreamRequestSent: boolean;
        skippedCooldown?: boolean;
        responseMetadata: UpstreamResponseMetadata;
      }
  > {
    const category = options.category ?? classifyUpstoxApiCategory(url);
    const tokenFp = getTokenFingerprint(this.accessToken);
    // Reset expired-auth circuit breaker & prior auth error automatically if a new token was supplied
    if (upstoxAuthExpired && upstoxAuthExpiredTokenFingerprint !== tokenFp) {
      upstoxAuthExpired = false;
      upstoxAuthExpiredTokenFingerprint = null;
      lastUpstreamError = null;
      resetAllCategoryRateLimits();
    }

    // Halt repeated unauthorized requests once broker returned 401/403 for this exact token
    if (upstoxAuthExpired && upstoxAuthExpiredTokenFingerprint === tokenFp) {
      const skippedMeta: UpstreamResponseMetadata = {
        httpStatus: 401,
        contentType: null,
        responseFormat: 'EMPTY',
        upstreamErrorCode: null,
        errorReason: 'Unauthorized (auth circuit breaker active)',
        rawRetryAfter: null,
        retryAfterSeconds: null,
        serverHeader: null,
        cfRayPresent: false,
        upstreamRequestId: null,
        latencyMs: 0,
        category,
        upstreamRequestSent: false,
        classificationConfidence: 'HIGH',
        classificationReason: 'Request skipped because a prior 401/403 tripped the auth circuit breaker for this token.'
      };
      return {
        ok: false,
        status: 401,
        code: 'HTTP_401',
        error: lastUpstreamError || 'HTTP 401: Upstox credentials expired — polling paused to prevent repeated unauthorized requests.',
        latencyMs: 0,
        category,
        upstreamRequestSent: false,
        responseMetadata: skippedMeta
      };
    }

    // Honor ONLY this category's active upstream rate-limit window (manual refreshes cannot bypass)
    const now = Date.now();
    const catState = getCategoryState(category);
    if (catState.cooldownUntilMs && now < catState.cooldownUntilMs) {
      const waitSec = Math.max(1, Math.ceil((catState.cooldownUntilMs - now) / 1000));
      const priorMeta = catState.lastResponseMetadata;
      const cooldownMeta: UpstreamResponseMetadata = {
        httpStatus: 429,
        contentType: priorMeta?.contentType ?? null,
        responseFormat: priorMeta?.responseFormat ?? 'EMPTY',
        upstreamErrorCode: catState.lastSanitizedUpstreamCode,
        errorReason: priorMeta?.errorReason ?? 'Active cooldown — request skipped',
        rawRetryAfter: priorMeta?.rawRetryAfter ?? null,
        retryAfterSeconds: waitSec,
        serverHeader: priorMeta?.serverHeader ?? null,
        cfRayPresent: priorMeta?.cfRayPresent ?? false,
        upstreamRequestId: priorMeta?.upstreamRequestId ?? null,
        latencyMs: 0,
        category,
        upstreamRequestSent: false,
        classificationConfidence: priorMeta?.classificationConfidence ?? 'LOW',
        classificationReason: `Request skipped because ${category} cooldown is active until ${formatISTTimestamp(catState.cooldownUntilMs)}.`
      };
      return {
        ok: false,
        status: 429,
        code: 'HTTP_429',
        error: `HTTP 429: Upstox ${category} cooldown active — retry after ${waitSec}s`,
        latencyMs: 0,
        retryAfterSeconds: waitSec,
        originalRetryAfterSeconds: catState.originalRetryAfterSeconds,
        nextRetryAtIST: formatISTTimestamp(catState.cooldownUntilMs),
        category,
        upstreamErrorCode: catState.lastSanitizedUpstreamCode,
        rateLimitCause: catState.lastCause,
        upstreamRequestSent: false,
        skippedCooldown: true,
        responseMetadata: cooldownMeta
      };
    }

    // Deduplicate identical concurrent in-flight upstream requests within this isolate
    const inFlightKey = `${tokenFp || 'anon'}::${url}`;
    const existingInFlight = inFlightUpstreamRequests.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight as ReturnType<UpstoxMarketProvider['fetchJsonWithHandling']>;
    }

    const execute = async (): ReturnType<UpstoxMarketProvider['fetchJsonWithHandling']> => {
      const maxRetries = Math.max(0, Math.min(1, options.maxRetries ?? 1));
      let totalLatencyMs = 0;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // Re-check cooldown before any retry attempt
        const checkNow = Date.now();
        if (catState.cooldownUntilMs && checkNow < catState.cooldownUntilMs) {
          const waitSec = Math.max(1, Math.ceil((catState.cooldownUntilMs - checkNow) / 1000));
          const priorMeta = catState.lastResponseMetadata;
          return {
            ok: false,
            status: 429,
            code: 'HTTP_429',
            error: `HTTP 429: Upstox ${category} cooldown active — retry after ${waitSec}s`,
            latencyMs: totalLatencyMs,
            retryAfterSeconds: waitSec,
            originalRetryAfterSeconds: catState.originalRetryAfterSeconds,
            nextRetryAtIST: formatISTTimestamp(catState.cooldownUntilMs),
            category,
            upstreamErrorCode: catState.lastSanitizedUpstreamCode,
            rateLimitCause: catState.lastCause,
            upstreamRequestSent: attempt > 0,
            skippedCooldown: true,
            responseMetadata: {
              httpStatus: 429,
              contentType: priorMeta?.contentType ?? null,
              responseFormat: priorMeta?.responseFormat ?? 'EMPTY',
              upstreamErrorCode: catState.lastSanitizedUpstreamCode,
              errorReason: priorMeta?.errorReason ?? 'Active cooldown — request skipped',
              rawRetryAfter: priorMeta?.rawRetryAfter ?? null,
              retryAfterSeconds: waitSec,
              serverHeader: priorMeta?.serverHeader ?? null,
              cfRayPresent: priorMeta?.cfRayPresent ?? false,
              upstreamRequestId: priorMeta?.upstreamRequestId ?? null,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: attempt > 0,
              classificationConfidence: priorMeta?.classificationConfidence ?? 'LOW',
              classificationReason: `Request skipped because ${category} cooldown is active until ${formatISTTimestamp(catState.cooldownUntilMs)}.`
            }
          };
        }

        const startedAt = Date.now();
        recordCategoryRequest(category, startedAt);
        try {
          const res = await fetch(url, {
            headers: {
              'Accept': 'application/json',
              'Authorization': `Bearer ${this.accessToken}`
            }
          });
          totalLatencyMs += Math.max(0, Date.now() - startedAt);
          const contentType = sanitizeContentType(res.headers.get('Content-Type'));
          const serverHeader = sanitizeServerHeader(res.headers.get('Server'));
          const cfRayPresent = Boolean(res.headers.get('cf-ray'));
          const upstreamRequestId = sanitizeUpstreamRequestId(res.headers);
          const rawRetryAfter = sanitizeRawRetryAfter(res.headers.get('Retry-After'));

          if (res.status === 401) {
            const error = 'HTTP 401: Invalid or expired Upstox access token';
            lastUpstreamError = error;
            upstoxAuthExpired = true;
            upstoxAuthExpiredTokenFingerprint = tokenFp;
            const meta: UpstreamResponseMetadata = {
              httpStatus: 401,
              contentType,
              responseFormat: contentType?.includes('json') ? 'JSON' : contentType?.includes('html') ? 'HTML' : 'EMPTY',
              upstreamErrorCode: null,
              errorReason: 'Unauthorized',
              rawRetryAfter,
              retryAfterSeconds: null,
              serverHeader,
              cfRayPresent,
              upstreamRequestId,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              classificationConfidence: 'HIGH',
              classificationReason: 'Upstream returned HTTP 401 Unauthorized.'
            };
            catState.lastHttpStatus = 401;
            catState.lastErrorCode = 'HTTP_401';
            catState.lastError = error;
            catState.lastResponseMetadata = meta;
            return {
              ok: false,
              status: 401,
              code: 'HTTP_401',
              error,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              responseMetadata: meta
            };
          }

          if (res.status === 403) {
            const error = 'HTTP 403: Upstox API access forbidden (check token permissions or API plan)';
            lastUpstreamError = error;
            upstoxAuthExpired = true;
            upstoxAuthExpiredTokenFingerprint = tokenFp;
            const meta: UpstreamResponseMetadata = {
              httpStatus: 403,
              contentType,
              responseFormat: contentType?.includes('json') ? 'JSON' : contentType?.includes('html') ? 'HTML' : 'EMPTY',
              upstreamErrorCode: null,
              errorReason: 'Forbidden',
              rawRetryAfter,
              retryAfterSeconds: null,
              serverHeader,
              cfRayPresent,
              upstreamRequestId,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              classificationConfidence: 'HIGH',
              classificationReason: 'Upstream returned HTTP 403 Forbidden.'
            };
            catState.lastHttpStatus = 403;
            catState.lastErrorCode = 'HTTP_403';
            catState.lastError = error;
            catState.lastResponseMetadata = meta;
            return {
              ok: false,
              status: 403,
              code: 'HTTP_403',
              error,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              responseMetadata: meta
            };
          }

          if (res.status === 429) {
            // Respect the complete broker-provided Retry-After duration (no 300s truncation)
            const parsedRetryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'));
            const retryAfterSeconds = parsedRetryAfter ?? 30;
            const candidateUntilMs = Date.now() + retryAfterSeconds * 1000;

            let rawBodyText = '';
            try {
              rawBodyText = await res.text();
            } catch {
              rawBodyText = '';
            }
            const responseFormat = detectResponseFormat(contentType, rawBodyText);

            let rawCode: unknown = null;
            let rawMsg = '';
            if (responseFormat === 'JSON') {
              try {
                const errBody = JSON.parse(rawBodyText);
                if (errBody && typeof errBody === 'object') {
                  const firstErr = Array.isArray((errBody as any).errors) ? (errBody as any).errors[0] : null;
                  rawCode = firstErr?.errorCode ?? firstErr?.code ?? (errBody as any).code ?? null;
                  rawMsg = String(firstErr?.message ?? (errBody as any).message ?? '');
                }
              } catch {
                rawMsg = '';
              }
            } else {
              rawMsg = rawBodyText.slice(0, 512) || res.statusText || '';
            }

            const sanitizedCode = sanitizeUpstreamCode(rawCode);
            const errorReason = allowlistErrorReason(rawMsg || res.statusText || '', responseFormat);
            const classification = classifyRateLimitCause({
              sanitizedCode,
              errorReason,
              responseFormat,
              serverHeader,
              cfRayPresent
            });

            const responseMeta: UpstreamResponseMetadata = {
              httpStatus: 429,
              contentType,
              responseFormat,
              upstreamErrorCode: sanitizedCode,
              errorReason,
              rawRetryAfter,
              retryAfterSeconds,
              serverHeader,
              cfRayPresent,
              upstreamRequestId,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              classificationConfidence: classification.confidence,
              classificationReason: classification.reason
            };

            // Concurrent race-condition fix: NEVER shorten an active longer cooldown!
            const existingUntil = catState.cooldownUntilMs ?? 0;
            const effectiveUntilMs = Math.max(existingUntil, candidateUntilMs);
            const effectiveRemainingSec = Math.max(1, Math.ceil((effectiveUntilMs - Date.now()) / 1000));
            const isNewOrExtending = candidateUntilMs >= existingUntil;

            catState.cooldownUntilMs = effectiveUntilMs;
            catState.lastHttpStatus = 429;
            catState.lastErrorCode = 'HTTP_429';
            if (isNewOrExtending) {
              catState.originalRetryAfterSeconds = retryAfterSeconds;
              catState.lastSanitizedUpstreamCode = sanitizedCode;
              catState.lastCause = classification.cause;
              catState.lastResponseMetadata = responseMeta;
            }

            const error = `HTTP 429: ${category} returned 429 (retry after ${effectiveRemainingSec}s${sanitizedCode ? ` • ${sanitizedCode}` : ''} • ${classification.cause})`;
            if (isNewOrExtending) {
              catState.lastError = error;
            }

            // Only surface as global lastUpstreamError for quote requests; never mask healthy quotes with candle 429s
            if (category === 'quotes') {
              lastUpstreamError = error;
            }

            return {
              ok: false,
              status: 429,
              code: 'HTTP_429',
              error,
              latencyMs: totalLatencyMs,
              retryAfterSeconds: effectiveRemainingSec,
              originalRetryAfterSeconds: isNewOrExtending ? retryAfterSeconds : catState.originalRetryAfterSeconds,
              nextRetryAtIST: formatISTTimestamp(effectiveUntilMs),
              category,
              upstreamErrorCode: sanitizedCode,
              rateLimitCause: classification.cause,
              upstreamRequestSent: true,
              responseMetadata: responseMeta
            };
          }

          // Bounded retry on transient 5xx responses
          if (res.status >= 500 && attempt < maxRetries) {
            const retryDelay = Math.min(800, 200 * Math.pow(2, attempt));
            await new Promise(resolve => setTimeout(resolve, retryDelay));
            continue;
          }

          if (!res.ok) {
            let rawBodyText = '';
            try {
              rawBodyText = await res.text();
            } catch {
              rawBodyText = '';
            }
            const responseFormat = detectResponseFormat(contentType, rawBodyText);
            let details = '';
            let rawCode: unknown = null;
            if (responseFormat === 'JSON') {
              try {
                const errBody = JSON.parse(rawBodyText);
                const firstErr = Array.isArray(errBody?.errors) ? errBody.errors[0] : null;
                rawCode = firstErr?.errorCode ?? firstErr?.code ?? errBody?.code ?? null;
                details = firstErr?.message || errBody?.message || '';
              } catch {
                details = res.statusText;
              }
            } else {
              details = res.statusText;
            }
            const safeDetails = redactSecret(details || res.statusText, this.accessToken).slice(0, 180);
            const sanitizedCode = sanitizeUpstreamCode(rawCode);
            const errorReason = allowlistErrorReason(details || rawBodyText.slice(0, 512) || res.statusText, responseFormat);
            const code = classifyUpstoxStatusCode(res.status, safeDetails);
            const error = `Upstox API returned status ${res.status}: ${errorReason || safeDetails}`;
            const responseMeta: UpstreamResponseMetadata = {
              httpStatus: res.status,
              contentType,
              responseFormat,
              upstreamErrorCode: sanitizedCode,
              errorReason,
              rawRetryAfter,
              retryAfterSeconds: null,
              serverHeader,
              cfRayPresent,
              upstreamRequestId,
              latencyMs: totalLatencyMs,
              category,
              upstreamRequestSent: true,
              classificationConfidence: 'MEDIUM',
              classificationReason: `Upstream returned HTTP ${res.status}.`
            };
            catState.lastHttpStatus = res.status;
            catState.lastErrorCode = code;
            catState.lastSanitizedUpstreamCode = sanitizedCode;
            catState.lastError = error;
            catState.lastResponseMetadata = responseMeta;
            return {
              ok: false,
              status: res.status,
              code,
              error,
              latencyMs: totalLatencyMs,
              category,
              upstreamErrorCode: sanitizedCode,
              upstreamRequestSent: true,
              responseMetadata: responseMeta
            };
          }

          const json = await res.json();
          // Concurrent race-condition fix: NEVER clear an unexpired active cooldown on a concurrent HTTP 200!
          // Keep the valid response data usable while preserving any active cooldown deadline.
          const nowAfterSuccess = Date.now();
          const hasUnexpiredCooldown = Boolean(catState.cooldownUntilMs && nowAfterSuccess < catState.cooldownUntilMs);
          if (!hasUnexpiredCooldown) {
            catState.cooldownUntilMs = null;
            catState.originalRetryAfterSeconds = null;
            catState.lastErrorCode = null;
            catState.lastCause = null;
            catState.lastError = null;
          }
          catState.lastHttpStatus = res.status;
          const successMeta: UpstreamResponseMetadata = {
            httpStatus: res.status,
            contentType: contentType ?? 'application/json',
            responseFormat: 'JSON',
            upstreamErrorCode: null,
            errorReason: null,
            rawRetryAfter: null,
            retryAfterSeconds: null,
            serverHeader,
            cfRayPresent,
            upstreamRequestId,
            latencyMs: totalLatencyMs,
            category,
            upstreamRequestSent: true,
            classificationConfidence: 'HIGH',
            classificationReason: hasUnexpiredCooldown
              ? 'Upstream returned HTTP 200 while an earlier unexpired cooldown remained active and was preserved.'
              : 'Upstream returned a valid JSON HTTP 200 response.'
          };
          if (!hasUnexpiredCooldown) {
            catState.lastResponseMetadata = successMeta;
          }
          if (category === 'quotes') {
            lastUpstreamError = null;
          }
          return {
            ok: true,
            json,
            latencyMs: totalLatencyMs,
            category,
            httpStatus: res.status,
            upstreamRequestSent: true,
            responseMetadata: successMeta
          };
        } catch (err) {
          totalLatencyMs += Math.max(0, Date.now() - startedAt);
          if (attempt < maxRetries) {
            await new Promise(resolve => setTimeout(resolve, 200));
            continue;
          }
          const raw = err instanceof Error ? err.message : 'Network error contacting Upstox API';
          const safeMsg = redactSecret(raw, this.accessToken);
          const errMeta: UpstreamResponseMetadata = {
            httpStatus: 0,
            contentType: null,
            responseFormat: 'EMPTY',
            upstreamErrorCode: null,
            errorReason: 'Network error',
            rawRetryAfter: null,
            retryAfterSeconds: null,
            serverHeader: null,
            cfRayPresent: false,
            upstreamRequestId: null,
            latencyMs: totalLatencyMs,
            category,
            upstreamRequestSent: true,
            classificationConfidence: 'LOW',
            classificationReason: 'Upstream fetch threw a network error before receiving an HTTP response.'
          };
          catState.lastHttpStatus = 0;
          catState.lastErrorCode = 'NETWORK_ERROR';
          catState.lastError = safeMsg;
          catState.lastResponseMetadata = errMeta;
          return {
            ok: false,
            status: 0,
            code: 'NETWORK_ERROR',
            error: safeMsg,
            latencyMs: totalLatencyMs,
            category,
            upstreamRequestSent: true,
            responseMetadata: errMeta
          };
        }
      }

      return {
        ok: false,
        status: 0,
        code: 'NETWORK_ERROR',
        error: 'Unable to reach Upstox API after bounded retry.',
        latencyMs: totalLatencyMs,
        category,
        upstreamRequestSent: true,
        responseMetadata: {
          httpStatus: 0,
          contentType: null,
          responseFormat: 'EMPTY',
          upstreamErrorCode: null,
          errorReason: 'Network error',
          rawRetryAfter: null,
          retryAfterSeconds: null,
          serverHeader: null,
          cfRayPresent: false,
          upstreamRequestId: null,
          latencyMs: totalLatencyMs,
          category,
          upstreamRequestSent: true,
          classificationConfidence: 'LOW',
          classificationReason: 'Upstream fetch failed after bounded retry without receiving an HTTP response.'
        }
      };
    };

    const promise = execute().finally(() => {
      inFlightUpstreamRequests.delete(inFlightKey);
    });
    inFlightUpstreamRequests.set(inFlightKey, promise);
    return promise;
  }

  /**
   * Loads official Upstox NSE market holidays cached for 24h per calendar year.
   * Returns an empty map cleanly on failure so time-based fallback remains available.
   */
  private async getHolidayCalendar(year: string): Promise<Record<string, string>> {
    const cacheKey = `upstox_market_holidays_${year}`;
    const cached = globalMarketCache.get<Record<string, string>>(cacheKey);
    if (cached) return cached;

    if (!this.isConfigured) return {};

    const resp = await this.fetchJsonWithHandling('https://api.upstox.com/v2/market/holidays', { maxRetries: 0 });
    if (!resp.ok) return {};

    const list: Array<{ date?: string; description?: string; holiday_type?: string }> =
      Array.isArray(resp.json?.data) ? resp.json.data : [];
    const map: Record<string, string> = {};
    for (const item of list) {
      if (!item?.date || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
      // Treat TRADING_HOLIDAY (and entries lacking holiday_type) as market closures
      if (!item.holiday_type || item.holiday_type.toUpperCase().includes('TRADING')) {
        map[item.date] = item.description || 'NSE Trading Holiday';
      }
    }
    globalMarketCache.set(cacheKey, map, CACHE_TTL_SECONDS.HOLIDAYS);
    return map;
  }

  /**
   * Returns official Upstox NSE market session status (GET /v2/market/status/NSE + holidays),
   * cached appropriately, with documented Asia/Kolkata time-based fallback.
   */
  async getMarketSessionStatus(options: { forceRefresh?: boolean } = {}): Promise<MarketSessionStatus> {
    const now = Date.now();
    const baseSession = getMarketSessionInfo(now);
    const cacheKey = `upstox_market_status_NSE_${baseSession.istDateISO}`;

    if (!options.forceRefresh) {
      const cached = globalMarketCache.get<MarketSessionStatus>(cacheKey);
      if (cached) return cached;
    }

    const holidays = await this.getHolidayCalendar(baseSession.istDateISO.slice(0, 4));
    const sessionWithHolidays = getMarketSessionInfo(now, { holidays });

    let state: SessionLifecycleState = normalizeSessionLifecycleState(sessionWithHolidays.sessionState);
    let sessionState: MarketSessionStatus['sessionState'] = sessionWithHolidays.sessionState;
    let source: MarketSessionStatus['source'] = 'time_fallback';
    let rawBrokerStatus: string | undefined;

    if (this.isConfigured && !sessionWithHolidays.isWeekend) {
      const resp = await this.fetchJsonWithHandling('https://api.upstox.com/v2/market/status/NSE', { maxRetries: 0 });
      if (resp.ok && resp.json?.data?.status) {
        const brokerRaw = String(resp.json.data.status).toUpperCase().trim();
        rawBrokerStatus = brokerRaw;
        source = 'upstox_api';
        if (brokerRaw === 'NORMAL_OPEN') {
          state = 'MARKET_OPEN';
          sessionState = 'OPEN';
        } else if (brokerRaw === 'PRE_OPEN_START' || brokerRaw === 'PRE_OPEN_END') {
          state = 'PRE_OPEN';
          sessionState = 'PRE_OPEN';
        } else if (sessionWithHolidays.isHoliday) {
          state = 'HOLIDAY';
          sessionState = 'HOLIDAY';
        } else {
          state = 'MARKET_CLOSED';
          sessionState = 'CLOSED';
        }
      }
    }

    const isOpen = state === 'MARKET_OPEN';
    const isTransitionWindow =
      state === 'PRE_OPEN' ||
      (sessionWithHolidays.minuteOfDayIST >= 550 && sessionWithHolidays.minuteOfDayIST <= 560) ||
      (sessionWithHolidays.minuteOfDayIST >= 925 && sessionWithHolidays.minuteOfDayIST <= 935);

    const ttl = isTransitionWindow
      ? CACHE_TTL_SECONDS.SESSION_STATUS_TRANSITION
      : isOpen
      ? CACHE_TTL_SECONDS.SESSION_STATUS_OPEN
      : CACHE_TTL_SECONDS.SESSION_STATUS_CLOSED;

    const result: MarketSessionStatus = {
      state,
      sessionState,
      isOpen,
      isWeekend: sessionWithHolidays.isWeekend,
      isHoliday: state === 'HOLIDAY' || Boolean(sessionWithHolidays.isHoliday),
      holidayName: sessionWithHolidays.holidayName,
      istDateISO: sessionWithHolidays.istDateISO,
      istTimeDisplay: sessionWithHolidays.istTimeDisplay,
      istFullDisplay: sessionWithHolidays.istFullDisplay,
      source,
      rawBrokerStatus,
      checkedAtIST: formatISTTimestamp(now),
      nextPollHintMs: isTransitionWindow ? 30000 : isOpen ? 120000 : 300000
    };

    const nextBucket = getSessionCacheBucket(state);
    if (
      (lastObservedSessionBucket !== null && lastObservedSessionBucket !== 'open' && nextBucket === 'open') ||
      (lastObservedSessionDateISO !== null && lastObservedSessionDateISO !== sessionWithHolidays.istDateISO)
    ) {
      invalidateSessionSensitiveCaches();
    }
    lastObservedSessionBucket = nextBucket;
    lastObservedSessionDateISO = sessionWithHolidays.istDateISO;

    globalMarketCache.set(cacheKey, result, ttl);
    return result;
  }

  /**
   * Fetches and caches genuine Upstox API v3 completed historical daily OHLCV candles
   * keyed by IST trading date so new sessions invalidate stale caches cleanly.
   */
  private async fetchHistoricalDailyCandles(symbol: string, count = 80): Promise<{
    candles: OHLCVCandle[];
    fromCache: boolean;
    upstreamFetchedAtMs: number | null;
    error?: { code: UpstoxErrorCode; message: string; retryAfterSeconds?: number | null };
  }> {
    const canonical = resolveCanonicalSymbol(symbol);
    const session = getMarketSessionInfo();
    const cacheKey = getDailyCandleCacheKey(canonical, session.istDateISO);
    const cachedEntry = globalMarketCache.getEntry<OHLCVCandle[]>(cacheKey);
    if (cachedEntry && cachedEntry.value.length > 0) {
      return {
        candles: cachedEntry.value,
        fromCache: true,
        upstreamFetchedAtMs: cachedEntry.storedAtMs ?? null
      };
    }

    const ttlSeconds = session.isOpen
      ? CACHE_TTL_SECONDS.HISTORICAL_OPEN
      : CACHE_TTL_SECONDS.HISTORICAL_CLOSED;

    const instrumentKey = getUpstoxInstrumentKey(canonical);
    const fetchCount = Math.max(count, 80);
    const { toDate, fromDate } = buildISTDateRange('1D', fetchCount);
    const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(instrumentKey)}/days/1/${toDate}/${fromDate}`;

    try {
      const resp = await this.fetchJsonWithHandling(url);
      if (!resp.ok) {
        return {
          candles: [],
          fromCache: false,
          upstreamFetchedAtMs: null,
          error: { code: resp.code, message: resp.error, retryAfterSeconds: resp.retryAfterSeconds }
        };
      }

      const fetchedAtMs = Date.now();
      const rawCandles: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
      const parsed = rawCandles
        .map(row => parseUpstoxCandleRow(row, false))
        .filter((c): c is OHLCVCandle => c !== null)
        .sort((a, b) => a.timeUnix - b.timeUnix);

      const validation = validateMarketCandles(parsed);
      if (validation.sanitized.length > 0) {
        globalMarketCache.set(cacheKey, validation.sanitized, ttlSeconds);
        // Keep legacy cache key synced for compatibility with diagnostics/tests checking peeks
        globalMarketCache.set(`upstox_v3_daily_candles_${canonical}`, validation.sanitized, ttlSeconds);
        return { candles: validation.sanitized, fromCache: false, upstreamFetchedAtMs: fetchedAtMs };
      }
      return {
        candles: [],
        fromCache: false,
        upstreamFetchedAtMs: fetchedAtMs,
        error: { code: 'EMPTY_RESPONSE', message: 'No valid historical daily candles returned by Upstox v3.' }
      };
    } catch (err) {
      const msg = err instanceof Error ? redactSecret(err.message, this.accessToken) : String(err);
      console.warn(`Upstox v3 daily candle fetch failed for ${canonical}:`, msg);
      return { candles: [], fromCache: false, upstreamFetchedAtMs: null, error: { code: 'UPSTREAM_ERROR', message: msg } };
    }
  }

  private async fetchDailyCandlesForSymbol(symbol: string, count = 80): Promise<OHLCVCandle[]> {
    const res = await this.fetchHistoricalDailyCandles(symbol, count);
    return res.candles.slice(-count);
  }

  /**
   * Fetches and caches ONLY the developing current-session Upstox v3 intraday candles
   * isolated by session bucket (`open` / `preopen` / `closed`).
   * - Validates that parsed developing bars strictly match `istDateISO`.
   * - Never caches empty developing arrays for extended durations (max 5s in closed/preopen, skipped when open).
   */
  private async fetchDevelopingIntradayBars(
    canonical: string,
    unitPath: 'minutes/15' | 'hours/1',
    istDateISO: string,
    sessionState: SessionLifecycleState | string,
    forceRefresh: boolean
  ): Promise<{
    candles: OHLCVCandle[];
    fromCache: boolean;
    upstreamFetchedAtMs: number | null;
    error?: { code: UpstoxErrorCode; message: string; retryAfterSeconds?: number | null };
  }> {
    const unitKey = unitPath.replace('/', '_');
    const bucket = getSessionCacheBucket(sessionState);
    const isMarketOpen = bucket === 'open';
    const cacheKey = `upstox_v3_intra_${canonical}_${unitKey}_${istDateISO}_${bucket}`;

    if (!forceRefresh) {
      const cachedEntry = globalMarketCache.getEntry<OHLCVCandle[]>(cacheKey);
      if (cachedEntry) {
        return {
          candles: cachedEntry.value,
          fromCache: true,
          upstreamFetchedAtMs: cachedEntry.storedAtMs ?? null
        };
      }
    }

    const instrumentKey = getUpstoxInstrumentKey(canonical);
    const intradayUrl = `https://api.upstox.com/v3/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/${unitPath}`;
    const resp = await this.fetchJsonWithHandling(intradayUrl);

    if (!resp.ok) {
      const staleEntry = globalMarketCache.peekEntry<OHLCVCandle[]>(cacheKey);
      return {
        candles: staleEntry ? staleEntry.value : [],
        fromCache: Boolean(staleEntry),
        upstreamFetchedAtMs: staleEntry?.storedAtMs ?? null,
        error: { code: resp.code, message: resp.error, retryAfterSeconds: resp.retryAfterSeconds }
      };
    }

    const fetchedAtMs = Date.now();
    const rows: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
    const parsed = rows
      .map(row => parseUpstoxCandleRow(row, true))
      .filter((c): c is OHLCVCandle => c !== null)
      .filter(c => formatISTDateISO(c.timeUnix * 1000) === istDateISO)
      .sort((a, b) => a.timeUnix - b.timeUnix);

    // Never cache empty developing arrays for extended durations (prevents pre-open 6h contamination)
    if (parsed.length === 0) {
      if (!isMarketOpen) {
        globalMarketCache.set(cacheKey, parsed, 5);
      }
      return { candles: [], fromCache: false, upstreamFetchedAtMs: fetchedAtMs };
    }

    const ttl = isMarketOpen
      ? CACHE_TTL_SECONDS.DEVELOPING_OPEN
      : bucket === 'preopen'
      ? 5
      : CACHE_TTL_SECONDS.DEVELOPING_CLOSED;
    globalMarketCache.set(cacheKey, parsed, ttl);
    return { candles: parsed, fromCache: false, upstreamFetchedAtMs: fetchedAtMs };
  }

  private isManualRefreshRateLimited(symbol: string, timeframe: TimeFrame): number | null {
    const key = `${symbol}_${timeframe}`;
    const lastMs = manualRefreshThrottleMs.get(key) || 0;
    const elapsedSec = (Date.now() - lastMs) / 1000;
    if (elapsedSec < CACHE_TTL_SECONDS.MANUAL_REFRESH_COOLDOWN) {
      return Math.ceil(CACHE_TTL_SECONDS.MANUAL_REFRESH_COOLDOWN - elapsedSec);
    }
    manualRefreshThrottleMs.set(key, Date.now());
    return null;
  }

  async getQuotes(symbols: string[], options: GetQuotesOptions = {}): Promise<StockQuote[]> {
    const targetSymbols =
      symbols && symbols.length > 0
        ? symbols.map(s => s.toUpperCase().trim()).filter(Boolean)
        : TRACKED_UNIVERSE_METADATA.map(s => s.symbol);

    if (!this.isConfigured) {
      if (!this.allowDemoFallback) {
        const serverCheckedAt = formatISTTimestamp(Date.now());
        return targetSymbols.map(sym =>
          buildUnavailableQuote(
            sym,
            'UPSTOX_ACCESS_TOKEN is not configured on the server (MARKET_DATA_PROVIDER=upstox).',
            serverCheckedAt
          )
        );
      }
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getQuotes(symbols);
    }

    const session = getMarketSessionInfo();
    const bucket = getSessionCacheBucket(session.sessionState);
    const quoteTtl = session.isOpen ? CACHE_TTL_SECONDS.QUOTES_OPEN : CACHE_TTL_SECONDS.QUOTES_CLOSED; // 3s open, 3m closed
    const cacheKey = `upstox_quotes_raw_${session.istDateISO}_${bucket}_${targetSymbols.slice().sort().join('_')}`;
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

    // Optional bounded candle hydration batch — stops immediately when historical_candles cooldown is active
    if (options.hydrateCandles && !isCategoryInCooldown('historical_candles')) {
      const offset = Math.max(0, options.batchOffset ?? 0);
      const limit = Math.max(1, Math.min(8, options.batchLimit ?? 4));
      const slice = targetSymbols.slice(offset, offset + limit);
      const uncachedSlice = slice.filter(sym => {
        const canonical = resolveCanonicalSymbol(sym);
        return !globalMarketCache.peek(getDailyCandleCacheKey(canonical, session.istDateISO));
      });

      if (uncachedSlice.length > 0) {
        await mapWithConcurrency(uncachedSlice, CACHE_TTL_SECONDS.CANDLE_HYDRATION_CONCURRENCY, async sym => {
          if (isCategoryInCooldown('historical_candles') || upstoxAuthExpired) return;
          await this.fetchDailyCandlesForSymbol(sym, 80);
        });
      }
    }

    const quotesData: Record<string, any> = rawDataObj || {};
    const quoteIndex = buildQuoteLookupIndex(quotesData);
    let newestUpstreamMs: number | null = null;
    const results: StockQuote[] = [];

    for (const rawSymbol of targetSymbols) {
      const symbol = resolveCanonicalSymbol(rawSymbol);
      const meta = TRACKED_UNIVERSE_BY_SYMBOL[symbol];
      const item = lookupQuoteItem(quoteIndex, rawSymbol);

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

      // Extract genuine upstream timestamps (never substitute server clock silently)
      const lastTradeMs = parseUpstreamTimestampMs(item.last_trade_time);
      const brokerTsMs = parseUpstreamTimestampMs(item.timestamp);
      const upstreamMs = lastTradeMs ?? brokerTsMs;

      if (upstreamMs !== null && (newestUpstreamMs === null || upstreamMs > newestUpstreamMs)) {
        newestUpstreamMs = upstreamMs;
      }

      const nowDate = new Date(Date.now());
      const staleness = checkFeedStaleness(upstreamMs, nowDate, {
        brokerResponseTimestampMs: brokerTsMs,
        isMarketOpen: session.isOpen,
        istDateISO: session.istDateISO
      });
      let feedStatus: StockQuote['feedStatus'] = 'LIVE';
      if (!session.isOpen) {
        feedStatus = 'MARKET_CLOSED';
      } else if (staleness.isStale) {
        feedStatus = 'STALE';
      }

      // Compute ALL analytical fields strictly from genuine cached historical candles (IST-date-keyed)
      const cachedCandles =
        globalMarketCache.peek<OHLCVCandle[]>(getDailyCandleCacheKey(symbol, session.istDateISO)) ||
        globalMarketCache.peek<OHLCVCandle[]>(`upstox_v3_daily_candles_${symbol}`) ||
        [];
      const analytics = deriveStockAnalyticsFromCandles({
        symbol,
        currentVolume: volume,
        changePercent,
        candles: cachedCandles,
        nowMs: nowDate.getTime(),
        sessionState: session.sessionState,
        istDateISO: session.istDateISO,
        quoteTimestampMs: upstreamMs
      });
      const isStaleQuote = feedStatus === 'STALE';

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
        analyticsAvailable: isStaleQuote ? false : analytics.analyticsAvailable,
        candlesAvailable: analytics.candlesAvailable,
        candleCount: analytics.candleCount,
        analyticsNotice: isStaleQuote
          ? `Quote timestamp is stale (${staleness.lastTickTimeIST}); excluded from live market analytics.`
          : analytics.analyticsNotice,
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

  async getCandles(
    symbol: string,
    timeframe: TimeFrame,
    count = 60,
    options: GetCandlesOptions = {}
  ): Promise<OHLCVCandle[]> {
    const result = await this.getCandlesWithMeta(symbol, timeframe, count, options);
    return result.candles;
  }

  async getCandlesWithMeta(
    symbol: string,
    timeframe: TimeFrame,
    count = 60,
    options: GetCandlesOptions = {}
  ): Promise<CandlesWithMetaResult> {
    const now = Date.now();
    const safeCount = Math.max(1, Math.min(365, Math.floor(count) || 60));
    const canonical = resolveCanonicalSymbol(symbol);
    const mode = options.mode === 'incremental' ? 'incremental' : 'full';

    if (!this.isConfigured) {
      if (!this.allowDemoFallback) {
        const session = getMarketSessionInfo(now);
        return {
          candles: [],
          meta: {
            symbol: canonical,
            timeframe,
            mode,
            marketSessionState: normalizeSessionLifecycleState(session.sessionState),
            sessionSource: 'time_fallback',
            isDevelopingLastCandle: false,
            developingBarStatus: 'UNAVAILABLE',
            latestCandleTimeUnix: null,
            latestCandleTimestampIST: null,
            serverFetchedAtIST: formatISTTimestamp(now),
            serverFetchedAtMs: now,
            upstreamFetchedAtIST: null,
            upstreamFetchedAtMs: null,
            cacheTier: 'unavailable',
            historicalCached: false,
            staleWarning: 'UPSTOX_ACCESS_TOKEN is not configured on the server (MARKET_DATA_PROVIDER=upstox).',
            errorCode: 'MISSING_TOKEN',
            authExpired: false
          }
        };
      }
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getCandlesWithMeta(canonical, timeframe, safeCount, options);
    }

    const session = await this.getMarketSessionStatus();
    const istDateISO = session.istDateISO;
    const isMarketOpen = session.isOpen;

    let forceRefresh = Boolean(options.forceRefresh);
    let rateLimitedCooldownSec: number | undefined;
    if (forceRefresh) {
      const waitSec = this.isManualRefreshRateLimited(canonical, timeframe);
      if (waitSec !== null) {
        forceRefresh = false;
        rateLimitedCooldownSec = waitSec;
      }
    }

    const classifyIntradayProbe = (intraRes: {
      candles: OHLCVCandle[];
      fromCache: boolean;
      upstreamFetchedAtMs: number | null;
      error?: { code: UpstoxErrorCode; message: string; retryAfterSeconds?: number | null };
    }): { status: NonNullable<CandleResponseMeta['intradayProbeStatus']>; atMs: number | null } => {
      if (intraRes.error) {
        return intraRes.candles.length > 0
          ? { status: 'STALE', atMs: intraRes.upstreamFetchedAtMs }
          : { status: 'ERROR', atMs: null };
      }
      if (intraRes.fromCache) return { status: 'CACHE', atMs: intraRes.upstreamFetchedAtMs };
      if (intraRes.candles.length > 0) return { status: 'DATA', atMs: intraRes.upstreamFetchedAtMs };
      return { status: 'EMPTY', atMs: intraRes.upstreamFetchedAtMs };
    };

    const buildMeta = (
      candles: OHLCVCandle[],
      params: {
        cacheTier: CandleResponseMeta['cacheTier'];
        historicalCached: boolean;
        upstreamFetchedAtMs?: number | null;
        intradayProbeStatus?: CandleResponseMeta['intradayProbeStatus'];
        intradayProbeAtMs?: number | null;
        staleWarning?: string;
        errorCode?: CandleResponseMeta['errorCode'];
        retryAfterSeconds?: number;
      }
    ): CandleResponseMeta => {
      const last = candles[candles.length - 1];
      const developing = Boolean(last?.isDeveloping);
      const checkedAtMs = Date.now();
      const upstreamMs =
        typeof params.upstreamFetchedAtMs === 'number' && Number.isFinite(params.upstreamFetchedAtMs)
          ? params.upstreamFetchedAtMs
          : null;
      const probeMs =
        typeof params.intradayProbeAtMs === 'number' && Number.isFinite(params.intradayProbeAtMs)
          ? params.intradayProbeAtMs
          : null;
      return {
        symbol: canonical,
        timeframe,
        mode,
        marketSessionState: session.state,
        sessionSource: session.source,
        isDevelopingLastCandle: developing,
        developingBarStatus: !last ? 'UNAVAILABLE' : developing ? 'DEVELOPING' : 'CONFIRMED',
        latestCandleTimeUnix: last?.timeUnix ?? null,
        latestCandleTimestampIST: last?.timestamp ?? null,
        serverFetchedAtIST: formatISTTimestamp(checkedAtMs),
        serverFetchedAtMs: checkedAtMs,
        upstreamFetchedAtIST: upstreamMs !== null ? formatISTTimestamp(upstreamMs) : null,
        upstreamFetchedAtMs: upstreamMs,
        intradayProbeStatus: params.intradayProbeStatus ?? null,
        intradayProbeAtIST: probeMs !== null ? formatISTTimestamp(probeMs) : null,
        intradayProbeAtMs: probeMs,
        cacheTier: params.cacheTier,
        historicalCached: params.historicalCached,
        staleWarning: params.staleWarning,
        errorCode: params.errorCode,
        retryAfterSeconds: params.retryAfterSeconds,
        authExpired: upstoxAuthExpired && upstoxAuthExpiredTokenFingerprint === getTokenFingerprint(this.accessToken)
      };
    };

    const instrumentKey = getUpstoxInstrumentKey(canonical);

    try {
      // ---- DAILY (1D): long-cached completed history + short-TTL developing intraday bar ----
      if (timeframe === '1D') {
        const histRes = await this.fetchHistoricalDailyCandles(canonical, Math.max(safeCount, 80));
        let baseBars = histRes.candles;
        let cacheTier: CandleResponseMeta['cacheTier'] = histRes.fromCache ? 'cached_historical' : 'full_fetch';
        let upstreamFetchedAtMs: number | null = histRes.upstreamFetchedAtMs;
        let staleWarning: string | undefined;
        let errorCode: CandleResponseMeta['errorCode'] | undefined = histRes.error?.code;
        let retryAfterSeconds: number | undefined = histRes.error?.retryAfterSeconds ?? undefined;

        let intradayProbe: { status: NonNullable<CandleResponseMeta['intradayProbeStatus']>; atMs: number | null } = {
          status: 'SKIPPED',
          atMs: null
        };
        if (isMarketOpen || forceRefresh) {
          const intraRes = await this.fetchDevelopingIntradayBars(
            canonical,
            'minutes/15',
            istDateISO,
            session.state,
            forceRefresh
          );
          intradayProbe = classifyIntradayProbe(intraRes);
          if (intraRes.candles.length > 0) {
            const devDaily = deriveDevelopingDailyCandleFromIntraday(
              intraRes.candles,
              istDateISO,
              now,
              session.state
            );
            if (devDaily) {
              baseBars = mergeCandlesPreserveCompleted(baseBars, [devDaily], '1D', {
                nowMs: now,
                sessionState: session.state,
                preserveDevelopingOpen: true
              });
              cacheTier = intraRes.fromCache ? 'cached_developing' : 'live_developing';
              upstreamFetchedAtMs = intraRes.upstreamFetchedAtMs;
            }
          }
          if (intraRes.error) {
            staleWarning = intraRes.error.message;
            errorCode = intraRes.error.code;
            retryAfterSeconds = intraRes.error.retryAfterSeconds ?? undefined;
            if (baseBars.length > 0) {
              cacheTier = 'stale_preserved';
              upstreamFetchedAtMs = intraRes.candles.length > 0
                ? intraRes.upstreamFetchedAtMs
                : histRes.upstreamFetchedAtMs;
            }
          }
        }

        const validation = validateMarketCandles(baseBars);
        const annotated = annotateDevelopingCandles(validation.sanitized, '1D', now, session.state).slice(-safeCount);
        if (rateLimitedCooldownSec && !staleWarning) {
          staleWarning = `Manual refresh throttled — retry in ${rateLimitedCooldownSec}s.`;
          errorCode = 'RATE_LIMITED_COOLDOWN';
          retryAfterSeconds = rateLimitedCooldownSec;
        }
        return {
          candles: annotated,
          meta: buildMeta(annotated, {
            cacheTier: annotated.length === 0 ? 'unavailable' : cacheTier,
            historicalCached: histRes.fromCache,
            upstreamFetchedAtMs: annotated.length === 0 ? null : upstreamFetchedAtMs,
            intradayProbeStatus: intradayProbe.status,
            intradayProbeAtMs: intradayProbe.atMs,
            staleWarning: annotated.length === 0 ? (staleWarning || histRes.error?.message) : staleWarning,
            errorCode,
            retryAfterSeconds
          })
        };
      }

      // ---- WEEKLY (1W): long-cached completed weeks + developing current-week candle without double counting ----
      if (timeframe === '1W') {
        const weekHistKey = `upstox_v3_hist_${canonical}_1W_${istDateISO}`;
        const weekHistEntry = globalMarketCache.getEntry<OHLCVCandle[]>(weekHistKey);
        let weeklyBars = weekHistEntry?.value || [];
        let histFromCache = weeklyBars.length > 0;
        let upstreamFetchedAtMs: number | null = histFromCache ? (weekHistEntry?.storedAtMs ?? null) : null;
        let staleWarning: string | undefined;
        let errorCode: CandleResponseMeta['errorCode'] | undefined;
        let retryAfterSeconds: number | undefined;
        let cacheTier: CandleResponseMeta['cacheTier'] = histFromCache ? 'cached_historical' : 'full_fetch';

        if (!histFromCache) {
          const { toDate, fromDate } = buildISTDateRange('1W', Math.max(safeCount, 80));
          const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(instrumentKey)}/weeks/1/${toDate}/${fromDate}`;
          const resp = await this.fetchJsonWithHandling(url);
          if (resp.ok) {
            const fetchedAtMs = Date.now();
            const raw: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
            const parsed = raw
              .map(row => parseUpstoxCandleRow(row, false))
              .filter((c): c is OHLCVCandle => c !== null)
              .sort((a, b) => a.timeUnix - b.timeUnix);
            const validation = validateMarketCandles(parsed);
            if (validation.sanitized.length > 0) {
              weeklyBars = validation.sanitized;
              upstreamFetchedAtMs = fetchedAtMs;
              const ttl = isMarketOpen ? CACHE_TTL_SECONDS.HISTORICAL_OPEN : CACHE_TTL_SECONDS.HISTORICAL_CLOSED;
              globalMarketCache.set(weekHistKey, weeklyBars, ttl);
            }
          } else {
            staleWarning = resp.error;
            errorCode = resp.code;
            retryAfterSeconds = resp.retryAfterSeconds ?? undefined;
          }
        }

        const cachedHolidayMap = globalMarketCache.peek<Record<string, string>>(
          `upstox_market_holidays_${istDateISO.slice(0, 4)}`
        );

        let intradayProbe: { status: NonNullable<CandleResponseMeta['intradayProbeStatus']>; atMs: number | null } = {
          status: 'SKIPPED',
          atMs: null
        };
        if (isMarketOpen || forceRefresh) {
          const intraRes = await this.fetchDevelopingIntradayBars(
            canonical,
            'minutes/15',
            istDateISO,
            session.state,
            forceRefresh
          );
          intradayProbe = classifyIntradayProbe(intraRes);
          if (intraRes.candles.length > 0) {
            const devDaily = deriveDevelopingDailyCandleFromIntraday(
              intraRes.candles,
              istDateISO,
              now,
              session.state
            );
            if (devDaily) {
              // Fetch/reuse completed daily candles for accurate cumulative multi-day / holiday-week OHLCV
              const dailyHistRes = await this.fetchHistoricalDailyCandles(canonical, Math.max(80, safeCount));
              const currentWeekKey = getISTISOWeekKey(`${istDateISO}T12:00:00+05:30`);
              const sameWeekDaily = dailyHistRes.candles.filter(c => {
                const cDate = /^\d{4}-\d{2}-\d{2}$/.test(c.timestamp)
                  ? c.timestamp
                  : formatISTDateISO(c.timeUnix * 1000);
                return cDate !== istDateISO && getISTISOWeekKey(`${cDate}T12:00:00+05:30`) === currentWeekKey;
              });

              weeklyBars = mergeDevelopingDailyIntoWeekly(weeklyBars, devDaily, {
                completedWeekDailyBars: sameWeekDaily,
                nowMs: now,
                sessionState: session.state,
                holidays: cachedHolidayMap || undefined
              });
              cacheTier = intraRes.fromCache ? 'cached_developing' : 'live_developing';
              upstreamFetchedAtMs = intraRes.upstreamFetchedAtMs;
            }
          }
          if (intraRes.error) {
            staleWarning = intraRes.error.message;
            errorCode = intraRes.error.code;
            retryAfterSeconds = intraRes.error.retryAfterSeconds ?? undefined;
            if (weeklyBars.length > 0) {
              cacheTier = 'stale_preserved';
              upstreamFetchedAtMs = intraRes.candles.length > 0
                ? intraRes.upstreamFetchedAtMs
                : upstreamFetchedAtMs;
            }
          }
        }

        const validation = validateMarketCandles(weeklyBars);
        const annotated = annotateDevelopingCandles(validation.sanitized, '1W', now, session.state, {
          holidays: cachedHolidayMap || undefined
        }).slice(-safeCount);
        if (rateLimitedCooldownSec && !staleWarning) {
          staleWarning = `Manual refresh throttled — retry in ${rateLimitedCooldownSec}s.`;
          errorCode = 'RATE_LIMITED_COOLDOWN';
          retryAfterSeconds = rateLimitedCooldownSec;
        }
        return {
          candles: annotated,
          meta: buildMeta(annotated, {
            cacheTier: annotated.length === 0 ? 'unavailable' : cacheTier,
            historicalCached: histFromCache,
            upstreamFetchedAtMs: annotated.length === 0 ? null : upstreamFetchedAtMs,
            intradayProbeStatus: intradayProbe.status,
            intradayProbeAtMs: intradayProbe.atMs,
            staleWarning,
            errorCode,
            retryAfterSeconds
          })
        };
      }

      // ---- INTRADAY (15M, 1H, 4H): split completed historical cache (6h/24h) + developing session cache (12s/6h) ----
      const unitPath: 'minutes/15' | 'hours/1' = timeframe === '15M' ? 'minutes/15' : 'hours/1';
      const histCacheKey = `upstox_v3_hist_${canonical}_${unitPath.replace('/', '_')}_${istDateISO}`;
      const histEntry = globalMarketCache.getEntry<OHLCVCandle[]>(histCacheKey);
      let historicalBars = histEntry?.value || [];
      let histFromCache = historicalBars.length > 0;
      let histUpstreamFetchedAtMs: number | null = histFromCache ? (histEntry?.storedAtMs ?? null) : null;
      let staleWarning: string | undefined;
      let errorCode: CandleResponseMeta['errorCode'] | undefined;
      let retryAfterSeconds: number | undefined;

      // Cold Workers need no historical request when the client already holds
      // the full window for this session. Full loads and new dates still bootstrap.
      const reuseClientHistory = mode === 'incremental' && isMarketOpen &&
        !options.forceRefresh && options.baselineDate === istDateISO;
      const shouldFetchHistorical = !histFromCache && !reuseClientHistory;
      let intraRespPromise: ReturnType<UpstoxMarketProvider['fetchDevelopingIntradayBars']>;

      if (shouldFetchHistorical) {
        const { toDate, fromDate } = buildISTDateRange(timeframe, Math.max(safeCount, 80));
        const histUrl = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(instrumentKey)}/${unitPath}/${toDate}/${fromDate}`;
        intraRespPromise = this.fetchDevelopingIntradayBars(canonical, unitPath, istDateISO, session.state, forceRefresh);
        const histResp = await this.fetchJsonWithHandling(histUrl);

        if (histResp.ok) {
          const fetchedAtMs = Date.now();
          const rows: [string, number, number, number, number, number][] = histResp.json?.data?.candles || [];
          const parsed = rows
            .map(row => parseUpstoxCandleRow(row, true))
            .filter((c): c is OHLCVCandle => c !== null)
            .sort((a, b) => a.timeUnix - b.timeUnix);
          const validatedHist = validateMarketCandles(parsed).sanitized;
          if (validatedHist.length > 0) {
            historicalBars = validatedHist;
            histUpstreamFetchedAtMs = fetchedAtMs;
            const histTtl = isMarketOpen
              ? CACHE_TTL_SECONDS.HISTORICAL_OPEN
              : CACHE_TTL_SECONDS.HISTORICAL_CLOSED;
            globalMarketCache.set(histCacheKey, historicalBars, histTtl);
          }
        } else {
          staleWarning = histResp.error;
          errorCode = histResp.code;
          retryAfterSeconds = histResp.retryAfterSeconds ?? undefined;
        }
      } else {
        intraRespPromise = this.fetchDevelopingIntradayBars(canonical, unitPath, istDateISO, session.state, forceRefresh);
      }

      const intraRes = await intraRespPromise;
      const intradayProbe = classifyIntradayProbe(intraRes);
      if (intraRes.error) {
        staleWarning = intraRes.error.message;
        errorCode = intraRes.error.code;
        retryAfterSeconds = intraRes.error.retryAfterSeconds ?? undefined;
      }

      // Merge completed historical bars with short-lived developing session intraday bars
      const mergedBase = mergeCandlesPreserveCompleted(
        historicalBars,
        intraRes.candles,
        timeframe === '4H' ? '1H' : timeframe,
        {
          nowMs: now,
          sessionState: session.state,
          preserveDevelopingOpen: true,
          allowCompletedCorrection: true
        }
      );

      if (mergedBase.length === 0) {
        return {
          candles: [],
          meta: buildMeta([], {
            cacheTier: 'unavailable',
            historicalCached: histFromCache,
            upstreamFetchedAtMs: null,
            intradayProbeStatus: intradayProbe.status,
            intradayProbeAtMs: intradayProbe.atMs,
            staleWarning: staleWarning || 'No valid intraday candles returned by Upstox v3.',
            errorCode,
            retryAfterSeconds
          })
        };
      }

      const finalBars = timeframe === '4H'
        ? aggregateIntradayCandles(mergedBase, 240)
        : mergedBase;
      const validation = validateMarketCandles(finalBars);
      const annotated = annotateDevelopingCandles(validation.sanitized, timeframe, now, session.state).slice(-safeCount);

      let cacheTier: CandleResponseMeta['cacheTier'] =
        intraRes.candles.length === 0
          ? histFromCache
            ? 'cached_historical'
            : 'full_fetch'
          : histFromCache || reuseClientHistory
          ? intraRes.fromCache
            ? 'cached_developing'
            : 'live_developing'
          : 'full_fetch';
      if (intraRes.error && annotated.length > 0) {
        cacheTier = 'stale_preserved';
      }
      if (rateLimitedCooldownSec && !staleWarning) {
        staleWarning = `Manual refresh throttled — retry in ${rateLimitedCooldownSec}s.`;
        errorCode = 'RATE_LIMITED_COOLDOWN';
        retryAfterSeconds = rateLimitedCooldownSec;
      }

      const upstreamFetchedAtMs = intraRes.candles.length > 0
        ? intraRes.upstreamFetchedAtMs
        : histUpstreamFetchedAtMs;

      return {
        candles: annotated,
        meta: buildMeta(annotated, {
          cacheTier,
          historicalCached: histFromCache,
          upstreamFetchedAtMs,
          intradayProbeStatus: intradayProbe.status,
          intradayProbeAtMs: intradayProbe.atMs,
          staleWarning,
          errorCode,
          retryAfterSeconds
        })
      };
    } catch (err) {
      const msg = err instanceof Error ? redactSecret(err.message, this.accessToken) : String(err);
      console.warn(`Upstox v3 candle fetch failed for ${canonical} (${timeframe}):`, msg);
      return {
        candles: [],
        meta: buildMeta([], {
          cacheTier: 'unavailable',
          historicalCached: false,
          upstreamFetchedAtMs: null,
          staleWarning: msg,
          errorCode: 'UPSTREAM_ERROR'
        })
      };
    }
  }

  async getIndices(): Promise<MarketIndexSummary[]> {
    if (!this.isConfigured) {
      if (!this.allowDemoFallback) {
        const serverCheckedAt = formatISTTimestamp(Date.now());
        return TRACKED_INDEX_METADATA.map(meta =>
          buildUnavailableIndex(
            meta,
            'UPSTOX_ACCESS_TOKEN is not configured on the server (MARKET_DATA_PROVIDER=upstox).',
            serverCheckedAt
          )
        );
      }
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getIndices();
    }

    const session = getMarketSessionInfo();
    const bucket = getSessionCacheBucket(session.sessionState);
    const serverCheckedAt = formatISTTimestamp(Date.now());
    lastServerCheckMs = Date.now();
    const cacheKey = `upstox_indices_snapshot_${session.istDateISO}_${bucket}`;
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

        const lastTradeMs = parseUpstreamTimestampMs(item.last_trade_time);
        const brokerTsMs = parseUpstreamTimestampMs(item.timestamp);
        const upstreamMs = lastTradeMs ?? brokerTsMs;

        if (upstreamMs !== null && (newestUpstreamMs === null || upstreamMs > newestUpstreamMs)) {
          newestUpstreamMs = upstreamMs;
        }

        const staleness = checkFeedStaleness(upstreamMs, new Date(Date.now()), {
          brokerResponseTimestampMs: brokerTsMs,
          isMarketOpen: session.isOpen,
          istDateISO: session.istDateISO
        });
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

      const ttl = session.isOpen ? CACHE_TTL_SECONDS.INDICES_OPEN : CACHE_TTL_SECONDS.QUOTES_CLOSED;
      globalMarketCache.set(cacheKey, results, ttl);
      return results;
    } catch (err) {
      const msg = err instanceof Error ? redactSecret(err.message, this.accessToken) : 'Network error contacting Upstox API';
      lastUpstreamError = msg;
      return TRACKED_INDEX_METADATA.map(meta => buildUnavailableIndex(meta, msg, serverCheckedAt));
    }
  }

  /**
   * Combined low-latency market snapshot for 5s polling:
   * - Batches all tracked equities (24) AND benchmark indices (3) into ONE Upstox v2 quote request.
   * - Automatically falls back to a separate batched index call only if the combined call omits indices.
   * - Caches raw response strictly for QUOTES_OPEN (3s) when open or QUOTES_CLOSED (180s) when closed.
   * - Never fabricates missing prices or substitutes server clock for broker market timestamp.
   */
  async getSnapshot(
    symbols: string[] = [],
    options: GetQuotesOptions = {}
  ): Promise<MarketSnapshotResult> {
    const targetSymbols =
      symbols && symbols.length > 0
        ? symbols.map(s => s.toUpperCase().trim()).filter(Boolean)
        : TRACKED_UNIVERSE_METADATA.map(s => s.symbol);

    if (!this.isConfigured) {
      if (!this.allowDemoFallback) {
        const nowMs = Date.now();
        const serverCheckedAt = formatISTTimestamp(nowMs);
        const sessionInfo = getMarketSessionInfo(nowMs);
        return {
          quotes: targetSymbols.map(sym =>
            buildUnavailableQuote(
              sym,
              'UPSTOX_ACCESS_TOKEN is not configured on the server (MARKET_DATA_PROVIDER=upstox).',
              serverCheckedAt
            )
          ),
          indices: TRACKED_INDEX_METADATA.map(meta =>
            buildUnavailableIndex(
              meta,
              'UPSTOX_ACCESS_TOKEN is not configured on the server (MARKET_DATA_PROVIDER=upstox).',
              serverCheckedAt
            )
          ),
          status: this.getStatus(),
          session: {
            state: normalizeSessionLifecycleState(sessionInfo.sessionState),
            sessionState: sessionInfo.sessionState,
            isOpen: sessionInfo.isOpen,
            isWeekend: sessionInfo.isWeekend,
            isHoliday: Boolean(sessionInfo.isHoliday),
            holidayName: sessionInfo.holidayName,
            istDateISO: sessionInfo.istDateISO,
            istTimeDisplay: sessionInfo.istTimeDisplay,
            istFullDisplay: sessionInfo.istFullDisplay,
            source: 'time_fallback',
            checkedAtIST: serverCheckedAt
          },
          batchedUpstoxCalls: 0,
          usedIndexFallback: false,
          fromCache: false,
          serverCheckedAt
        };
      }
      const demoProvider = new DemonstrationMarketProvider();
      return demoProvider.getSnapshot(symbols);
    }

    const nowMs = Date.now();
    const baseSession = getMarketSessionInfo(nowMs);
    const cachedHolidayMap = globalMarketCache.peek<Record<string, string>>(
      `upstox_market_holidays_${baseSession.istDateISO.slice(0, 4)}`
    );
    const sessionInfo = cachedHolidayMap
      ? getMarketSessionInfo(nowMs, { holidays: cachedHolidayMap })
      : baseSession;
    const cachedSessionStatus = globalMarketCache.peek<MarketSessionStatus>(
      `upstox_market_status_NSE_${baseSession.istDateISO}`
    );
    const effectiveState = cachedSessionStatus ? cachedSessionStatus.state : sessionInfo.sessionState;
    const sessionBucket = getSessionCacheBucket(effectiveState);
    const isMarketOpen = sessionBucket === 'open';
    const quoteTtl = isMarketOpen ? CACHE_TTL_SECONDS.QUOTES_OPEN : CACHE_TTL_SECONDS.QUOTES_CLOSED;

    if (
      (lastObservedSessionBucket !== null && lastObservedSessionBucket !== 'open' && sessionBucket === 'open') ||
      (lastObservedSessionDateISO !== null && lastObservedSessionDateISO !== sessionInfo.istDateISO)
    ) {
      invalidateSessionSensitiveCaches();
    }
    lastObservedSessionBucket = sessionBucket;
    lastObservedSessionDateISO = sessionInfo.istDateISO;

    const combinedCacheKey = `upstox_snapshot_raw_${sessionInfo.istDateISO}_${sessionBucket}_${targetSymbols.slice().sort().join('_')}`;
    const serverCheckedAt = formatISTTimestamp(nowMs);
    lastServerCheckMs = nowMs;

    const cachedRaw = options.forceRefresh
      ? null
      : globalMarketCache.get<Record<string, any>>(combinedCacheKey);
    let rawDataObj: Record<string, any> = cachedRaw ? { ...cachedRaw } : {};
    let fromCache = Boolean(cachedRaw);
    let batchedUpstoxCalls = 0;
    let usedIndexFallback = false;
    let snapshotError: string | null = null;

    if (!cachedRaw) {
      const equityKeys: string[] = [];
      for (const sym of targetSymbols) {
        const key = getUpstoxInstrumentKey(sym);
        if (NSE_INSTRUMENT_MAP[sym] || /^NSE_(EQ\|INE[A-Z0-9]{9}|INDEX\|.+)$/.test(key)) {
          equityKeys.push(encodeURIComponent(key));
        }
      }
      const indexKeys = TRACKED_INDEX_METADATA.map(idx => encodeURIComponent(idx.instrumentKey));
      const allEncodedKeys = Array.from(new Set([...equityKeys, ...indexKeys]));

      batchedUpstoxCalls += 1;
      const resp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${allEncodedKeys.join(',')}`
      );

      if (!resp.ok) {
        snapshotError = resp.error;
        lastUpstreamError = resp.error;
        rawDataObj = {};
      } else {
        rawDataObj = { ...(resp.json?.data || {}) };
        lastUpstreamError = null;
      }
    }

    const buildIndicesFromMap = (dataObj: Record<string, any>): {
      items: MarketIndexSummary[];
      missingAny: boolean;
      newestMs: number | null;
    } => {
      let missingAny = false;
      let newestMs: number | null = null;
      const lookup = buildQuoteLookupIndex(dataObj);

      const items: MarketIndexSummary[] = TRACKED_INDEX_METADATA.map(meta => {
        const colonKey = meta.instrumentKey.replace('|', ':').toUpperCase();
        const pipeKey = meta.instrumentKey.toUpperCase();
        const item =
          lookup.get(colonKey) ||
          lookup.get(pipeKey) ||
          Object.entries(dataObj).find(([k]) => k.toLowerCase() === meta.instrumentKey.replace('|', ':').toLowerCase())?.[1];

        if (!item || typeof item.last_price !== 'number' || !Number.isFinite(item.last_price) || item.last_price <= 0) {
          missingAny = true;
          return buildUnavailableIndex(meta, snapshotError || `${meta.name} quote unavailable from Upstox API.`, serverCheckedAt);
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

        const lastTradeMs = parseUpstreamTimestampMs(item.last_trade_time);
        const brokerTsMs = parseUpstreamTimestampMs(item.timestamp);
        const upstreamMs = lastTradeMs ?? brokerTsMs;

        if (upstreamMs !== null && (newestMs === null || upstreamMs > newestMs)) {
          newestMs = upstreamMs;
        }

        const staleness = checkFeedStaleness(upstreamMs, new Date(Date.now()), {
          brokerResponseTimestampMs: brokerTsMs,
          isMarketOpen,
          istDateISO: sessionInfo.istDateISO
        });
        let feedStatus: MarketIndexSummary['feedStatus'] = 'LIVE';
        if (!isMarketOpen) feedStatus = 'MARKET_CLOSED';
        else if (staleness.isStale) feedStatus = 'STALE';

        return {
          name: meta.name,
          symbol: meta.symbol,
          lastPrice: Number(lastPrice.toFixed(2)),
          change,
          changePercent,
          dayHigh: typeof item.ohlc?.high === 'number' && item.ohlc.high > 0 ? Number(item.ohlc.high) : 0,
          dayLow: typeof item.ohlc?.low === 'number' && item.ohlc.low > 0 ? Number(item.ohlc.low) : 0,
          advancingCount: 0,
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

      return { items, missingAny, newestMs };
    };

    let indicesResult = buildIndicesFromMap(rawDataObj);

    // Fallback: if the combined call succeeded without error (not auth-expired/rate-limited) but omitted any index,
    // fetch benchmark indices in one separate batched request and merge them into the cached snapshot.
    if (!fromCache && !snapshotError && indicesResult.missingAny) {
      const encodedIdxKeys = TRACKED_INDEX_METADATA.map(idx => encodeURIComponent(idx.instrumentKey)).join(',');
      batchedUpstoxCalls += 1;
      usedIndexFallback = true;
      const idxResp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodedIdxKeys}`
      );
      if (idxResp.ok && idxResp.json?.data && typeof idxResp.json.data === 'object') {
        rawDataObj = { ...rawDataObj, ...idxResp.json.data };
        indicesResult = buildIndicesFromMap(rawDataObj);
      }
    }

    if (!fromCache && !snapshotError) {
      globalMarketCache.set(combinedCacheKey, rawDataObj, quoteTtl);
      globalMarketCache.set(
        `upstox_quotes_raw_${sessionInfo.istDateISO}_${sessionBucket}_${targetSymbols.slice().sort().join('_')}`,
        rawDataObj,
        quoteTtl
      );
      if (!indicesResult.missingAny) {
        globalMarketCache.set(
          `upstox_indices_snapshot_${sessionInfo.istDateISO}_${sessionBucket}`,
          indicesResult.items,
          quoteTtl
        );
      }
    }

    // Optional bounded candle hydration batch — stops immediately when historical_candles cooldown is active
    if (options.hydrateCandles && !snapshotError && !isCategoryInCooldown('historical_candles')) {
      const offset = Math.max(0, options.batchOffset ?? 0);
      const limit = Math.max(1, Math.min(8, options.batchLimit ?? 4));
      const slice = targetSymbols.slice(offset, offset + limit);
      const uncachedSlice = slice.filter(sym => {
        const canonical = resolveCanonicalSymbol(sym);
        return !globalMarketCache.peek(getDailyCandleCacheKey(canonical, sessionInfo.istDateISO));
      });
      if (uncachedSlice.length > 0) {
        await mapWithConcurrency(uncachedSlice, CACHE_TTL_SECONDS.CANDLE_HYDRATION_CONCURRENCY, async sym => {
          if (isCategoryInCooldown('historical_candles') || upstoxAuthExpired) return;
          batchedUpstoxCalls += 1;
          await this.fetchDailyCandlesForSymbol(sym, 80);
        });
      }
    }

    const quoteIndex = buildQuoteLookupIndex(rawDataObj);
    let newestUpstreamMs: number | null = indicesResult.newestMs;
    const quotes: StockQuote[] = [];

    for (const rawSymbol of targetSymbols) {
      const symbol = resolveCanonicalSymbol(rawSymbol);
      const meta = TRACKED_UNIVERSE_BY_SYMBOL[symbol];
      const item = lookupQuoteItem(quoteIndex, rawSymbol);

      if (!item || typeof item.last_price !== 'number' || !Number.isFinite(item.last_price) || item.last_price <= 0) {
        quotes.push(
          buildUnavailableQuote(symbol, snapshotError || 'Quote missing or invalid in Upstox API response.', serverCheckedAt)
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

      const lastTradeMs = parseUpstreamTimestampMs(item.last_trade_time);
      const brokerTsMs = parseUpstreamTimestampMs(item.timestamp);
      const upstreamMs = lastTradeMs ?? brokerTsMs;

      if (upstreamMs !== null && (newestUpstreamMs === null || upstreamMs > newestUpstreamMs)) {
        newestUpstreamMs = upstreamMs;
      }

      const nowDate = new Date(Date.now());
      const staleness = checkFeedStaleness(upstreamMs, nowDate, {
        brokerResponseTimestampMs: brokerTsMs,
        isMarketOpen,
        istDateISO: sessionInfo.istDateISO
      });
      let feedStatus: StockQuote['feedStatus'] = 'LIVE';
      if (!isMarketOpen) feedStatus = 'MARKET_CLOSED';
      else if (staleness.isStale) feedStatus = 'STALE';

      const cachedCandles =
        globalMarketCache.peek<OHLCVCandle[]>(getDailyCandleCacheKey(symbol, sessionInfo.istDateISO)) ||
        globalMarketCache.peek<OHLCVCandle[]>(`upstox_v3_daily_candles_${symbol}`) ||
        [];
      const analytics = deriveStockAnalyticsFromCandles({
        symbol,
        currentVolume: volume,
        changePercent,
        candles: cachedCandles,
        nowMs: nowDate.getTime(),
        sessionState: cachedSessionStatus?.state || sessionInfo.sessionState,
        istDateISO: sessionInfo.istDateISO,
        quoteTimestampMs: upstreamMs
      });
      const isStaleQuote = feedStatus === 'STALE';

      quotes.push({
        symbol,
        companyName: meta?.companyName || symbol,
        sector: meta?.sector || 'Unclassified',
        marketCapCr: 0,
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
        analyticsAvailable: isStaleQuote ? false : analytics.analyticsAvailable,
        candlesAvailable: analytics.candlesAvailable,
        candleCount: analytics.candleCount,
        analyticsNotice: isStaleQuote
          ? `Quote timestamp is stale (${staleness.lastTickTimeIST}); excluded from live market analytics.`
          : analytics.analyticsNotice,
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

    const sessionSummary: MarketSnapshotResult['session'] = cachedSessionStatus
      ? {
          state: cachedSessionStatus.state,
          sessionState: cachedSessionStatus.sessionState,
          isOpen: cachedSessionStatus.isOpen,
          isWeekend: cachedSessionStatus.isWeekend,
          isHoliday: cachedSessionStatus.isHoliday,
          holidayName: cachedSessionStatus.holidayName,
          istDateISO: cachedSessionStatus.istDateISO,
          istTimeDisplay: cachedSessionStatus.istTimeDisplay,
          istFullDisplay: cachedSessionStatus.istFullDisplay,
          source: cachedSessionStatus.source,
          checkedAtIST: cachedSessionStatus.checkedAtIST
        }
      : {
          state: normalizeSessionLifecycleState(sessionInfo.sessionState),
          sessionState: sessionInfo.sessionState,
          isOpen: sessionInfo.isOpen,
          isWeekend: sessionInfo.isWeekend,
          isHoliday: Boolean(sessionInfo.isHoliday),
          holidayName: sessionInfo.holidayName,
          istDateISO: sessionInfo.istDateISO,
          istTimeDisplay: sessionInfo.istTimeDisplay,
          istFullDisplay: sessionInfo.istFullDisplay,
          source: 'time_fallback',
          checkedAtIST: serverCheckedAt
        };

    return {
      quotes,
      indices: indicesResult.items,
      status: this.getStatus(),
      session: sessionSummary,
      batchedUpstoxCalls,
      usedIndexFallback,
      fromCache,
      serverCheckedAt
    };
  }

  /**
   * Executes genuine server-side Upstox API checks while respecting per-category cooldowns and warm caches.
   * Reports granular statuses (PASS / FAILED / RATE_LIMITED / SKIPPED_COOLDOWN / AUTH_EXPIRED / STALE / UNAVAILABLE)
   * and safe metadata without ever exposing tokens, Authorization headers, sensitive URLs, or raw bodies.
   */
  async runDiagnostics(): Promise<FeedDiagnosticsReport> {
    const overallStart = Date.now();
    const session = getMarketSessionInfo();
    const checks: FeedDiagnosticCheck[] = [];
    const availableInstruments: string[] = [];
    const unavailableInstruments: Array<{ symbol: string; instrumentKey: string; reason: string }> = [];
    let newestUpstreamMs: number | null = lastUpstreamTickMs;

    const mapFailureStatus = (resp: { status: number; code: UpstoxErrorCode; skippedCooldown?: boolean }): FeedDiagnosticStatus => {
      if (resp.status === 401 || resp.status === 403 || resp.code === 'HTTP_401' || resp.code === 'HTTP_403') {
        return 'AUTH_EXPIRED';
      }
      if (resp.skippedCooldown) return 'SKIPPED_COOLDOWN';
      if (resp.status === 429 || resp.code === 'HTTP_429') return 'RATE_LIMITED';
      return 'FAILED';
    };

    const withCatCounts = (cat: UpstoxApiCategory) => {
      const counts = getCategoryRequestCounts(cat);
      return { requestsLast1m: counts.requestsLast1m, requestsLast30m: counts.requestsLast30m };
    };

    const buildSkippedCooldownCheck = (id: string, label: string, cat: UpstoxApiCategory): FeedDiagnosticCheck => {
      const snap = getCategoryRateLimitSnapshot(cat);
      return {
        id,
        label,
        status: 'SKIPPED_COOLDOWN',
        latencyMs: 0,
        code: 'RATE_LIMITED_COOLDOWN',
        category: cat,
        httpStatus: 429,
        upstreamErrorCode: snap.lastSanitizedUpstreamCode,
        rateLimitCause: snap.cause,
        originalRetryAfterSeconds: snap.originalRetryAfterSeconds,
        remainingCooldownSeconds: snap.remainingSeconds,
        nextRetryAtIST: snap.nextRetryAtIST,
        upstreamRequestSent: false,
        cacheStatus: 'NOT_APPLICABLE',
        responseMetadata: snap.lastResponseMetadata,
        ...withCatCounts(cat),
        detail: `Skipped upstream request — active ${cat} cooldown (${snap.remainingSeconds}s remaining, next retry ${snap.nextRetryAtIST || 'pending'}${snap.cause ? ` • ${snap.cause}` : ''}).`
      };
    };

    if (!this.isConfigured) {
      return {
        overallStatus: this.allowDemoFallback ? 'DEMO_MODE' : 'FAILED',
        providerId: this.providerId,
        providerName: this.providerName,
        marketSessionState: session.sessionState,
        checkedAtIST: formatISTTimestamp(Date.now()),
        totalLatencyMs: 0,
        lastMarketTimestampIST: null,
        lastMarketTimestampISO: null,
        candlesCachedCount: 0,
        trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length,
        availableInstruments: [],
        unavailableInstruments: [],
        checks: [
          {
            id: 'token_config',
            label: 'Upstox Credentials',
            status: this.allowDemoFallback ? 'WARN' : 'UNAVAILABLE',
            latencyMs: 0,
            code: this.allowDemoFallback ? 'DEMO_MODE' : 'MISSING_TOKEN',
            upstreamRequestSent: false,
            cacheStatus: 'NOT_APPLICABLE',
            detail: this.allowDemoFallback
              ? 'UPSTOX_ACCESS_TOKEN is not configured.'
              : 'UPSTOX_ACCESS_TOKEN is not configured while MARKET_DATA_PROVIDER=upstox (demo fallback disabled).'
          }
        ],
        requestStats: {
          scope: 'per_isolate',
          note: 'Counts reflect this Worker isolate only; global account quotas are enforced by Upstox.',
          categories: getAllRateLimitSnapshots()
        }
      };
    }

    checks.push({
      id: 'token_config',
      label: 'Upstox Credentials',
      status: 'PASS',
      latencyMs: 0,
      upstreamRequestSent: false,
      cacheStatus: 'NOT_APPLICABLE',
      detail: 'Server-side Upstox token is configured (value redacted).'
    });

    const relianceKey = getUpstoxInstrumentKey('RELIANCE');

    // 1. RELIANCE quote check (v2 quotes category)
    if (isCategoryInCooldown('quotes')) {
      checks.push(buildSkippedCooldownCheck('quote_reliance', 'RELIANCE Quote (v2)', 'quotes'));
    } else {
      const relQuoteResp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(relianceKey)}`,
        { maxRetries: 0, category: 'quotes' }
      );
      if (!relQuoteResp.ok) {
        checks.push({
          id: 'quote_reliance',
          label: 'RELIANCE Quote (v2)',
          status: mapFailureStatus(relQuoteResp),
          latencyMs: relQuoteResp.latencyMs,
          code: relQuoteResp.code,
          category: 'quotes',
          httpStatus: relQuoteResp.status,
          upstreamErrorCode: relQuoteResp.upstreamErrorCode ?? null,
          rateLimitCause: relQuoteResp.rateLimitCause ?? null,
          originalRetryAfterSeconds: relQuoteResp.originalRetryAfterSeconds ?? null,
          remainingCooldownSeconds: relQuoteResp.retryAfterSeconds ?? null,
          nextRetryAtIST: relQuoteResp.nextRetryAtIST ?? null,
          upstreamRequestSent: relQuoteResp.upstreamRequestSent,
          cacheStatus: 'MISS',
          responseMetadata: relQuoteResp.responseMetadata,
          ...withCatCounts('quotes'),
          detail: relQuoteResp.error
        });
      } else {
        const idx = buildQuoteLookupIndex(relQuoteResp.json?.data || {});
        const item = lookupQuoteItem(idx, 'RELIANCE');
        if (item && typeof item.last_price === 'number' && Number.isFinite(item.last_price) && item.last_price > 0) {
          const lastTradeMs = parseUpstreamTimestampMs(item.last_trade_time);
          const brokerMs = parseUpstreamTimestampMs(item.timestamp);
          const tsMs = lastTradeMs ?? brokerMs;
          if (tsMs && (newestUpstreamMs === null || tsMs > newestUpstreamMs)) newestUpstreamMs = tsMs;
          const staleness = checkFeedStaleness(tsMs, new Date(Date.now()), {
            brokerResponseTimestampMs: brokerMs,
            isMarketOpen: session.isOpen,
            istDateISO: session.istDateISO
          });
          checks.push({
            id: 'quote_reliance',
            label: 'RELIANCE Quote (v2)',
            status: session.isOpen && staleness.isStale ? 'STALE' : 'PASS',
            latencyMs: relQuoteResp.latencyMs,
            category: 'quotes',
            httpStatus: relQuoteResp.httpStatus,
            upstreamRequestSent: relQuoteResp.upstreamRequestSent,
            cacheStatus: 'MISS',
            ...withCatCounts('quotes'),
            detail: `LTP Rs. ${item.last_price.toFixed(2)}${tsMs ? ` • ${formatISTTimestamp(tsMs)}` : ''}${session.isOpen && staleness.isStale ? ' (stale tick)' : ''}`,
            count: 1
          });
        } else {
          checks.push({
            id: 'quote_reliance',
            label: 'RELIANCE Quote (v2)',
            status: 'UNAVAILABLE',
            latencyMs: relQuoteResp.latencyMs,
            code: 'EMPTY_RESPONSE',
            category: 'quotes',
            httpStatus: relQuoteResp.httpStatus,
            upstreamRequestSent: relQuoteResp.upstreamRequestSent,
            cacheStatus: 'MISS',
            ...withCatCounts('quotes'),
            detail: 'HTTP 200 received, but RELIANCE quote payload is missing or invalid.'
          });
        }
      }
    }

    // 2. Indices snapshot check (v2 quotes category)
    if (isCategoryInCooldown('quotes')) {
      checks.push(buildSkippedCooldownCheck('indices_snapshot', 'Benchmark Indices (v2)', 'quotes'));
    } else {
      const encodedIdxKeys = TRACKED_INDEX_METADATA.map(i => encodeURIComponent(i.instrumentKey)).join(',');
      const idxResp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodedIdxKeys}`,
        { maxRetries: 0, category: 'quotes' }
      );
      if (!idxResp.ok) {
        checks.push({
          id: 'indices_snapshot',
          label: 'Benchmark Indices (v2)',
          status: mapFailureStatus(idxResp),
          latencyMs: idxResp.latencyMs,
          code: idxResp.code,
          category: 'quotes',
          httpStatus: idxResp.status,
          upstreamErrorCode: idxResp.upstreamErrorCode ?? null,
          rateLimitCause: idxResp.rateLimitCause ?? null,
          originalRetryAfterSeconds: idxResp.originalRetryAfterSeconds ?? null,
          remainingCooldownSeconds: idxResp.retryAfterSeconds ?? null,
          nextRetryAtIST: idxResp.nextRetryAtIST ?? null,
          upstreamRequestSent: idxResp.upstreamRequestSent,
          cacheStatus: 'MISS',
          responseMetadata: idxResp.responseMetadata,
          ...withCatCounts('quotes'),
          detail: idxResp.error
        });
      } else {
        const dataObj = idxResp.json?.data || {};
        let found = 0;
        for (const meta of TRACKED_INDEX_METADATA) {
          const colonKey = meta.instrumentKey.replace('|', ':');
          const item =
            dataObj[colonKey] ||
            Object.entries(dataObj).find(([k]) => k.toLowerCase() === colonKey.toLowerCase())?.[1];
          if (item && typeof item.last_price === 'number' && Number.isFinite(item.last_price) && item.last_price > 0) {
            found++;
            const tsMs = parseUpstreamTimestampMs(item.last_trade_time) ?? parseUpstreamTimestampMs(item.timestamp);
            if (tsMs && (newestUpstreamMs === null || tsMs > newestUpstreamMs)) newestUpstreamMs = tsMs;
          }
        }
        checks.push({
          id: 'indices_snapshot',
          label: 'Benchmark Indices (v2)',
          status: found === TRACKED_INDEX_METADATA.length ? 'PASS' : found > 0 ? 'WARN' : 'UNAVAILABLE',
          latencyMs: idxResp.latencyMs,
          code: found === 0 ? 'EMPTY_RESPONSE' : undefined,
          category: 'quotes',
          httpStatus: idxResp.httpStatus,
          upstreamRequestSent: idxResp.upstreamRequestSent,
          cacheStatus: 'MISS',
          ...withCatCounts('quotes'),
          detail: `${found}/${TRACKED_INDEX_METADATA.length} NSE indices returned valid prices.`,
          count: found
        });
      }
    }

    // 3. RELIANCE 1D historical candle check (reuses warm cache to avoid unnecessary quota burn)
    const cachedDaily = globalMarketCache.get<OHLCVCandle[]>(getDailyCandleCacheKey('RELIANCE', session.istDateISO));
    if (cachedDaily && cachedDaily.length > 0) {
      checks.push({
        id: 'candle_1d_reliance',
        label: 'RELIANCE 1D Candles (v3)',
        status: 'PASS',
        latencyMs: 0,
        category: 'historical_candles',
        upstreamRequestSent: false,
        cacheStatus: 'HIT',
        ...withCatCounts('historical_candles'),
        detail: `${cachedDaily.length} cached daily bars (latest: ${cachedDaily[cachedDaily.length - 1].timestamp}) • cache hit (no upstream request sent).`,
        count: cachedDaily.length
      });
    } else if (isCategoryInCooldown('historical_candles')) {
      checks.push(buildSkippedCooldownCheck('candle_1d_reliance', 'RELIANCE 1D Candles (v3)', 'historical_candles'));
    } else {
      const range1D = buildISTDateRange('1D', 80);
      const d1Resp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(relianceKey)}/days/1/${range1D.toDate}/${range1D.fromDate}`,
        { maxRetries: 0, category: 'historical_candles' }
      );
      if (!d1Resp.ok) {
        checks.push({
          id: 'candle_1d_reliance',
          label: 'RELIANCE 1D Candles (v3)',
          status: mapFailureStatus(d1Resp),
          latencyMs: d1Resp.latencyMs,
          code: d1Resp.code,
          category: 'historical_candles',
          httpStatus: d1Resp.status,
          upstreamErrorCode: d1Resp.upstreamErrorCode ?? null,
          rateLimitCause: d1Resp.rateLimitCause ?? null,
          originalRetryAfterSeconds: d1Resp.originalRetryAfterSeconds ?? null,
          remainingCooldownSeconds: d1Resp.retryAfterSeconds ?? null,
          nextRetryAtIST: d1Resp.nextRetryAtIST ?? null,
          upstreamRequestSent: d1Resp.upstreamRequestSent,
          cacheStatus: 'MISS',
          responseMetadata: d1Resp.responseMetadata,
          ...withCatCounts('historical_candles'),
          detail: d1Resp.error
        });
      } else {
        const raw: [string, number, number, number, number, number][] = d1Resp.json?.data?.candles || [];
        const parsed = raw.map(r => parseUpstoxCandleRow(r, false)).filter((c): c is OHLCVCandle => c !== null).sort((a, b) => a.timeUnix - b.timeUnix);
        const val = validateMarketCandles(parsed);
        if (val.sanitized.length > 0) {
          const ttl = session.isOpen ? CACHE_TTL_SECONDS.HISTORICAL_OPEN : CACHE_TTL_SECONDS.HISTORICAL_CLOSED;
          globalMarketCache.set(getDailyCandleCacheKey('RELIANCE', session.istDateISO), val.sanitized, ttl);
          globalMarketCache.set('upstox_v3_daily_candles_RELIANCE', val.sanitized, ttl);
        }
        checks.push({
          id: 'candle_1d_reliance',
          label: 'RELIANCE 1D Candles (v3)',
          status: val.sanitized.length > 0 ? (val.isValid ? 'PASS' : 'WARN') : 'UNAVAILABLE',
          latencyMs: d1Resp.latencyMs,
          code: val.sanitized.length === 0 ? 'EMPTY_RESPONSE' : !val.isValid ? 'VALIDATION_ERROR' : undefined,
          category: 'historical_candles',
          httpStatus: d1Resp.httpStatus,
          upstreamRequestSent: d1Resp.upstreamRequestSent,
          cacheStatus: 'MISS',
          ...withCatCounts('historical_candles'),
          detail: val.sanitized.length > 0
            ? `${val.sanitized.length} valid daily bars (latest: ${val.sanitized[val.sanitized.length - 1].timestamp})${val.errors.length > 0 ? ` • ${val.errors.length} skipped` : ''}`
            : 'No valid daily candles returned by Upstox v3.',
          count: val.sanitized.length
        });
      }
    }

    // 4. RELIANCE 15M candle check — respects historical_candles and intraday_candles cooldowns independently
    const hist15Key = `upstox_v3_hist_RELIANCE_minutes_15_${session.istDateISO}`;
    const cached15Hist = globalMarketCache.get<OHLCVCandle[]>(hist15Key);
    const intra15Key = `upstox_v3_intra_RELIANCE_minutes_15_${session.istDateISO}_${getSessionCacheBucket(session.sessionState)}`;
    const cached15Intra = globalMarketCache.get<OHLCVCandle[]>(intra15Key);

    if (cached15Hist && cached15Hist.length > 0 && cached15Intra) {
      checks.push({
        id: 'candle_15m_reliance',
        label: 'RELIANCE 15M Candles (v3)',
        status: 'PASS',
        latencyMs: 0,
        category: 'intraday_candles',
        upstreamRequestSent: false,
        cacheStatus: 'HIT',
        ...withCatCounts('intraday_candles'),
        detail: `${cached15Hist.length + cached15Intra.length} cached 15M bars • cache hit (no upstream request sent).`,
        count: cached15Hist.length + cached15Intra.length
      });
    } else if (isCategoryInCooldown('historical_candles') && isCategoryInCooldown('intraday_candles')) {
      checks.push(buildSkippedCooldownCheck('candle_15m_reliance', 'RELIANCE 15M Candles (v3)', 'historical_candles'));
    } else {
      const range15M = buildISTDateRange('15M', 80);
      const m15Hist = cached15Hist && cached15Hist.length > 0
        ? null
        : isCategoryInCooldown('historical_candles')
        ? null
        : await this.fetchJsonWithHandling(
            `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(relianceKey)}/minutes/15/${range15M.toDate}/${range15M.fromDate}`,
            { maxRetries: 0, category: 'historical_candles' }
          );
      const m15Intra = cached15Intra
        ? null
        : isCategoryInCooldown('intraday_candles')
        ? null
        : await this.fetchJsonWithHandling(
            `https://api.upstox.com/v3/historical-candle/intraday/${encodeURIComponent(relianceKey)}/minutes/15`,
            { maxRetries: 0, category: 'intraday_candles' }
          );

      const merged = new Map<number, OHLCVCandle>();
      for (const arr of [cached15Hist || [], cached15Intra || []]) {
        for (const c of arr) merged.set(c.timeUnix, c);
      }
      for (const r of [m15Hist, m15Intra]) {
        if (!r || !r.ok) continue;
        const rows: [string, number, number, number, number, number][] = r.json?.data?.candles || [];
        for (const row of rows) {
          const p = parseUpstoxCandleRow(row, true);
          if (p) merged.set(p.timeUnix, p);
        }
      }

      const latencyMs = Math.max(m15Hist?.latencyMs ?? 0, m15Intra?.latencyMs ?? 0);
      const sentAny = Boolean(m15Hist?.upstreamRequestSent || m15Intra?.upstreamRequestSent);
      const failedHist = m15Hist && !m15Hist.ok ? m15Hist : null;
      const failedIntra = m15Intra && !m15Intra.ok ? m15Intra : null;

      if (merged.size === 0) {
        const primaryFail = failedHist || failedIntra;
        if (primaryFail) {
          checks.push({
            id: 'candle_15m_reliance',
            label: 'RELIANCE 15M Candles (v3)',
            status: mapFailureStatus(primaryFail),
            latencyMs,
            code: primaryFail.code,
            category: primaryFail.category,
            httpStatus: primaryFail.status,
            upstreamErrorCode: primaryFail.upstreamErrorCode ?? null,
            rateLimitCause: primaryFail.rateLimitCause ?? null,
            originalRetryAfterSeconds: primaryFail.originalRetryAfterSeconds ?? null,
            remainingCooldownSeconds: primaryFail.retryAfterSeconds ?? null,
            nextRetryAtIST: primaryFail.nextRetryAtIST ?? null,
            upstreamRequestSent: sentAny,
            cacheStatus: 'MISS',
            responseMetadata: primaryFail.responseMetadata,
            ...withCatCounts(primaryFail.category),
            detail: primaryFail.error
          });
        } else {
          checks.push({
            id: 'candle_15m_reliance',
            label: 'RELIANCE 15M Candles (v3)',
            status: 'UNAVAILABLE',
            latencyMs,
            code: 'EMPTY_RESPONSE',
            category: 'intraday_candles',
            upstreamRequestSent: sentAny,
            cacheStatus: 'MISS',
            ...withCatCounts('intraday_candles'),
            detail: 'No valid 15M intraday/historical candles returned by Upstox v3.'
          });
        }
      } else {
        const val = validateMarketCandles(Array.from(merged.values()).sort((a, b) => a.timeUnix - b.timeUnix));
        const partialNote = failedHist
          ? ` (historical 15M skipped/limited: ${failedHist.code})`
          : failedIntra
          ? ` (intraday 15M skipped/limited: ${failedIntra.code})`
          : isCategoryInCooldown('historical_candles') && !cached15Hist
          ? ' (historical 15M skipped — active cooldown)'
          : '';
        checks.push({
          id: 'candle_15m_reliance',
          label: 'RELIANCE 15M Candles (v3)',
          status: failedHist || failedIntra ? 'WARN' : val.isValid ? 'PASS' : 'WARN',
          latencyMs,
          category: 'intraday_candles',
          upstreamRequestSent: sentAny,
          cacheStatus: sentAny ? 'MISS' : 'HIT',
          ...withCatCounts('intraday_candles'),
          detail: `${val.sanitized.length} valid 15M bars (latest: ${val.sanitized[val.sanitized.length - 1].timestamp} IST)${partialNote}`,
          count: val.sanitized.length
        });
      }
    }

    // 5. Universe mapping check (1 batched quote call for all 24 tracked symbols)
    if (isCategoryInCooldown('quotes')) {
      checks.push(buildSkippedCooldownCheck('universe_mappings', '24-Equity Instrument Mappings', 'quotes'));
    } else {
      const allKeysEncoded = TRACKED_UNIVERSE_METADATA.map(m => encodeURIComponent(m.instrumentKey)).join(',');
      const uniResp = await this.fetchJsonWithHandling(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${allKeysEncoded}`,
        { maxRetries: 0, category: 'quotes' }
      );
      if (!uniResp.ok) {
        checks.push({
          id: 'universe_mappings',
          label: '24-Equity Instrument Mappings',
          status: mapFailureStatus(uniResp),
          latencyMs: uniResp.latencyMs,
          code: uniResp.code,
          category: 'quotes',
          httpStatus: uniResp.status,
          upstreamErrorCode: uniResp.upstreamErrorCode ?? null,
          rateLimitCause: uniResp.rateLimitCause ?? null,
          originalRetryAfterSeconds: uniResp.originalRetryAfterSeconds ?? null,
          remainingCooldownSeconds: uniResp.retryAfterSeconds ?? null,
          nextRetryAtIST: uniResp.nextRetryAtIST ?? null,
          upstreamRequestSent: uniResp.upstreamRequestSent,
          cacheStatus: 'MISS',
          responseMetadata: uniResp.responseMetadata,
          ...withCatCounts('quotes'),
          detail: uniResp.error
        });
      } else {
        const idx = buildQuoteLookupIndex(uniResp.json?.data || {});
        for (const meta of TRACKED_UNIVERSE_METADATA) {
          const item = lookupQuoteItem(idx, meta.symbol);
          if (item && typeof item.last_price === 'number' && Number.isFinite(item.last_price) && item.last_price > 0) {
            availableInstruments.push(meta.symbol);
            const tsMs = parseUpstreamTimestampMs(item.last_trade_time) ?? parseUpstreamTimestampMs(item.timestamp);
            if (tsMs && (newestUpstreamMs === null || tsMs > newestUpstreamMs)) newestUpstreamMs = tsMs;
          } else {
            unavailableInstruments.push({
              symbol: meta.symbol,
              instrumentKey: meta.instrumentKey,
              reason: 'Missing or invalid quote in Upstox response (verify ISIN / trading status)'
            });
          }
        }
        checks.push({
          id: 'universe_mappings',
          label: '24-Equity Instrument Mappings',
          status: unavailableInstruments.length === 0 ? 'PASS' : availableInstruments.length > 0 ? 'WARN' : 'UNAVAILABLE',
          latencyMs: uniResp.latencyMs,
          code: availableInstruments.length === 0 ? 'INVALID_INSTRUMENT' : undefined,
          category: 'quotes',
          httpStatus: uniResp.httpStatus,
          upstreamRequestSent: uniResp.upstreamRequestSent,
          cacheStatus: 'MISS',
          ...withCatCounts('quotes'),
          detail: unavailableInstruments.length === 0
            ? `All ${availableInstruments.length}/${TRACKED_UNIVERSE_METADATA.length} NSE instruments returned valid quotes.`
            : `${availableInstruments.length}/${TRACKED_UNIVERSE_METADATA.length} quoted • Unavailable: ${unavailableInstruments.map(u => u.symbol).join(', ')}`,
          count: availableInstruments.length
        });
      }
    }

    if (newestUpstreamMs !== null) {
      lastUpstreamTickMs = newestUpstreamMs;
    }
    lastServerCheckMs = Date.now();

    const quoteChecks = checks.filter(c => c.category === 'quotes');
    const quotesAllPassed = quoteChecks.length > 0 && quoteChecks.every(c => c.status === 'PASS');
    const hasAuthExpired = checks.some(c => c.status === 'AUTH_EXPIRED');
    const hasHardFail = checks.some(c => c.status === 'FAIL' || c.status === 'FAILED');
    const hasDegraded = checks.some(
      c => c.status === 'WARN' || c.status === 'RATE_LIMITED' || c.status === 'SKIPPED_COOLDOWN' || c.status === 'STALE' || c.status === 'UNAVAILABLE'
    );
    // If quotes are healthy while ONLY historical candles are rate-limited, overall is DEGRADED (not total failure)
    const overallStatus: FeedDiagnosticsReport['overallStatus'] = hasAuthExpired
      ? 'FAILED'
      : hasHardFail && !quotesAllPassed
      ? 'FAILED'
      : hasHardFail || hasDegraded
      ? 'DEGRADED'
      : 'HEALTHY';

    return {
      overallStatus,
      providerId: this.providerId,
      providerName: this.providerName,
      marketSessionState: session.sessionState,
      checkedAtIST: formatISTTimestamp(Date.now()),
      totalLatencyMs: Math.max(0, Date.now() - overallStart),
      lastMarketTimestampIST: newestUpstreamMs ? formatISTTimestamp(newestUpstreamMs) : null,
      lastMarketTimestampISO: newestUpstreamMs ? new Date(newestUpstreamMs).toISOString() : null,
      candlesCachedCount: getCachedDailyCandlesCount(),
      trackedUniverseCount: TRACKED_UNIVERSE_METADATA.length,
      availableInstruments,
      unavailableInstruments,
      checks,
      requestStats: {
        scope: 'per_isolate',
        note: 'Request counts reflect this Worker isolate only; Upstox enforces global account quotas.',
        categories: getAllRateLimitSnapshots()
      }
    };
  }

  /**
   * Executes a single strictly allowlisted isolated diagnostic probe with ZERO auto-retries.
   * Respects category cooldowns and the auth circuit breaker; returns safe metadata only.
   */
  async runIsolatedDiagnostic(target: IsolatedDiagnosticTarget): Promise<IsolatedDiagnosticResult> {
    const configMap: Record<IsolatedDiagnosticTarget, { label: string; category: UpstoxApiCategory }> = {
      reliance_quote: { label: 'RELIANCE Quote (v2)', category: 'quotes' },
      reliance_daily: { label: 'RELIANCE Daily Candle (v3)', category: 'historical_candles' },
      reliance_intraday_15m: { label: 'RELIANCE Intraday 15M Candle (v3)', category: 'intraday_candles' }
    };
    const cfg = configMap[target];
    const checkedAtIST = formatISTTimestamp(Date.now());
    const relianceKey = getUpstoxInstrumentKey('RELIANCE');

    if (!this.isConfigured) {
      const counts = getCategoryRequestCounts(cfg.category);
      return {
        target,
        label: cfg.label,
        category: cfg.category,
        status: this.allowDemoFallback ? 'DEMO_MODE' : 'UNAVAILABLE',
        upstreamRequestSent: false,
        skippedReason: 'UPSTOX_ACCESS_TOKEN is not configured on the server.',
        latencyMs: 0,
        checkedAtIST,
        marketDataTimestampIST: null,
        summary: 'No upstream request sent because Upstox credentials are not configured.',
        cause: null,
        responseMetadata: {
          httpStatus: null,
          contentType: null,
          responseFormat: 'EMPTY',
          upstreamErrorCode: null,
          errorReason: 'Credentials not configured',
          rawRetryAfter: null,
          retryAfterSeconds: null,
          serverHeader: null,
          cfRayPresent: false,
          upstreamRequestId: null,
          latencyMs: 0,
          category: cfg.category,
          upstreamRequestSent: false,
          classificationConfidence: 'HIGH',
          classificationReason: 'No upstream request was sent because credentials are missing.'
        },
        requestCounts: counts
      };
    }

    let url: string;
    if (target === 'reliance_quote') {
      url = `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(relianceKey)}`;
    } else if (target === 'reliance_daily') {
      const range = buildISTDateRange('1D', 10);
      url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(relianceKey)}/days/1/${range.toDate}/${range.fromDate}`;
    } else {
      url = `https://api.upstox.com/v3/historical-candle/intraday/${encodeURIComponent(relianceKey)}/minutes/15`;
    }

    const resp = await this.fetchJsonWithHandling(url, {
      maxRetries: 0,
      category: cfg.category
    });
    const counts = getCategoryRequestCounts(cfg.category);

    if (!resp.ok) {
      const status: IsolatedDiagnosticResult['status'] =
        resp.status === 401 || resp.status === 403
          ? 'AUTH_EXPIRED'
          : resp.skippedCooldown
          ? 'SKIPPED_COOLDOWN'
          : resp.status === 429
          ? 'RATE_LIMITED'
          : 'FAILED';
      return {
        target,
        label: cfg.label,
        category: cfg.category,
        status,
        upstreamRequestSent: resp.upstreamRequestSent,
        skippedReason: resp.skippedCooldown
          ? `Active ${cfg.category} cooldown — skipped upstream call (${resp.retryAfterSeconds ?? 0}s remaining).`
          : !resp.upstreamRequestSent
          ? 'Auth circuit breaker active — skipped upstream call.'
          : null,
        latencyMs: resp.latencyMs,
        checkedAtIST: formatISTTimestamp(Date.now()),
        marketDataTimestampIST: null,
        summary: resp.error,
        cooldownRemainingSeconds: resp.retryAfterSeconds ?? null,
        nextRetryAtIST: resp.nextRetryAtIST ?? null,
        cause: resp.rateLimitCause ?? null,
        responseMetadata: resp.responseMetadata,
        requestCounts: counts
      };
    }

    if (target === 'reliance_quote') {
      const idx = buildQuoteLookupIndex(resp.json?.data || {});
      const item = lookupQuoteItem(idx, 'RELIANCE');
      const ltp = item && typeof item.last_price === 'number' && Number.isFinite(item.last_price) ? item.last_price : null;
      const tsMs = item ? parseUpstreamTimestampMs(item.last_trade_time) ?? parseUpstreamTimestampMs(item.timestamp) : null;
      return {
        target,
        label: cfg.label,
        category: cfg.category,
        status: ltp && ltp > 0 ? 'PASS' : 'UNAVAILABLE',
        upstreamRequestSent: resp.upstreamRequestSent,
        skippedReason: null,
        latencyMs: resp.latencyMs,
        checkedAtIST: formatISTTimestamp(Date.now()),
        marketDataTimestampIST: tsMs ? formatISTTimestamp(tsMs) : null,
        summary: ltp && ltp > 0
          ? `HTTP 200 OK — RELIANCE LTP Rs. ${ltp.toFixed(2)}`
          : 'HTTP 200 received, but RELIANCE quote payload was missing.',
        samplePrice: ltp,
        cause: null,
        responseMetadata: resp.responseMetadata,
        requestCounts: counts
      };
    }

    const rawRows: [string, number, number, number, number, number][] = resp.json?.data?.candles || [];
    const parsed = rawRows
      .map(row => parseUpstoxCandleRow(row, target === 'reliance_intraday_15m'))
      .filter((c): c is OHLCVCandle => c !== null)
      .sort((a, b) => a.timeUnix - b.timeUnix);
    const latest = parsed.length > 0 ? parsed[parsed.length - 1] : null;

    return {
      target,
      label: cfg.label,
      category: cfg.category,
      status: parsed.length > 0 ? 'PASS' : 'UNAVAILABLE',
      upstreamRequestSent: resp.upstreamRequestSent,
      skippedReason: null,
      latencyMs: resp.latencyMs,
      checkedAtIST: formatISTTimestamp(Date.now()),
      marketDataTimestampIST: latest ? formatISTTimestamp(latest.timeUnix * 1000) : null,
      summary: parsed.length > 0
        ? `HTTP 200 OK — ${parsed.length} valid candle(s) received (latest: ${latest?.timestamp})`
        : 'HTTP 200 received, but zero valid candles were returned.',
      candleCount: parsed.length,
      latestCandleTimestamp: latest?.timestamp ?? null,
      cause: null,
      responseMetadata: resp.responseMetadata,
      requestCounts: counts
    };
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
    upstoxAuthExpired = false;
    upstoxAuthExpiredTokenFingerprint = null;
    resetAllCategoryRateLimits();
    inFlightUpstreamRequests.clear();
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
    upstoxAuthExpired = false;
    upstoxAuthExpiredTokenFingerprint = null;
    resetAllCategoryRateLimits();
    inFlightUpstreamRequests.clear();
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

    if (res.status === 403) {
      return {
        success: false,
        message: 'Upstox verification failed (HTTP 403 Forbidden): Access denied by Upstox API.'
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
    const quoteIdx = buildQuoteLookupIndex(json.data || {});
    const item = lookupQuoteItem(quoteIdx, 'RELIANCE');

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
  const requestedProvider = (
    env?.MARKET_DATA_PROVIDER ??
    (typeof process !== 'undefined' ? process.env?.MARKET_DATA_PROVIDER : undefined) ??
    ''
  )
    .trim()
    .toLowerCase();

  if (token && token.trim() !== '') {
    return new UpstoxMarketProvider(token, { allowDemoFallback: false });
  }

  // Never silently fall back to synthetic demonstration data when Upstox is explicitly configured
  if (requestedProvider === 'upstox') {
    return new UpstoxMarketProvider(undefined, { allowDemoFallback: false });
  }

  return new DemonstrationMarketProvider();
}
