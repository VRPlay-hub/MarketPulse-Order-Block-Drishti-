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
  resolveCollectionFeedState,
  type MarketFeedState
} from './utils/marketFormat.js';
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
  fetchMarketIndices,
  fetchProviderStatus,
  verifyOwnerAccess,
  setOnAuthFailureHandler,
  ApiAuthError,
  type ProviderClientStatus
} from './services/marketDataClient.ts';

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [currentSection, setCurrentSection] = useState<NavSection>('overview');
  const [activeSymbol, setActiveSymbol] = useState<string>('RELIANCE');
  const [stocks, setStocks] = useState<StockQuote[]>([]);
  const [indices, setIndices] = useState<MarketIndexSummary[]>([]);
  const [dataSource, setDataSource] = useState<DataSourceType>('DEMO_SYNTHETIC');
  const [lastTickTime, setLastTickTime] = useState<string | undefined>(undefined);
  const [providerStatus, setProviderStatus] = useState<ProviderClientStatus | null>(null);
  const [feedState, setFeedState] = useState<MarketFeedState>('DEMO_MODE');
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<number>(30);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isPageVisible, setIsPageVisible] = useState<boolean>(
    typeof document !== 'undefined' ? !document.hidden : true
  );
  const isHydratingRef = useRef<boolean>(false);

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
    setStocks([]);
    setIndices([]);
    setWatchlists([]);
    setTrades([]);
    setChartPreferences(undefined);
    setLastTickTime(undefined);
    setProviderStatus(null);
    setFeedState('DEMO_MODE');
    setDataSource('DEMO_SYNTHETIC');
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
          setActiveSymbol(prefs.defaultSymbol);
        }
      }
    } catch (err) {
      console.error('Error loading partitioned user records:', err);
    }
  }, []);

  // Progressively hydrate genuine Upstox daily candles for all 24 tracked securities in bounded batches
  // (keeps every Cloudflare Worker invocation well under the 50 subrequest limit)
  const hydrateAllCandlesBounded = useCallback(async (initialQuotes: StockQuote[]) => {
    if (isHydratingRef.current) return;
    if (initialQuotes.every(q => q.isDemoData === true)) return;
    if (initialQuotes.every(q => q.candlesAvailable === true)) return;

    isHydratingRef.current = true;
    const batchSize = 8;
    try {
      for (let offset = 0; offset < initialQuotes.length; offset += batchSize) {
        const slice = initialQuotes.slice(offset, offset + batchSize);
        if (slice.every(q => q.candlesAvailable === true)) continue;
        const hydrated = await fetchMarketQuotes(undefined, {
          hydrateCandles: true,
          batchOffset: offset,
          batchLimit: batchSize
        });
        if (hydrated && hydrated.length > 0) {
          setStocks(hydrated);
        }
      }
    } catch (err) {
      if (!(err instanceof ApiAuthError)) {
        console.warn('Progressive candle hydration interrupted:', err);
      }
    } finally {
      isHydratingRef.current = false;
    }
  }, []);

  // Fetch protected market data from backend after authorization succeeds
  const loadProtectedMarketData = useCallback(async (forceRefresh = false) => {
    setIsRefreshing(true);
    try {
      const [status, latestIndices, latestQuotes] = await Promise.all([
        fetchProviderStatus(),
        fetchMarketIndices(),
        fetchMarketQuotes(undefined, { forceRefresh })
      ]);

      setProviderStatus(status);
      if (status?.lastTickTime) {
        setLastTickTime(status.lastTickTime);
      }

      const isUpstoxProvider = status?.providerId === 'upstox' && status?.isConfigured;
      const nextDataSource: DataSourceType = isUpstoxProvider ? 'LIVE_UPSTOX' : 'DEMO_SYNTHETIC';
      setDataSource(nextDataSource);

      if (latestIndices && latestIndices.length > 0) {
        setIndices(latestIndices);
      }

      if (latestQuotes && latestQuotes.length > 0) {
        setStocks(latestQuotes);
        if (isUpstoxProvider) {
          const allUnavailable = latestQuotes.every(q => q.dataAvailable === false);
          if (allUnavailable) {
            setFeedState('DATA_UNAVAILABLE');
          } else {
            const resolved = resolveCollectionFeedState({
              dataSource: nextDataSource,
              stocks: latestQuotes,
              indices: latestIndices || [],
              feedState: status?.feedState,
              isPollingActive: refreshIntervalSec > 0 && getMarketSessionInfo().isOpen
            });
            setFeedState(resolved);
            // Trigger bounded real candle hydration for any uncached securities
            if (latestQuotes.some(q => q.dataAvailable !== false && !q.candlesAvailable)) {
              void hydrateAllCandlesBounded(latestQuotes);
            }
          }
        } else {
          setFeedState('DEMO_MODE');
        }
      } else if (isUpstoxProvider) {
        setFeedState('DATA_UNAVAILABLE');
      } else {
        setFeedState('DEMO_MODE');
      }
    } catch (err) {
      if (err instanceof ApiAuthError) {
        return; // Global auth failure handler locks the screen
      }
      console.error('Failed to load market data:', err);
    } finally {
      setIsRefreshing(false);
    }
  }, [hydrateAllCandlesBounded, refreshIntervalSec]);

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
      await Promise.all([
        loadProtectedMarketData(),
        loadUserData(user)
      ]);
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

  // Periodic quote refresh strictly during NSE market hours when tab is visible and Upstox is configured
  const isPollingEligible =
    authGateStatus === 'authorized' &&
    dataSource === 'LIVE_UPSTOX' &&
    refreshIntervalSec > 0 &&
    isPageVisible &&
    getMarketSessionInfo().isOpen;

  useEffect(() => {
    if (!isPollingEligible) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && getMarketSessionInfo().isOpen) {
        void loadProtectedMarketData(false);
      }
    }, refreshIntervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [isPollingEligible, refreshIntervalSec, loadProtectedMarketData]);

  // Dynamic sectors derived strictly from active stocks list (never hardcoded MOCK_SECTORS in production)
  const derivedSectors = useMemo(() => deriveSectorsFromStocks(stocks), [stocks]);

  // Sync theme with HTML root class
  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [theme]);

  // Navigate to Stock Chart with selected stock
  const handleSelectStock = (symbol: string) => {
    setActiveSymbol(symbol);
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
      {/* Risk Notice Banner */}
      <RiskDisclaimerBanner
        dataSource={dataSource}
        feedState={feedState}
        lastTickTime={lastTickTime}
        serverCheckedAt={providerStatus?.serverCheckedAt}
        isPollingActive={isPollingEligible}
      />

      {/* Top Navbar */}
      <Navbar
        theme={theme}
        onToggleTheme={() => setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
        indices={indices}
        dataSource={dataSource}
        feedState={feedState}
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
                feedState={feedState}
                lastMarketTimestamp={providerStatus?.lastTickTime}
                serverCheckedAt={providerStatus?.serverCheckedAt}
                isRefreshing={isRefreshing}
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
                onChangeRefreshInterval={setRefreshIntervalSec}
                isPollingActive={isPollingEligible}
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
