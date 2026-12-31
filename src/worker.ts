import {
  getMarketDataProvider,
  UpstoxSessionManager,
  verifyUpstoxToken
} from './server/marketDataService.ts';
import {
  verifyFirebaseRequestAuth,
  type VerifyAuthOptions
} from './server/firebaseAuth.ts';
import type { TimeFrame } from './types/market.ts';

export interface Env {
  UPSTOX_ACCESS_TOKEN?: string;
  MARKET_DATA_PROVIDER?: string;
  ALLOWED_ORIGINS?: string;
  ADMIN_API_KEY?: string;
  AUTHORIZED_EMAIL?: string;
  FIREBASE_PROJECT_ID?: string;
  ASSETS?: {
    fetch: (request: Request | string) => Promise<Response>;
  };
}

// In-memory sliding window rate limiter for connect requests (per client IP in worker isolate)
const connectRateLimitMap = new Map<string, number[]>();

function isConnectRateLimited(ip: string): boolean {
  const now = Date.now();
  const windowMs = 60 * 1000; // 60 seconds
  const maxAttempts = 5;
  const history = (connectRateLimitMap.get(ip) || []).filter(t => now - t < windowMs);
  if (history.length >= maxAttempts) {
    return true;
  }
  history.push(now);
  connectRateLimitMap.set(ip, history);
  return false;
}

/**
 * Validates request origin against allowed origins (same-origin, localhost dev, or env.ALLOWED_ORIGINS).
 * Never uses wildcard '*' in production or treats CORS as an authentication substitute.
 */
function isOriginAllowed(origin: string, requestUrl: string, env: Env): boolean {
  try {
    const url = new URL(requestUrl);
    const configuredOrigins = (env.ALLOWED_ORIGINS || '')
      .split(',')
      .map(o => o.trim())
      .filter(Boolean);

    const allowed = new Set([
      url.origin,
      'http://localhost:3000',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:5173',
      ...configuredOrigins
    ]);

    return allowed.has(origin);
  } catch {
    return false;
  }
}

/**
 * Returns restricted CORS headers matching the verified origin.
 */
function getCorsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) {
    return {};
  }

  if (isOriginAllowed(origin, request.url, env)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With, Authorization, x-admin-key',
      'Vary': 'Origin'
    };
  }

  // Cross-origin request not in allowed list
  return {};
}

/**
 * Standard JSON response helper with restricted CORS and security headers.
 */
function jsonResponse(
  request: Request,
  env: Env,
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  const corsHeaders = getCorsHeaders(request, env);
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      ...corsHeaders,
      ...extraHeaders
    }
  });
}

/**
 * Checks whether the request carries administrative authorization to perform dynamic session updates.
 */
function isAuthorizedAdmin(request: Request, env: Env): boolean {
  if (!env.ADMIN_API_KEY) {
    return false;
  }
  const authHeader = request.headers.get('Authorization') || '';
  const adminKeyHeader = request.headers.get('x-admin-key') || '';
  if (authHeader === `Bearer ${env.ADMIN_API_KEY}` || adminKeyHeader === env.ADMIN_API_KEY) {
    return true;
  }
  return false;
}

export function createWorkerHandler(authOptions?: VerifyAuthOptions) {
  return {
    async fetch(request: Request, env: Env, _ctx?: unknown): Promise<Response> {
      const url = new URL(request.url);
      const { pathname, searchParams } = url;
      const origin = request.headers.get('Origin');

      // Handle CORS preflight options request
      if (request.method === 'OPTIONS') {
        if (origin && !isOriginAllowed(origin, request.url, env)) {
          return new Response('Cross-Origin Request Blocked: Origin Not Allowed', { status: 403 });
        }

        const corsHeaders = origin ? getCorsHeaders(request, env) : {
          'Access-Control-Allow-Origin': url.origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With, Authorization, x-admin-key',
          'Vary': 'Origin'
        };

        return new Response(null, {
          status: 204,
          headers: {
            ...corsHeaders,
            'Access-Control-Max-Age': '86400'
          }
        });
      }

      // ==================== PROTECTED MARKET DATA API ROUTES ====================
      if (pathname === '/api/market' || pathname.startsWith('/api/market/')) {
        const authResult = await verifyFirebaseRequestAuth(
          request.headers.get('Authorization'),
          {
            AUTHORIZED_EMAIL: env.AUTHORIZED_EMAIL,
            FIREBASE_PROJECT_ID: env.FIREBASE_PROJECT_ID
          },
          authOptions
        );

        if (!authResult.ok) {
          const extraHeaders: Record<string, string> = {
            'Cache-Control': 'no-store'
          };
          if (authResult.status === 401) {
            extraHeaders['WWW-Authenticate'] = 'Bearer realm="MarketPulse India"';
          }
          return jsonResponse(
            request,
            env,
            {
              success: false,
              code: authResult.code,
              error: authResult.error
            },
            authResult.status,
            extraHeaders
          );
        }

        // GET /api/market/auth/verify - Confirm server-side owner authorization
        if (pathname === '/api/market/auth/verify' && request.method === 'GET') {
          return jsonResponse(request, env, {
            success: true,
            data: {
              authorized: true,
              uid: authResult.user.uid,
              email: authResult.user.email,
              emailVerified: authResult.user.emailVerified,
              provider: authResult.user.provider
            }
          });
        }

        // GET /api/market/status - Current provider status, cache metrics, and feed health
        if (pathname === '/api/market/status' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const status = provider.getStatus();
            const upstoxStatus = UpstoxSessionManager.getStatusInfo(env.UPSTOX_ACCESS_TOKEN);

            return jsonResponse(request, env, {
              success: true,
              data: {
                ...status,
                upstoxConnection: upstoxStatus
              }
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to retrieve provider status';
            return jsonResponse(request, env, { success: false, error: msg }, 500);
          }
        }

        // GET /api/market/session - Official/fallback NSE market session lifecycle status
        if (pathname === '/api/market/session' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const forceRefresh = searchParams.get('refresh') === '1';
            const session = await provider.getMarketSessionStatus({ forceRefresh });
            return jsonResponse(request, env, {
              success: true,
              data: session
            }, 200, { 'Cache-Control': 'no-store' });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to retrieve market session status';
            return jsonResponse(request, env, { success: false, error: msg }, 500, { 'Cache-Control': 'no-store' });
          }
        }

        // GET /api/market/snapshot - Combined low-latency quotes + indices + provider metadata (1 Worker invocation)
        if (pathname === '/api/market/snapshot' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const symbolsParam = searchParams.get('symbols');
            const symbols = symbolsParam
              ? symbolsParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
              : [];

            const hydrateCandles = searchParams.get('hydrateCandles') === '1' || searchParams.get('hydrateCandles') === 'true';
            const batchOffset = parseInt(searchParams.get('batchOffset') || '0', 10);
            const batchLimit = parseInt(searchParams.get('batchLimit') || '8', 10);
            const forceRefresh = searchParams.get('refresh') === '1';

            const snapshot = await provider.getSnapshot(symbols, {
              hydrateCandles,
              batchOffset: Number.isFinite(batchOffset) ? batchOffset : 0,
              batchLimit: Number.isFinite(batchLimit) ? batchLimit : 8,
              forceRefresh
            });

            return jsonResponse(request, env, {
              success: true,
              count: snapshot.quotes.length,
              data: snapshot
            }, 200, { 'Cache-Control': 'no-store' });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to fetch market snapshot';
            return jsonResponse(request, env, { success: false, error: msg }, 500, { 'Cache-Control': 'no-store' });
          }
        }

        // GET /api/market/quotes - Batched quotes with caching and optional bounded candle hydration
        if (pathname === '/api/market/quotes' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const symbolsParam = searchParams.get('symbols');
            const symbols = symbolsParam
              ? symbolsParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
              : [];

            const hydrateCandles = searchParams.get('hydrateCandles') === '1' || searchParams.get('hydrateCandles') === 'true';
            const batchOffset = parseInt(searchParams.get('batchOffset') || '0', 10);
            const batchLimit = parseInt(searchParams.get('batchLimit') || '8', 10);
            const forceRefresh = searchParams.get('refresh') === '1';

            const quotes = await provider.getQuotes(symbols, {
              hydrateCandles,
              batchOffset: Number.isFinite(batchOffset) ? batchOffset : 0,
              batchLimit: Number.isFinite(batchLimit) ? batchLimit : 8,
              forceRefresh
            });
            return jsonResponse(request, env, {
              success: true,
              count: quotes.length,
              data: quotes
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to fetch quotes';
            return jsonResponse(request, env, { success: false, error: msg }, 500);
          }
        }

        // GET /api/market/candles - Time-series OHLCV candles with split-cache metadata
        if (pathname === '/api/market/candles' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const symbol = (searchParams.get('symbol') || 'RELIANCE').toUpperCase();
            const timeframe = (searchParams.get('timeframe') as TimeFrame) || '1D';
            const count = parseInt(searchParams.get('count') || '60', 10);
            const forceRefresh = searchParams.get('refresh') === '1';
            const mode = searchParams.get('mode') === 'incremental' ? 'incremental' : 'full';

            const result = await provider.getCandlesWithMeta(symbol, timeframe, count, {
              forceRefresh,
              baselineDate: searchParams.get("baselineDate") ?? undefined,
              mode
            });
            return jsonResponse(request, env, {
              success: true,
              symbol,
              timeframe,
              count: result.candles.length,
              data: result.candles,
              meta: result.meta
            }, 200, { 'Cache-Control': 'no-store' });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to fetch candles';
            return jsonResponse(request, env, { success: false, error: msg }, 500, { 'Cache-Control': 'no-store' });
          }
        }

        // GET /api/market/indices - Benchmark indices snapshot
        if (pathname === '/api/market/indices' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const indices = await provider.getIndices();
            return jsonResponse(request, env, {
              success: true,
              data: indices
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to fetch indices';
            return jsonResponse(request, env, { success: false, error: msg }, 500);
          }
        }

        // GET /api/market/diagnostics - Protected genuine server-side feed diagnostics (never exposes secrets)
        if (pathname === '/api/market/diagnostics' && request.method === 'GET') {
          try {
            const provider = getMarketDataProvider(env);
            const report = await provider.runDiagnostics();
            return jsonResponse(request, env, {
              success: true,
              data: report
            }, 200, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to run feed diagnostics';
            return jsonResponse(request, env, { success: false, error: msg }, 500, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
          }
        }

        // GET /api/market/diagnostics/isolated - Owner-only single-request probe (strict target allowlist, zero auto-retry)
        if (pathname === '/api/market/diagnostics/isolated' && request.method === 'GET') {
          const allowedTargets = new Set(['reliance_quote', 'reliance_daily', 'reliance_intraday_15m']);
          const rawTarget = (url.searchParams.get('target') || '').trim();
          if (!allowedTargets.has(rawTarget)) {
            return jsonResponse(
              request,
              env,
              {
                success: false,
                error: 'Invalid diagnostic target. Allowed values: reliance_quote, reliance_daily, reliance_intraday_15m.'
              },
              400,
              { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
            );
          }
          try {
            const provider = getMarketDataProvider(env);
            const result = await provider.runIsolatedDiagnostic(
              rawTarget as 'reliance_quote' | 'reliance_daily' | 'reliance_intraday_15m'
            );
            return jsonResponse(
              request,
              env,
              { success: true, data: result },
              200,
              { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to run isolated diagnostic';
            return jsonResponse(
              request,
              env,
              { success: false, error: msg },
              500,
              { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
            );
          }
        }

        // GET /api/market/upstox/status - Get current Upstox session status (Never returns token)
        if (pathname === '/api/market/upstox/status' && request.method === 'GET') {
          try {
            const info = UpstoxSessionManager.getStatusInfo(env.UPSTOX_ACCESS_TOKEN);
            return jsonResponse(request, env, {
              success: true,
              data: info
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to retrieve connection status';
            return jsonResponse(request, env, { success: false, error: msg }, 500);
          }
        }

        // POST /api/market/upstox/connect - Connect & verify Upstox Analytics Token
        if (pathname === '/api/market/upstox/connect' && request.method === 'POST') {
          try {
            // Security Rule 1: If UPSTOX_ACCESS_TOKEN is provisioned as an encrypted secret,
            // dynamic modification is completely disabled to protect the shared session.
            if (env.UPSTOX_ACCESS_TOKEN) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Dynamic session configuration is disabled in production. Upstox credentials are configured via Cloudflare encrypted secrets (UPSTOX_ACCESS_TOKEN).'
              }, 403);
            }

            // Security Rule 2: Dynamic token injection requires administrative key in addition to owner auth.
            if (!isAuthorizedAdmin(request, env)) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Forbidden: Unauthenticated session modification is disabled on Cloudflare Workers. Upstox credentials must be configured via Cloudflare encrypted secrets (UPSTOX_ACCESS_TOKEN) or authorized via admin credentials.'
              }, 403);
            }

            // 1. Abuse / brute-force protection
            const clientIp = request.headers.get('cf-connecting-ip')
              || request.headers.get('x-forwarded-for')
              || 'unknown';

            if (isConnectRateLimited(clientIp)) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Too many connection attempts. Please wait 1 minute before trying again.'
              }, 429);
            }

            // 2. Content-Type validation
            const contentType = request.headers.get('content-type') || '';
            if (!contentType.toLowerCase().includes('application/json')) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Unsupported Media Type: Request must be application/json.'
              }, 415);
            }

            let body: { token?: string } = {};
            try {
              body = await request.json() as { token?: string };
            } catch {
              return jsonResponse(request, env, {
                success: false,
                error: 'Invalid JSON payload received.'
              }, 400);
            }

            const { token } = body;
            if (!token || typeof token !== 'string' || token.trim().length < 10) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Invalid token: Upstox access token must be a non-empty string of at least 10 characters.'
              }, 400);
            }

            const cleanToken = token.trim();

            // 3. Structure & character validation
            const TOKEN_FORMAT = /^[A-Za-z0-9_\-+=./]{10,2048}$/;
            if (!TOKEN_FORMAT.test(cleanToken)) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Invalid token format: Token contains unsupported characters or exceeds safe length.'
              }, 400);
            }

            // 4. Verify token against live Upstox API
            const verification = await verifyUpstoxToken(cleanToken);
            if (!verification.success) {
              UpstoxSessionManager.setVerificationError(verification.message);
              return jsonResponse(request, env, {
                success: false,
                error: verification.message
              }, 400);
            }

            // 5. Save in server-side memory session (NEVER written to disk, database, or client storage)
            const samplePrice = verification.sampleData?.lastPrice;
            UpstoxSessionManager.setToken(cleanToken, 'RELIANCE', samplePrice);

            // 6. Return sanitized confirmation without exposing token
            return jsonResponse(request, env, {
              success: true,
              message: verification.message,
              verifiedSymbol: 'RELIANCE',
              samplePrice,
              connectedAt: new Date().toISOString()
            });
          } catch (error) {
            const rawError = error instanceof Error ? error.message : 'Failed to connect Upstox account';
            return jsonResponse(request, env, { success: false, error: rawError }, 500);
          }
        }

        // POST /api/market/upstox/disconnect - Discard in-memory token and return to Demonstration Mode
        if (pathname === '/api/market/upstox/disconnect' && request.method === 'POST') {
          try {
            if (env.UPSTOX_ACCESS_TOKEN) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Dynamic session disconnection is disabled. Server is configured with a persistent Cloudflare encrypted secret.'
              }, 403);
            }

            if (!isAuthorizedAdmin(request, env)) {
              return jsonResponse(request, env, {
                success: false,
                error: 'Forbidden: Unauthenticated session modification is disabled on Cloudflare Workers.'
              }, 403);
            }

            UpstoxSessionManager.clearToken();
            return jsonResponse(request, env, {
              success: true,
              message: 'Upstox session disconnected successfully. Reverted to Demonstration Mode.'
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to disconnect Upstox account';
            return jsonResponse(request, env, { success: false, error: msg }, 500);
          }
        }

        return jsonResponse(request, env, { success: false, error: 'Market API endpoint not found.' }, 404);
      }

      // ==================== STATIC ASSETS / SPA FALLBACK ====================
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    }
  };
}

export default createWorkerHandler();
