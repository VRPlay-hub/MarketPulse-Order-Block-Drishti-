import type {
  StockQuote,
  MarketIndexSummary,
  OHLCVCandle,
  TimeFrame
} from '../types/market.ts';
import { getFirebaseIdToken } from './authService.ts';
import { parseRetryAfterSeconds } from '../utils/marketSync.ts';

export class ApiAuthError extends Error {
  readonly status: 401 | 403 | 503;
  readonly code?: string;

  constructor(status: 401 | 403 | 503, message: string, code?: string) {
    super(message);
    this.name = 'ApiAuthError';
    this.status = status;
    this.code = code;
  }
}

export class MarketApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, message: string, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'MarketApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type AuthFailureHandler = (status: 401 | 403 | 503, message: string, code?: string) => void;
let onAuthFailureHandler: AuthFailureHandler | null = null;

export function setOnAuthFailureHandler(handler: AuthFailureHandler | null): void {
  onAuthFailureHandler = handler;
}

async function parseErrorResponse(res: Response): Promise<{ message: string; code?: string }> {
  try {
    const json = await res.json() as { error?: string; code?: string };
    return {
      message: json.error || `HTTP ${res.status}`,
      code: json.code
    };
  } catch {
    return { message: `HTTP ${res.status}` };
  }
}

/**
 * Sends an authenticated request to /api/market/* with the current Firebase ID token.
 * Automatically retries once with a force-refreshed token on HTTP 401.
 * Throws ApiAuthError and notifies the app gate on 401 / 403 / 503 without leaking fallback market data.
 */
async function authenticatedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = await getFirebaseIdToken(false);
  if (!token) {
    const err = new ApiAuthError(
      401,
      'Authentication required. Please sign in with your authorized Google account.',
      'MISSING_AUTH_TOKEN'
    );
    onAuthFailureHandler?.(401, err.message, err.code);
    throw err;
  }

  const buildHeaders = (bearer: string): Headers => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${bearer}`);
    return headers;
  };

  let res = await fetch(input, { ...init, headers: buildHeaders(token) });

  // Attempt single automatic token refresh on 401 (expired/rotated ID token)
  if (res.status === 401) {
    const refreshed = await getFirebaseIdToken(true);
    if (refreshed) {
      res = await fetch(input, { ...init, headers: buildHeaders(refreshed) });
    }
  }

  if (res.status === 401 || res.status === 403 || res.status === 503) {
    const { message, code } = await parseErrorResponse(res);
    const status = res.status as 401 | 403 | 503;
    // Do not lock out on dynamic Upstox secret-lock 403 for an already authorized owner
    const isUpstoxLock =
      (input.includes('/upstox/connect') || input.includes('/upstox/disconnect')) &&
      res.status === 403 &&
      !code;

    if (!isUpstoxLock) {
      onAuthFailureHandler?.(status, message, code);
    }
    throw new ApiAuthError(status, message, code);
  }

  return res;
}

export interface VerifiedOwnerInfo {
  authorized: true;
  uid: string;
  email: string;
  emailVerified: true;
  provider: 'google.com';
}

export async function verifyOwnerAccess(): Promise<VerifiedOwnerInfo> {
  const res = await authenticatedFetch('/api/market/auth/verify');
  if (!res.ok) {
    const { message, code } = await parseErrorResponse(res);
    throw new ApiAuthError(
      (res.status === 401 || res.status === 403 || res.status === 503 ? res.status : 403),
      message,
      code
    );
  }
  const json = await res.json() as { data: VerifiedOwnerInfo };
  return json.data;
}

export type UpstoxApiCategoryClient =
  | 'quotes'
  | 'historical_candles'
  | 'intraday_candles'
  | 'market_info';

export type RateLimitCauseClient =
  | 'CONFIRMED_UPSTOX_RATE_LIMIT'
  | 'SUSPECTED_GATEWAY_THROTTLING'
  | 'UNKNOWN_HTTP_429';

export type ResponseBodyFormatClient = 'JSON' | 'HTML' | 'TEXT' | 'EMPTY';
export type ClassificationConfidenceClient = 'HIGH' | 'MEDIUM' | 'LOW';

export interface UpstreamResponseMetadataClient {
  httpStatus: number | null;
  contentType: string | null;
  responseFormat: ResponseBodyFormatClient;
  upstreamErrorCode: string | null;
  errorReason: string | null;
  rawRetryAfter: string | null;
  retryAfterSeconds: number | null;
  serverHeader: string | null;
  cfRayPresent: boolean;
  upstreamRequestId: string | null;
  latencyMs: number;
  category: UpstoxApiCategoryClient;
  upstreamRequestSent: boolean;
  classificationConfidence: ClassificationConfidenceClient;
  classificationReason: string;
}

export type IsolatedDiagnosticTargetClient =
  | 'reliance_quote'
  | 'reliance_daily'
  | 'reliance_intraday_15m';

export interface IsolatedDiagnosticResultClient {
  target: IsolatedDiagnosticTargetClient;
  label: string;
  category: UpstoxApiCategoryClient;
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
  cause: RateLimitCauseClient | null;
  responseMetadata: UpstreamResponseMetadataClient;
  requestCounts: {
    requestsLast1m: number;
    requestsLast30m: number;
  };
}

export interface CategoryRateLimitClientSnapshot {
  category: UpstoxApiCategoryClient;
  isLimited: boolean;
  cooldownUntilMs: number | null;
  remainingSeconds: number;
  originalRetryAfterSeconds: number | null;
  nextRetryAtIST: string | null;
  cause: RateLimitCauseClient | null;
  lastErrorCode: string | null;
  lastHttpStatus: number | null;
  lastSanitizedUpstreamCode: string | null;
  lastResponseMetadata?: UpstreamResponseMetadataClient | null;
  requestsLast1m: number;
  requestsLast30m: number;
}

export interface ProviderClientStatus {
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
  feedState?:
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
  marketSessionState?: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND' | 'HOLIDAY';
  lifecycleState?: 'PRE_OPEN' | 'MARKET_OPEN' | 'MARKET_CLOSED' | 'WEEKEND' | 'HOLIDAY' | 'DATA_UNAVAILABLE';
  isHoliday?: boolean;
  holidayName?: string;
  authExpired?: boolean;
  rateLimitUntilMs?: number | null;
  candleRateLimitUntilMs?: number | null;
  intradayRateLimitUntilMs?: number | null;
  rateLimitsByCategory?: Record<UpstoxApiCategoryClient, CategoryRateLimitClientSnapshot>;
  requestMetricsScope?: 'per_isolate';
  demoNotice?: string;
  lastTickTime: string;
  lastMarketTimestamp?: string | null;
  serverCheckedAt?: string;
  lastError?: string | null;
  latencyMs: number;
  candlesCachedCount?: number;
  trackedUniverseCount?: number;
}

export interface MarketSessionStatusClient {
  state: 'PRE_OPEN' | 'MARKET_OPEN' | 'MARKET_CLOSED' | 'WEEKEND' | 'HOLIDAY' | 'DATA_UNAVAILABLE';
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

export interface CandleResponseMeta {
  symbol: string;
  timeframe: TimeFrame;
  mode: 'full' | 'incremental';
  marketSessionState: 'PRE_OPEN' | 'MARKET_OPEN' | 'MARKET_CLOSED' | 'WEEKEND' | 'HOLIDAY' | 'DATA_UNAVAILABLE';
  sessionSource: 'upstox_api' | 'time_fallback' | 'demo';
  isDevelopingLastCandle: boolean;
  developingBarStatus: 'DEVELOPING' | 'CONFIRMED' | 'UNAVAILABLE';
  latestCandleTimeUnix: number | null;
  latestCandleTimestampIST: string | null;
  serverFetchedAtIST: string;
  serverFetchedAtMs: number;
  upstreamFetchedAtIST?: string | null;
  upstreamFetchedAtMs?: number | null;
  intradayProbeStatus?: 'DATA' | 'EMPTY' | 'CACHE' | 'STALE' | 'ERROR' | 'SKIPPED' | null;
  intradayProbeAtIST?: string | null;
  intradayProbeAtMs?: number | null;
  cacheTier: 'live_developing' | 'cached_developing' | 'cached_historical' | 'full_fetch' | 'stale_preserved' | 'demo' | 'unavailable';
  historicalCached: boolean;
  staleWarning?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
  authExpired?: boolean;
}

export interface CandlesWithMetaResult {
  candles: OHLCVCandle[];
  meta: CandleResponseMeta | null;
}

/**
 * Client service requesting protected server-side /api/market routes with Firebase ID tokens.
 */
export async function fetchProviderStatus(): Promise<ProviderClientStatus> {
  const res = await authenticatedFetch('/api/market/status');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export interface FetchQuotesOptions {
  hydrateCandles?: boolean;
  batchOffset?: number;
  batchLimit?: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

export interface MarketSnapshotClient {
  quotes: StockQuote[];
  indices: MarketIndexSummary[];
  status: ProviderClientStatus;
  session: Pick<
    MarketSessionStatusClient,
    'state' | 'sessionState' | 'isOpen' | 'isWeekend' | 'isHoliday' | 'holidayName' | 'istDateISO' | 'istTimeDisplay' | 'istFullDisplay' | 'source' | 'checkedAtIST'
  >;
  batchedUpstoxCalls: number;
  usedIndexFallback: boolean;
  fromCache: boolean;
  serverCheckedAt: string;
}

// Deduplicates identical concurrent GET requests so rapid view switches/mounts never duplicate upstream calls.
const inFlightGets = new Map<string, Promise<unknown>>();

function dedupeInFlightGet<T>(key: string, skipDedupe: boolean, factory: () => Promise<T>): Promise<T> {
  if (skipDedupe) return factory();
  const existing = inFlightGets.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const created = factory().finally(() => {
    inFlightGets.delete(key);
  });
  inFlightGets.set(key, created);
  return created;
}

/**
 * Fetches combined quotes + benchmark indices + lightweight provider/session metadata in 1 request.
 */
export async function fetchMarketSnapshot(
  symbols?: string[],
  options: FetchQuotesOptions = {}
): Promise<MarketSnapshotClient> {
  const params = new URLSearchParams();
  if (symbols && symbols.length > 0) {
    params.set('symbols', symbols.join(','));
  }
  if (options.hydrateCandles) {
    params.set('hydrateCandles', '1');
    if (typeof options.batchOffset === 'number') {
      params.set('batchOffset', String(options.batchOffset));
    }
    if (typeof options.batchLimit === 'number') {
      params.set('batchLimit', String(options.batchLimit));
    }
  }
  if (options.forceRefresh) {
    params.set('refresh', '1');
  }
  const query = params.toString() ? `?${params.toString()}` : '';
  const url = `/api/market/snapshot${query}`;

  return dedupeInFlightGet(url, Boolean(options.forceRefresh || options.signal), async () => {
    const res = await authenticatedFetch(url, { signal: options.signal });
    if (!res.ok) {
      const retrySec = parseRetryAfterSeconds(res.headers.get('Retry-After')) ?? undefined;
      const { message, code } = await parseErrorResponse(res);
      throw new MarketApiError(res.status, message, code, retrySec);
    }
    const json = await res.json() as { data: MarketSnapshotClient };
    return json.data;
  });
}

export async function fetchMarketQuotes(
  symbols?: string[],
  options: FetchQuotesOptions = {}
): Promise<StockQuote[]> {
  const params = new URLSearchParams();
  if (symbols && symbols.length > 0) {
    params.set('symbols', symbols.join(','));
  }
  if (options.hydrateCandles) {
    params.set('hydrateCandles', '1');
    if (typeof options.batchOffset === 'number') {
      params.set('batchOffset', String(options.batchOffset));
    }
    if (typeof options.batchLimit === 'number') {
      params.set('batchLimit', String(options.batchLimit));
    }
  }
  if (options.forceRefresh) {
    params.set('refresh', '1');
  }
  const query = params.toString() ? `?${params.toString()}` : '';
  const res = await authenticatedFetch(`/api/market/quotes${query}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export async function fetchMarketSession(options: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
} = {}): Promise<MarketSessionStatusClient> {
  const query = options.forceRefresh ? '?refresh=1' : '';
  const res = await authenticatedFetch(`/api/market/session${query}`, { signal: options.signal });
  if (!res.ok) throw new MarketApiError(res.status, `HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export async function fetchMarketCandles(
  symbol: string,
  timeframe: TimeFrame = '1D',
  count = 60
): Promise<OHLCVCandle[]> {
  const result = await fetchMarketCandlesWithMeta(symbol, timeframe, count);
  return result.candles;
}

export async function fetchMarketCandlesWithMeta(
  symbol: string,
  timeframe: TimeFrame = '1D',
  count = 60,
  options: {
    forceRefresh?: boolean;
    mode?: 'full' | 'incremental';
    baselineDate?: string;
    signal?: AbortSignal;
  } = {}
): Promise<CandlesWithMetaResult> {
  const params = new URLSearchParams({
    symbol,
    timeframe,
    count: String(count)
  });
  if (options.mode) params.set('mode', options.mode);
  if (options.baselineDate) params.set('baselineDate', options.baselineDate);
  if (options.forceRefresh) params.set('refresh', '1');

  const url = `/api/market/candles?${params.toString()}`;
  return dedupeInFlightGet(url, Boolean(options.forceRefresh || options.signal), async () => {
    const res = await authenticatedFetch(url, {
      signal: options.signal
    });
    if (!res.ok) {
      const retrySec = parseRetryAfterSeconds(res.headers.get('Retry-After')) ?? undefined;
      const { message, code } = await parseErrorResponse(res);
      throw new MarketApiError(res.status, message, code, retrySec);
    }
    const json = await res.json() as { data?: OHLCVCandle[]; meta?: CandleResponseMeta };
    return {
      candles: Array.isArray(json.data) ? json.data : [],
      meta: json.meta || null
    };
  });
}

export async function fetchMarketIndices(options: { signal?: AbortSignal } = {}): Promise<MarketIndexSummary[]> {
  const res = await authenticatedFetch('/api/market/indices', { signal: options.signal });
  if (!res.ok) throw new MarketApiError(res.status, `HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export type FeedDiagnosticClientStatus =
  | 'PASS'
  | 'WARN'
  | 'FAIL'
  | 'FAILED'
  | 'RATE_LIMITED'
  | 'SKIPPED_COOLDOWN'
  | 'AUTH_EXPIRED'
  | 'STALE'
  | 'UNAVAILABLE';

export interface FeedDiagnosticClientCheck {
  id: string;
  label: string;
  status: FeedDiagnosticClientStatus;
  latencyMs: number;
  code?: string;
  detail: string;
  count?: number;
  category?: UpstoxApiCategoryClient;
  httpStatus?: number | null;
  upstreamErrorCode?: string | null;
  rateLimitCause?: RateLimitCauseClient | null;
  originalRetryAfterSeconds?: number | null;
  remainingCooldownSeconds?: number | null;
  nextRetryAtIST?: string | null;
  upstreamRequestSent?: boolean;
  cacheStatus?: 'HIT' | 'MISS' | 'BYPASSED' | 'NOT_APPLICABLE';
  requestsLast1m?: number;
  requestsLast30m?: number;
  responseMetadata?: UpstreamResponseMetadataClient | null;
}

export interface FeedDiagnosticsClientReport {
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
  checks: FeedDiagnosticClientCheck[];
  requestStats?: {
    scope: 'per_isolate';
    note: string;
    categories: Record<UpstoxApiCategoryClient, CategoryRateLimitClientSnapshot>;
  };
}

export async function fetchFeedDiagnostics(): Promise<FeedDiagnosticsClientReport> {
  const res = await authenticatedFetch('/api/market/diagnostics');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export async function runIsolatedDiagnostic(
  target: IsolatedDiagnosticTargetClient
): Promise<IsolatedDiagnosticResultClient> {
  const res = await authenticatedFetch(
    `/api/market/diagnostics/isolated?target=${encodeURIComponent(target)}`
  );
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(json?.error || `HTTP ${res.status}`);
  }
  return json.data;
}

export interface UpstoxClientSessionStatus {
  isConnected: boolean;
  source: 'memory_session' | 'env_variable' | 'none';
  connectedAt: string | null;
  error: string | null;
  verifiedSymbol?: string;
  samplePrice?: number;
}

export async function fetchUpstoxConnectionStatus(): Promise<UpstoxClientSessionStatus> {
  const res = await authenticatedFetch('/api/market/upstox/status');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export async function connectUpstoxAccount(token: string): Promise<{
  success: boolean;
  message: string;
  verifiedSymbol?: string;
  samplePrice?: number;
}> {
  const res = await authenticatedFetch('/api/market/upstox/connect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'MarketPulseApp'
    },
    body: JSON.stringify({ token })
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}: Failed to connect`);
  }

  return json;
}

export async function disconnectUpstoxAccount(): Promise<{
  success: boolean;
  message: string;
}> {
  const res = await authenticatedFetch('/api/market/upstox/disconnect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'MarketPulseApp'
    }
  });

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}: Failed to disconnect`);
  }

  return json;
}
