import { useState, useEffect } from 'react';
import {
  Database,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Upload,
  Activity,
  Server,
  Zap,
  Key,
  Lock,
  Eye,
  EyeOff,
  LogOut,
  ShieldCheck,
  AlertCircle
} from 'lucide-react';
import type { DataSourceType } from '../../types/market.ts';
import {
  fetchProviderStatus,
  fetchUpstoxConnectionStatus,
  fetchFeedDiagnostics,
  runIsolatedDiagnostic,
  connectUpstoxAccount,
  disconnectUpstoxAccount,
  type ProviderClientStatus,
  type UpstoxClientSessionStatus,
  type FeedDiagnosticsClientReport,
  type IsolatedDiagnosticTargetClient,
  type IsolatedDiagnosticResultClient
} from '../../services/marketDataClient.ts';
import {
  REFRESH_INTERVAL_OPTIONS,
  resolveRefreshSchedule,
  formatCooldownDuration
} from '../../utils/marketSync.ts';
import { formatISTTimestamp, getFeedStateDisplay } from '../../utils/marketFormat.ts';

// Tab-scoped deadlines survive a reload even when a different Worker handles the next call.
// Store only the two numeric deadlines, never the probe payload or user information.
type ProbeGroup = 'quotes' | 'candles';
const probeKey = (group: ProbeGroup) => 'drishti_probe_until_' + group;
function readDeadline(group: ProbeGroup): number {
  try {
    const until = Number(sessionStorage.getItem(probeKey(group)));
    return Number.isSafeInteger(until) && until > Date.now() ? until : 0;
  } catch { return 0; }
}

interface SettingsDataSourcesProps {
  dataSource: DataSourceType;
  onOpenImporter: () => void;
  onResetData: () => void;
  refreshIntervalSec?: number;
  onChangeRefreshInterval?: (sec: number) => void;
  isPollingActive?: boolean;
  lastMarketTimestamp?: string;
  rateLimitUntilMs?: number | null;
  candleRateLimitUntilMs?: number | null;
  candleLoadState?: {
    isHydrating: boolean;
    total: number;
    loaded: number;
    failed: number;
    failedSymbols: string[];
  };
  isDiagnosticMode?: boolean;
  onToggleDiagnosticMode?: (enabled: boolean) => void;
  onRetryCandles?: () => void;
}

export function SettingsDataSources({
  dataSource,
  onOpenImporter,
  onResetData,
  refreshIntervalSec = 5,
  onChangeRefreshInterval,
  isPollingActive = false,
  lastMarketTimestamp,
  rateLimitUntilMs = null,
  candleRateLimitUntilMs = null,
  candleLoadState,
  isDiagnosticMode = false,
  onToggleDiagnosticMode,
  onRetryCandles
}: SettingsDataSourcesProps) {
  const [providerStatus, setProviderStatus] = useState<ProviderClientStatus | null>(null);
  const [isPinging, setIsPinging] = useState(false);
  const [diagnosticsLog, setDiagnosticsLog] = useState<string | null>(null);
  const [diagnosticsReport, setDiagnosticsReport] = useState<FeedDiagnosticsClientReport | null>(null);
  const [isolatedRunningTarget, setIsolatedRunningTarget] = useState<IsolatedDiagnosticTargetClient | null>(null);
  const [isolatedResults, setIsolatedResults] = useState<
    Partial<Record<IsolatedDiagnosticTargetClient, IsolatedDiagnosticResultClient>>
  >({});
  const [copyStatus, setCopyStatus] = useState('');
  const [isolatedError, setIsolatedError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Upstox Session Connection State
  const [upstoxStatus, setUpstoxStatus] = useState<UpstoxClientSessionStatus | null>(null);
  const [tokenInput, setTokenInput] = useState<string>('');
  const [showToken, setShowToken] = useState<boolean>(false);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [isDisconnecting, setIsDisconnecting] = useState<boolean>(false);
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const loadStatus = async () => {
    try {
      const [status, session] = await Promise.all([
        fetchProviderStatus(),
        fetchUpstoxConnectionStatus()
      ]);
      setProviderStatus(status);
      setUpstoxStatus(session);
    } catch (e) {
      console.warn('Could not load status:', e);
    }
  };

  // Status endpoints (/api/market/status and /api/market/upstox/status) are local-only memory/cache reads (0 upstream Upstox calls).
  // Pause the 30s local poll completely while Isolated Diagnostic Mode is active.
  useEffect(() => {
    if (isDiagnosticMode) return;
    loadStatus();
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      loadStatus();
    }, 30000);
    return () => clearInterval(interval);
  }, [isDiagnosticMode]);

  const [deadlines, setDeadlines] = useState(() => ({
    quotes: readDeadline('quotes'), candles: readDeadline('candles')
  }));
  const effectiveQuoteCooldownUntil = Math.max(
    deadlines.quotes,
    rateLimitUntilMs ?? 0,
    providerStatus?.rateLimitUntilMs ?? 0
  );
  const effectiveCandleCooldownUntil = Math.max(
    deadlines.candles,
    candleRateLimitUntilMs ?? 0,
    providerStatus?.candleRateLimitUntilMs ?? 0,
    providerStatus?.intradayRateLimitUntilMs ?? 0
  );
  const deadlineFor = (target: IsolatedDiagnosticTargetClient) =>
    target === 'reliance_quote' ? effectiveQuoteCooldownUntil : effectiveCandleCooldownUntil;
  const maxActiveCooldownUntil = Math.max(effectiveQuoteCooldownUntil, effectiveCandleCooldownUntil);

  useEffect(() => {
    if (maxActiveCooldownUntil <= Date.now()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= maxActiveCooldownUntil) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [maxActiveCooldownUntil]);

  const handleConnectUpstox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;

    setIsConnecting(true);
    setActionFeedback(null);

    try {
      const result = await connectUpstoxAccount(tokenInput.trim());
      // Promptly clear the token input to prevent retaining it in component memory
      setTokenInput('');
      setShowToken(false);
      setActionFeedback({
        type: 'success',
        message: result.message || 'Connected successfully to Upstox Developer API v2!'
      });
      await loadStatus();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to connect Upstox account'
      });
      await loadStatus();
    } finally {
      setIsConnecting(false);
    }
  };

  const handleDisconnectUpstox = async () => {
    setIsDisconnecting(true);
    setActionFeedback(null);
    try {
      const result = await disconnectUpstoxAccount();
      setActionFeedback({
        type: 'info',
        message: result.message || 'Disconnected from Upstox. Reverted to Demonstration Mode.'
      });
      await loadStatus();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to disconnect Upstox account'
      });
    } finally {
      setIsDisconnecting(false);
    }
  };

  const handleRunDiagnostics = async () => {
    if (isDiagnosticMode || isPinging || isolatedRunningTarget || maxActiveCooldownUntil > Date.now()) return;
    setIsPinging(true);
    setDiagnosticsLog('Running protected server-side Upstox diagnostics (auth, RELIANCE quote, indices, 1D/15M v3 candles, 24-equity mappings)...');
    setDiagnosticsReport(null);
    try {
      const [status, report] = await Promise.all([
        fetchProviderStatus(),
        fetchFeedDiagnostics()
      ]);
      setProviderStatus(status);
      setDiagnosticsReport(report);
      const passedCount = report.checks.filter(c => c.status === 'PASS').length;
      const rateLimitedCount = report.checks.filter(c => c.status === 'RATE_LIMITED' || c.status === 'SKIPPED_COOLDOWN').length;
      const suffix = rateLimitedCount > 0 ? ` • ${rateLimitedCount} rate-limited/cooldown` : '';
      setDiagnosticsLog(
        `DIAGNOSTICS ${report.overallStatus}: ${passedCount}/${report.checks.length} checks passed in ${report.totalLatencyMs}ms${suffix} • Provider: ${report.providerName} • Session: ${report.marketSessionState}`
      );
    } catch (err) {
      setDiagnosticsLog(`ERROR: Diagnostics failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsPinging(false);
    }
  };

  const handleRunIsolatedProbe = async (target: IsolatedDiagnosticTargetClient) => {
    if (!isDiagnosticMode || isPinging || isolatedRunningTarget || deadlineFor(target) > Date.now()) return;
    setCopyStatus('');
    setIsolatedRunningTarget(target);
    setIsolatedError(null);
    try {
      const result = await runIsolatedDiagnostic(target);
      if (result.status === 'RATE_LIMITED' || result.status === 'SKIPPED_COOLDOWN') {
        const group = target === 'reliance_quote' ? 'quotes' : 'candles';
        const seconds = result.cooldownRemainingSeconds ?? result.responseMetadata.retryAfterSeconds ?? 30;
        const until = Math.max(deadlineFor(target), Date.now() + Math.max(1, seconds) * 1000);
        try { sessionStorage.setItem(probeKey(group), String(until)); } catch { /* In-memory protection still applies. */ }
        setDeadlines(prev => ({ ...prev, [group]: Math.max(prev[group], until) }));
      }
      setIsolatedResults(prev => ({ ...prev, [target]: result }));
      // Keep the per-probe result authoritative even when local status comes from another Worker.
    } catch (err) {
      setIsolatedError(err instanceof Error ? err.message : 'Isolated diagnostic request failed.');
    } finally {
      setIsolatedRunningTarget(null);
    }
  };

  // Export an explicit subset only. Never copy free-form summaries, headers or account data.
  const copyReport = async () => {
    const rows = Object.values(isolatedResults).map(result => {
      const meta = result.responseMetadata;
      return {
        target: result.target, checkedAtIST: result.checkedAtIST, status: result.status,
        sent: result.upstreamRequestSent, http: meta.httpStatus, latencyMs: result.latencyMs,
        edge1015: meta.errorReason === 'Edge rate limit (1015)' && meta.serverHeader === 'cloudflare',
        format: meta.responseFormat, cfRayPresent: meta.cfRayPresent,
        code: /^UDAPI[0-9]+$/.test(meta.upstreamErrorCode ?? '') ? meta.upstreamErrorCode : null,
        cause: result.cause, confidence: meta.classificationConfidence,
        retryAfterSeconds: meta.retryAfterSeconds, candleCount: result.candleCount,
        requestsThisIsolate30m: result.requestCounts.requestsLast30m
      };
    });
    try {
      await navigator.clipboard.writeText(JSON.stringify(rows));
      setCopyStatus('Report copied');
    } catch {
      setCopyStatus('Copy unavailable. Allow clipboard access or use the results below.');
    }
  };

  const isUpstoxMode = Boolean(upstoxStatus?.isConnected || (providerStatus?.providerId === 'upstox' && providerStatus?.isConfigured));
  const displayedLastTick =
    (diagnosticsReport?.lastMarketTimestampIST) ||
    (providerStatus?.lastTickTime && providerStatus.lastTickTime !== 'Awaiting first quote' && providerStatus.lastTickTime !== 'Unavailable'
      ? providerStatus.lastTickTime
      : null) ||
    (lastMarketTimestamp && lastMarketTimestamp !== 'Awaiting first quote' && lastMarketTimestamp !== 'Unavailable'
      ? lastMarketTimestamp
      : null) ||
    (isUpstoxMode ? 'Unavailable' : 'Simulated Session');

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Header */}
      <div className="pb-4 border-b border-slate-800">
        <h1 className="text-xl font-bold tracking-tight text-white">Settings & Market Data Architecture</h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Provider abstraction, compliance safeguards, caching metrics & rule-based engine parameters
        </p>
      </div>

      {/* Accurate Feed Status Callout */}
      {isDiagnosticMode ? (
        <p className="text-xs font-medium text-amber-900 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-600/40 rounded px-3 py-2">
          Isolated mode is active. Select a single test below. Automatic requests are paused.
        </p>
      ) : upstoxStatus?.isConnected ? (() => {
        const isCandleCooling = effectiveCandleCooldownUntil > nowMs;
        const isQuoteCooling = effectiveQuoteCooldownUntil > nowMs;
        const candleRemSec = isCandleCooling ? Math.max(1, Math.ceil((effectiveCandleCooldownUntil - nowMs) / 1000)) : 0;
        const quoteRemSec = isQuoteCooling ? Math.max(1, Math.ceil((effectiveQuoteCooldownUntil - nowMs) / 1000)) : 0;

        const effectiveBannerState =
          providerStatus?.authExpired || providerStatus?.feedState === 'AUTH_EXPIRED'
            ? 'AUTH_EXPIRED'
            : providerStatus?.feedState === 'DATA_UNAVAILABLE'
            ? 'DATA_UNAVAILABLE'
            : isCandleCooling && !isQuoteCooling
            ? 'LIVE_QUOTES_CANDLES_RATE_LIMITED'
            : providerStatus?.feedState === 'LIVE_QUOTES_CANDLES_RATE_LIMITED'
            ? 'LIVE_QUOTES_CANDLES_RATE_LIMITED'
            : providerStatus?.feedState === 'PARTIAL_DATA'
            ? 'PARTIAL_DATA'
            : providerStatus?.feedState === 'STALE_DATA' || isQuoteCooling
            ? 'STALE_DATA'
            : providerStatus?.feedState === 'MARKET_CLOSED' || providerStatus?.feedState === 'LAST_CLOSE'
            ? 'MARKET_CLOSED'
            : refreshIntervalSec === 0
            ? 'CACHED_MANUAL_MODE'
            : providerStatus?.feedState || 'CONNECTED_UPSTOX';

        const bannerDisplay = getFeedStateDisplay(effectiveBannerState);
        const containerTone =
          bannerDisplay.tone === 'rose'
            ? 'bg-rose-950/40 border border-rose-600/40 text-rose-200'
            : bannerDisplay.tone === 'amber'
            ? 'bg-amber-950/40 border border-amber-600/40 text-amber-200'
            : bannerDisplay.tone === 'sky'
            ? 'bg-sky-950/40 border border-sky-600/40 text-sky-200'
            : 'bg-emerald-950/40 border border-emerald-600/40 text-emerald-200';
        const pillTone =
          bannerDisplay.tone === 'rose'
            ? 'bg-rose-500 text-white'
            : bannerDisplay.tone === 'amber'
            ? 'bg-amber-500 text-slate-950'
            : bannerDisplay.tone === 'sky'
            ? 'bg-sky-500 text-slate-950'
            : 'bg-emerald-500 text-slate-950';
        const rightTone =
          bannerDisplay.tone === 'rose'
            ? 'text-rose-400'
            : bannerDisplay.tone === 'amber'
            ? 'text-amber-400'
            : bannerDisplay.tone === 'sky'
            ? 'text-sky-400'
            : 'text-emerald-400';

        return (
          <div className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded text-xs ${containerTone}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${pillTone}`}>
                {bannerDisplay.badge}
              </span>
              <span className="text-slate-300">{bannerDisplay.description}</span>
            </div>
            <span className={`font-mono text-[10px] ${rightTone}`}>
              {quoteRemSec > 0
                ? `QUOTES COOLDOWN: ${formatCooldownDuration(quoteRemSec)}`
                : candleRemSec > 0
                ? `CANDLES COOLDOWN: ${formatCooldownDuration(candleRemSec)}`
                : refreshIntervalSec === 0
                ? 'MANUAL MODE'
                : isPollingActive
                ? 'POLLING ACTIVE'
                : 'CACHED PROXY'}
            </span>
          </div>
        );
      })() : (
        <div className="flex items-center justify-between px-3.5 py-2 rounded bg-amber-950/40 border border-amber-600/40 text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500 text-slate-950 uppercase shrink-0">
              DEMO DATA — NOT LIVE MARKET DATA
            </span>
            <span className="text-slate-300">
              Operating in zero-configuration Demonstration Mode. Broker credentials (Upstox) are optional adapters and not required.
            </span>
          </div>
          <span className="font-mono text-amber-400 text-[10px] hidden sm:inline">ZERO SECRETS REQUIRED</span>
        </div>
      )}

      {/* Real-time Server Proxy & Caching Diagnostics Card */}
      <div className="bg-white dark:bg-slate-900/60 border border-slate-300 dark:border-slate-800 rounded p-5 space-y-4 text-slate-900 dark:text-slate-100">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-sky-700 dark:text-sky-400" />
            <h2 className="text-xs font-semibold text-slate-800 dark:text-slate-200 uppercase tracking-wide">
              Server-Side Market Data Proxy & Cache Monitor
            </h2>
          </div>
          <button
            onClick={handleRunDiagnostics}
            disabled={isPinging || isDiagnosticMode || isolatedRunningTarget !== null || maxActiveCooldownUntil > nowMs}
            title={isDiagnosticMode ? 'Exit diagnostic mode to run the full feed checks' : undefined}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-sky-900 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-900/60 border border-sky-300 dark:border-sky-800/80 rounded transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <Activity className={`w-3.5 h-3.5 ${isPinging ? 'animate-spin' : ''}`} />
            <span>{isPinging ? 'Pinging Proxy...' : 'Run Feed Diagnostics'}</span>
          </button>
        </div>

        {/* Separated Health Breakdown (never conflates quote health with candle or analytics availability) */}
        {isDiagnosticMode && (
          <div className="grid gap-2 sm:grid-cols-3">
            {([
              ['reliance_quote', 'Quote'],
              ['reliance_daily', 'Daily candles'],
              ['reliance_intraday_15m', '15-minute candles']
            ] as const).map(([key, label]) => {
              const last = isolatedResults[key];
              return (
                <div key={key} className="rounded border border-slate-300 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 text-xs">
                  <div className="text-slate-600 dark:text-slate-400">{label} · Last test</div>
                  <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {isolatedRunningTarget === key ? 'Checking…' : last?.status ?? 'Not tested'}
                  </div>
                  {last && <div className="mt-1 text-slate-600 dark:text-slate-400">{last.checkedAtIST}</div>}
                </div>
              );
            })}
          </div>
        )}
        {!isDiagnosticMode && (() => {
          const badgeClass = (value: string | undefined) => {
            switch (value) {
              case 'AUTHENTICATED':
              case 'HEALTHY':
              case 'AVAILABLE':
                return 'text-emerald-400';
              case 'PARTIAL':
              case 'MARKET_CLOSED':
                return 'text-sky-400';
              case 'RATE_LIMITED':
              case 'DEGRADED':
              case 'STALE':
                return 'text-amber-400';
              case 'EXPIRED':
              case 'OFFLINE':
              case 'FAILED':
              case 'UNAVAILABLE':
                return 'text-rose-400';
              case 'DEMO':
                return 'text-amber-300';
              default:
                return 'text-slate-400';
            }
          };
          const analyticsLoaded =
            candleLoadState && candleLoadState.total > 0
              ? candleLoadState.loaded
              : (providerStatus?.candlesCachedCount ?? 0);
          const analyticsTotal =
            candleLoadState && candleLoadState.total > 0
              ? candleLoadState.total
              : (providerStatus?.trackedUniverseCount ?? 24);
          const analyticsLabel =
            providerStatus?.analyticsAvailability === 'DEMO'
              ? 'DEMO'
              : analyticsLoaded === 0
              ? 'UNAVAILABLE'
              : analyticsLoaded < analyticsTotal
              ? `PARTIAL (${analyticsLoaded}/${analyticsTotal})`
              : `AVAILABLE (${analyticsLoaded}/${analyticsTotal})`;

          return (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Overall System Health</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.overallHealth || 'UNKNOWN')}`}>
                    {providerStatus?.overallHealth || (isUpstoxMode ? 'UNKNOWN' : 'DEMO')}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5 truncate" title={providerStatus?.providerName}>
                    {providerStatus?.providerName || (isUpstoxMode ? 'Upstox Developer API' : 'Demonstration Provider')}
                  </div>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Authentication Status</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.authHealth || (isUpstoxMode ? 'AUTHENTICATED' : 'DEMO'))}`}>
                    {providerStatus?.authHealth || (isUpstoxMode ? 'AUTHENTICATED' : 'DEMO')}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {isUpstoxMode ? 'Read-only token (redacted)' : 'No broker token'}
                  </div>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Quote Feed Health</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.quoteHealth)}`}>
                    {providerStatus?.quoteHealth || 'UNKNOWN'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {providerStatus?.rateLimitsByCategory?.quotes?.isLimited
                      ? `Cooldown ${formatCooldownDuration(providerStatus.rateLimitsByCategory.quotes.remainingSeconds)}`
                      : providerStatus
                      ? `Age/Latency: ${providerStatus.latencyMs}ms`
                      : 'Local status read'}
                  </div>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Historical Candle Health</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.historicalCandleHealth)}`}>
                    {providerStatus?.historicalCandleHealth || 'UNKNOWN'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {providerStatus?.rateLimitsByCategory?.historical_candles?.isLimited
                      ? `Cooldown ${formatCooldownDuration(providerStatus.rateLimitsByCategory.historical_candles.remainingSeconds)}`
                      : `Cached: ${providerStatus?.candlesCachedCount ?? 0}/${analyticsTotal}`}
                  </div>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Intraday Candle Health</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.intradayCandleHealth)}`}>
                    {providerStatus?.intradayCandleHealth || 'UNKNOWN'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {providerStatus?.rateLimitsByCategory?.intraday_candles?.isLimited
                      ? `Cooldown ${formatCooldownDuration(providerStatus.rateLimitsByCategory.intraday_candles.remainingSeconds)}`
                      : 'Upstox v3 intraday endpoint'}
                  </div>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800 rounded font-mono">
                  <span className="text-[10px] text-slate-500 uppercase block">Analytics Availability</span>
                  <div className={`text-xs font-bold mt-0.5 ${badgeClass(providerStatus?.analyticsAvailability || (analyticsLoaded === 0 ? 'UNAVAILABLE' : analyticsLoaded < analyticsTotal ? 'PARTIAL' : 'AVAILABLE'))}`}>
                    {analyticsLabel}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5 flex items-center justify-between gap-2">
                    <span>
                      {candleLoadState?.isHydrating
                        ? 'Hydrating...'
                        : candleLoadState && candleLoadState.failed > 0
                        ? `${candleLoadState.failed} failed`
                        : `Cache hit: ${providerStatus?.cacheHitRatePercent ?? 0}%`}
                    </span>
                    {onRetryCandles && !isDiagnosticMode && candleLoadState && candleLoadState.failed > 0 && !candleLoadState.isHydrating && (
                      <button
                        type="button"
                        onClick={onRetryCandles}
                        className="text-sky-400 hover:text-sky-300 underline cursor-pointer"
                      >
                        Retry
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs font-mono">
                <div className="p-2.5 bg-slate-950 border border-slate-800 rounded">
                  <span className="text-[10px] text-slate-500 uppercase block">Market Data Timestamp (IST)</span>
                  <div className="text-xs font-semibold text-slate-200 mt-0.5 truncate" title={displayedLastTick}>
                    {displayedLastTick}
                  </div>
                </div>
                <div className="p-2.5 bg-slate-950 border border-slate-800 rounded">
                  <span className="text-[10px] text-slate-500 uppercase block">Last Request Checked (IST • Local Status Read)</span>
                  <div className="text-xs font-semibold text-slate-200 mt-0.5 truncate">
                    {diagnosticsReport?.checkedAtIST || providerStatus?.serverCheckedAt || 'Not checked yet'}
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {!isDiagnosticMode && diagnosticsLog && (
          <div className={`p-2.5 rounded bg-slate-950/80 border font-mono text-[11px] ${
            diagnosticsReport?.overallStatus === 'FAILED'
              ? 'border-rose-700/70 text-rose-300'
              : diagnosticsReport?.overallStatus === 'DEGRADED'
              ? 'border-amber-700/70 text-amber-300'
              : 'border-slate-800 text-sky-300'
          }`}>
            {diagnosticsLog}
          </div>
        )}

        {!isDiagnosticMode && diagnosticsReport && diagnosticsReport.checks.length > 0 && (
          <div className="rounded bg-slate-950 border border-slate-800 divide-y divide-slate-800/80 text-[11px] font-mono">
            {diagnosticsReport.checks.map(check => {
              const badgeStyle =
                check.status === 'PASS'
                  ? 'bg-emerald-950 text-emerald-300 border border-emerald-700'
                  : check.status === 'RATE_LIMITED' || check.status === 'SKIPPED_COOLDOWN' || check.status === 'WARN' || check.status === 'STALE'
                  ? 'bg-amber-950 text-amber-300 border border-amber-700'
                  : 'bg-rose-950 text-rose-300 border border-rose-700';

              const metaParts: string[] = [];
              if (check.category) metaParts.push(`cat:${check.category}`);
              if (check.httpStatus) metaParts.push(`HTTP ${check.httpStatus}`);
              if (check.upstreamErrorCode) metaParts.push(`code:${check.upstreamErrorCode}`);
              if (check.rateLimitCause) metaParts.push(`cause:${check.rateLimitCause}`);
              if (typeof check.originalRetryAfterSeconds === 'number' && check.originalRetryAfterSeconds > 0) {
                metaParts.push(`Retry-After:${check.originalRetryAfterSeconds}s`);
              }
              if (typeof check.remainingCooldownSeconds === 'number' && check.remainingCooldownSeconds > 0) {
                metaParts.push(`remaining:${formatCooldownDuration(check.remainingCooldownSeconds)}`);
              }
              if (check.nextRetryAtIST) metaParts.push(`next:${check.nextRetryAtIST}`);
              if (check.cacheStatus === 'HIT') {
                metaParts.push('cache:HIT');
              } else if (check.upstreamRequestSent === false) {
                metaParts.push('probe:skipped');
              }
              if (typeof check.requestsLast1m === 'number' || typeof check.requestsLast30m === 'number') {
                metaParts.push(`req:${check.requestsLast1m ?? 0}/1m · ${check.requestsLast30m ?? 0}/30m`);
              }

              return (
                <div key={check.id} className="px-3 py-2 space-y-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${badgeStyle}`}>
                        {check.status}
                      </span>
                      <span className="text-slate-200 font-semibold">{check.label}</span>
                      {check.code && (
                        <span className="text-[10px] text-slate-400">[{check.code}]</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-slate-400">
                      <span className="text-slate-300">{check.detail}</span>
                      <span className="tabular-nums text-slate-500 shrink-0">{check.latencyMs}ms</span>
                    </div>
                  </div>
                  {metaParts.length > 0 && (
                    <div className="text-[10px] text-slate-500 flex flex-wrap gap-x-2.5 gap-y-0.5">
                      {metaParts.map((part, idx) => (
                        <span key={idx}>{part}</span>
                      ))}
                    </div>
                  )}
                  {check.responseMetadata && check.status !== 'PASS' && (
                    <div className="text-[10px] text-slate-400 bg-slate-900/70 border border-slate-800/80 rounded px-2 py-1 space-y-0.5">
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>format:{check.responseMetadata.responseFormat}</span>
                        <span>content-type:{check.responseMetadata.contentType ?? 'none'}</span>
                        <span>confidence:{check.responseMetadata.classificationConfidence}</span>
                        <span>cf-ray:{check.responseMetadata.cfRayPresent ? 'present' : 'absent'}</span>
                        {check.responseMetadata.serverHeader && <span>server:{check.responseMetadata.serverHeader}</span>}
                        {check.responseMetadata.rawRetryAfter && <span>raw-retry-after:{check.responseMetadata.rawRetryAfter}</span>}
                        {check.responseMetadata.upstreamRequestId && <span>req-id:{check.responseMetadata.upstreamRequestId}</span>}
                        {check.responseMetadata.errorReason && <span>reason:{check.responseMetadata.errorReason}</span>}
                      </div>
                      <div className="text-slate-500">{check.responseMetadata.classificationReason}</div>
                    </div>
                  )}
                </div>
              );
            })}
            {diagnosticsReport.requestStats && (
              <div className="px-3 py-2 bg-slate-900/60 text-[10px] text-slate-400 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-300 font-semibold uppercase">API Rate-Limit &amp; Request Telemetry ({diagnosticsReport.requestStats.scope})</span>
                  <span className="text-slate-500">{diagnosticsReport.requestStats.note}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-1">
                  {(['quotes', 'historical_candles', 'intraday_candles', 'market_info'] as const).map(cat => {
                    const stats = diagnosticsReport.requestStats?.categories[cat];
                    if (!stats) return null;
                    return (
                      <div key={cat} className="p-2 rounded bg-slate-950 border border-slate-800">
                        <div className="text-slate-300 font-semibold">{cat}</div>
                        <div className="text-slate-400">
                          {stats.requestsLast1m}/1m • {stats.requestsLast30m}/30m
                        </div>
                        <div className={stats.isLimited ? 'text-amber-300 font-semibold' : 'text-emerald-400'}>
                          {stats.isLimited
                            ? `Cooldown ${formatCooldownDuration(stats.remainingSeconds)}`
                            : 'Ready'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {diagnosticsReport.unavailableInstruments.length > 0 && (
              <div className="px-3 py-2 bg-amber-950/20 text-amber-200 text-[11px]">
                <span className="font-semibold">Unavailable instruments:</span>{' '}
                {diagnosticsReport.unavailableInstruments.map(u => `${u.symbol} (${u.instrumentKey})`).join(', ')}
              </div>
            )}
          </div>
        )}

        {/* Periodic Refresh Settings */}
        {onChangeRefreshInterval && (() => {
          const schedule = resolveRefreshSchedule(refreshIntervalSec);
          return (
            <div className="pt-3 border-t border-slate-300 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-slate-900 dark:text-slate-200">Market-Hours Price Refresh Interval</div>
                <p className="text-[11px] text-slate-700 dark:text-slate-400 mt-0.5">
                  REST polling only during NSE regular hours (Mon–Fri, 09:15–15:30 IST). Pauses when hidden or outside market hours.
                </p>
                <p className="text-[11px] font-mono text-sky-800 dark:text-sky-400/90 mt-1">
                  {schedule.priceSec === 0
                    ? 'Manual refresh only — automatic polling paused.'
                    : `Prices & indices: ${schedule.priceSec}s • Chart candles: ${schedule.candleSec}s • Scores: ${schedule.analyticsSec}s`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1 bg-slate-100 dark:bg-slate-950 p-1 rounded border border-slate-300 dark:border-slate-800 font-mono text-xs shrink-0">
                {REFRESH_INTERVAL_OPTIONS.map(val => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => onChangeRefreshInterval(val)}
                    className={`px-2.5 py-1 rounded transition-colors cursor-pointer ${
                      refreshIntervalSec === val
                        ? 'bg-sky-600 text-white font-semibold'
                        : 'text-slate-700 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white'
                    }`}
                  >
                    {val === 0 ? 'Off' : `${val}s`}
                  </button>
                ))}
              </div>
            </div>
          );
        })()}
        {/* Isolated Diagnostic Mode Toggle & Isolated Candle Diagnostics */}
        <div className="pt-4 border-t border-slate-300 dark:border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 uppercase tracking-wide">
                  Isolated Diagnostic Mode
                </span>
                <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                  isDiagnosticMode
                    ? 'bg-amber-100 dark:bg-amber-500/20 text-amber-900 dark:text-amber-300 border border-amber-400 dark:border-amber-500/50'
                    : 'bg-slate-200 dark:bg-slate-900 text-slate-700 dark:text-slate-400 border border-slate-400 dark:border-slate-700'
                }`}>
                  {isDiagnosticMode ? 'ACTIVE' : 'OFF'}
                </span>
              </div>
              <p className="text-[11px] text-slate-700 dark:text-slate-400 max-w-2xl">
                Persists across reloads. When enabled, disables automatic quote polling, chart polling, 24-symbol hydration, visibility resumes, and the 30s local status poll so you can run single isolated upstream probes without interference.
              </p>
            </div>
            {onToggleDiagnosticMode && (
              <div className="flex items-center gap-2 shrink-0">
                {isDiagnosticMode ? (
                  <button
                    type="button"
                    onClick={() => onToggleDiagnosticMode(false)}
                    className="px-3 py-1.5 rounded text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                  >
                    Exit Diagnostic Mode
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isPinging}
                    onClick={() => onToggleDiagnosticMode(true)}
                    className="px-3 py-1.5 rounded text-xs font-medium bg-amber-50 dark:bg-slate-900 hover:bg-amber-100 dark:hover:bg-slate-800 text-amber-900 dark:text-amber-300 border border-amber-400 dark:border-amber-600/50 cursor-pointer"
                  >
                    Enable Diagnostic Mode
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200 uppercase tracking-wide">
                  Isolated Candle Diagnostics
                </h3>
                <p className="text-[11px] text-slate-700 dark:text-slate-400 mt-0.5">
                  {isDiagnosticMode ? 'Choose one read-only test.' : 'Enable Diagnostic Mode above to use these buttons.'} Each button sends at most 1 genuine upstream request, never auto-retries, respects active cooldowns, and displays safe HTTP metadata only.
                </p>
              </div>
              <button
                type="button"
                onClick={loadStatus}
                title="Check cooldowns known to this Worker without running any broker tests"
                className="px-2.5 py-1 rounded text-[11px] font-mono text-slate-800 dark:text-slate-300 bg-slate-100 dark:bg-slate-950 hover:bg-slate-200 dark:hover:bg-slate-900 border border-slate-400 dark:border-slate-700 cursor-pointer"
              >
                Check Local Cooldowns
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              {([
                { target: 'reliance_quote', label: 'Test RELIANCE Quote' },
                { target: 'reliance_daily', label: 'Test RELIANCE Daily Candle' },
                { target: 'reliance_intraday_15m', label: 'Test RELIANCE Intraday 15M Candle' }
              ] as const).map(item => (
                <button
                  key={item.target}
                  type="button"
                  disabled={!isDiagnosticMode || isPinging || isolatedRunningTarget !== null || deadlineFor(item.target) > nowMs}
                  onClick={() => void handleRunIsolatedProbe(item.target)}
                  className="px-3 py-1.5 rounded text-xs font-medium text-sky-900 dark:text-sky-200 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-900/60 border border-sky-400 dark:border-sky-700/70 transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isolatedRunningTarget === item.target ? `Testing ${item.label.replace('Test ', '')}...` : item.label}
                </button>
              ))}
            </div>

            {effectiveCandleCooldownUntil > nowMs && (
              <p className="text-xs font-medium text-amber-900 dark:text-amber-300">Candle tests paused for {formatCooldownDuration((effectiveCandleCooldownUntil - nowMs) / 1000)}. Both candle tests wait together as a precaution. No automatic retry.</p>
            )}
            {effectiveQuoteCooldownUntil > nowMs && (
              <p className="text-xs font-medium text-amber-900 dark:text-amber-300">Quote test paused for {formatCooldownDuration((effectiveQuoteCooldownUntil - nowMs) / 1000)}.</p>
            )}
            {isolatedError && (
              <div className="p-2.5 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-700/70 text-rose-900 dark:text-rose-200 text-xs font-mono">
                {isolatedError}
              </div>
            )}

            {Object.values(isolatedResults).length > 0 && (
              <div className="space-y-2">
                <button type="button" disabled={isolatedRunningTarget !== null} onClick={copyReport}
                  className="rounded border border-sky-400 dark:border-sky-700 bg-sky-50 dark:bg-transparent px-3 py-2 text-xs font-medium text-sky-900 dark:text-sky-300 cursor-pointer disabled:opacity-60">
                  Copy diagnostic report
                </button>
                <span role="status" className="ml-2 text-xs text-slate-800 dark:text-slate-200">{copyStatus}</span>
                {(['reliance_quote', 'reliance_daily', 'reliance_intraday_15m'] as const).map(targetKey => {
                  const res = isolatedResults[targetKey];
                  if (!res) return null;
                  const meta = res.responseMetadata;
                  const toneClass =
                    res.status === 'PASS'
                      ? 'border-emerald-300 dark:border-emerald-700/70 bg-emerald-50 dark:bg-emerald-950/20'
                      : res.status === 'RATE_LIMITED' || res.status === 'SKIPPED_COOLDOWN'
                      ? 'border-amber-300 dark:border-amber-700/70 bg-amber-50 dark:bg-amber-950/20'
                      : 'border-rose-300 dark:border-rose-700/70 bg-rose-50 dark:bg-rose-950/20';

                  return (
                    <div key={targetKey} className={`p-3 rounded border font-mono text-[11px] space-y-1.5 ${toneClass}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-slate-900 dark:text-white">{res.label}</span>
                          <span className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-[10px] font-semibold text-slate-900 dark:text-slate-200">
                            {res.status}
                          </span>
                          <span className="text-[10px] text-slate-700 dark:text-slate-400">
                            {res.upstreamRequestSent ? 'UPSTREAM SENT (1 req)' : 'SKIPPED (0 req)'}
                          </span>
                        </div>
                        <span className="text-slate-700 dark:text-slate-400 tabular-nums">{res.latencyMs}ms • {res.checkedAtIST}</span>
                      </div>

                      <div className="text-slate-900 dark:text-slate-200">{res.summary}</div>
                      {res.skippedReason && <div className="text-amber-900 dark:text-amber-300">{res.skippedReason}</div>}

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-1 text-[10px] text-slate-700 dark:text-slate-400 pt-1 border-t border-slate-300 dark:border-slate-800/80">
                        <div>HTTP Status: <span className="text-slate-900 dark:text-slate-200">{meta.httpStatus ?? 'n/a'}</span></div>
                        <div>Category: <span className="text-slate-900 dark:text-slate-200">{meta.category}</span></div>
                        <div>Format: <span className="text-slate-900 dark:text-slate-200">{meta.responseFormat}</span></div>
                        <div>Content-Type: <span className="text-slate-900 dark:text-slate-200">{meta.contentType ?? 'none'}</span></div>
                        <div>Cause: <span className="text-slate-900 dark:text-slate-200">{res.cause ?? 'none'}</span></div>
                        <div>Confidence: <span className="text-slate-900 dark:text-slate-200">{meta.classificationConfidence}</span></div>
                        <div>Error Code: <span className="text-slate-900 dark:text-slate-200">{meta.upstreamErrorCode ?? 'none'}</span></div>
                        <div>Error Reason: <span className="text-slate-900 dark:text-slate-200">{meta.errorReason ?? 'none'}</span></div>
                        <div>Raw Retry-After: <span className="text-slate-900 dark:text-slate-200">{meta.rawRetryAfter ?? 'none'}</span></div>
                        <div>Parsed Retry-After: <span className="text-slate-900 dark:text-slate-200">{meta.retryAfterSeconds != null ? `${meta.retryAfterSeconds}s` : 'none'}</span></div>
                        <div>Server Header: <span className="text-slate-900 dark:text-slate-200">{meta.serverHeader ?? 'absent'}</span></div>
                        <div>CF-Ray Present: <span className="text-slate-900 dark:text-slate-200">{meta.cfRayPresent ? 'yes' : 'no'}</span></div>
                        <div>Request ID: <span className="text-slate-900 dark:text-slate-200">{meta.upstreamRequestId ?? 'absent'}</span></div>
                        <div>Market Data TS: <span className="text-slate-900 dark:text-slate-200">{res.marketDataTimestampIST ?? 'n/a'}</span></div>
                        <div>Isolate Counts: <span className="text-slate-900 dark:text-slate-200">{res.requestCounts.requestsLast1m}/1m · {res.requestCounts.requestsLast30m}/30m</span></div>
                      </div>
                      <div className="text-[10px] text-slate-600 dark:text-slate-500">
                        Classification note: {meta.classificationReason}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {!isDiagnosticMode && <>
      {/* ================= CONNECT YOUR UPSTOX ACCOUNT ================= */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-5 space-y-4">
        {/* Section Header & Status Indicator */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Key className="w-4 h-4 text-sky-400" />
            <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
              Connect Your Upstox Account
            </h2>
          </div>

          {/* Connection Status Indicator */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-400">Connection Status:</span>
            {upstoxStatus?.isConnected ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Connected
              </span>
            ) : upstoxStatus?.error ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-semibold bg-rose-950 text-rose-300 border border-rose-800">
                <AlertCircle className="w-3.5 h-3.5 text-rose-400" />
                Connection Failed
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-semibold bg-slate-950 text-slate-400 border border-slate-800">
                <span className="w-1.5 h-1.5 rounded-full bg-slate-500" />
                Disconnected
              </span>
            )}
          </div>
        </div>

        {/* Action feedback message banner */}
        {actionFeedback && (
          <div
            className={`p-3 rounded text-xs border flex items-start gap-2 ${
              actionFeedback.type === 'success'
                ? 'bg-emerald-950/40 border-emerald-800/80 text-emerald-200'
                : actionFeedback.type === 'error'
                ? 'bg-rose-950/40 border-rose-800/80 text-rose-200'
                : 'bg-sky-950/40 border-sky-800/80 text-sky-200'
            }`}
          >
            {actionFeedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            ) : actionFeedback.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            ) : (
              <RefreshCw className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
            )}
            <div className="flex-1">{actionFeedback.message}</div>
          </div>
        )}

        {/* Active Connected State Display */}
        {upstoxStatus?.isConnected ? (
          <div className="p-4 rounded bg-slate-950 border border-emerald-800/50 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <div className={`text-xs font-semibold flex items-center gap-1.5 ${
                  providerStatus?.feedState === 'MARKET_CLOSED' ? 'text-sky-300' : 'text-emerald-300'
                }`}>
                  <CheckCircle2 className={`w-4 h-4 ${
                    providerStatus?.feedState === 'MARKET_CLOSED' ? 'text-sky-400' : 'text-emerald-400'
                  }`} />
                  {providerStatus?.feedState === 'MARKET_CLOSED'
                    ? 'Upstox Connected — NSE Market Closed (Last Available Quotes)'
                    : 'Upstox Connected (v2 Quotes / v3 Historical Candles)'}
                </div>
                <div className="text-[11px] text-slate-400 font-mono">
                  Session Type:{' '}
                  <span className="text-slate-200">
                    {upstoxStatus.source === 'memory_session'
                      ? 'Secure In-Memory Session (Server Process)'
                      : 'Server Environment Variable (UPSTOX_ACCESS_TOKEN)'}
                  </span>
                  {upstoxStatus.connectedAt && (
                    <span className="ml-2 text-slate-500">
                      • Connected: {formatISTTimestamp(upstoxStatus.connectedAt)}
                    </span>
                  )}
                </div>
                {upstoxStatus.verifiedSymbol && (
                  <div className="text-[11px] text-slate-400 font-mono">
                    Verified Instrument: <span className="text-sky-300">{upstoxStatus.verifiedSymbol}</span>
                    {upstoxStatus.samplePrice ? (
                      <span className="text-emerald-400"> @ ₹{upstoxStatus.samplePrice.toFixed(2)}</span>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Disconnect Button */}
              <button
                onClick={handleDisconnectUpstox}
                disabled={isDisconnecting}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-300 bg-rose-950/60 hover:bg-rose-900/60 border border-rose-800/80 rounded transition cursor-pointer disabled:opacity-50 shrink-0 self-start sm:self-center"
              >
                <LogOut className={`w-3.5 h-3.5 ${isDisconnecting ? 'animate-spin' : ''}`} />
                <span>{isDisconnecting ? 'Disconnecting...' : 'Disconnect'}</span>
              </button>
            </div>
          </div>
        ) : (
          /* Disconnected State / Token Connection Form */
          <form onSubmit={handleConnectUpstox} className="space-y-3">
            <div>
              <label
                htmlFor="upstox-access-token-input"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Upstox Analytics Access Token
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-500">
                  <Lock className="w-3.5 h-3.5" />
                </div>
                <input
                  id="upstox-access-token-input"
                  type={showToken ? 'text' : 'password'}
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="Paste your daily Upstox Access Token (starts with ey...)"
                  autoComplete="off"
                  spellCheck="false"
                  disabled={isConnecting}
                  className="w-full pl-9 pr-10 py-2 bg-slate-950 border border-slate-700 rounded text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 font-mono transition"
                />
                <button
                  type="button"
                  onClick={() => setShowToken(!showToken)}
                  title={showToken ? 'Hide token' : 'Show token'}
                  tabIndex={-1}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[11px] text-slate-400 mt-1">
                Generated from the Upstox Developer Console. Tokens are valid for the active trading day until 03:30 AM IST.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={isConnecting || !tokenInput.trim()}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-500 border border-sky-400/40 rounded transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-sm"
              >
                <Zap className={`w-3.5 h-3.5 ${isConnecting ? 'animate-spin' : ''}`} />
                <span>{isConnecting ? 'Connecting & Verifying with NSE...' : 'Connect & Verify'}</span>
              </button>

              {upstoxStatus?.error && (
                <button
                  type="button"
                  onClick={handleDisconnectUpstox}
                  className="text-xs text-slate-400 hover:text-slate-200 px-3 py-2 cursor-pointer"
                >
                  Clear Error & Reset
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-xs text-slate-400 mt-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>Security Notice: Your token is held in server-side volatile memory only for read-only market data queries. It is never stored in browser storage or written to disk.</span>
            </div>
          </form>
        )}

        {/* Security Notice */}
        <div className="p-3 rounded bg-slate-950/80 border border-slate-800 text-xs text-slate-300 flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <div className="text-[11px] leading-relaxed">
            <span className="font-semibold text-white">Security Notice: </span>
            The token is used only by the server to access read-only market data. It is submitted directly over HTTPS and held exclusively in volatile server process memory. It is never stored in localStorage, sessionStorage, cookies accessible to JavaScript, database records, frontend configuration, or GitHub, and is never returned in client API responses or diagnostic exports.
          </div>
        </div>
      </div>

      {/* Data Source Architecture Cards */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-2">
            <Database className="w-4 h-4 text-sky-400" />
            Market Data Provider Status
          </h2>
          <span className="text-[11px] font-mono text-slate-400">NSE Segment</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          {/* Provider 1: Demo Synthetic */}
          <div className={`p-4 rounded border ${
            dataSource === 'DEMO_SYNTHETIC' && !upstoxStatus?.isConnected
              ? 'bg-sky-950/30 border-sky-500/80 ring-1 ring-sky-500/50'
              : 'bg-slate-950 border-slate-800'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="font-semibold text-white font-mono">1. Synthetic Feed</span>
              {dataSource === 'DEMO_SYNTHETIC' && !upstoxStatus?.isConnected && (
                <span className="text-[10px] text-sky-400 bg-sky-950 px-1.5 py-0.5 rounded border border-sky-800">
                  ACTIVE
                </span>
              )}
            </div>
            <p className="text-slate-400 text-[11px] leading-relaxed">
              Deterministic continuous candle simulation for 24 tracked NSE equities. Free of rate limits and external dependencies.
            </p>
          </div>

          {/* Provider 2: User CSV */}
          <div className={`p-4 rounded border ${
            dataSource === 'CSV_UPLOADED'
              ? 'bg-emerald-950/30 border-emerald-500/80 ring-1 ring-emerald-500/50'
              : 'bg-slate-950 border-slate-800'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="font-semibold text-white font-mono">2. Uploaded CSV</span>
              {dataSource === 'CSV_UPLOADED' && (
                <span className="text-[10px] text-emerald-400 bg-emerald-950 px-1.5 py-0.5 rounded border border-emerald-800">
                  ACTIVE
                </span>
              )}
            </div>
            <p className="text-slate-400 text-[11px] leading-relaxed">
              Validated custom OHLCV historical files with strict timestamp format verification and integrity checks.
            </p>
            <button
              onClick={onOpenImporter}
              className="mt-3 text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer font-medium"
            >
              <Upload className="w-3 h-3" />
              <span>Import New CSV</span>
            </button>
          </div>

          {/* Provider 3: Authorized Real-Time API */}
          <div className={`p-4 rounded border ${
            upstoxStatus?.isConnected
              ? 'bg-emerald-950/30 border-emerald-500/80 ring-1 ring-emerald-500/50'
              : 'bg-slate-950 border-slate-800'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="font-semibold text-white font-mono">3. Upstox API v2 (NSE)</span>
              {upstoxStatus?.isConnected ? (
                <span className="text-[10px] text-emerald-300 bg-emerald-950 px-1.5 py-0.5 rounded border border-emerald-700 font-semibold flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  CONFIGURED (UPSTOX)
                </span>
              ) : (
                <span className="text-[10px] text-slate-400 bg-slate-900 px-1.5 py-0.5 rounded border border-slate-700">
                  READY TO CONNECT
                </span>
              )}
            </div>
            <p className="text-slate-400 text-[11px] leading-relaxed">
              Server-side Upstox API v2 proxy with TTL caching and bounded historical candle hydration. Connect above with your session token or configure <code className="text-sky-300 font-mono">UPSTOX_ACCESS_TOKEN</code> in your server environment.
            </p>
          </div>
        </div>

        {/* Reset Button */}
        <div className="pt-2 flex justify-end">
          <button
            onClick={onResetData}
            className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-white bg-slate-950 border border-slate-800 px-3 py-1.5 rounded cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Reset Demo State & Reload Defaults</span>
          </button>
        </div>
      </div>

      {/* Environment Configuration & Credentials Security */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-5 space-y-3">
        <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-2">
          <Key className="w-4 h-4 text-amber-400" />
          Environment Configuration & Zero-Frontend Key Exposure
        </h2>
        <div className="p-3.5 rounded bg-slate-950 border border-slate-800 font-mono text-xs text-slate-300 space-y-1.5">
          <div className="text-slate-500 font-sans text-[11px]"># .env configuration (Server-side only — never bundled in client code)</div>
          <div><span className="text-sky-400">MARKET_DATA_PROVIDER</span>=upstox</div>
          <div><span className="text-sky-400">UPSTOX_API_KEY</span>=your_upstox_app_key</div>
          <div><span className="text-sky-400">UPSTOX_ACCESS_TOKEN</span>=your_daily_session_token</div>
          <div><span className="text-sky-400">MARKET_CACHE_TTL_SECONDS</span>=3 <span className="text-slate-500"># Quotes 3s / developing bars 8s (market open)</span></div>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Browser code communicates exclusively through server routes (<code className="text-sky-300">/api/market/*</code>). Private broker tokens, API secrets, and sensitive exchange keys are never loaded into client JavaScript bundles.
        </p>
      </div>

      {/* Authentication & Persistent Storage Architecture */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            Authentication & Database Persistence
          </h2>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800">
            PROVISIONED & DEPLOYED
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div className="p-3.5 rounded bg-slate-950 border border-slate-800 space-y-2">
            <div className="font-semibold text-white flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
              Firebase Cloud Firestore
            </div>
            <div className="text-[11px] text-slate-400 space-y-1 font-mono">
              <div>Project: <span className="text-slate-200">composed-informatics-mv9wh</span></div>
              <div>Database ID: <span className="text-slate-200">ai-studio-marketpulseindia...</span></div>
              <div>Security: <span className="text-emerald-400">Zero-Trust Rules Active</span></div>
            </div>
            <p className="text-[11px] text-slate-400">
              User watchlists, trade notes, executions, and chart preferences are partitioned under <code className="text-sky-300">/users/{'{userId}'}</code> with strict cross-user access denial.
            </p>
          </div>

          <div className="p-3.5 rounded bg-slate-950 border border-slate-800 space-y-2">
            <div className="font-semibold text-white flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-sky-400"></span>
              Authentication & Credentials Protection
            </div>
            <div className="text-[11px] text-slate-400 space-y-1 font-mono">
              <div>Google OAuth: <span className="text-emerald-400">Firebase Auth Popup</span></div>
              <div>Password Storage: <span className="text-emerald-400">Zero Plaintext (SHA-256 Salted)</span></div>
              <div>Data Isolation: <span className="text-emerald-400">Strict User Partitioning</span></div>
            </div>
            <p className="text-[11px] text-slate-400">
              Never exposes service keys or passwords in browser memory. Dual-mode support enables instant offline testing with test trader switching.
            </p>
          </div>
        </div>
      </div>

      </>}
      {/* Regulatory & Intellectual Property Safeguards */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-5 space-y-3">
        <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-amber-400" />
          SEBI & Analytical Compliance Safeguards
        </h2>
        <div className="space-y-2 text-xs text-slate-400 leading-relaxed font-sans">
          <p>
            • <strong>No Advisory Guarantee:</strong> MarketPulse India is an analytical software workstation built strictly for educational and market research purposes. It does not provide buy/sell calls, investment advice, or guaranteed profit mechanisms.
          </p>
          <p>
            • <strong>Nature of Order Blocks:</strong> The term &quot;Order Block&quot; in this software refers to a rule-based geometric identification of a contrary candle preceding a qualified volatility displacement (&gt;1.6x ATR). It does not represent proof of hidden institutional limit order books.
          </p>
          <p>
            • <strong>Exchange Data Licensing:</strong> Live NSE/BSE quotation feeds are proprietary assets of the respective exchanges and require authorized subscriber licensing.
          </p>
        </div>
      </div>
    </div>
  );
}
