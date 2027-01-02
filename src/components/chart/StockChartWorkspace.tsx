import { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  ColorType,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp
} from 'lightweight-charts';
import {
  Box,
  Layers,
  Search,
  Camera,
  Clock,
  RefreshCw,
  AlertTriangle
} from 'lucide-react';
import type { StockQuote, TimeFrame, OHLCVCandle } from '../../types/market.js';
import {
  aggregateCandlesToTimeframe,
  detectLiquidityLevels
} from '../../utils/calculations.js';
import { detectChartOrderBlocks } from './chartOrderBlocks.ts';
import { buildChartFreshnessSummary } from './candleFreshness.ts';
import { resolveCanonicalSymbol } from '../../data/trackedUniverse.ts';
import type { UserChartPreferences } from '../../services/persistenceService.ts';
import {
  ApiAuthError,
  MarketApiError,
  fetchMarketCandlesWithMeta,
  type CandleResponseMeta
} from '../../services/marketDataClient.ts';
import {
  buildLightweightChartSeries,
  formatISTDateISO,
  formatISTChartCrosshairTime,
  formatISTChartTickMark,
  formatISTTime,
  formatPriceINR,
  formatSignedPercent,
  getPriceChangeColorClass,
  isIntradayTimeframe
} from '../../utils/marketFormat.js';
import {
  deriveDevelopingDailyCandleFromIntraday,
  awaitingIntradaySlot,
  computeBackoffDelayMs,
  computeCandleUpdatePlan,
  formatCooldownDuration,
  mergeCandlesPreserveCompleted,
  normalizeSessionLifecycleState,
  resolveRefreshSchedule,
  resolveSessionTransition,
  startStableInterval,
  type ChartCandlePoint,
  type SessionLifecycleState
} from '../../utils/marketSync.ts';
import { PriceFlash } from '../common/PriceFlash.tsx';

export interface SharedCandleUpdate {
  chartKey: string;
  candles: OHLCVCandle[];
  meta?: CandleResponseMeta | null;
}

interface StockChartWorkspaceProps {
  stocks: StockQuote[];
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  preferences?: UserChartPreferences;
  onSavePreferences?: (prefs: Partial<UserChartPreferences>) => void;
  refreshIntervalSec?: number;
  candleRefreshIntervalSec?: number;
  marketSessionState?: SessionLifecycleState | string;
  isHoliday?: boolean;
  holidayName?: string;
  isPageVisible?: boolean;
  isUpstoxAuthExpired?: boolean;
  isDiagnosticMode?: boolean;
  /** Quote-category cooldown (kept for backwards compatibility; does not block candle requests). */
  rateLimitUntilMs?: number | null;
  /** Scoped historical candle API cooldown epoch ms (1D/1W and fallback for intraday history). */
  candleRateLimitUntilMs?: number | null;
  /** Scoped intraday candle API cooldown epoch ms (15M/1H/4H). */
  intradayRateLimitUntilMs?: number | null;
  onUpstoxAuthExpired?: (message: string) => void;
  onChartRateLimit?: (untilMs: number) => void;
  onChartSyncMeta?: (meta: CandleResponseMeta) => void;
  onBroadcastCandleUpdate?: (update: SharedCandleUpdate) => void;
  subscribeCandleUpdates?: (cb: (update: SharedCandleUpdate) => void) => () => void;
}

const toChartTime = (t: string | number): Time => (typeof t === 'number' ? (t as UTCTimestamp) : t);

export function StockChartWorkspace({
  stocks,
  selectedSymbol,
  onSelectSymbol,
  preferences,
  onSavePreferences,
  refreshIntervalSec = 5,
  candleRefreshIntervalSec,
  marketSessionState = 'MARKET_CLOSED',
  isHoliday = false,
  holidayName,
  isPageVisible = true,
  isUpstoxAuthExpired = false,
  isDiagnosticMode = false,
  rateLimitUntilMs = null,
  candleRateLimitUntilMs = null,
  intradayRateLimitUntilMs = null,
  onUpstoxAuthExpired,
  onChartRateLimit,
  onChartSyncMeta,
  onBroadcastCandleUpdate,
  subscribeCandleUpdates
}: StockChartWorkspaceProps) {
  const onChartRateLimitRef = useRef(onChartRateLimit);
  onChartRateLimitRef.current = onChartRateLimit;
  const isDiagnosticModeRef = useRef<boolean>(isDiagnosticMode);
  isDiagnosticModeRef.current = isDiagnosticMode;
  const effectiveCandleRefreshSec =
    typeof candleRefreshIntervalSec === 'number'
      ? candleRefreshIntervalSec
      : resolveRefreshSchedule(refreshIntervalSec).candleSec;
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const sma20SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const sma50SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const prevSeriesCandlesRef = useRef<ChartCandlePoint[]>([]);
  const fittedChartKeyRef = useRef<string>('');
  const mountedChartKeyRef = useRef<string>('');

  const [timeframe, setTimeframe] = useState<TimeFrame>((preferences?.timeframe as TimeFrame) || '1D');
  const [showOrderBlocks, setShowOrderBlocks] = useState(preferences?.showOrderBlocks ?? true);
  const [showLiquidityLevels, setShowLiquidityLevels] = useState(preferences?.showLiquidity ?? true);
  const [showFVG, setShowFVG] = useState(true);
  const [zoneBasis, setZoneBasis] = useState<'FULL_RANGE' | 'BODY_ONLY'>('FULL_RANGE');
  const [showSMA20, setShowSMA20] = useState(preferences?.showSMA ?? true);
  const [showSMA50, setShowSMA50] = useState(false);
  const [showVolume, setShowVolume] = useState(preferences?.showVolume ?? true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [symbolSearchText, setSymbolSearchText] = useState('');

  // Sync preferences if updated externally (e.g., when user signs in or switches)
  useEffect(() => {
    if (preferences) {
      if (preferences.timeframe) setTimeframe(preferences.timeframe as TimeFrame);
      if (preferences.showOrderBlocks !== undefined) setShowOrderBlocks(preferences.showOrderBlocks);
      if (preferences.showLiquidity !== undefined) setShowLiquidityLevels(preferences.showLiquidity);
      if (preferences.showSMA !== undefined) setShowSMA20(preferences.showSMA);
      if (preferences.showVolume !== undefined) setShowVolume(preferences.showVolume);
    }
  }, [preferences]);

  const handleToggleOrderBlocks = () => {
    const nextVal = !showOrderBlocks;
    setShowOrderBlocks(nextVal);
    onSavePreferences?.({ showOrderBlocks: nextVal });
  };

  const handleToggleLiquidity = () => {
    const nextVal = !showLiquidityLevels;
    setShowLiquidityLevels(nextVal);
    onSavePreferences?.({ showLiquidity: nextVal });
  };

  const handleToggleSMA = () => {
    const nextVal = !showSMA20;
    setShowSMA20(nextVal);
    onSavePreferences?.({ showSMA: nextVal });
  };

  const handleTimeframeChange = (tf: TimeFrame) => {
    setTimeframe(tf);
    onSavePreferences?.({ timeframe: tf });
  };

  const currentStock = useMemo(() => {
    const canonical = resolveCanonicalSymbol(selectedSymbol);
    return (
      stocks.find(s => resolveCanonicalSymbol(s.symbol) === canonical) ||
      stocks[0]
    );
  }, [stocks, selectedSymbol]);

  const normalizedSession = normalizeSessionLifecycleState(marketSessionState);
  const isMarketOpen = normalizedSession === 'MARKET_OPEN';
  const isUpstoxMode = Boolean(currentStock && currentStock.isDemoData === false);
  const chartKey = `${currentStock?.symbol ?? ''}_${timeframe}`;
  const isIntraday = isIntradayTimeframe(timeframe);

  // Live candle data + freshness telemetry (preserved across background refreshes!)
  const [seriesKey, setSeriesKey] = useState('');
  const [liveCandles, setLiveCandles] = useState<OHLCVCandle[] | null>(null);
  const [candleMeta, setCandleMeta] = useState<CandleResponseMeta | null>(null);
  const [isLoadingCandles, setIsLoadingCandles] = useState(false);
  const [isBackgroundRefreshing, setIsBackgroundRefreshing] = useState(false);
  const [candleFetchError, setCandleFetchError] = useState<string | null>(null);
  const [lastChartRefreshIST, setLastChartRefreshIST] = useState<string | null>(null);
  const [isLocalAuthExpired, setIsLocalAuthExpired] = useState(false);
  const [backoffUntilMs, setBackoffUntilMs] = useState<number>(0);

  const activeAbortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const reqIdRef = useRef<number>(0);
  const retryAttemptRef = useRef<number>(0);
  const loadedChartKeyRef = useRef<string>('');
  const prevSessionRef = useRef<SessionLifecycleState>(normalizedSession);
  const prevVisibleRef = useRef<boolean>(isPageVisible);

  const authExpiredActive = isUpstoxAuthExpired || isLocalAuthExpired;

  // Reset candles strictly when symbol/timeframe/provider changes (never during background refresh)
  const providerModeKey = isUpstoxMode ? 'upstox' : 'demo';
  const fullResetKey = `${chartKey}_${providerModeKey}`;

  // Volatile callback & value refs prevent 5s parent quote re-renders from starving the 10s chart interval
  const onUpstoxAuthExpiredRef = useRef(onUpstoxAuthExpired);
  onUpstoxAuthExpiredRef.current = onUpstoxAuthExpired;
  const onChartSyncMetaRef = useRef(onChartSyncMeta);
  onChartSyncMetaRef.current = onChartSyncMeta;
  const onBroadcastCandleUpdateRef = useRef(onBroadcastCandleUpdate);
  onBroadcastCandleUpdateRef.current = onBroadcastCandleUpdate;
  const currentSymbolRef = useRef(currentStock?.symbol ?? '');
  currentSymbolRef.current = currentStock?.symbol ?? '';
  const hasCurrentStockRef = useRef(Boolean(currentStock));
  hasCurrentStockRef.current = Boolean(currentStock);
  const isUpstoxModeRef = useRef(isUpstoxMode);
  isUpstoxModeRef.current = isUpstoxMode;
  const fullResetKeyRef = useRef(fullResetKey);
  fullResetKeyRef.current = fullResetKey;
  // The hint is valid only for this exact series and a complete retained window.
  // The server compares the last bar's IST date against its own trading date.
  const baselineRef = useRef<string | undefined>(undefined);
  baselineRef.current = seriesKey === fullResetKey && liveCandles && liveCandles.length >= 80 &&
    isIntradayTimeframe(timeframe) && liveCandles.at(-1)!.timeUnix > 0
      ? formatISTDateISO(liveCandles.at(-1)!.timeUnix * 1000)
      : undefined;
  const chartKeyRef = useRef(chartKey);
  chartKeyRef.current = chartKey;
  const timeframeRef = useRef(timeframe);
  timeframeRef.current = timeframe;
  const authExpiredActiveRef = useRef(authExpiredActive);
  authExpiredActiveRef.current = authExpiredActive;
  const backoffUntilMsRef = useRef(backoffUntilMs);
  backoffUntilMsRef.current = backoffUntilMs;
  const candleRateLimitUntilMsRef = useRef(candleRateLimitUntilMs ?? 0);
  candleRateLimitUntilMsRef.current = candleRateLimitUntilMs ?? 0;
  const intradayRateLimitUntilMsRef = useRef(intradayRateLimitUntilMs ?? 0);
  intradayRateLimitUntilMsRef.current = intradayRateLimitUntilMs ?? 0;
  const normalizedSessionRef = useRef(normalizedSession);
  normalizedSessionRef.current = normalizedSession;
  const refreshIntervalSecRef = useRef(refreshIntervalSec);
  refreshIntervalSecRef.current = refreshIntervalSec;
  void rateLimitUntilMs; // Quote cooldown intentionally does not block candle requests

  // Live 1s countdown when candle endpoint is in cooldown
  const [countdownNowMs, setCountdownNowMs] = useState(() => Date.now());
  const relevantServerCooldownUntil = isIntraday
    ? Math.max(intradayRateLimitUntilMs ?? 0, candleRateLimitUntilMs ?? 0)
    : (candleRateLimitUntilMs ?? 0);
  const effectiveCooldownUntilMs = Math.max(backoffUntilMs, relevantServerCooldownUntil);

  useEffect(() => {
    if (effectiveCooldownUntilMs <= Date.now()) return;
    setCountdownNowMs(Date.now());
    const timer = window.setInterval(() => {
      const now = Date.now();
      setCountdownNowMs(now);
      if (now >= effectiveCooldownUntilMs) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [effectiveCooldownUntilMs]);

  const cooldownRemainingSec = effectiveCooldownUntilMs > countdownNowMs
    ? Math.max(1, Math.ceil((effectiveCooldownUntilMs - countdownNowMs) / 1000))
    : 0;

  useEffect(() => {
    setIsLocalAuthExpired(isUpstoxAuthExpired);
  }, [isUpstoxAuthExpired]);

  const loadCandles = useCallback(async (opts: {
    mode: 'full' | 'incremental';
    forceRefresh?: boolean;
    isBackground?: boolean;
  }) => {
    if (isDiagnosticModeRef.current) {
      setIsLoadingCandles(false);
      setIsBackgroundRefreshing(false);
      return;
    }
    if (!hasCurrentStockRef.current || !isUpstoxModeRef.current) {
      setLiveCandles(null);
      setCandleMeta(null);
      setIsLoadingCandles(false);
      setIsBackgroundRefreshing(false);
      return;
    }

    if (opts.isBackground && inFlightRef.current) {
      return;
    }

    if (opts.isBackground && authExpiredActiveRef.current) {
      return;
    }

    const targetTf = timeframeRef.current;
    const tfIsIntraday = isIntradayTimeframe(targetTf);
    const serverScopedCooldown = tfIsIntraday
      ? Math.max(intradayRateLimitUntilMsRef.current, candleRateLimitUntilMsRef.current)
      : candleRateLimitUntilMsRef.current;
    const activeCooldownUntil = Math.max(backoffUntilMsRef.current, serverScopedCooldown);

    // Prevent BOTH background polling AND manual refreshes from bypassing active broker cooldowns
    if (activeCooldownUntil > Date.now()) {
      const remainingSec = Math.max(1, Math.ceil((activeCooldownUntil - Date.now()) / 1000));
      setCandleFetchError(
        `Candle API rate-limited — retry available in ${formatCooldownDuration(remainingSec)}. Showing cached bars if available.`
      );
      setIsLoadingCandles(false);
      setIsBackgroundRefreshing(false);
      return;
    }

    // Cancel any obsolete request when switching symbol/timeframe or manually forcing refresh
    if (activeAbortRef.current && (!opts.isBackground || opts.forceRefresh)) {
      activeAbortRef.current.abort();
    }

    const controller = new AbortController();
    activeAbortRef.current = controller;
    const reqId = ++reqIdRef.current;
    const targetKey = fullResetKeyRef.current;
    const targetChartKey = chartKeyRef.current;
    const targetSymbol = currentSymbolRef.current;
    const targetTimeframe = timeframeRef.current;

    inFlightRef.current = true;
    if (opts.isBackground) {
      setIsBackgroundRefreshing(true);
    } else {
      setIsLoadingCandles(true);
    }

    try {
      const result = await fetchMarketCandlesWithMeta(targetSymbol, targetTimeframe, 80, {
        mode: opts.mode,
        baselineDate: opts.mode === 'incremental' && !opts.forceRefresh ? baselineRef.current : undefined,
        forceRefresh: opts.forceRefresh,
        signal: controller.signal
      });

      if (controller.signal.aborted || reqId !== reqIdRef.current) {
        return;
      }

      const incoming = Array.isArray(result.candles) ? result.candles : [];
      const meta = result.meta;

      if (meta?.authExpired) {
        setIsLocalAuthExpired(true);
        authExpiredActiveRef.current = true;
        onUpstoxAuthExpiredRef.current?.(meta.staleWarning || 'Upstox access token expired.');
      }

      if (incoming.length > 0) {
        retryAttemptRef.current = 0;
        backoffUntilMsRef.current = 0;
        setBackoffUntilMs(0);
        setSeriesKey(targetKey);
        setLiveCandles(prev => {
          // On symbol/timeframe switch, replace cleanly; on incremental refresh, merge preserving completed history
          if (!prev || prev.length === 0 || loadedChartKeyRef.current !== targetKey) {
            loadedChartKeyRef.current = targetKey;
            return incoming;
          }
          return mergeCandlesPreserveCompleted(prev, incoming, targetTimeframe, {
            nowMs: Date.now(),
            sessionState: meta?.marketSessionState || normalizedSessionRef.current,
            preserveDevelopingOpen: true,
            allowCompletedCorrection: true,
            maxCount: 80
          });
        });
        setLastChartRefreshIST(formatISTTime(Date.now()));
        setCandleFetchError(meta?.staleWarning || null);
        // Share developing candles across tabs viewing the identical symbol_timeframe
        onBroadcastCandleUpdateRef.current?.({
          chartKey: targetChartKey,
          candles: incoming,
          meta
        });
      } else if (loadedChartKeyRef.current !== targetKey) {
        loadedChartKeyRef.current = targetKey;
        setLiveCandles([]);
        setCandleFetchError(meta?.staleWarning || `No genuine ${targetTimeframe} candles returned by Upstox v3.`);
      } else if (meta?.staleWarning) {
        // Preserve previously loaded genuine candles with visible warning
        setCandleFetchError(meta.staleWarning);
      }

      if (meta) {
        setCandleMeta(meta);
        onChartSyncMetaRef.current?.(meta);

        if (
          meta.errorCode === 'HTTP_429' ||
          meta.errorCode === 'RATE_LIMITED_COOLDOWN' ||
          meta.errorCode === 'NETWORK_ERROR' ||
          meta.errorCode === 'UPSTREAM_ERROR'
        ) {
          const delayMs = computeBackoffDelayMs(retryAttemptRef.current++, {
            retryAfterSeconds: meta.retryAfterSeconds ?? null,
            baseDelayMs: Math.max(15000, refreshIntervalSecRef.current * 1000 || 30000),
            maxDelayMs: 300000
          });
          const until = Date.now() + delayMs;
          backoffUntilMsRef.current = Math.max(backoffUntilMsRef.current, until);
          setBackoffUntilMs(backoffUntilMsRef.current);
          if (meta.errorCode === 'HTTP_429' || meta.errorCode === 'RATE_LIMITED_COOLDOWN') {
            onChartRateLimitRef.current?.(backoffUntilMsRef.current);
          }
        }
      }
    } catch (err) {
      if (controller.signal.aborted || reqId !== reqIdRef.current) {
        return;
      }
      if (err instanceof ApiAuthError) {
        return; // Global app gate handles owner auth lock
      }
      const message = err instanceof Error ? err.message : 'Unable to retrieve genuine candles';
      const retryAfter = err instanceof MarketApiError ? err.retryAfterSeconds ?? null : null;
      const status = err instanceof MarketApiError ? err.status : 0;

      if (status === 401 || status === 403) {
        setIsLocalAuthExpired(true);
        authExpiredActiveRef.current = true;
        onUpstoxAuthExpiredRef.current?.(message);
      } else {
        const delayMs = computeBackoffDelayMs(retryAttemptRef.current++, {
          retryAfterSeconds: retryAfter,
          baseDelayMs: Math.max(15000, refreshIntervalSecRef.current * 1000 || 30000),
          maxDelayMs: 300000
        });
        const until = Date.now() + delayMs;
        backoffUntilMsRef.current = Math.max(backoffUntilMsRef.current, until);
        setBackoffUntilMs(backoffUntilMsRef.current);
        if (status === 429) onChartRateLimitRef.current?.(backoffUntilMsRef.current);
      }

      // Preserve existing valid candles on background refresh failures — never blank out or fall back to demo
      if (loadedChartKeyRef.current !== targetKey) {
        setLiveCandles([]);
      }
      setCandleFetchError(message);
    } finally {
      if (reqId === reqIdRef.current) {
        inFlightRef.current = false;
        setIsLoadingCandles(false);
        setIsBackgroundRefreshing(false);
      }
    }
  }, []);

  const loadCandlesRef = useRef(loadCandles);
  loadCandlesRef.current = loadCandles;

  // Apply developing candle updates broadcast by another open tab viewing the identical symbol_timeframe
  useEffect(() => {
    if (!subscribeCandleUpdates) return;
    return subscribeCandleUpdates((update) => {
      if (!isUpstoxModeRef.current || update.chartKey !== chartKeyRef.current) return;
      if (!Array.isArray(update.candles) || update.candles.length === 0) return;
      const targetTimeframe = timeframeRef.current;
      const targetKey = fullResetKeyRef.current;
      setSeriesKey(targetKey);
      setLiveCandles(prev => {
        if (!prev || prev.length === 0 || loadedChartKeyRef.current !== targetKey) {
          loadedChartKeyRef.current = targetKey;
          return update.candles;
        }
        return mergeCandlesPreserveCompleted(prev, update.candles, targetTimeframe, {
          nowMs: Date.now(),
          sessionState: update.meta?.marketSessionState || normalizedSessionRef.current,
          preserveDevelopingOpen: true,
          allowCompletedCorrection: true,
          maxCount: 80
        });
      });
      if (update.meta) {
        setCandleMeta(update.meta);
        onChartSyncMetaRef.current?.(update.meta);
      }
      setLastChartRefreshIST(formatISTTime(Date.now()));
    });
  }, [subscribeCandleUpdates]);

  // Initial load on symbol / timeframe / provider change
  useEffect(() => {
    retryAttemptRef.current = 0;
    // Preserve active broker cooldowns across symbol/timeframe switches so switching symbols never hammers a rate-limited endpoint
    const serverCooldown = isIntradayTimeframe(timeframeRef.current)
      ? Math.max(intradayRateLimitUntilMsRef.current, candleRateLimitUntilMsRef.current)
      : candleRateLimitUntilMsRef.current;
    const stillCooling = Math.max(backoffUntilMsRef.current, serverCooldown);
    if (stillCooling <= Date.now()) {
      backoffUntilMsRef.current = 0;
      setBackoffUntilMs(0);
      setCandleFetchError(null);
    }
    if (isUpstoxModeRef.current) {
      if (isDiagnosticModeRef.current) {
        setIsLoadingCandles(false);
        setIsBackgroundRefreshing(false);
        return () => {
          activeAbortRef.current?.abort();
        };
      }
      // Clear only when switching to a genuinely different symbol/timeframe
      if (loadedChartKeyRef.current !== fullResetKey) {
        setLiveCandles(null);
        setCandleMeta(null);
      }
      void loadCandlesRef.current({ mode: 'full', forceRefresh: false, isBackground: false });
    } else {
      loadedChartKeyRef.current = fullResetKey;
      setLiveCandles(null);
      setCandleMeta(null);
      setIsLoadingCandles(false);
    }

    return () => {
      activeAbortRef.current?.abort();
    };
  }, [fullResetKey]);

  // Abort any active chart candle fetch immediately when entering Isolated Diagnostic Mode
  useEffect(() => {
    if (isDiagnosticMode) {
      activeAbortRef.current?.abort();
      inFlightRef.current = false;
      setIsLoadingCandles(false);
      setIsBackgroundRefreshing(false);
    }
  }, [isDiagnosticMode]);

  // Periodic chart refresh strictly during active market hours when tab is visible & enabled.
  // Interval depends ONLY on [isChartAutoRefreshActive, effectiveCandleRefreshSec] so 5s parent
  // quote updates and callback re-creations NEVER starve or restart the 10s chart timer.
  const isChartAutoRefreshActive =
    isUpstoxMode &&
    effectiveCandleRefreshSec > 0 &&
    isMarketOpen &&
    isPageVisible &&
    !authExpiredActive &&
    !isDiagnosticMode;

  const tickRef = useRef<() => void>(() => {});
  tickRef.current = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (isDiagnosticModeRef.current) return;
    void loadCandlesRef.current({ mode: 'incremental', forceRefresh: false, isBackground: true });
  };

  useEffect(() => {
    if (!isChartAutoRefreshActive) return;
    const intervalMs = Math.max(5000, effectiveCandleRefreshSec * 1000);
    return startStableInterval(intervalMs, tickRef);
  }, [isChartAutoRefreshActive, effectiveCandleRefreshSec]);

  // Handle session open/close lifecycle transitions without page reload
  useEffect(() => {
    const transition = resolveSessionTransition(prevSessionRef.current, normalizedSession);
    prevSessionRef.current = normalizedSession;

    if (!isUpstoxModeRef.current || authExpiredActiveRef.current || isDiagnosticModeRef.current) return;

    if (transition === 'BECAME_OPEN') {
      // Market just opened — immediately begin fresh developing bar sync
      void loadCandlesRef.current({ mode: 'incremental', forceRefresh: true, isBackground: true });
    } else if (transition === 'BECAME_CLOSED') {
      // Market just closed — run one final revalidation then automatic polling stops
      void loadCandlesRef.current({ mode: 'incremental', forceRefresh: true, isBackground: true });
    }
  }, [normalizedSession]);

  // Resume & refresh immediately when tab returns from hidden to visible during active market hours
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = isPageVisible;

    if (
      !wasVisible &&
      isPageVisible &&
      isUpstoxModeRef.current &&
      isMarketOpen &&
      refreshIntervalSecRef.current > 0 &&
      !authExpiredActiveRef.current &&
      !isDiagnosticModeRef.current
    ) {
      void loadCandlesRef.current({ mode: 'incremental', forceRefresh: false, isBackground: true });
    }
  }, [isPageVisible, isMarketOpen]);

  // Never fabricate intraday candles from daily OHLCV in production mode
  const activeCandles = useMemo(() => {
    if (!currentStock) return [];
    if (currentStock.isDemoData === false) {
      // Effects run after render. Never fit a new chart to the old symbol or interval.
      if (seriesKey === fullResetKey && liveCandles?.length) return liveCandles;
      return timeframe === '1D' ? currentStock.candles1D.slice(-80) : [];
    }
    if (timeframe === '1D') {
      return currentStock.candles1D;
    }
    return aggregateCandlesToTimeframe(currentStock.candles1D, timeframe);
  }, [liveCandles, currentStock, timeframe, seriesKey, fullResetKey]);

  // Normalized strictly ascending chart series payload (UTCTimestamp seconds for intraday, YYYY-MM-DD for 1D/1W)
  const chartSeries = useMemo(() => {
    return buildLightweightChartSeries(activeCandles, timeframe, [20, 50]);
  }, [activeCandles, timeframe]);

  const latestCandle = activeCandles.length > 0 ? activeCandles[activeCandles.length - 1] : null;
  const isStale = Boolean(
    candleFetchError ||
    cooldownRemainingSec > 0 ||
    candleMeta?.developingBarStatus === 'UNAVAILABLE' ||
    candleMeta?.cacheTier === 'stale_preserved' ||
    currentStock?.feedStatus === 'STALE' ||
    authExpiredActive
  );
  const awaitingSlot = !isStale && isUpstoxMode && isMarketOpen && latestCandle && candleMeta
    ? awaitingIntradaySlot(timeframe, latestCandle.timeUnix, candleMeta.serverFetchedAtMs, candleMeta.marketSessionState)
    : null;
  const freshness = useMemo(
    () => buildChartFreshnessSummary({ meta: candleMeta, awaitingSlot, isStale }),
    [candleMeta, awaitingSlot, isStale]
  );

  // Dynamically compute Order Blocks strictly on the active timeframe (tagging provisional vs confirmed)
  const activeOBs = useMemo(() => {
    if (!currentStock || activeCandles.length === 0) return [];
    return detectChartOrderBlocks(activeCandles, {
      symbol: currentStock.symbol,
      timeframe,
      zoneType: zoneBasis,
      displacementMultiplier: 1.4,
      requireBreakOfStructure: true
    }, awaitingSlot);
  }, [activeCandles, currentStock, timeframe, zoneBasis, awaitingSlot]);

  // Separate daily reference PDH/PDL levels from timeframe-specific intraday analytical swings
  const dailyReferenceLevels = useMemo(() => {
    if (!currentStock) return [];
    const saved = currentStock.liquidityLevels.filter(
      l => l.levelType === 'PREV_DAY_HIGH' || l.levelType === 'PREV_DAY_LOW'
    );
    if (!isUpstoxMode || !isMarketOpen || timeframe === '1W') return saved;
    const nowMs = Date.now();
    const today = formatISTDateISO(nowMs);
    let daily = currentStock.candles1D;
    if (timeframe === '1D') {
      daily = activeCandles;
    } else {
      // Only aggregate an uninterrupted session from the opening bar.
      // A partial window cannot establish the day's extremes.
      const start = Date.parse(today + 'T09:15:00+05:30') / 1000;
      const step = timeframe === '15M' ? 900 : timeframe === '1H' ? 3600 : 14400;
      const session = activeCandles.filter(c => c.timeUnix >= start);
      if (!session.length || !session.every((c, i) => c.timeUnix === start + i * step)) return saved;
      const developing = deriveDevelopingDailyCandleFromIntraday(session, today, nowMs, normalizedSession);
      if (!developing) return saved;
      daily = [...daily.filter(c => formatISTDateISO(c.timeUnix * 1000) < today), developing];
    }
    const levels = detectLiquidityLevels(daily, currentStock.symbol, 0.15, {
      includePrevBarAsPD: true, sessionState: normalizedSession, nowMs, istDateISO: today
    }).filter(l => l.levelType === 'PREV_DAY_HIGH' || l.levelType === 'PREV_DAY_LOW');
    return levels.length ? levels : saved;
  }, [currentStock, activeCandles, timeframe, isUpstoxMode, isMarketOpen, normalizedSession]);

  const activeLiquidityLevels = useMemo(() => {
    if (!currentStock || activeCandles.length < 3) return [];
    return detectLiquidityLevels(activeCandles, currentStock.symbol, 0.15, {
      includePrevBarAsPD: false,
      sessionState: normalizedSession
    });
  }, [activeCandles, currentStock, timeframe, normalizedSession]);

  const hasCandles = chartSeries.candles.length > 0;

  // 1. PERSISTENT CHART LIFECYCLE: create/destroy chart ONLY when container mounts or symbol/timeframe changes
  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container || !hasCandles || !currentStock) {
      return;
    }

    if (chartInstanceRef.current && mountedChartKeyRef.current === chartKey) {
      return;
    }

    // Tear down any previous chart cleanly before creating a new symbol/timeframe instance
    if (chartInstanceRef.current) {
      chartInstanceRef.current.remove();
      chartInstanceRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      sma20SeriesRef.current = null;
      sma50SeriesRef.current = null;
      priceLinesRef.current = [];
      prevSeriesCandlesRef.current = [];
    }

    container.innerHTML = '';

    const chart = createChart(container, {
      width: container.clientWidth,
      height: 480,
      layout: {
        background: { type: ColorType.Solid, color: '#090d16' },
        textColor: '#94a3b8',
        fontSize: 12,
        fontFamily: 'JetBrains Mono, monospace'
      },
      grid: {
        vertLines: { color: 'rgba(30, 41, 59, 0.4)' },
        horzLines: { color: 'rgba(30, 41, 59, 0.4)' },
      },
      crosshair: {
        vertLine: { color: '#38bdf8', width: 1, style: LineStyle.Dashed },
        horzLine: { color: '#38bdf8', width: 1, style: LineStyle.Dashed },
      },
      localization: {
        timeFormatter: (time: Time) => {
          if (typeof time === 'number' || typeof time === 'string') {
            return formatISTChartCrosshairTime(time, timeframe);
          }
          return '';
        }
      },
      timeScale: {
        borderColor: '#1e293b',
        // Price-axis width can settle after fitContent, especially on phones.
        lockVisibleTimeRangeOnResize: true,
        timeVisible: isIntraday,
        secondsVisible: false,
        tickMarkFormatter: (time: Time) => {
          if (typeof time === 'number' || typeof time === 'string') {
            return formatISTChartTickMark(time, timeframe);
          }
          return '';
        }
      },
      rightPriceScale: {
        borderColor: '#1e293b',
        autoScale: true,
      }
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#f43f5e',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#f43f5e',
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      visible: showVolume
    });
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });

    const sma20Series = chart.addSeries(LineSeries, {
      color: '#38bdf8',
      lineWidth: 2,
      title: 'SMA 20',
      visible: showSMA20
    });

    const sma50Series = chart.addSeries(LineSeries, {
      color: '#f59e0b',
      lineWidth: 2,
      title: 'SMA 50',
      visible: showSMA50
    });

    chartInstanceRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    sma20SeriesRef.current = sma20Series;
    sma50SeriesRef.current = sma50Series;
    mountedChartKeyRef.current = chartKey;
    prevSeriesCandlesRef.current = [];

    const handleResize = () => {
      if (chartContainerRef.current && chartInstanceRef.current) {
        chartInstanceRef.current.applyOptions({ width: chartContainerRef.current.clientWidth });
      }
    };
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
        candleSeriesRef.current = null;
        volumeSeriesRef.current = null;
        sma20SeriesRef.current = null;
        sma50SeriesRef.current = null;
        priceLinesRef.current = [];
        prevSeriesCandlesRef.current = [];
        mountedChartKeyRef.current = '';
        fittedChartKeyRef.current = '';

      }
    };
    // Intentionally excludes live candle data and overlay toggles so zoom/scroll/crosshair survive updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartKey, hasCandles, timeframe, isIntraday]);

  // 2. INCREMENTAL SERIES UPDATE: use .update() when only developing candle changed or 1 bar appended;
  //    preserve visibleLogicalRange on any setData(); call fitContent() ONLY on initial/symbol/timeframe load.
  useEffect(() => {
    const chart = chartInstanceRef.current;
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const sma20Series = sma20SeriesRef.current;
    const sma50Series = sma50SeriesRef.current;

    if (!chart || !candleSeries || !hasCandles) return;

    const plan = computeCandleUpdatePlan(prevSeriesCandlesRef.current, chartSeries.candles);
    // The daily fallback can paint one frame before the requested series.
    // Do not restore the fallback's transient range over the first broker fit.
    const fitKey = isUpstoxMode && timeframe === '1D' && activeCandles !== liveCandles
      ? chartKey + '_fallback' : chartKey;
    const isNewChartKey = fittedChartKeyRef.current !== fitKey;

    if (!isNewChartKey && (plan.type === 'UPDATE_LAST' || plan.type === 'APPEND_LAST')) {
      const idx = plan.index;
      const bar = chartSeries.candles[idx];
      candleSeries.update({
        time: toChartTime(bar.time),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close
      });

      if (volumeSeries && chartSeries.volumes[idx]) {
        const v = chartSeries.volumes[idx];
        volumeSeries.update({
          time: toChartTime(v.time),
          value: v.value,
          color: v.color
        });
      }

      const sma20Data = chartSeries.smas[20] || [];
      if (sma20Series && sma20Data.length > 0) {
        const lastSma20 = sma20Data[sma20Data.length - 1];
        sma20Series.update({ time: toChartTime(lastSma20.time), value: lastSma20.value });
      }

      const sma50Data = chartSeries.smas[50] || [];
      if (sma50Series && sma50Data.length > 0) {
        const lastSma50 = sma50Data[sma50Data.length - 1];
        sma50Series.update({ time: toChartTime(lastSma50.time), value: lastSma50.value });
      }
    } else if (isNewChartKey || plan.type === 'SET_DATA') {
      const savedRange = !isNewChartKey ? chart.timeScale().getVisibleLogicalRange() : null;

      candleSeries.setData(
        chartSeries.candles.map(c => ({
          time: toChartTime(c.time),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close
        }))
      );

      if (volumeSeries) {
        volumeSeries.setData(
          chartSeries.volumes.map(v => ({
            time: toChartTime(v.time),
            value: v.value,
            color: v.color
          }))
        );
      }

      if (sma20Series) {
        const sma20Data = chartSeries.smas[20] || [];
        sma20Series.setData(sma20Data.map(pt => ({ time: toChartTime(pt.time), value: pt.value })));
      }

      if (sma50Series) {
        const sma50Data = chartSeries.smas[50] || [];
        sma50Series.setData(sma50Data.map(pt => ({ time: toChartTime(pt.time), value: pt.value })));
      }

      if (isNewChartKey) {
        chart.timeScale().fitContent();
        fittedChartKeyRef.current = fitKey;
      } else if (savedRange) {
        // When the 80-bar window rolls, logical indices shift. Follow the
        // newest bar at the live edge, otherwise keep a visible timestamp fixed.
        const before = prevSeriesCandlesRef.current;
        const after = chartSeries.candles;
        const following = savedRange.to >= before.length - 1;
        const anchor = Math.max(0, Math.min(before.length - 1, Math.floor(savedRange.to)));
        const mapped = after.findIndex(c => c.time === before[anchor]?.time);
        const shift = following ? after.length - before.length : mapped < 0 ? 0 : mapped - anchor;
        chart.timeScale().setVisibleLogicalRange({
          from: savedRange.from + shift, to: savedRange.to + shift
        });
      }
    }

    prevSeriesCandlesRef.current = chartSeries.candles.map(c => ({ ...c }));
  }, [chartSeries, chartKey, hasCandles, activeCandles, liveCandles, isUpstoxMode, timeframe]);

  // 3. OVERLAY VISIBILITY TOGGLES (no chart recreation, zero viewport shift)
  useEffect(() => {
    volumeSeriesRef.current?.applyOptions({ visible: showVolume });
  }, [showVolume]);

  useEffect(() => {
    sma20SeriesRef.current?.applyOptions({ visible: showSMA20 });
  }, [showSMA20]);

  useEffect(() => {
    sma50SeriesRef.current?.applyOptions({ visible: showSMA50 });
  }, [showSMA50]);

  // 4. PRICE LINES (Order Blocks, FVG, Liquidity Levels) updated independently of viewport
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    // Clear previous price lines
    for (const line of priceLinesRef.current) {
      try {
        candleSeries.removePriceLine(line);
      } catch {
        // Ignore if series was reset concurrently
      }
    }
    const created: IPriceLine[] = [];

    if (showOrderBlocks && activeOBs.length > 0) {
      activeOBs.slice(0, 4).forEach(ob => {
        const isBull = ob.direction === 'BULLISH_DEMAND';
        const isProv = ob.confirmationStatus === 'PROVISIONAL_INTRABAR';
        const color = isBull ? '#10b981' : '#f43f5e';
        const tag = isProv ? ' (PROV)' : '';

        created.push(candleSeries.createPriceLine({
          price: ob.high,
          color,
          lineWidth: 1,
          lineStyle: isProv ? LineStyle.Dashed : LineStyle.Solid,
          axisLabelVisible: true,
          title: `${isBull ? 'Bull OB' : 'Bear OB'}${tag} High Rs.${ob.high}`,
        }));

        created.push(candleSeries.createPriceLine({
          price: ob.meanThreshold,
          color: isBull ? '#34d399' : '#fb7185',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: `50% MT Rs.${ob.meanThreshold}`,
        }));

        created.push(candleSeries.createPriceLine({
          price: ob.low,
          color,
          lineWidth: 1,
          lineStyle: isProv ? LineStyle.Dashed : LineStyle.Solid,
          axisLabelVisible: true,
          title: `${isBull ? 'Bull OB' : 'Bear OB'}${tag} Low Rs.${ob.low}`,
        }));
      });
    }

    if (showFVG && activeOBs.length > 0) {
      activeOBs.slice(0, 3).forEach(ob => {
        if (ob.fairValueGap) {
          const fvg = ob.fairValueGap;
          const fvgStatus = fvg.status ?? (fvg.isFilled ? 'FILLED' : 'OPEN');
          const fillPct = fvg.fillPercent ?? (fvgStatus === 'FILLED' ? 100 : 0);
          const isFilledGap = fvgStatus === 'FILLED';
          const statusTag = isFilledGap
            ? 'FILLED'
            : fvgStatus === 'PARTIAL'
            ? `PARTIAL ${fillPct}%`
            : 'OPEN';
          const provTag = fvg.provisionalStatus
            ? ` | PROV ${fvg.provisionalStatus === 'FILLED' ? '100%' : `${fvg.provisionalFillPercent}%`}`
            : '';
          const highColor = isFilledGap ? '#475569' : fvgStatus === 'PARTIAL' ? '#f59e0b' : '#eab308';
          const lowColor = isFilledGap ? '#475569' : fvgStatus === 'PARTIAL' ? '#d97706' : '#ca8a04';
          const lineStyle = isFilledGap ? LineStyle.Dotted : LineStyle.Dashed;

          created.push(candleSeries.createPriceLine({
            price: fvg.high,
            color: highColor,
            lineWidth: 1,
            lineStyle,
            axisLabelVisible: !isFilledGap,
            title: `FVG ${isFilledGap ? 'Formation ' : ''}High (${statusTag}${provTag}) Rs.${fvg.high}`,
          }));
          created.push(candleSeries.createPriceLine({
            price: fvg.low,
            color: lowColor,
            lineWidth: 1,
            lineStyle,
            axisLabelVisible: !isFilledGap,
            title: `FVG ${isFilledGap ? 'Formation ' : ''}Low (${statusTag}${provTag}) Rs.${fvg.low}`,
          }));
        }
      });
    }

    if (showLiquidityLevels) {
      dailyReferenceLevels.slice(0, 2).forEach(liq => {
        created.push(candleSeries.createPriceLine({
          price: liq.price,
          color: liq.isSwept ? '#fbbf24' : '#94a3b8',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `Daily ${liq.levelType === 'PREV_DAY_HIGH' ? 'PDH' : 'PDL'} Rs.${liq.price.toFixed(2)}${liq.isSwept ? ' (SWEPT)' : ''}`,
        }));
      });

      if (isIntraday && activeLiquidityLevels.length > 0) {
        activeLiquidityLevels.slice(0, 2).forEach(liq => {
          created.push(candleSeries.createPriceLine({
            price: liq.price,
            color: liq.isSwept ? '#f59e0b' : '#38bdf8',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: `${timeframe} ${liq.levelType === 'SWING_HIGH' ? 'SH' : 'SL'} Rs.${liq.price.toFixed(2)}${liq.isSwept ? ' (SWEPT)' : ''}`,
          }));
        });
      }
    }

    priceLinesRef.current = created;
  }, [hasCandles, chartKey, activeOBs, activeLiquidityLevels, dailyReferenceLevels, showOrderBlocks, showLiquidityLevels, showFVG, timeframe, isIntraday]);

  const handleCaptureChart = () => {
    if (!chartContainerRef.current) return;
    const canvas = chartContainerRef.current.querySelector('canvas');
    if (canvas && currentStock) {
      const imgUrl = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = imgUrl;
      a.download = `${currentStock.symbol}_chart_${new Date().toISOString().split('T')[0]}.png`;
      a.click();
    }
  };

  const handleManualRefresh = () => {
    const activeCooldownUntil = Math.max(backoffUntilMsRef.current, relevantServerCooldownUntil);
    if (activeCooldownUntil > Date.now()) {
      const remainingSec = Math.max(1, Math.ceil((activeCooldownUntil - Date.now()) / 1000));
      setCandleFetchError(
        `Candle API is cooling down — next retry in ${formatCooldownDuration(remainingSec)}. Cached bars are preserved.`
      );
      return;
    }
    retryAttemptRef.current = 0;
    void loadCandles({ mode: 'incremental', forceRefresh: true, isBackground: hasCandles });
  };

  if (!currentStock) {
    return (
      <div className="bg-slate-900/60 border border-slate-800 rounded p-8 text-center text-sm text-slate-400">
        No stock data available to render charts.
      </div>
    );
  }

  const hasQuote = currentStock.dataAvailable !== false && currentStock.lastPrice > 0;
  const hasAnalytics = hasQuote && currentStock.analyticsAvailable !== false;
  const hasLtpCandleDiff = Boolean(
    hasQuote && latestCandle && Math.abs(currentStock.lastPrice - latestCandle.close) >= 0.01
  );
  const isDevelopingLast = Boolean(candleMeta?.isDevelopingLastCandle ?? latestCandle?.isDeveloping);
  const refreshLabel =
    refreshIntervalSec > 0
      ? `Prices ${refreshIntervalSec}s • Candles ${effectiveCandleRefreshSec}s`
      : 'Auto-refresh Off';

  return (
    <div className="space-y-4">
      {/* Workspace Top Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-3 border-b border-slate-800">
        <div className="flex items-center gap-4">
          {/* Symbol Selector Pill */}
          <div className="relative">
            <button
              onClick={() => setSearchOpen(!searchOpen)}
              className="flex items-center gap-2 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-white font-mono font-bold text-sm cursor-pointer transition-colors"
            >
              <span>{currentStock.symbol}</span>
              <span className="text-slate-400 font-sans text-xs">({currentStock.companyName})</span>
              <Search className="w-3.5 h-3.5 text-sky-400 ml-1" />
            </button>

            {/* Quick Switch Dropdown */}
            {searchOpen && (
              <div className="absolute left-0 top-full mt-1.5 z-50 w-72 bg-slate-950 border border-slate-800 rounded shadow-2xl p-2 space-y-2">
                <input
                  type="text"
                  placeholder="Filter symbol..."
                  value={symbolSearchText}
                  onChange={(e) => setSymbolSearchText(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-800 rounded px-2.5 py-1 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500 font-mono"
                  autoFocus
                />
                <div className="max-h-56 overflow-y-auto divide-y divide-slate-800/60 font-mono text-xs">
                  {stocks
                    .filter(s => s.symbol.toLowerCase().includes(symbolSearchText.toLowerCase()) || s.companyName.toLowerCase().includes(symbolSearchText.toLowerCase()))
                    .map(s => (
                      <button
                        key={s.symbol}
                        onClick={() => {
                          onSelectSymbol(s.symbol);
                          setSearchOpen(false);
                          setSymbolSearchText('');
                        }}
                        className="w-full py-1.5 px-2 text-left hover:bg-slate-800 flex justify-between items-center rounded transition-colors cursor-pointer"
                      >
                        <span className="font-bold text-white">{s.symbol}</span>
                        <span className={`text-[11px] tabular-nums ${s.dataAvailable !== false ? getPriceChangeColorClass(s.change) : 'text-slate-500'}`}>
                          {s.dataAvailable !== false ? formatSignedPercent(s.changePercent) : 'N/A'}
                        </span>
                      </button>
                    ))}
                </div>
              </div>
            )}
          </div>

          {/* Quick Metrics */}
          <div className="hidden sm:flex items-center gap-4 text-xs font-mono">
            <div>
              <span className="text-slate-500">{currentStock.isDemoData ? 'Simulated LTP: ' : 'LTP: '}</span>
              <PriceFlash value={hasQuote ? currentStock.lastPrice : null}>
                <span className="font-bold text-white tabular-nums">
                  {hasQuote ? formatPriceINR(currentStock.lastPrice) : 'N/A'}
                </span>
              </PriceFlash>
              {hasLtpCandleDiff && latestCandle && (
                <span
                  className="ml-1.5 text-[10px] text-slate-400 tabular-nums"
                  title="Latest broker OHLCV candle close may briefly lag LTP"
                >
                  (Bar Close {formatPriceINR(latestCandle.close)})
                </span>
              )}
              {!currentStock.isDemoData && (
                <span className={`ml-1.5 px-1.5 py-0.2 rounded text-[9px] font-bold border ${
                  !hasQuote || authExpiredActive
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                    : isStale
                    ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                    : !isMarketOpen
                    ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
                    : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                }`}>
                  {!hasQuote
                    ? 'UNAVAILABLE'
                    : authExpiredActive
                    ? 'AUTH EXPIRED'
                    : isStale
                    ? 'STALE'
                    : isHoliday
                    ? 'HOLIDAY'
                    : !isMarketOpen
                    ? 'LAST CLOSE'
                    : 'UPSTOX'}
                </span>
              )}
            </div>
            <div>
              <span className="text-slate-500">Chg: </span>
              <span className={`font-semibold tabular-nums ${hasQuote ? getPriceChangeColorClass(currentStock.change) : 'text-slate-500'}`}>
                {hasQuote ? formatSignedPercent(currentStock.changePercent) : 'N/A'}
              </span>
            </div>
            <div>
              <span className="text-slate-500">RelVol: </span>
              <span className={hasAnalytics && currentStock.relativeVolume > 0 ? 'text-sky-400 font-semibold' : 'text-slate-500'}>
                {hasAnalytics && currentStock.relativeVolume > 0 ? `${currentStock.relativeVolume}x` : 'N/A'}
              </span>
            </div>
          </div>
        </div>

        {/* Chart Actions & Timeframe */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Timeframes */}
          <div className="flex items-center gap-1 bg-slate-900 p-0.5 rounded border border-slate-800 text-xs font-mono">
            {(['15M', '1H', '4H', '1D', '1W'] as TimeFrame[]).map(tf => (
              <button
                key={tf}
                onClick={() => handleTimeframeChange(tf)}
                className={`px-2 py-1 rounded transition-colors cursor-pointer ${
                  timeframe === tf ? 'bg-sky-500 text-white font-semibold' : 'text-slate-400 hover:text-white'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <span className="text-slate-700" aria-hidden="true">|</span>

          {/* Overlays Toggles */}
          <button
            onClick={handleToggleOrderBlocks}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border transition-colors cursor-pointer ${
              showOrderBlocks
                ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800'
                : 'bg-slate-900 text-slate-500 border-slate-800'
            }`}
          >
            <Box className="w-3.5 h-3.5" />
            <span>Order Blocks</span>
          </button>

          <button
            onClick={handleToggleLiquidity}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border transition-colors cursor-pointer ${
              showLiquidityLevels
                ? 'bg-amber-950/60 text-amber-300 border-amber-800'
                : 'bg-slate-900 text-slate-500 border-slate-800'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Liquidity Levels</span>
          </button>

          <button
            onClick={handleToggleSMA}
            className={`px-2 py-1 text-xs font-mono rounded border transition-colors cursor-pointer ${
              showSMA20
                ? 'bg-sky-950/80 text-sky-300 border-sky-800'
                : 'bg-slate-900 text-slate-500 border-slate-800'
            }`}
          >
            SMA 20
          </button>

          <button
            onClick={() => setShowSMA50(!showSMA50)}
            className={`px-2 py-1 text-xs font-mono rounded border transition-colors cursor-pointer ${
              showSMA50
                ? 'bg-amber-950/80 text-amber-300 border-amber-800'
                : 'bg-slate-900 text-slate-500 border-slate-800'
            }`}
          >
            SMA 50
          </button>

          <button
            onClick={() => setShowFVG(!showFVG)}
            className={`flex items-center gap-1 px-2 py-1 text-xs font-mono rounded border transition-colors cursor-pointer ${
              showFVG
                ? 'bg-yellow-950/70 text-yellow-300 border-yellow-700'
                : 'bg-slate-900 text-slate-500 border-slate-800'
            }`}
            title="Toggle Fair Value Gap (FVG) Imbalance lines"
          >
            FVG
          </button>

          <button
            onClick={() => setZoneBasis(prev => prev === 'FULL_RANGE' ? 'BODY_ONLY' : 'FULL_RANGE')}
            className="px-2 py-1 text-xs font-mono rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white transition-colors cursor-pointer"
            title="Switch zone calculation between Full Wick range and Candle Body only"
          >
            {zoneBasis === 'FULL_RANGE' ? 'Zones: Full Wick' : 'Zones: Body Only'}
          </button>

          {isUpstoxMode && (
            <button
              onClick={handleManualRefresh}
              disabled={isLoadingCandles || isBackgroundRefreshing || cooldownRemainingSec > 0}
              className="flex items-center gap-1 px-2 py-1 text-xs font-mono rounded border border-slate-700 bg-slate-900 text-slate-200 hover:text-white hover:border-sky-500 transition-colors cursor-pointer disabled:opacity-50"
              title={
                cooldownRemainingSec > 0
                  ? `Rate-limit cooldown active (${formatCooldownDuration(cooldownRemainingSec)} remaining)`
                  : 'Revalidate chart candles from Upstox v3 (rate-limit protected)'
              }
            >
              <RefreshCw className={`w-3.5 h-3.5 ${(isLoadingCandles || isBackgroundRefreshing) ? 'animate-spin text-sky-400' : ''}`} />
              <span>{cooldownRemainingSec > 0 ? `Retry ${formatCooldownDuration(cooldownRemainingSec)}` : 'Refresh'}</span>
            </button>
          )}

          <button
            onClick={handleCaptureChart}
            className="p-1.5 text-slate-400 hover:text-white rounded bg-slate-900 border border-slate-800 transition-colors cursor-pointer"
            title="Download Chart Screenshot (PNG)"
          >
            <Camera className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Prominent Accurate Feed State & Freshness Callout */}
      {currentStock.isDemoData ? (
        <div className="flex items-center justify-between px-3 py-1.5 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-600/40 text-[11px] text-amber-950 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500 text-slate-950 uppercase shrink-0">
              DEMO DATA — NOT LIVE MARKET DATA
            </span>
            <span className="text-slate-800 dark:text-slate-300">
              Candlestick bars and indicators for {currentStock.symbol} are simulated demonstration values. Not genuine NSE execution prices.
            </span>
          </div>
          <span className="font-mono text-amber-800 dark:text-amber-400 hidden sm:inline text-[10px]">DEMO MODE</span>
        </div>
      ) : chartSeries.candles.length === 0 ? (
        <div className="flex items-center justify-between px-3 py-1.5 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-600/40 text-[11px] text-rose-950 dark:text-rose-200">
          <div className="flex items-center gap-2">
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-600 dark:bg-rose-500 text-white uppercase shrink-0">
              {isLoadingCandles ? 'LOADING CANDLES' : 'CANDLES UNAVAILABLE'}
            </span>
            <span className="text-slate-800 dark:text-slate-300">
              {isLoadingCandles
                ? `Fetching genuine ${timeframe} OHLCV candles for ${currentStock.symbol} from Upstox API v3...`
                : candleFetchError || `No genuine ${timeframe} OHLCV candles returned by Upstox API v3 for ${currentStock.symbol}. Synthetic candles are disabled.`}
            </span>
          </div>
          <span className="font-mono text-rose-800 dark:text-rose-400 hidden sm:inline text-[10px]">NO SYNTHETIC FALLBACK</span>
        </div>
      ) : (
        <div className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-1.5 rounded text-[11px] ${
          authExpiredActive
            ? 'bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-600/40 text-rose-950 dark:text-rose-200'
            : isStale
            ? 'bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-600/40 text-amber-950 dark:text-amber-200'
            : !isMarketOpen
            ? 'bg-sky-50 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-600/40 text-sky-950 dark:text-sky-200'
            : 'bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-600/40 text-emerald-950 dark:text-emerald-200'
        }`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
              authExpiredActive
                ? 'bg-rose-600 dark:bg-rose-500 text-white'
                : isStale
                ? 'bg-amber-500 text-slate-950'
                : !isMarketOpen
                ? 'bg-sky-600 dark:bg-sky-500 text-white dark:text-slate-950'
                : 'bg-emerald-600 dark:bg-emerald-500 text-white dark:text-slate-950'
            }`}>
              {authExpiredActive
                ? 'UPSTOX TOKEN EXPIRED'
                : isStale
                ? 'STALE DATA WARNING'
                : isHoliday
                ? `NSE HOLIDAY${holidayName ? ` — ${holidayName}` : ''}`
                : !isMarketOpen
                ? 'MARKET CLOSED — UPSTOX v3'
                : `UPSTOX v3 • ${refreshLabel}`}
            </span>

            <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border shrink-0 ${
              awaitingSlot || isDevelopingLast
                ? 'bg-amber-100 dark:bg-amber-500/15 text-amber-900 dark:text-amber-300 border-amber-400 dark:border-amber-500/40'
                : 'bg-slate-200 dark:bg-slate-900/70 text-slate-900 dark:text-slate-300 border-slate-400 dark:border-slate-700'
            }`}>
              {isStale ? 'LAST KNOWN BAR' : awaitingSlot ? `AWAITING ${awaitingSlot} IST BAR` : isDevelopingLast ? 'DEVELOPING BAR' : 'CONFIRMED CLOSE'}
            </span>

            <span className="text-slate-800 dark:text-slate-300">
              {awaitingSlot && <span className="text-amber-900 dark:text-amber-300 font-medium">The last bar may still change. </span>}
              {chartSeries.candles.length} {timeframe} bars
              {latestCandle?.timestamp ? ` • Broker bar: ${latestCandle.timestamp}${isIntraday ? ' IST' : ''}` : ''}
              {isUpstoxMode && (
                <span className="text-slate-700 dark:text-slate-400" title={freshness.brokerDelayNote}>
                  {` • Source: ${freshness.sourceLabel} (fetched ${freshness.upstreamTimeLabel})`}
                  {freshness.probeLabel ? ` • ${freshness.probeLabel}` : ''}
                  {awaitingSlot && freshness.awaitingElapsedLabel ? ` • +${freshness.awaitingElapsedLabel} awaiting ${awaitingSlot} IST` : ''}
                </span>
              )}
              {lastChartRefreshIST ? ` • Checked: ${lastChartRefreshIST}` : ''}
            </span>
          </div>

          <div className="flex items-center gap-2 font-mono text-[10px] shrink-0">
            {isBackgroundRefreshing && (
              <span className="text-sky-800 dark:text-sky-300 flex items-center gap-1 font-medium">
                <RefreshCw className="w-3 h-3 animate-spin" />
                Refreshing
              </span>
            )}
            {candleFetchError && (
              <span className="text-amber-900 dark:text-amber-300 flex items-center gap-1 font-medium" title={candleFetchError}>
                <AlertTriangle className="w-3 h-3" />
                Preserved last valid bars
              </span>
            )}
            <span className="text-slate-700 dark:text-slate-400">
              {isChartAutoRefreshActive
                ? `Price: ${refreshIntervalSec}s • Bar: ${effectiveCandleRefreshSec}s`
                : refreshIntervalSec === 0
                ? 'Manual refresh'
                : isMarketOpen
                ? isPageVisible ? 'Paused (backoff/auth)' : 'Paused (tab hidden)'
                : 'Polling paused'}
            </span>
          </div>
        </div>
      )}

      {/* Chart Canvas Area */}
      <div className="bg-slate-950 border border-slate-800 rounded p-2 relative">
        {chartSeries.candles.length === 0 ? (
          <div className="w-full h-[480px] flex flex-col items-center justify-center text-center px-6 space-y-2">
            <Clock className="w-6 h-6 text-slate-600" />
            <div className="text-sm font-semibold text-slate-300">
              {isLoadingCandles
                ? `Loading ${timeframe} candles for ${currentStock.symbol}...`
                : `No genuine ${timeframe} candles available from Upstox`}
            </div>
            <p className="text-xs text-slate-500 max-w-md">
              {isLoadingCandles
                ? 'Querying Upstox API v3 historical candle endpoint.'
                : 'Synthetic or daily-approximated intraday candles are never fabricated in production mode. Try selecting 1D/1W or refresh during/after NSE market hours.'}
            </p>
          </div>
        ) : (
          <div ref={chartContainerRef} className="w-full h-[480px] rounded" />
        )}

        {currentStock.isDemoData && timeframe !== '1D' && timeframe !== '1W' && activeCandles.length === 0 && (
          <div className="absolute top-4 left-4 bg-slate-900/90 border border-slate-800 px-2.5 py-1 rounded text-[11px] font-mono text-slate-400 backdrop-blur-sm">
            Intraday {timeframe} bars require genuine intraday candles and are not fabricated from daily OHLCV.
          </div>
        )}
      </div>

      {/* Active Symbol Analytical Drawer / Overlays Summary */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Detected Order Block Details for the selected timeframe */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-1.5">
              <Box className="w-4 h-4 text-sky-400" />
              Order Block Zones — {timeframe} ({activeOBs.length})
            </h3>
            <span className="text-[11px] font-mono text-slate-400">{zoneBasis === 'FULL_RANGE' ? 'Full Wick' : 'Body Only'}</span>
          </div>

          <p className="text-xs text-slate-400">
            Chart displacement requires at least 1.4× the average candle body in this window.
            The daily scanner uses 1.6×.
          </p>
          {activeOBs.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 font-sans">
              No qualifying {timeframe} order blocks currently identified within this lookback window.
            </div>
          ) : (
            <div className="space-y-2.5">
              {activeOBs.slice(0, 6).map(ob => {
                const isBull = ob.direction === 'BULLISH_DEMAND';
                const isProv = ob.confirmationStatus === 'PROVISIONAL_INTRABAR';
                return (
                  <div key={ob.id} className="p-2.5 bg-slate-950/80 border border-slate-800 rounded text-xs space-y-1 font-mono">
                    <div className="flex justify-between items-center gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className={`font-bold ${isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {isBull ? 'Bullish Demand Zone' : 'Bearish Supply Zone'}
                        </span>
                        {isProv && (
                          <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                            PROVISIONAL
                          </span>
                        )}
                      </div>
                      <span className="text-slate-400 text-[11px]">Formed: {ob.formationTime}</span>
                    </div>
                    <div className="flex justify-between text-slate-300">
                      <span>Range: Rs. {ob.low} - Rs. {ob.high}</span>
                      <span className="text-sky-400">50% MT: Rs. {ob.meanThreshold}</span>
                    </div>
                    <div className="text-[11px] text-slate-400 pt-1 border-t border-slate-900 flex justify-between">
                      <span>Displacement: {formatSignedPercent(ob.displacementPercent)}</span>
                      <span>Retests: {ob.retestCount}</span>
                      <span>Status: {ob.status}{isProv ? ' (Intrabar)' : ''}</span>
                    </div>
                    {ob.fairValueGap && (() => {
                      const fvg = ob.fairValueGap;
                      const fvgStatus = fvg.status ?? (fvg.isFilled ? 'FILLED' : 'OPEN');
                      const fillPct = fvg.fillPercent ?? (fvgStatus === 'FILLED' ? 100 : 0);
                      return (
                        <div className="text-[10px] pt-1 border-t border-slate-900 flex flex-wrap items-center justify-between gap-2 font-mono">
                          <span className="text-slate-400">FVG: Rs. {fvg.low}–{fvg.high}</span>
                          <span className={
                            fvgStatus === 'FILLED'
                              ? 'text-slate-400 line-through'
                              : fvgStatus === 'PARTIAL'
                              ? 'text-amber-200 font-semibold'
                              : 'text-yellow-300 font-semibold'
                          }>
                            {fvgStatus === 'FILLED'
                              ? 'FVG Filled'
                              : fvgStatus === 'PARTIAL'
                              ? `FVG ${fillPct}% filled`
                              : 'FVG Open'}
                            {fvg.provisionalStatus
                              ? ` (PROV ${fvg.provisionalStatus === 'FILLED' ? '100%' : `${fvg.provisionalFillPercent}%`})`
                              : ''}
                          </span>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Liquidity Reference Levels: distinguish Daily PDH/PDL from intraday swing levels */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-200 uppercase tracking-wide flex items-center gap-1.5">
              <Layers className="w-4 h-4 text-amber-400" />
              Liquidity Levels &amp; Sweeps
            </h3>
            <span className="text-[11px] font-mono text-slate-400">
              {isIntraday ? `Daily Ref + ${timeframe} Swings` : 'PDH / PDL / Swings'}
            </span>
          </div>

          <div className="space-y-2 font-mono text-xs">
            {dailyReferenceLevels.slice(0, 2).map(liq => (
              <div key={`ref-${liq.id}`} className="p-2.5 bg-slate-950/80 border border-slate-700 rounded flex justify-between items-center">
                <div>
                  <span className="font-semibold text-slate-200">
                    DAILY {liq.levelType.replace(/_/g, ' ')}
                  </span>
                  <div className="text-[11px] text-slate-400">Daily Reference • {liq.description}</div>
                </div>
                <div className="text-right">
                  <div className="text-white font-bold tabular-nums">Rs. {liq.price.toFixed(2)}</div>
                  <div className={`text-[10px] font-semibold ${liq.isSwept ? 'text-amber-400' : 'text-slate-500'}`}>
                    {liq.isSwept ? 'SWEPT' : 'UNSWEPT'}
                  </div>
                </div>
              </div>
            ))}

            {(isIntraday ? activeLiquidityLevels : activeLiquidityLevels.filter(l => l.levelType !== 'PREV_DAY_HIGH' && l.levelType !== 'PREV_DAY_LOW'))
              .slice(0, 3)
              .map(liq => (
                <div key={`tf-${liq.id}`} className="p-2.5 bg-slate-950/80 border border-slate-800 rounded flex justify-between items-center">
                  <div>
                    <span className="font-semibold text-sky-300">
                      {timeframe} {liq.levelType.replace(/_/g, ' ')}
                    </span>
                    <div className="text-[11px] text-slate-400">{liq.description}</div>
                  </div>
                  <div className="text-right">
                    <div className="text-white font-bold tabular-nums">Rs. {liq.price.toFixed(2)}</div>
                    <div className={`text-[10px] font-semibold ${liq.isSwept ? 'text-amber-400' : 'text-slate-500'}`}>
                      {liq.isSwept ? 'SWEPT' : 'UNSWEPT'}
                    </div>
                  </div>
                </div>
              ))}

            {dailyReferenceLevels.length === 0 && activeLiquidityLevels.length === 0 && (
              <div className="text-xs text-slate-500 py-4 font-sans">
                No liquidity reference levels available yet for {currentStock.symbol} ({timeframe}).
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
