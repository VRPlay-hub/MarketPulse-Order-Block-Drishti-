import { useState, useEffect, useCallback, useRef } from 'react';
import type { NavSection } from './components/layout/Sidebar.js';
import { Navbar } from './components/layout/Navbar.js';
import { Sidebar } from './components/layout/Sidebar.js';
import { RiskDisclaimerBanner } from './components/common/RiskDisclaimerBanner.js';
import { OverviewDashboard } from './components/overview/OverviewDashboard.js';
import { MarketScanner } from './components/scanner/MarketScanner.js';
import { OrderBlockScanner } from './components/orderblocks/OrderBlockScanner.js';
import { LiquidityBoard } from './components/liquidity/LiquidityBoard.js';
import { MarketXRay } from './components/xray/MarketXRay.js';
import { StockChartWorkspace } from './components/chart/StockChartWorkspace.js';
import { WatchlistManager } from './components/watchlists/WatchlistManager.js';
import { TradingJournal } from './components/journal/TradingJournal.js';
import { HistoricalAnalysis } from './components/historical/HistoricalAnalysis.js';
import { SettingsDataSources } from './components/settings/SettingsDataSources.js';
import { CsvImporterModal } from './components/importer/CsvImporterModal.js';
import { PublicOverviewModal } from './components/common/PublicOverviewModal.js';
import { AuthModal } from './components/auth/AuthModal.js';
import { LoginGate, type AuthGateStatus } from './components/auth/LoginGate.js';

import { useMemo } from 'react';
import type {
  StockQuote,
  Watchlist,
  JournalTrade,
  DataSourceType,
  OHLCVCandle,
  MarketIndexSummary
} from './types/market.js';
import {
  calculatePercentageChange,
  deriveStockAnalyticsFromCandles
} from './utils/calculations.js';
import {
  deriveSectorsFromStocks,
  getMarketSessionInfo,
  isQuoteEligibleForAnalytics,
  markIndicesStaleAfterRefreshFailure,
  markQuotesStaleAfterRefreshFailure,
  mergeStockQuotesPreservingCandles,
  resolveCollectionFeedState,
  type MarketFeedState
} from './utils/marketFormat.js';
import {
  computeBackoffDelayMs,
  loadIsolatedDiagnosticMode,
  loadSavedRefreshInterval,
  normalizeSessionLifecycleState,
  resolveRefreshSchedule,
  resolveSessionTransition,
  saveIsolatedDiagnosticMode,
  saveRefreshInterval,
  shouldRevalidateSessionBoundary,
  type SessionLifecycleState
} from './utils/marketSync.ts';
import { createTabCoordinator } from './utils/tabCoordinator.ts';
import type { SharedCandleUpdate } from './components/chart/StockChartWorkspace.js';
import { resolveCanonicalSymbol } from './data/trackedUniverse.ts';
import {
  initializeAuth,
  subscribeAuth,
  signOutUser,
  type AppUser
} from './services/authService.ts';
import {
  getUserWatchlists,
  saveUserWatchlists,
  deleteUserWatchlist,
  getUserTrades,
  saveUserTrade,
  deleteUserTrade,
  getUserChartPreferences,
  saveUserChartPreferences,
  type UserChartPreferences
} from './services/persistenceService.ts';
import { testConnection } from './services/firebase.ts';
import {
  fetchMarketQuotes,
  fetchMarketSnapshot,
  fetchMarketSession,
  verifyOwnerAccess,
  setOnAuthFailureHandler,
  ApiAuthError,
  MarketApiError,
  type MarketSnapshotClient,
  type ProviderClientStatus,
  type MarketSessionStatusClient
} from './services/marketDataClient.ts';

const COMPLETED_DAILY_CACHE_PREFIX = 'mp_completed_daily_candles_';

interface StoredDailyCandleCache {
  istDateISO: string;
  entries: Record<string, OHLCVCandle[]>;
}

function loadOwnerCompletedDailyCandles(uid: string | null, istDateISO: string): Record<string, OHLCVCandle[]> {
  if (!uid || typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(`${COMPLETED_DAILY_CACHE_PREFIX}${uid}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredDailyCandleCache;
    if (!parsed || parsed.istDateISO !== istDateISO || typeof parsed.entries !== 'object') {
      return {};
    }
    return parsed.entries || {};
  } catch {
    return {};
  }
}

function saveOwnerCompletedDailyCandles(
  uid: string | null,
  istDateISO: string,
  quotes: StockQuote[]
): void {
  if (!uid || typeof window === 'undefined' || !window.localStorage) return;
  try {
    const existing = loadOwnerCompletedDailyCandles(uid, istDateISO);
    let updated = false;
    for (const q of quotes) {
      if (q.isDemoData !== false || !q.candlesAvailable || !Array.isArray(q.candles1D) || q.candles1D.length < 2) {
        continue;
      }
      // Strictly cache ONLY completed historical daily bars (never developing current-day bars)
      const completed = q.candles1D.filter(c => !c.isDeveloping && c.timestamp && c.timestamp < istDateISO);
      if (completed.length >= 2) {
        existing[q.symbol] = completed.slice(-80);
        updated = true;
      }
    }
    if (updated) {
      const payload: StoredDailyCandleCache = { istDateISO, entries: existing };
      window.localStorage.setItem(`${COMPLETED_DAILY_CACHE_PREFIX}${uid}`, JSON.stringify(payload));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors safely
  }
}

function clearAllOwnerCompletedDailyCandles(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const toDelete: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(COMPLETED_DAILY_CACHE_PREFIX)) {
        toDelete.push(k);
      }
    }
    for (const k of toDelete) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage errors safely
  }
}

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  // A support link must enter isolation before authorization can start the initial snapshot.
  const [startIsolated] = useState(() =>
    loadIsolatedDiagnosticMode() ||
    (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('diagnostics') === 'isolated')
  );
  const [currentSection, setCurrentSection] = useState<NavSection>(startIsolated ? 'settings' : 'overview');
  const [activeSymbol, setActiveSymbol] = useState<string>('RELIANCE');
  const [stocks, setStocks] = useState<StockQuote[]>([]);
  const [indices, setIndices] = useState<MarketIndexSummary[]>([]);
  const [dataSource, setDataSource] = useState<DataSourceType>('DEMO_SYNTHETIC');
  const [lastTickTime, setLastTickTime] = useState<string | undefined>(undefined);
  const [providerStatus, setProviderStatus] = useState<ProviderClientStatus | null>(null);
  // Remember chart throttling even when the next quote comes from another Worker.
  const [chartBlockedUntil, setChartBlockedUntil] = useState(0);
  const [feedState, setFeedState] = useState<MarketFeedState>('DEMO_MODE');
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<number>(() => loadSavedRefreshInterval());
  const [isDiagnosticMode, setIsDiagnosticMode] = useState<boolean>(startIsolated);
  const isDiagnosticModeRef = useRef<boolean>(isDiagnosticMode);
  isDiagnosticModeRef.current = isDiagnosticMode;
  const refreshSchedule = useMemo(() => resolveRefreshSchedule(refreshIntervalSec), [refreshIntervalSec]);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isPageVisible, setIsPageVisible] = useState<boolean>(
    typeof document !== 'undefined' ? !document.hidden : true
  );
  const [sessionStatus, setSessionStatus] = useState<MarketSessionStatusClient | null>(null);
  const [clockSessionState, setClockSessionState] = useState<SessionLifecycleState>(() =>
    normalizeSessionLifecycleState(getMarketSessionInfo().sessionState)
  );
  const [isUpstoxAuthExpired, setIsUpstoxAuthExpired] = useState<boolean>(false);
  const isHydratingRef = useRef<boolean>(false);
  const snapshotInFlightRef = useRef<boolean>(false);
  const snapshotAbortRef = useRef<AbortController | null>(null);
  const snapshotBackoffUntilMsRef = useRef<number>(0);
  const snapshotRetryAttemptRef = useRef<number>(0);
  const candleRateLimitUntilMsRef = useRef<number>(0);
  const intradayRateLimitUntilMsRef = useRef<number>(0);
  const activeSymbolRef = useRef<string>(activeSymbol);
  activeSymbolRef.current = activeSymbol;
  const analyticsLastRecalcMsRef = useRef<number>(0);
  const tabCoordinatorRef = useRef<ReturnType<typeof createTabCoordinator<MarketSnapshotClient, OHLCVCandle>> | null>(null);
  const dataEpochRef = useRef<number>(0);
  const prevEffectiveSessionRef = useRef<SessionLifecycleState>(clockSessionState);
  const prevClockDateISORef = useRef<string>(getMarketSessionInfo().istDateISO);
  const prevClockStateRef = useRef<SessionLifecycleState>(clockSessionState);
  const sessionStatusRef = useRef<MarketSessionStatusClient | null>(null);
  sessionStatusRef.current = sessionStatus;
  const openRecheckAttemptsRef = useRef<number>(0);
  const closeReconcileTimerRef = useRef<number | null>(null);
  const prevVisibleAppRef = useRef<boolean>(isPageVisible);

  const handleUpstoxAuthExpired = useCallback(() => {
    setIsUpstoxAuthExpired(true);
    setFeedState('AUTH_EXPIRED');
  }, []);

  const candleUpdateListenersRef = useRef<Set<(update: SharedCandleUpdate) => void>>(new Set());

  const handleBroadcastCandleUpdate = useCallback((update: SharedCandleUpdate) => {
    tabCoordinatorRef.current?.broadcastCandleUpdate(update);
  }, []);

  const handleSubscribeCandleUpdates = useCallback((cb: (update: SharedCandleUpdate) => void) => {
    candleUpdateListenersRef.current.add(cb);
    return () => {
      candleUpdateListenersRef.current.delete(cb);
    };
  }, []);

  const handleChangeRefreshInterval = useCallback((nextSec: number) => {
    const saved = saveRefreshInterval(nextSec);
    setRefreshIntervalSec(saved);
  }, []);

  const handleToggleDiagnosticMode = useCallback((nextEnabled: boolean) => {
    if (!nextEnabled) {
      const url = new URL(window.location.href);
      if (url.searchParams.get('diagnostics') === 'isolated') {
        url.searchParams.delete('diagnostics');
        window.history.replaceState(window.history.state, '', url);
      }
    }
    saveIsolatedDiagnosticMode(nextEnabled);
    isDiagnosticModeRef.current = nextEnabled;
    setIsDiagnosticMode(nextEnabled);
    if (nextEnabled) {
      // Cancel in-flight snapshot requests and halt hydration queues immediately
      dataEpochRef.current += 1;
      snapshotAbortRef.current?.abort();
      snapshotAbortRef.current = null;
      snapshotInFlightRef.current = false;
      isHydratingRef.current = false;
      setIsRefreshing(false);
      setCandleLoadState(prev => ({ ...prev, isHydrating: false }));
      if (closeReconcileTimerRef.current !== null) {
        window.clearTimeout(closeReconcileTimerRef.current);
        closeReconcileTimerRef.current = null;
      }
    }
  }, []);
  const [candleLoadState, setCandleLoadState] = useState<{
    isHydrating: boolean;
    total: number;
    loaded: number;
    failed: number;
    failedSymbols: string[];
  }>({ isHydrating: false, total: 0, loaded: 0, failed: 0, failedSymbols: [] });

  // Authentication & Persistence State (fail closed until server verifies Google ID token)
  const [currentUser, setCurrentUser] = useState<AppUser | null>(null);
  const [authGateStatus, setAuthGateStatus] = useState<AuthGateStatus>('initializing');
  const [authErrorMessage, setAuthErrorMessage] = useState<string | null>(null);
  const [isCloudConnected, setIsCloudConnected] = useState<boolean>(false);
  const [watchlists, setWatchlists] = useState<Watchlist[]>([]);
  const [trades, setTrades] = useState<JournalTrade[]>([]);
  const [chartPreferences, setChartPreferences] = useState<UserChartPreferences | undefined>(undefined);

  // Track which UID has been verified to avoid duplicate verification calls
  const verifiedUidRef = useRef<string | null>(null);
  const activeVerifyIdRef = useRef<number>(0);

  // Modals
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isImporterOpen, setIsImporterOpen] = useState(false);
  const [isGuideOpen, setIsGuideOpen] = useState(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  // Immediately clear all private state when signed out or unauthorized
  const clearPrivateState = useCallback(() => {
    dataEpochRef.current += 1;
    isHydratingRef.current = false;
    snapshotAbortRef.current?.abort();
    snapshotInFlightRef.current = false;
    snapshotBackoffUntilMsRef.current = 0;
    snapshotRetryAttemptRef.current = 0;
    candleRateLimitUntilMsRef.current = 0;
    intradayRateLimitUntilMsRef.current = 0;
    setChartBlockedUntil(0);
    openRecheckAttemptsRef.current = 0;
    if (closeReconcileTimerRef.current !== null) {
      window.clearTimeout(closeReconcileTimerRef.current);
      closeReconcileTimerRef.current = null;
    }
    analyticsLastRecalcMsRef.current = 0;
    clearAllOwnerCompletedDailyCandles();
    setStocks([]);
    setIndices([]);
    setWatchlists([]);
    setTrades([]);
    setChartPreferences(undefined);
    setLastTickTime(undefined);
    setProviderStatus(null);
    setFeedState('DEMO_MODE');
    setDataSource('DEMO_SYNTHETIC');
    setCandleLoadState({ isHydrating: false, total: 0, loaded: 0, failed: 0, failedSymbols: [] });
    setSessionStatus(null);
    setIsUpstoxAuthExpired(false);
    setIsCloudConnected(false);
    setIsAuthModalOpen(false);
    setIsImporterOpen(false);
    verifiedUidRef.current = null;
  }, []);

  // Load partitioned user data from Cloud Firestore only after authorization succeeds
  const loadUserData = useCallback(async (user: AppUser) => {
    const uid = user.uid;
    const isCloud = user.provider === 'firebase-google';

    try {
      const userWls = await getUserWatchlists(uid, isCloud);
      setWatchlists(userWls || []);

      const userTrades = await getUserTrades(uid, isCloud);
      setTrades(userTrades || []);

      const prefs = await getUserChartPreferences(uid, isCloud);
      if (prefs) {
        setChartPreferences(prefs);
        if (prefs.defaultSymbol) {
          setActiveSymbol(resolveCanonicalSymbol(prefs.defaultSymbol));
        }
      }
    } catch (err) {
      console.error('Error loading partitioned user records:', err);
    }
  }, []);

  // Progressively hydrate genuine Upstox daily candles in conservative, active-symbol-first batches.
  // Stops immediately when historical_candles enters cooldown so we never burst 24 requests into HTTP 429.
  const hydrateAllCandlesBounded = useCallback(async (
    initialQuotes: StockQuote[],
    targetSymbolsOverride?: string[]
  ) => {
    if (isDiagnosticModeRef.current) return;
    if (isHydratingRef.current) return;
    if (initialQuotes.length === 0) return;
    if (initialQuotes.every(q => q.isDemoData === true)) return;
    if (isUpstoxAuthExpired || candleRateLimitUntilMsRef.current > Date.now()) {
      return;
    }

    const epochAtStart = dataEpochRef.current;
    const rawCandidates = targetSymbolsOverride
      ? initialQuotes.filter(q => targetSymbolsOverride.includes(q.symbol))
      : initialQuotes.filter(q => q.dataAvailable !== false && !q.candlesAvailable);

    if (rawCandidates.length === 0) return;

    // Prioritize currently viewed activeSymbol first so the user's chart/metrics hydrate immediately
    const prioritySymbol = resolveCanonicalSymbol(activeSymbolRef.current);
    const candidates = [...rawCandidates].sort((a, b) => {
      if (a.symbol === prioritySymbol && b.symbol !== prioritySymbol) return -1;
      if (b.symbol === prioritySymbol && a.symbol !== prioritySymbol) return 1;
      return 0;
    });

    isHydratingRef.current = true;
    const batchSize = 4;
    const totalTracked = initialQuotes.length;
    const failedSymbols: string[] = [];

    setCandleLoadState({
      isHydrating: true,
      total: totalTracked,
      loaded: initialQuotes.filter(q => q.candlesAvailable === true).length,
      failed: 0,
      failedSymbols: []
    });

    try {
      for (let offset = 0; offset < candidates.length; offset += batchSize) {
        if (epochAtStart !== dataEpochRef.current) return;
        if (candleRateLimitUntilMsRef.current > Date.now()) {
          // Cooldown became active — stop immediately without sending remaining batches
          failedSymbols.push(...candidates.slice(offset).map(c => c.symbol));
          break;
        }

        const sliceSymbols = candidates.slice(offset, offset + batchSize).map(s => s.symbol);
        try {
          const hydrated = await fetchMarketQuotes(sliceSymbols, {
            hydrateCandles: true,
            batchOffset: 0,
            batchLimit: batchSize
          });
          if (epochAtStart !== dataEpochRef.current) return;

          if (hydrated && hydrated.length > 0) {
            let batchLoadedCount = 0;
            for (const item of hydrated) {
              if (item.candlesAvailable) {
                batchLoadedCount += 1;
              } else {
                failedSymbols.push(item.symbol);
              }
            }
            const istDateISO = sessionStatusRef.current?.istDateISO ?? getMarketSessionInfo().istDateISO;
            saveOwnerCompletedDailyCandles(verifiedUidRef.current, istDateISO, hydrated);

            setStocks(prev => {
              const merged = mergeStockQuotesPreservingCandles(
                prev,
                hydrated,
                p =>
                  deriveStockAnalyticsFromCandles({
                    ...p,
                    nowMs: Date.now(),
                    sessionState: sessionStatusRef.current?.state ?? getMarketSessionInfo().sessionState,
                    istDateISO
                  })
              );
              const loadedCount = merged.filter(s => s.candlesAvailable === true).length;
              setCandleLoadState({
                isHydrating: offset + batchSize < candidates.length && batchLoadedCount > 0,
                total: merged.length,
                loaded: loadedCount,
                failed: failedSymbols.length,
                failedSymbols: [...failedSymbols]
              });
              return merged;
            });

            // If an entire batch returned zero candles (likely upstream 429 cooldown or outage), stop immediately
            if (batchLoadedCount === 0) {
              failedSymbols.push(...candidates.slice(offset + batchSize).map(c => c.symbol));
              break;
            }
          } else {
            failedSymbols.push(...sliceSymbols);
            break;
          }
        } catch (batchErr) {
          if (batchErr instanceof ApiAuthError) {
            throw batchErr;
          }
          if (batchErr instanceof MarketApiError && batchErr.status === 429) {
            const delayMs = computeBackoffDelayMs(0, {
              retryAfterSeconds: batchErr.retryAfterSeconds ?? null,
              baseDelayMs: 60000
            });
            candleRateLimitUntilMsRef.current = Math.max(candleRateLimitUntilMsRef.current, Date.now() + delayMs);
            failedSymbols.push(...candidates.slice(offset).map(c => c.symbol));
            break;
          }
          failedSymbols.push(...sliceSymbols);
          setCandleLoadState(prev => ({
            ...prev,
            failed: failedSymbols.length,
            failedSymbols: [...failedSymbols]
          }));
        }

        // Conservative inter-batch pacing between 4-symbol slices to avoid burst throttling
        if (offset + batchSize < candidates.length) {
          await new Promise(resolve => window.setTimeout(resolve, 250));
        }
      }
    } catch (err) {
      if (!(err instanceof ApiAuthError)) {
        console.warn('Progressive candle hydration interrupted:', err);
      }
    } finally {
      isHydratingRef.current = false;
      if (epochAtStart === dataEpochRef.current) {
        setCandleLoadState(prev => ({
          ...prev,
          isHydrating: false,
          failed: failedSymbols.length,
          failedSymbols: [...failedSymbols]
        }));
      }
    }
  }, [isUpstoxAuthExpired]);

  // Applies a combined market snapshot (either fetched directly or received from leader tab via BroadcastChannel)
  const applyMarketSnapshot = useCallback((
    snapshot: MarketSnapshotClient,
    options: { allowHydration?: boolean; isPeriodicTick?: boolean } = {}
  ) => {
    const status = snapshot.status;
    const latestIndices = snapshot.indices || [];
    const latestQuotes = snapshot.quotes || [];

    setProviderStatus(status);
    setIsUpstoxAuthExpired(Boolean(status?.authExpired));
    if (status?.rateLimitUntilMs && status.rateLimitUntilMs > Date.now()) {
      snapshotBackoffUntilMsRef.current = Math.max(snapshotBackoffUntilMsRef.current, status.rateLimitUntilMs);
    } else if (!status?.lastError) {
      snapshotRetryAttemptRef.current = 0;
      if (snapshotBackoffUntilMsRef.current <= Date.now()) {
        snapshotBackoffUntilMsRef.current = 0;
      }
    }
    if (status?.candleRateLimitUntilMs && status.candleRateLimitUntilMs > Date.now()) {
      candleRateLimitUntilMsRef.current = Math.max(candleRateLimitUntilMsRef.current, status.candleRateLimitUntilMs);
    } else if (status && !status.candleRateLimitUntilMs && candleRateLimitUntilMsRef.current <= Date.now()) {
      candleRateLimitUntilMsRef.current = 0;
    }
    if (status?.intradayRateLimitUntilMs && status.intradayRateLimitUntilMs > Date.now()) {
      intradayRateLimitUntilMsRef.current = Math.max(intradayRateLimitUntilMsRef.current, status.intradayRateLimitUntilMs);
    } else if (status && !status.intradayRateLimitUntilMs && intradayRateLimitUntilMsRef.current <= Date.now()) {
      intradayRateLimitUntilMsRef.current = 0;
    }
    if (snapshot.session) {
      setSessionStatus(prev => ({
        state: snapshot.session.state,
        sessionState: snapshot.session.sessionState,
        isOpen: snapshot.session.isOpen,
        isWeekend: snapshot.session.isWeekend,
        isHoliday: snapshot.session.isHoliday,
        holidayName: snapshot.session.holidayName,
        istDateISO: snapshot.session.istDateISO,
        istTimeDisplay: snapshot.session.istTimeDisplay,
        istFullDisplay: snapshot.session.istFullDisplay,
        source: snapshot.session.source,
        checkedAtIST: snapshot.session.checkedAtIST,
        nextPollHintMs: prev?.nextPollHintMs ?? 120000
      }));
    }
    if (status?.lastTickTime) {
      setLastTickTime(status.lastTickTime);
    }

    const isUpstoxProvider = status?.providerId === 'upstox';
    const nextDataSource: DataSourceType = isUpstoxProvider ? 'LIVE_UPSTOX' : 'DEMO_SYNTHETIC';
    setDataSource(nextDataSource);

    if (latestIndices.length > 0) {
      setIndices(latestIndices);
    }

    if (latestQuotes.length > 0) {
      // Multi-rate optimisation: recalculate candle-derived analytical scores every ~analyticsSec (30s in 5s mode)
      // while updating LTP, % change, day range, and volume on every 5s tick.
      const nowMs = Date.now();
      const analyticsIntervalMs = Math.max(30000, refreshSchedule.analyticsSec * 1000 || 30000);
      const shouldRecalcAnalytics =
        !options.isPeriodicTick ||
        analyticsLastRecalcMsRef.current === 0 ||
        nowMs - analyticsLastRecalcMsRef.current >= analyticsIntervalMs;

      if (shouldRecalcAnalytics) {
        analyticsLastRecalcMsRef.current = nowMs;
      }

      const markPreservedStale = (existing: StockQuote, incoming: StockQuote): StockQuote => ({
        ...existing,
        // Preserve last genuine price ONLY with explicit stale/unavailable flags & original timestamp
        feedStatus: 'STALE',
        dataAvailable: false,
        analyticsAvailable: false,
        serverCheckedAt: incoming.serverCheckedAt || existing.serverCheckedAt,
        analyticsNotice: incoming.analyticsNotice || 'Quote refresh failed — showing last genuine price (stale).'
      });

      // Restore completed daily candles from owner-scoped client cache when Worker isolate is cold
      const effectiveIstDateISO = snapshot.session?.istDateISO ?? sessionStatusRef.current?.istDateISO ?? getMarketSessionInfo().istDateISO;
      const cachedDailyMap = isUpstoxProvider
        ? loadOwnerCompletedDailyCandles(verifiedUidRef.current, effectiveIstDateISO)
        : {};
      const enrichedQuotes = isUpstoxProvider
        ? latestQuotes.map(q => {
            if (q.candlesAvailable || q.isDemoData !== false || q.dataAvailable === false) return q;
            const cachedBars = cachedDailyMap[q.symbol];
            if (!Array.isArray(cachedBars) || cachedBars.length < 2) return q;
            return {
              ...q,
              candles1D: cachedBars,
              candlesAvailable: true,
              candleCount: cachedBars.length
            };
          })
        : latestQuotes;

      if (isUpstoxProvider) {
        saveOwnerCompletedDailyCandles(verifiedUidRef.current, effectiveIstDateISO, latestQuotes);
      }

      let mergedSnapshot: StockQuote[] = enrichedQuotes;
      setStocks(prev => {
        const prevMap = new Map(prev.map(s => [s.symbol, s]));
        if (shouldRecalcAnalytics || prev.length === 0) {
          const baseMerged = mergeStockQuotesPreservingCandles(
            prev,
            enrichedQuotes,
            p =>
              deriveStockAnalyticsFromCandles({
                ...p,
                nowMs,
                sessionState: snapshot.session?.state ?? sessionStatusRef.current?.state ?? getMarketSessionInfo().sessionState,
                istDateISO: effectiveIstDateISO
              })
          );
          mergedSnapshot = baseMerged.map(item => {
            if (item.dataAvailable === false) {
              const existing = prevMap.get(item.symbol);
              if (existing && existing.lastPrice > 0 && existing.isDemoData === false) {
                return markPreservedStale(existing, item);
              }
            }
            return item;
          });
          return mergedSnapshot;
        }
        // Lightweight price-only merge between 30s analytical recalc windows (preserves existing scores/OBs/candles)
        mergedSnapshot = enrichedQuotes.map(q => {
          const existing = prevMap.get(q.symbol);
          if (q.dataAvailable === false) {
            if (existing && existing.lastPrice > 0 && existing.isDemoData === false) {
              return markPreservedStale(existing, q);
            }
            return q;
          }
          if (!existing || !existing.candlesAvailable) {
            return q;
          }
          const qEligible = isQuoteEligibleForAnalytics(q);
          return {
            ...existing,
            lastPrice: q.lastPrice,
            previousClose: q.previousClose,
            open: q.open,
            dayHigh: q.dayHigh,
            dayLow: q.dayLow,
            change: q.change,
            changePercent: q.changePercent,
            volume: q.volume,
            dataAvailable: true,
            analyticsAvailable: qEligible ? existing.candlesAvailable : false,
            analyticsNotice: q.analyticsNotice || existing.analyticsNotice,
            feedStatus: q.feedStatus,
            lastUpdated: q.lastUpdated,
            marketTimestamp: q.marketTimestamp,
            serverCheckedAt: q.serverCheckedAt
          };
        });
        return mergedSnapshot;
      });

      if (isUpstoxProvider) {
        const allUnavailable = latestQuotes.every(q => q.dataAvailable === false);
        const candleCooling = candleRateLimitUntilMsRef.current > Date.now();
        const candlesLoadedCount = mergedSnapshot.filter(q => q.candlesAvailable === true).length;
        if (allUnavailable && !status?.authExpired) {
          setFeedState('DATA_UNAVAILABLE');
        } else {
          const resolved = resolveCollectionFeedState({
            dataSource: nextDataSource,
            stocks: mergedSnapshot,
            indices: latestIndices,
            feedState: status?.feedState,
            authExpired: Boolean(status?.authExpired),
            candleRateLimited: candleCooling,
            manualMode: refreshIntervalSec === 0,
            candlesLoadedCount,
            isPollingActive:
              refreshIntervalSec > 0 &&
              Boolean(snapshot.session ? snapshot.session.isOpen : getMarketSessionInfo().isOpen)
          });
          setFeedState(resolved);

          const missingCandles = mergedSnapshot.filter(q => q.dataAvailable !== false && !q.candlesAvailable);
          setCandleLoadState(prev => ({
            ...prev,
            total: mergedSnapshot.length,
            loaded: candlesLoadedCount
          }));
          if (!isDiagnosticModeRef.current && options.allowHydration && missingCandles.length > 0 && !candleCooling && !status?.authExpired) {
            void hydrateAllCandlesBounded(mergedSnapshot, missingCandles.map(q => q.symbol));
          }
        }
      } else {
        setFeedState('DEMO_MODE');
        setCandleLoadState({ isHydrating: false, total: latestQuotes.length, loaded: latestQuotes.length, failed: 0, failedSymbols: [] });
      }
    } else if (isUpstoxProvider) {
      setFeedState('DATA_UNAVAILABLE');
    } else {
      setFeedState('DEMO_MODE');
    }
  }, [hydrateAllCandlesBounded, refreshIntervalSec, refreshSchedule.analyticsSec]);

  // Fetch protected market snapshot (1 Worker invocation, 1 batched Upstox call for 24 equities + 3 indices)
  const loadProtectedMarketData = useCallback(async (
    forceRefresh = false,
    options: { isPeriodicTick?: boolean } = {}
  ) => {
    // Block all automatic & snapshot fetches while Isolated Diagnostic Mode is enabled
    if (isDiagnosticModeRef.current) {
      return;
    }
    // Prevent overlapping polling requests & respect upstream 429 cooldown
    if (options.isPeriodicTick && snapshotInFlightRef.current) {
      return;
    }
    if (options.isPeriodicTick && snapshotBackoffUntilMsRef.current > Date.now()) {
      return;
    }

    if (forceRefresh && snapshotAbortRef.current) {
      snapshotAbortRef.current.abort();
    }

    const controller = new AbortController();
    snapshotAbortRef.current = controller;
    snapshotInFlightRef.current = true;

    const epochAtStart = options.isPeriodicTick ? dataEpochRef.current : ++dataEpochRef.current;
    if (!options.isPeriodicTick) {
      isHydratingRef.current = false;
      setIsRefreshing(true);
    }

    try {
      const snapshot = await fetchMarketSnapshot(undefined, {
        forceRefresh,
        signal: controller.signal
      });

      if (controller.signal.aborted || epochAtStart !== dataEpochRef.current) return;

      if (!snapshot.status?.rateLimitUntilMs || snapshot.status.rateLimitUntilMs <= Date.now()) {
        snapshotBackoffUntilMsRef.current = 0;
        snapshotRetryAttemptRef.current = 0;
      }

      applyMarketSnapshot(snapshot, {
        allowHydration: !options.isPeriodicTick || forceRefresh,
        isPeriodicTick: Boolean(options.isPeriodicTick)
      });

      // Broadcast snapshot to any open follower tabs so they avoid duplicate upstream requests
      tabCoordinatorRef.current?.broadcastSnapshot(snapshot);
    } catch (err) {
      if (controller.signal.aborted || err instanceof ApiAuthError) {
        return; // Global auth failure handler locks the screen or abort was intentional
      }
      const checkedAt = getMarketSessionInfo().istFullDisplay;
      const failureReason =
        err instanceof MarketApiError && err.status === 429
          ? 'Rate limited during quote refresh — showing last genuine price (stale).'
          : err instanceof MarketApiError && (err.status === 401 || err.status === 403)
          ? 'Broker authentication failed — showing last genuine price (stale).'
          : 'Snapshot refresh failed — showing last genuine price (stale).';

      if (err instanceof MarketApiError && err.status === 429) {
        const delayMs = computeBackoffDelayMs(snapshotRetryAttemptRef.current++, {
          retryAfterSeconds: err.retryAfterSeconds ?? null,
          baseDelayMs: 15000,
          maxDelayMs: 300000
        });
        snapshotBackoffUntilMsRef.current = Date.now() + delayMs;
        setStocks(prev => markQuotesStaleAfterRefreshFailure(prev, failureReason, checkedAt));
        setIndices(prev => markIndicesStaleAfterRefreshFailure(prev, checkedAt));
        setFeedState(prev => (prev === 'DEMO_MODE' || prev === 'CSV_DATASET' || prev === 'MARKET_CLOSED' ? prev : 'STALE_DATA'));
      } else if (err instanceof MarketApiError && (err.status === 401 || err.status === 403)) {
        setIsUpstoxAuthExpired(true);
        setStocks(prev => markQuotesStaleAfterRefreshFailure(prev, failureReason, checkedAt));
        setIndices(prev => markIndicesStaleAfterRefreshFailure(prev, checkedAt));
        setFeedState('AUTH_EXPIRED');
      } else {
        const delayMs = computeBackoffDelayMs(snapshotRetryAttemptRef.current++, {
          baseDelayMs: 10000,
          maxDelayMs: 60000
        });
        snapshotBackoffUntilMsRef.current = Date.now() + delayMs;
        setStocks(prev => markQuotesStaleAfterRefreshFailure(prev, failureReason, checkedAt));
        setIndices(prev => markIndicesStaleAfterRefreshFailure(prev, checkedAt));
        setFeedState(prev => (prev === 'DEMO_MODE' || prev === 'CSV_DATASET' || prev === 'MARKET_CLOSED' ? prev : 'STALE_DATA'));
      }
      console.error('Failed to load market snapshot:', err);
    } finally {
      snapshotInFlightRef.current = false;
      if (!options.isPeriodicTick && epochAtStart === dataEpochRef.current) {
        setIsRefreshing(false);
      }
    }
  }, [applyMarketSnapshot]);

  // A cold isolated boot has no snapshot. Restore the normal initial load on explicit exit.
  const wasIsolated = useRef(isDiagnosticMode);
  useEffect(() => {
    const justExited = wasIsolated.current && !isDiagnosticMode;
    wasIsolated.current = isDiagnosticMode;
    if (justExited && authGateStatus === 'authorized' && !providerStatus &&
        dataSource !== 'CSV_UPLOADED' && !isUpstoxAuthExpired && !snapshotInFlightRef.current) {
      void loadProtectedMarketData();
    }
  }, [isDiagnosticMode, authGateStatus, providerStatus, dataSource, isUpstoxAuthExpired, loadProtectedMarketData]);

  // Verify signed-in Google user against backend /api/market/auth/verify
  const runServerAuthorization = useCallback(async (user: AppUser) => {
    const verifyId = ++activeVerifyIdRef.current;
    setAuthGateStatus('verifying');
    setAuthErrorMessage(null);

    try {
      await verifyOwnerAccess();
      if (verifyId !== activeVerifyIdRef.current) return;

      verifiedUidRef.current = user.uid;
      setAuthGateStatus('authorized');
      setAuthErrorMessage(null);

      // Load Firestore connectivity, protected market data, and user records in parallel
      testConnection().then(status => {
        if (verifyId === activeVerifyIdRef.current) {
          setIsCloudConnected(status);
        }
      });
      // Read persisted diagnostic mode synchronously before triggering initial market data fetches
      const diagnosticActiveOnBoot = isDiagnosticModeRef.current || loadIsolatedDiagnosticMode();
      if (diagnosticActiveOnBoot) {
        isDiagnosticModeRef.current = true;
        setIsDiagnosticMode(true);
        await loadUserData(user);
      } else {
        await Promise.all([
          loadProtectedMarketData(),
          loadUserData(user)
        ]);
      }
    } catch (err) {
      if (verifyId !== activeVerifyIdRef.current) return;

      clearPrivateState();
      if (err instanceof ApiAuthError) {
        if (err.status === 401) {
          await signOutUser();
          setAuthGateStatus('signed_out');
          setAuthErrorMessage(err.message);
        } else if (err.status === 403) {
          setAuthGateStatus('unauthorized');
          setAuthErrorMessage(err.message);
        } else {
          setAuthGateStatus('error');
          setAuthErrorMessage(err.message);
        }
      } else {
        setAuthGateStatus('error');
        setAuthErrorMessage(
          err instanceof Error ? err.message : 'Unable to verify authorization with the server.'
        );
      }
    }
  }, [clearPrivateState, loadProtectedMarketData, loadUserData]);

  // Register global API auth-failure handler (locks UI on any 401/403/503)
  useEffect(() => {
    setOnAuthFailureHandler((status, message) => {
      clearPrivateState();
      if (status === 401) {
        signOutUser().finally(() => {
          setAuthGateStatus('signed_out');
          setAuthErrorMessage(message);
        });
      } else if (status === 403) {
        setAuthGateStatus('unauthorized');
        setAuthErrorMessage(message);
      } else {
        setAuthGateStatus('error');
        setAuthErrorMessage(message);
      }
    });

    return () => {
      setOnAuthFailureHandler(null);
    };
  }, [clearPrivateState]);

  // Initialize and subscribe to Firebase Auth state changes
  useEffect(() => {
    const unsubInit = initializeAuth();
    const unsubSub = subscribeAuth((user, isReady) => {
      if (!isReady) {
        setAuthGateStatus('initializing');
        return;
      }

      setCurrentUser(user);

      if (!user) {
        activeVerifyIdRef.current += 1;
        clearPrivateState();
        setAuthGateStatus('signed_out');
        return;
      }

      if (verifiedUidRef.current !== user.uid) {
        runServerAuthorization(user);
      }
    });

    return () => {
      unsubInit();
      unsubSub();
    };
  }, [clearPrivateState, runServerAuthorization]);

  // Track browser tab visibility so polling pauses when hidden
  useEffect(() => {
    const onVisibilityChange = () => {
      setIsPageVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // Multi-tab polling coordinator: strictly enabled ONLY for authorized, visible tabs with polling enabled
  // so unauthorized, Off, or inactive tabs can never steal the leader lease.
  const canParticipateInTabCoordination =
    authGateStatus === 'authorized' &&
    dataSource === 'LIVE_UPSTOX' &&
    refreshIntervalSec > 0 &&
    isPageVisible &&
    !isUpstoxAuthExpired &&
    !isDiagnosticMode;

  useEffect(() => {
    const coordinator = createTabCoordinator<MarketSnapshotClient, OHLCVCandle>({
      enabled: canParticipateInTabCoordination
    });
    tabCoordinatorRef.current = coordinator;
    const unsubscribe = coordinator.subscribeSnapshots((snapshot) => {
      if (authGateStatus === 'authorized') {
        applyMarketSnapshot(snapshot, { allowHydration: false, isPeriodicTick: true });
      }
    });
    const unsubscribeCandles = coordinator.subscribeCandleUpdates((update) => {
      if (authGateStatus === 'authorized') {
        const shared: SharedCandleUpdate = {
          chartKey: update.chartKey,
          candles: update.candles,
          meta: (update.meta ?? null) as SharedCandleUpdate['meta']
        };
        for (const listener of candleUpdateListenersRef.current) {
          listener(shared);
        }
      }
    });
    return () => {
      unsubscribe();
      unsubscribeCandles();
      coordinator.release();
      tabCoordinatorRef.current = null;
    };
  }, [authGateStatus, canParticipateInTabCoordination, applyMarketSnapshot]);

  // Effective session lifecycle combining official Upstox status/holidays with local IST clock transitions
  // Never declares market open purely from local clock when official Upstox status reports HOLIDAY/CLOSED for today.
  const todayISTISO = getMarketSessionInfo().istDateISO;
  const isOfficialFreshForToday = Boolean(sessionStatus && sessionStatus.istDateISO === todayISTISO);
  const effectiveSessionState: SessionLifecycleState = isOfficialFreshForToday
    ? sessionStatus!.state
    : clockSessionState;
  const isMarketOpen = effectiveSessionState === 'MARKET_OPEN';

  // Automatic polling/session fetches are strictly disabled when refreshIntervalSec === 0 (Off) or in Isolated Diagnostic Mode
  const autoSessionEnabled =
    authGateStatus === 'authorized' &&
    dataSource === 'LIVE_UPSTOX' &&
    refreshIntervalSec > 0 &&
    isPageVisible &&
    !isUpstoxAuthExpired &&
    !isDiagnosticMode;

  // Lightweight 15s session clock check for 09:15 open, 15:30 close, and overnight date rollover boundaries.
  // Immediately revalidates /api/market/session?refresh=1 on boundary crossings while respecting confirmed holidays.
  useEffect(() => {
    const checkSession = () => {
      const info = getMarketSessionInfo();
      const nextLocal = normalizeSessionLifecycleState(info.sessionState);
      const nextDateISO = info.istDateISO;
      const official = sessionStatusRef.current;

      const boundary = shouldRevalidateSessionBoundary({
        prevClockState: prevClockStateRef.current,
        nextClockState: nextLocal,
        prevIstDateISO: prevClockDateISORef.current,
        nextIstDateISO: nextDateISO,
        officialIsHoliday: official?.isHoliday,
        officialDateISO: official?.istDateISO
      });

      prevClockStateRef.current = nextLocal;
      prevClockDateISORef.current = nextDateISO;
      setClockSessionState(prev => (prev === nextLocal ? prev : nextLocal));

      if (!autoSessionEnabled) return;

      if (boundary.shouldRevalidate) {
        openRecheckAttemptsRef.current = 0;
        fetchMarketSession({ forceRefresh: true })
          .then(s => setSessionStatus(s))
          .catch(() => {
            // Retain existing official status safely on transient error
          });
      } else if (
        nextLocal === 'MARKET_OPEN' &&
        official?.istDateISO === nextDateISO &&
        !official.isHoliday &&
        official.state !== 'MARKET_OPEN' &&
        openRecheckAttemptsRef.current < 12
      ) {
        // Bounded short-interval retry around 09:15 IST while awaiting broker confirmation of open
        openRecheckAttemptsRef.current += 1;
        fetchMarketSession({ forceRefresh: true })
          .then(s => setSessionStatus(s))
          .catch(() => {});
      }
    };
    checkSession();
    const clockTimer = window.setInterval(checkSession, 15000);
    return () => window.clearInterval(clockTimer);
  }, [autoSessionEnabled]);

  // Refresh official /api/market/session during pre-open or near close (disabled when Off or hidden)
  useEffect(() => {
    if (!autoSessionEnabled) return;
    const pollMs = effectiveSessionState === 'PRE_OPEN' ? 60000 : isMarketOpen ? 120000 : 300000;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchMarketSession()
        .then(s => setSessionStatus(s))
        .catch(() => {
          // Keep fallback state silently on transient status check error
        });
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [autoSessionEnabled, effectiveSessionState, isMarketOpen]);

  // React to open/close transitions cleanly (with bounded +60s close reconciliation)
  useEffect(() => {
    const transition = resolveSessionTransition(prevEffectiveSessionRef.current, effectiveSessionState);
    prevEffectiveSessionRef.current = effectiveSessionState;

    if (authGateStatus !== 'authorized' || dataSource !== 'LIVE_UPSTOX' || isUpstoxAuthExpired || refreshIntervalSec === 0 || isDiagnosticMode) {
      return;
    }

    if (transition === 'BECAME_OPEN') {
      openRecheckAttemptsRef.current = 0;
      if (closeReconcileTimerRef.current !== null) {
        window.clearTimeout(closeReconcileTimerRef.current);
        closeReconcileTimerRef.current = null;
      }
      void loadProtectedMarketData(true);
    } else if (transition === 'BECAME_CLOSED') {
      void loadProtectedMarketData(true);
      if (closeReconcileTimerRef.current !== null) {
        window.clearTimeout(closeReconcileTimerRef.current);
      }
      closeReconcileTimerRef.current = window.setTimeout(() => {
        closeReconcileTimerRef.current = null;
        if (!document.hidden) {
          void loadProtectedMarketData(true);
        }
      }, 60000);
    }
  }, [effectiveSessionState, authGateStatus, dataSource, isUpstoxAuthExpired, refreshIntervalSec, isDiagnosticMode, loadProtectedMarketData]);

  // Cleanup close reconciliation timer on unmount or when switching to Off
  useEffect(() => {
    return () => {
      if (closeReconcileTimerRef.current !== null) {
        window.clearTimeout(closeReconcileTimerRef.current);
        closeReconcileTimerRef.current = null;
      }
    };
  }, [refreshIntervalSec]);

  // Immediate refresh when returning from hidden tab to visible during active market hours
  useEffect(() => {
    const wasVisible = prevVisibleAppRef.current;
    prevVisibleAppRef.current = isPageVisible;

    if (
      !wasVisible &&
      isPageVisible &&
      authGateStatus === 'authorized' &&
      dataSource === 'LIVE_UPSTOX' &&
      isMarketOpen &&
      refreshIntervalSec > 0 &&
      !isUpstoxAuthExpired &&
      !isDiagnosticMode
    ) {
      void loadProtectedMarketData(false);
    }
  }, [isPageVisible, authGateStatus, dataSource, isMarketOpen, refreshIntervalSec, isUpstoxAuthExpired, isDiagnosticMode, loadProtectedMarketData]);

  // Periodic quote refresh strictly during NSE market hours when tab is visible, Upstox is configured & credentials valid
  const isPollingEligible =
    authGateStatus === 'authorized' &&
    dataSource === 'LIVE_UPSTOX' &&
    refreshIntervalSec > 0 &&
    isPageVisible &&
    isMarketOpen &&
    !isUpstoxAuthExpired &&
    !isDiagnosticMode;

  useEffect(() => {
    if (!isPollingEligible) return;
    const timer = window.setInterval(() => {
      if (document.hidden || isUpstoxAuthExpired) return;
      if (snapshotBackoffUntilMsRef.current > Date.now()) return;
      // Only the elected visible leader tab polls /api/market/snapshot; follower tabs receive via BroadcastChannel
      const coordinator = tabCoordinatorRef.current;
      if (coordinator && !coordinator.tryAcquireLeadership()) {
        return;
      }
      void loadProtectedMarketData(false, { isPeriodicTick: true });
    }, refreshIntervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [isPollingEligible, refreshIntervalSec, isUpstoxAuthExpired, loadProtectedMarketData]);

  // Dynamic sectors derived strictly from eligible active stocks list (never hardcoded MOCK_SECTORS in production)
  const derivedSectors = useMemo(
    () => deriveSectorsFromStocks(stocks, { isMarketOpen: Boolean(sessionStatus?.isOpen) }),
    [stocks, sessionStatus?.isOpen]
  );

  // Derive genuine displayed market timestamp — never show "Awaiting first quote" when valid quotes/indices exist
  const candleDeadline = Math.max(chartBlockedUntil, providerStatus?.candleRateLimitUntilMs ?? 0,
    providerStatus?.intradayRateLimitUntilMs ?? 0);
  const displayFeedState: MarketFeedState = candleDeadline > Date.now() &&
    ['LIVE_QUOTES','LIVE_QUOTES_WITH_ANALYTICS','PERIODICALLY_REFRESHED','CONNECTED_UPSTOX'].includes(feedState)
    ? 'LIVE_QUOTES_CANDLES_RATE_LIMITED' : feedState;

  const effectiveLastMarketTimestamp = useMemo(() => {
    const raw = providerStatus?.lastTickTime || lastTickTime;
    if (raw && raw !== 'Awaiting first quote' && raw !== 'Unavailable') {
      return raw;
    }
    const newestStock = stocks
      .filter(s => s.dataAvailable !== false && s.lastUpdated && s.lastUpdated !== 'Unavailable' && s.lastUpdated !== 'Timestamp unavailable')
      .sort((a, b) => (b.marketTimestamp || '').localeCompare(a.marketTimestamp || ''))[0];
    if (newestStock?.lastUpdated) return newestStock.lastUpdated;

    const newestIndex = indices
      .filter(i => i.dataAvailable !== false && i.lastUpdated && i.lastUpdated !== 'Unavailable' && i.lastUpdated !== 'Timestamp unavailable')
      .sort((a, b) => (b.marketTimestamp || '').localeCompare(a.marketTimestamp || ''))[0];
    if (newestIndex?.lastUpdated) return newestIndex.lastUpdated;

    return raw;
  }, [providerStatus?.lastTickTime, lastTickTime, stocks, indices]);

  const handleRetryFailedCandles = useCallback(() => {
    if (isDiagnosticModeRef.current || candleRateLimitUntilMsRef.current > Date.now() || isUpstoxAuthExpired) {
      return;
    }
    if (candleLoadState.failedSymbols.length > 0 && stocks.length > 0) {
      void hydrateAllCandlesBounded(stocks, candleLoadState.failedSymbols);
    } else if (stocks.length > 0) {
      const missing = stocks.filter(q => q.dataAvailable !== false && !q.candlesAvailable).map(q => q.symbol);
      if (missing.length > 0) {
        void hydrateAllCandlesBounded(stocks, missing);
      }
    }
  }, [candleLoadState.failedSymbols, hydrateAllCandlesBounded, isUpstoxAuthExpired, stocks]);

  // Sync theme with HTML root class
  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [theme]);

  // Navigate to Stock Chart with selected stock (resolving legacy aliases like TATAMOTORS -> TMPV)
  const handleSelectStock = (symbol: string) => {
    setActiveSymbol(resolveCanonicalSymbol(symbol));
    setCurrentSection('chart');
  };

  // Watchlist handlers with authenticated user persistence
  const handleCreateWatchlist = async (name: string) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    const newWl: Watchlist = {
      id: `wl-${Date.now()}`,
      name,
      symbols: [],
      createdAt: new Date().toISOString().split('T')[0]
    };
    const updated = [...watchlists, newWl];
    setWatchlists(updated);
    await saveUserWatchlists(currentUser.uid, updated, true);
  };

  const handleDeleteWatchlist = async (id: string) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    const updated = watchlists.filter(w => w.id !== id);
    setWatchlists(updated);
    await deleteUserWatchlist(currentUser.uid, id, true);
  };

  const handleAddSymbolToWatchlist = async (watchlistId: string, symbol: string) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    const updated = watchlists.map(w => {
      if (w.id === watchlistId && !w.symbols.includes(symbol)) {
        return { ...w, symbols: [...w.symbols, symbol] };
      }
      return w;
    });
    setWatchlists(updated);
    await saveUserWatchlists(currentUser.uid, updated, true);
  };

  const handleRemoveSymbolFromWatchlist = async (watchlistId: string, symbol: string) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    const updated = watchlists.map(w => {
      if (w.id === watchlistId) {
        return { ...w, symbols: w.symbols.filter(s => s !== symbol) };
      }
      return w;
    });
    setWatchlists(updated);
    await saveUserWatchlists(currentUser.uid, updated, true);
  };

  // Journal handlers with authenticated user persistence and calculations
  const handleAddTrade = async (newTrade: JournalTrade) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    try {
      const persisted = await saveUserTrade(currentUser.uid, newTrade, true);
      setTrades(prev => [persisted, ...prev]);
    } catch (err) {
      console.error('Failed to persist trade:', err);
      setTrades(prev => [newTrade, ...prev]);
    }
  };

  const handleDeleteTrade = async (id: string) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    try {
      await deleteUserTrade(currentUser.uid, id, true);
    } catch (err) {
      console.error('Failed to delete trade from database:', err);
    }
    setTrades(prev => prev.filter(t => t.id !== id));
  };

  // Chart Preferences persistence
  const handleSavePreferences = async (partialPrefs: Partial<UserChartPreferences>) => {
    if (!currentUser || authGateStatus !== 'authorized') return;
    try {
      const saved = await saveUserChartPreferences(currentUser.uid, partialPrefs, true);
      setChartPreferences(saved);
    } catch (err) {
      console.error('Failed to save chart preferences:', err);
    }
  };

  // CSV Import Success
  const handleImportSuccess = (symbol: string, candles: OHLCVCandle[]) => {
    if (candles.length < 2) return;

    const latest = candles[candles.length - 1];
    const previous = candles[candles.length - 2];
    const change = Number((latest.close - previous.close).toFixed(2));
    const changePercent = calculatePercentageChange(latest.close, previous.close);
    const analytics = deriveStockAnalyticsFromCandles({
      symbol,
      currentVolume: latest.volume,
      changePercent,
      candles
    });

    const newStock: StockQuote = {
      symbol,
      companyName: `${symbol} (Custom CSV Import)`,
      sector: 'Custom Upload',
      marketCapCr: 0,
      lastPrice: latest.close,
      previousClose: previous.close,
      open: latest.open,
      dayHigh: latest.high,
      dayLow: latest.low,
      change,
      changePercent,
      volume: latest.volume,
      avgVolume20D: analytics.avgVolume20D,
      relativeVolume: analytics.relativeVolume,
      volatilityPercent: analytics.volatilityPercent,
      trend: analytics.trend,
      bias: analytics.bias,
      score: analytics.score,
      activeOrderBlocks: analytics.activeOrderBlocks,
      liquidityLevels: analytics.liquidityLevels,
      candles1D: candles,
      isDemoData: false,
      dataAvailable: true,
      analyticsAvailable: analytics.analyticsAvailable,
      candlesAvailable: analytics.candlesAvailable,
      candleCount: analytics.candleCount,
      analyticsNotice: analytics.analyticsNotice,
      feedStatus: 'HISTORICAL',
      dataSource: 'Custom CSV Import'
    };

    setStocks(prev => [newStock, ...prev.filter(s => s.symbol !== symbol)]);
    setDataSource('CSV_UPLOADED');
    setFeedState('CSV_DATASET');
    setActiveSymbol(symbol);
    setCurrentSection('chart');
  };

  const handleResetData = () => {
    setActiveSymbol('RELIANCE');
    setDataSource('DEMO_SYNTHETIC');
    if (currentUser && authGateStatus === 'authorized') {
      loadProtectedMarketData();
      loadUserData(currentUser);
    }
  };

  // ==================== OWNER-ONLY ACCESS GATE ====================
  // Never render dashboard, market data, analytics, watchlists, or journal prior to server verification.
  if (authGateStatus !== 'authorized' || !currentUser) {
    return (
      <LoginGate
        status={authGateStatus}
        errorMessage={authErrorMessage}
        currentUser={currentUser}
        onRetryVerification={() => {
          if (currentUser) {
            runServerAuthorization(currentUser);
          }
        }}
      />
    );
  }

  return (
    <div className={`min-h-screen ${theme === 'dark' ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'} flex flex-col font-sans selection:bg-sky-500 selection:text-white`}>
      {/* Isolated Diagnostic Mode Banner */}
      {isDiagnosticMode && (
        <div className="bg-amber-950/80 border-b border-amber-600/60 px-4 py-2 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2 py-0.5 rounded bg-amber-500 text-slate-950 font-bold text-[10px] uppercase">
              Isolated Diagnostic Mode
            </span>
            <span>
              Automatic quote polling, chart polling, 24-symbol hydration, and auto status probes are paused. Only explicit isolated tests may run.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentSection('settings')}
              className="px-2.5 py-1 rounded bg-slate-900/80 hover:bg-slate-800 border border-amber-500/40 text-amber-200 font-medium cursor-pointer"
            >
              Open Diagnostics
            </button>
            <button
              type="button"
              onClick={() => handleToggleDiagnosticMode(false)}
              className="px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold cursor-pointer"
            >
              Exit Diagnostic Mode
            </button>
          </div>
        </div>
      )}

      {/* Risk Notice Banner */}
      {!isDiagnosticMode && <RiskDisclaimerBanner
        dataSource={dataSource}
        feedState={displayFeedState}
        lastTickTime={effectiveLastMarketTimestamp}
        serverCheckedAt={providerStatus?.serverCheckedAt}
        isPollingActive={isPollingEligible}
        refreshIntervalSec={refreshIntervalSec}
        rateLimitUntilMs={providerStatus?.rateLimitUntilMs ?? null}
        candleRateLimitUntilMs={candleDeadline}
      />}

      {/* Top Navbar */}
      <Navbar
        isDiagnosticMode={isDiagnosticMode}
        theme={theme}
        onToggleTheme={() => setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
        indices={indices}
        dataSource={dataSource}
        feedState={displayFeedState}
        rateLimitUntilMs={providerStatus?.rateLimitUntilMs ?? null}
        candleRateLimitUntilMs={candleDeadline}
        currentUser={currentUser}
        onOpenAuth={() => setIsAuthModalOpen(true)}
        onOpenImporter={() => setIsImporterOpen(true)}
        onOpenGuide={() => setIsGuideOpen(true)}
        onToggleMobileMenu={() => setIsMobileMenuOpen(prev => !prev)}
      />

      {/* Main Workspace Frame */}
      <div className="flex-1 flex overflow-hidden">
        {/* Sidebar */}
        <Sidebar
          currentSection={currentSection}
          onSelectSection={(section) => setCurrentSection(section)}
          isOpenMobile={isMobileMenuOpen}
          onCloseMobile={() => setIsMobileMenuOpen(false)}
          activeSymbol={activeSymbol}
        />

        {/* Dynamic Viewport */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
          <div className="max-w-7xl mx-auto">
            {currentSection === 'overview' && (
              <OverviewDashboard
                indices={indices}
                stocks={stocks}
                sectors={derivedSectors}
                watchlists={watchlists}
                recentTrades={trades}
                dataSource={dataSource}
                feedState={displayFeedState}
                lastMarketTimestamp={effectiveLastMarketTimestamp}
                serverCheckedAt={providerStatus?.serverCheckedAt}
                isRefreshing={isRefreshing}
                candleLoadState={candleLoadState}
                onRetryCandles={handleRetryFailedCandles}
                onManualRefresh={() => void loadProtectedMarketData(true)}
                onSelectStock={handleSelectStock}
                onNavigate={(sec) => setCurrentSection(sec)}
                onOpenImporter={() => setIsImporterOpen(true)}
              />
            )}

            {currentSection === 'scanner' && (
              <MarketScanner
                stocks={stocks}
                watchlists={watchlists}
                onSelectStock={handleSelectStock}
                onAddToWatchlist={handleAddSymbolToWatchlist}
              />
            )}

            {currentSection === 'orderblocks' && (
              <OrderBlockScanner
                stocks={stocks}
                onSelectStock={handleSelectStock}
              />
            )}

            {currentSection === 'liquidity' && (
              <LiquidityBoard
                stocks={stocks}
                onSelectStock={handleSelectStock}
              />
            )}

            {currentSection === 'xray' && (
              <MarketXRay
                sectors={derivedSectors}
                stocks={stocks}
                onSelectStock={handleSelectStock}
              />
            )}

            {currentSection === 'chart' && (
              <StockChartWorkspace
                stocks={stocks}
                selectedSymbol={activeSymbol}
                onSelectSymbol={(sym) => setActiveSymbol(sym)}
                preferences={chartPreferences}
                onSavePreferences={handleSavePreferences}
                refreshIntervalSec={refreshIntervalSec}
                candleRefreshIntervalSec={refreshSchedule.candleSec}
                marketSessionState={effectiveSessionState}
                isHoliday={Boolean(sessionStatus?.isHoliday || providerStatus?.isHoliday)}
                holidayName={sessionStatus?.holidayName || providerStatus?.holidayName}
                isPageVisible={isPageVisible}
                isUpstoxAuthExpired={isUpstoxAuthExpired}
                isDiagnosticMode={isDiagnosticMode}
                rateLimitUntilMs={providerStatus?.rateLimitUntilMs ?? null}
                onChartRateLimit={until => setChartBlockedUntil(prev => Math.max(prev, until))}
                candleRateLimitUntilMs={Math.max(chartBlockedUntil, providerStatus?.candleRateLimitUntilMs ?? 0)}
                intradayRateLimitUntilMs={providerStatus?.intradayRateLimitUntilMs ?? null}
                onUpstoxAuthExpired={handleUpstoxAuthExpired}
                onBroadcastCandleUpdate={handleBroadcastCandleUpdate}
                subscribeCandleUpdates={handleSubscribeCandleUpdates}
              />
            )}

            {currentSection === 'watchlists' && (
              <WatchlistManager
                watchlists={watchlists}
                stocks={stocks}
                currentUser={currentUser}
                onSelectStock={handleSelectStock}
                onCreateWatchlist={handleCreateWatchlist}
                onDeleteWatchlist={handleDeleteWatchlist}
                onRemoveSymbol={handleRemoveSymbolFromWatchlist}
                onAddSymbol={handleAddSymbolToWatchlist}
              />
            )}

            {currentSection === 'journal' && (
              <TradingJournal
                trades={trades}
                stocks={stocks}
                currentUser={currentUser}
                onAddTrade={handleAddTrade}
                onDeleteTrade={handleDeleteTrade}
                onSelectStock={handleSelectStock}
              />
            )}

            {currentSection === 'historical' && (
              <HistoricalAnalysis
                stocks={stocks}
                onSelectStock={handleSelectStock}
              />
            )}

            {currentSection === 'settings' && (
              <SettingsDataSources
                dataSource={dataSource}
                refreshIntervalSec={refreshIntervalSec}
                onChangeRefreshInterval={handleChangeRefreshInterval}
                isPollingActive={isPollingEligible}
                lastMarketTimestamp={effectiveLastMarketTimestamp}
                rateLimitUntilMs={providerStatus?.rateLimitUntilMs ?? null}
                candleRateLimitUntilMs={candleDeadline}
                candleLoadState={candleLoadState}
                isDiagnosticMode={isDiagnosticMode}
                onToggleDiagnosticMode={handleToggleDiagnosticMode}
                onRetryCandles={handleRetryFailedCandles}
                onOpenImporter={() => setIsImporterOpen(true)}
                onResetData={handleResetData}
              />
            )}
          </div>
        </main>
      </div>

      {/* Authentication & User Account Modal */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        currentUser={currentUser}
        isCloudConnected={isCloudConnected}
        onUserChanged={(user) => {
          if (!user) {
            clearPrivateState();
            setCurrentUser(null);
            setAuthGateStatus('signed_out');
          } else {
            setCurrentUser(user);
            runServerAuthorization(user);
          }
        }}
      />

      {/* CSV Import Modal */}
      <CsvImporterModal
        isOpen={isImporterOpen}
        onClose={() => setIsImporterOpen(false)}
        onImportSuccess={handleImportSuccess}
      />

      {/* Public Overview & Platform Guide Modal */}
      <PublicOverviewModal
        isOpen={isGuideOpen}
        onClose={() => setIsGuideOpen(false)}
      />
    </div>
  );
}
