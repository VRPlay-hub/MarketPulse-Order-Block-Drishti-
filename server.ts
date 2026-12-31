import express, { type Request, type Response, type NextFunction } from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  getMarketDataProvider,
  UpstoxSessionManager,
  verifyUpstoxToken
} from './src/server/marketDataService.ts';
import {
  verifyFirebaseRequestAuth,
  type AuthenticatedOwner
} from './src/server/firebaseAuth.ts';
import type { TimeFrame } from './src/types/market.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface AuthenticatedRequest extends Request {
  authenticatedOwner?: AuthenticatedOwner;
}

function getPort(): number {
  const portArgIdx = process.argv.indexOf('--port');
  if (portArgIdx !== -1 && process.argv[portArgIdx + 1]) {
    return parseInt(process.argv[portArgIdx + 1], 10);
  }
  if (process.env.APP_PORT) {
    return parseInt(process.env.APP_PORT, 10);
  }
  // Port 8080 is reserved by nginx in Cloud Run environment; app must listen on 3000
  if (process.env.PORT && process.env.PORT !== '8080') {
    return parseInt(process.env.PORT, 10);
  }
  return 3000;
}

const app = express();
const port = getPort();
const isProduction = process.env.NODE_ENV === 'production';

app.use(express.json());

// ==================== AUTH MIDDLEWARE FOR /api/market/* ====================

async function requireOwnerAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');

  const authResult = await verifyFirebaseRequestAuth(req.headers.authorization, {
    AUTHORIZED_EMAIL: process.env.AUTHORIZED_EMAIL,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID
  });

  if (!authResult.ok) {
    res.setHeader('Cache-Control', 'no-store');
    if (authResult.status === 401) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="MarketPulse India"');
    }
    return res.status(authResult.status).json({
      success: false,
      code: authResult.code,
      error: authResult.error
    });
  }

  req.authenticatedOwner = authResult.user;
  next();
}

app.use('/api/market', requireOwnerAuth);

// ==================== API ROUTES ====================

// GET /api/market/auth/verify - Confirm server-side owner authorization
app.get('/api/market/auth/verify', (req: AuthenticatedRequest, res: Response) => {
  const owner = req.authenticatedOwner;
  if (!owner) {
    return res.status(401).json({
      success: false,
      code: 'MISSING_AUTH_TOKEN',
      error: 'Authentication required.'
    });
  }
  res.json({
    success: true,
    data: {
      authorized: true,
      uid: owner.uid,
      email: owner.email,
      emailVerified: owner.emailVerified,
      provider: owner.provider
    }
  });
});

// GET /api/market/status - Current provider status, cache metrics, and feed health
app.get('/api/market/status', (_req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const status = provider.getStatus();
    const upstoxStatus = UpstoxSessionManager.getStatusInfo();

    res.json({
      success: true,
      data: {
        ...status,
        upstoxConnection: upstoxStatus
      }
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to retrieve provider status';
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/session - Official/fallback NSE market session lifecycle status
app.get('/api/market/session', async (req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const forceRefresh = req.query.refresh === '1';
    const session = await provider.getMarketSessionStatus({ forceRefresh });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: session
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to retrieve market session status';
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/snapshot - Combined low-latency quotes + indices + provider metadata (1 request)
app.get('/api/market/snapshot', async (req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const symbolsParam = req.query.symbols as string;
    const symbols = symbolsParam
      ? symbolsParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
      : [];

    const hydrateCandles = req.query.hydrateCandles === '1' || req.query.hydrateCandles === 'true';
    const batchOffset = parseInt((req.query.batchOffset as string) || '0', 10);
    const batchLimit = parseInt((req.query.batchLimit as string) || '8', 10);
    const forceRefresh = req.query.refresh === '1';

    const snapshot = await provider.getSnapshot(symbols, {
      hydrateCandles,
      batchOffset: Number.isFinite(batchOffset) ? batchOffset : 0,
      batchLimit: Number.isFinite(batchLimit) ? batchLimit : 8,
      forceRefresh
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      count: snapshot.quotes.length,
      data: snapshot
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to fetch market snapshot';
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/quotes - Batched quotes with caching and optional bounded candle hydration
app.get('/api/market/quotes', async (req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const symbolsParam = req.query.symbols as string;
    const symbols = symbolsParam
      ? symbolsParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
      : [];

    const hydrateCandles = req.query.hydrateCandles === '1' || req.query.hydrateCandles === 'true';
    const batchOffset = parseInt((req.query.batchOffset as string) || '0', 10);
    const batchLimit = parseInt((req.query.batchLimit as string) || '8', 10);
    const forceRefresh = req.query.refresh === '1';

    const quotes = await provider.getQuotes(symbols, {
      hydrateCandles,
      batchOffset: Number.isFinite(batchOffset) ? batchOffset : 0,
      batchLimit: Number.isFinite(batchLimit) ? batchLimit : 8,
      forceRefresh
    });
    res.json({
      success: true,
      count: quotes.length,
      data: quotes
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to fetch quotes';
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/candles - Time-series OHLCV candles with split-cache metadata
app.get('/api/market/candles', async (req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const symbol = (req.query.symbol as string || 'RELIANCE').toUpperCase();
    const timeframe = (req.query.timeframe as TimeFrame) || '1D';
    const count = parseInt(req.query.count as string || '60', 10);
    const forceRefresh = req.query.refresh === '1';
    const mode = req.query.mode === 'incremental' ? 'incremental' : 'full';

    const result = await provider.getCandlesWithMeta(symbol, timeframe, count, {
      forceRefresh,
      baselineDate: typeof req.query.baselineDate === 'string' ? req.query.baselineDate : undefined,
      mode
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      symbol,
      timeframe,
      count: result.candles.length,
      data: result.candles,
      meta: result.meta
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to fetch candles';
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/indices - Benchmark indices snapshot
app.get('/api/market/indices', async (_req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const indices = await provider.getIndices();
    res.json({
      success: true,
      data: indices
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to fetch indices';
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/diagnostics - Protected genuine server-side feed diagnostics (never exposes secrets)
app.get('/api/market/diagnostics', async (_req: Request, res: Response) => {
  try {
    const provider = getMarketDataProvider();
    const report = await provider.runDiagnostics();
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to run feed diagnostics';
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/diagnostics/isolated - Owner-only single-request probe (strict target allowlist, zero auto-retry)
app.get('/api/market/diagnostics/isolated', async (req: Request, res: Response) => {
  const allowedTargets = new Set(['reliance_quote', 'reliance_daily', 'reliance_intraday_15m']);
  const rawTarget = typeof req.query.target === 'string' ? req.query.target.trim() : '';
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!allowedTargets.has(rawTarget)) {
    res.status(400).json({
      success: false,
      error: 'Invalid diagnostic target. Allowed values: reliance_quote, reliance_daily, reliance_intraday_15m.'
    });
    return;
  }
  try {
    const provider = getMarketDataProvider();
    const result = await provider.runIsolatedDiagnostic(
      rawTarget as 'reliance_quote' | 'reliance_daily' | 'reliance_intraday_15m'
    );
    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to run isolated diagnostic';
    res.status(500).json({ success: false, error: msg });
  }
});

// Simple in-memory sliding window rate limiter for connect requests (per client IP)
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

// POST /api/market/upstox/connect - Connect & verify Upstox Analytics Token in server memory
app.post('/api/market/upstox/connect', async (req: Request, res: Response) => {
  try {
    if (isProduction && process.env.UPSTOX_ACCESS_TOKEN) {
      return res.status(403).json({
        success: false,
        error: 'Dynamic session configuration is disabled in production. Upstox credentials are configured via server environment secrets (UPSTOX_ACCESS_TOKEN).'
      });
    }

    // 1. Abuse / brute-force protection
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isConnectRateLimited(clientIp)) {
      return res.status(429).json({
        success: false,
        error: 'Too many connection attempts. Please wait 1 minute before trying again.'
      });
    }

    // 2. CSRF & Content-Type validation
    const contentType = req.headers['content-type'];
    if (!contentType || !contentType.toLowerCase().includes('application/json')) {
      return res.status(415).json({
        success: false,
        error: 'Unsupported Media Type: Request must be application/json.'
      });
    }

    const { token } = req.body;
    if (!token || typeof token !== 'string' || token.trim().length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token: Upstox access token must be a non-empty string of at least 10 characters.'
      });
    }

    const cleanToken = token.trim();

    // 3. Structure & character validation (standard JWT/OAuth alphanumeric + safe characters)
    const TOKEN_FORMAT = /^[A-Za-z0-9_\-+=./]{10,2048}$/;
    if (!TOKEN_FORMAT.test(cleanToken)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token format: Token contains unsupported characters or exceeds safe length.'
      });
    }

    // 4. Verify token against live Upstox API
    const verification = await verifyUpstoxToken(cleanToken);
    if (!verification.success) {
      UpstoxSessionManager.setVerificationError(verification.message);
      return res.status(400).json({
        success: false,
        error: verification.message
      });
    }

    // 5. Save in server-side memory session (NEVER written to disk, database, or client storage)
    const samplePrice = verification.sampleData?.lastPrice;
    UpstoxSessionManager.setToken(cleanToken, 'RELIANCE', samplePrice);

    // 6. Return sanitized confirmation without exposing token
    res.json({
      success: true,
      message: verification.message,
      verifiedSymbol: 'RELIANCE',
      samplePrice,
      connectedAt: new Date().toISOString()
    });
  } catch (error) {
    const rawError = error instanceof Error ? error.message : 'Failed to connect Upstox account';
    // Ensure token is never included in error responses
    const sanitized = req.body?.token ? rawError.split(String(req.body.token)).join('[REDACTED]') : rawError;
    res.status(500).json({ success: false, error: sanitized });
  }
});

// POST /api/market/upstox/disconnect - Discard in-memory token and return to Demonstration Mode
app.post('/api/market/upstox/disconnect', (_req: Request, res: Response) => {
  try {
    if (isProduction && process.env.UPSTOX_ACCESS_TOKEN) {
      return res.status(403).json({
        success: false,
        error: 'Dynamic session disconnection is disabled. Server is configured with a persistent environment secret.'
      });
    }
    UpstoxSessionManager.clearToken();
    res.json({
      success: true,
      message: 'Upstox session disconnected successfully. Reverted to Demonstration Mode.'
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to disconnect Upstox account';
    res.status(500).json({ success: false, error: msg });
  }
});

// GET /api/market/upstox/status - Get current Upstox session status (Never returns token)
app.get('/api/market/upstox/status', (_req: Request, res: Response) => {
  try {
    const info = UpstoxSessionManager.getStatusInfo();
    res.json({
      success: true,
      data: info
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to retrieve connection status';
    res.status(500).json({ success: false, error: msg });
  }
});

// ==================== FRONTEND SERVER MOUNT ====================

async function startServer() {
  if (!isProduction) {
    // Development: mount Vite middlewares
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    // Production: serve built static assets from dist
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`[MarketPulse Server] Running on http://0.0.0.0:${port} (${isProduction ? 'production' : 'development'})`);
  });
}

startServer().catch(err => {
  console.error('Failed to start MarketPulse Server:', err);
  process.exit(1);
});
