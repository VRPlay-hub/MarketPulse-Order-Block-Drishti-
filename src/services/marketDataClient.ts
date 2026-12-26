import type {
  StockQuote,
  MarketIndexSummary,
  OHLCVCandle,
  TimeFrame
} from '../types/market.ts';
import { getFirebaseIdToken } from './authService.ts';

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

export interface ProviderClientStatus {
  providerId: string;
  providerName: string;
  isConfigured: boolean;
  isRealTime: boolean;
  rateLimitRemaining: number;
  cacheHitRatePercent: number;
  feedHealth: 'HEALTHY' | 'STALE' | 'OFFLINE' | 'SYNTHETIC_SIMULATION' | 'MARKET_CLOSED';
  feedState?:
    | 'CONNECTED_UPSTOX'
    | 'LIVE_QUOTES'
    | 'PERIODICALLY_REFRESHED'
    | 'MARKET_CLOSED'
    | 'LAST_CLOSE'
    | 'STALE_DATA'
    | 'DATA_UNAVAILABLE'
    | 'DEMO_MODE'
    | 'CSV_DATASET';
  marketSessionState?: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND';
  demoNotice?: string;
  lastTickTime: string;
  lastMarketTimestamp?: string | null;
  serverCheckedAt?: string;
  lastError?: string | null;
  latencyMs: number;
  candlesCachedCount?: number;
  trackedUniverseCount?: number;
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

export async function fetchMarketCandles(
  symbol: string,
  timeframe: TimeFrame = '1D',
  count = 60
): Promise<OHLCVCandle[]> {
  const res = await authenticatedFetch(
    `/api/market/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&count=${count}`
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export async function fetchMarketIndices(): Promise<MarketIndexSummary[]> {
  const res = await authenticatedFetch('/api/market/indices');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

export interface FeedDiagnosticClientCheck {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  latencyMs: number;
  code?: string;
  detail: string;
  count?: number;
}

export interface FeedDiagnosticsClientReport {
  overallStatus: 'HEALTHY' | 'DEGRADED' | 'FAILED' | 'DEMO_MODE';
  providerId: string;
  providerName: string;
  marketSessionState: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'WEEKEND';
  checkedAtIST: string;
  totalLatencyMs: number;
  lastMarketTimestampIST: string | null;
  lastMarketTimestampISO: string | null;
  candlesCachedCount: number;
  trackedUniverseCount: number;
  availableInstruments: string[];
  unavailableInstruments: Array<{ symbol: string; instrumentKey: string; reason: string }>;
  checks: FeedDiagnosticClientCheck[];
}

export async function fetchFeedDiagnostics(): Promise<FeedDiagnosticsClientReport> {
  const res = await authenticatedFetch('/api/market/diagnostics');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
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
