import {
  TrendingUp,
  TrendingDown,
  Box,
  ArrowRight,
  RefreshCw
} from 'lucide-react';
import type {
  StockQuote,
  MarketIndexSummary,
  SectorSummary,
  Watchlist,
  JournalTrade,
  DataSourceType
} from '../../types/market.js';
import { DataSourceStatus } from '../common/DataSourceStatus.js';
import { PriceFlash } from '../common/PriceFlash.tsx';
import {
  calculateMarketBreadthAndSentiment,
  formatPriceINR,
  formatSignedNumber,
  formatSignedPercent,
  getFeedStateDisplay,
  getPriceChangeColorClass,
  isQuoteEligibleForAnalytics,
  isStockEligibleForActionableRanking,
  isStockEligibleForDeepAnalytics,
  type MarketFeedState
} from '../../utils/marketFormat.js';

interface OverviewDashboardProps {
  indices: MarketIndexSummary[];
  stocks: StockQuote[];
  sectors: SectorSummary[];
  watchlists: Watchlist[];
  recentTrades: JournalTrade[];
  dataSource?: DataSourceType;
  feedState?: MarketFeedState;
  lastMarketTimestamp?: string;
  serverCheckedAt?: string;
  isRefreshing?: boolean;
  candleLoadState?: {
    isHydrating: boolean;
    total: number;
    loaded: number;
    failed: number;
    failedSymbols: string[];
  };
  onRetryCandles?: () => void;
  onManualRefresh?: () => void;
  onSelectStock: (symbol: string) => void;
  onNavigate: (section: any) => void;
  onOpenImporter: () => void;
}

export function OverviewDashboard({
  indices,
  stocks,
  sectors,
  watchlists,
  recentTrades,
  dataSource = 'DEMO_SYNTHETIC',
  feedState,
  lastMarketTimestamp,
  serverCheckedAt,
  isRefreshing = false,
  candleLoadState,
  onRetryCandles,
  onManualRefresh,
  onSelectStock,
  onNavigate,
  onOpenImporter
}: OverviewDashboardProps) {
  const effectiveFeedState: MarketFeedState = feedState
    ? feedState
    : dataSource === 'CSV_UPLOADED'
    ? 'CSV_DATASET'
    : dataSource === 'LIVE_UPSTOX'
    ? 'CONNECTED_UPSTOX'
    : 'DEMO_MODE';
  const feedDisplay = getFeedStateDisplay(effectiveFeedState);

  const lastUpdatedTime =
    lastMarketTimestamp ||
    stocks.find(s => s.lastUpdated && s.lastUpdated !== 'Unavailable')?.lastUpdated ||
    indices.find(i => i.lastUpdated && i.lastUpdated !== 'Unavailable')?.lastUpdated ||
    'Unavailable';

  const breadth = calculateMarketBreadthAndSentiment(stocks);
  const quotedStocks = stocks.filter(s => isQuoteEligibleForAnalytics(s));
  const analyzedStocks = quotedStocks.filter(s => isStockEligibleForDeepAnalytics(s));
  const actionableStocks = quotedStocks.filter(s => isStockEligibleForActionableRanking(s));

  const bullishStocks = actionableStocks
    .filter(s => s.bias === 'BULLISH')
    .sort((a, b) => b.score.totalScore - a.score.totalScore);
  const bearishStocks = actionableStocks
    .filter(s => s.bias === 'BEARISH')
    .sort((a, b) => a.score.totalScore - b.score.totalScore);

  const totalForBars = Math.max(1, breadth.withQuotes);
  const completeBiasCount = breadth.bullishBias + breadth.neutralBias + breadth.bearishBias;
  const totalForBiasBars = Math.max(1, completeBiasCount);

  // Flatten recent order blocks strictly from stocks with genuine/available analytics
  const allOrderBlocks = analyzedStocks
    .flatMap(s => s.activeOrderBlocks)
    .sort((a, b) => b.formationTime.localeCompare(a.formationTime))
    .slice(0, 6);

  const defaultWatchlist = watchlists.find(w => w.isDefault) || watchlists[0];
  const watchlistQuotes = defaultWatchlist ? stocks.filter(s => defaultWatchlist.symbols.includes(s.symbol)) : [];

  return (
    <div className="space-y-6">
      {/* Header and Filter strip */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-white">Indian Market Intelligence Dashboard</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Rule-based OHLCV zone detection, liquidity reference levels &amp; tracked NSE universe breadth
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onManualRefresh && (
            <button
              type="button"
              onClick={onManualRefresh}
              disabled={isRefreshing}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 transition cursor-pointer disabled:opacity-50"
              title="Refresh market quotes from backend proxy"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
            </button>
          )}
          <DataSourceStatus
            dataSource={dataSource}
            feedState={effectiveFeedState}
            lastUpdated={lastUpdatedTime}
            serverCheckedAt={serverCheckedAt}
            onOpenImporter={onOpenImporter}
          />
        </div>
      </div>

      {/* Prominent Feed State Callout */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg border text-xs ${
          feedDisplay.tone === 'emerald'
            ? 'bg-emerald-950/40 border-emerald-600/40 text-emerald-200'
            : feedDisplay.tone === 'sky'
            ? 'bg-sky-950/40 border-sky-600/40 text-sky-200'
            : feedDisplay.tone === 'rose'
            ? 'bg-rose-950/40 border-rose-600/40 text-rose-200'
            : 'bg-amber-950/40 border-amber-600/40 text-amber-200'
        }`}
      >
        <div className="flex items-center gap-2">
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
              feedDisplay.tone === 'emerald'
                ? 'bg-emerald-500 text-slate-950'
                : feedDisplay.tone === 'sky'
                ? 'bg-sky-500 text-slate-950'
                : feedDisplay.tone === 'rose'
                ? 'bg-rose-500 text-white'
                : 'bg-amber-500 text-slate-950'
            }`}
          >
            {feedDisplay.badge}
          </span>
          <span className="text-slate-300">{feedDisplay.description}</span>
        </div>
        {effectiveFeedState !== 'DEMO_MODE' && (
          <div className="flex items-center gap-2 font-mono text-[10px] text-slate-400">
            <span>
              Candles loaded: {stocks.filter(s => s.candlesAvailable).length}/{stocks.length}
              {candleLoadState?.isHydrating ? ' (loading...)' : candleLoadState && candleLoadState.failed > 0 ? ` (${candleLoadState.failed} failed)` : ''}
            </span>
            {onRetryCandles && candleLoadState && candleLoadState.failed > 0 && !candleLoadState.isHydrating && (
              <button
                type="button"
                onClick={onRetryCandles}
                className="text-sky-400 hover:text-sky-300 underline cursor-pointer"
              >
                Retry failed
              </button>
            )}
          </div>
        )}
      </div>

      {/* Index Summary Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {indices.map((idx) => {
          const isAvailable = idx.dataAvailable !== false && Number.isFinite(idx.lastPrice) && idx.lastPrice > 0;
          const isVix = idx.symbol === 'VIX';
          const statusLabel = idx.isDemoData
            ? 'SIMULATED DEMO'
            : !isAvailable
            ? 'UNAVAILABLE'
            : idx.feedStatus === 'MARKET_CLOSED'
            ? 'MARKET CLOSED'
            : idx.feedStatus === 'STALE'
            ? 'STALE'
            : 'UPSTOX QUOTE';
          const statusTone = idx.isDemoData
            ? 'text-amber-400 bg-amber-950/60 border-amber-800/60'
            : !isAvailable
            ? 'text-rose-400 bg-rose-950/60 border-rose-800/60'
            : idx.feedStatus === 'MARKET_CLOSED'
            ? 'text-sky-400 bg-sky-950/60 border-sky-800/60'
            : idx.feedStatus === 'STALE'
            ? 'text-amber-400 bg-amber-950/60 border-amber-800/60'
            : 'text-emerald-400 bg-emerald-950/60 border-emerald-800/60';

          return (
            <div key={idx.symbol} className="bg-slate-900/60 border border-slate-800 rounded p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{idx.name}</span>
                <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${statusTone}`}>
                  {statusLabel}
                </span>
              </div>
              <div className="mt-2 flex items-baseline justify-between gap-2">
                <PriceFlash value={isAvailable ? idx.lastPrice : null}>
                  <span className={`text-2xl font-bold font-mono tabular-nums ${isAvailable ? 'text-white' : 'text-slate-500'}`}>
                    {isAvailable
                      ? isVix
                        ? idx.lastPrice.toFixed(2)
                        : `Rs. ${idx.lastPrice.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      : 'N/A'}
                  </span>
                </PriceFlash>
                {isAvailable ? (
                  <span className={`text-sm font-semibold font-mono tabular-nums ${getPriceChangeColorClass(idx.change)}`}>
                    {formatSignedNumber(idx.change)} ({formatSignedPercent(idx.changePercent)})
                  </span>
                ) : (
                  <span className="text-xs font-mono text-slate-500">Data unavailable</span>
                )}
              </div>
              <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-400 font-mono">
                <span>
                  Range:{' '}
                  {isAvailable && idx.dayLow > 0 && idx.dayHigh > 0
                    ? isVix
                      ? `${idx.dayLow.toFixed(2)} - ${idx.dayHigh.toFixed(2)}`
                      : `Rs. ${idx.dayLow.toFixed(0)} - Rs. ${idx.dayHigh.toFixed(0)}`
                    : 'N/A'}
                </span>
                {idx.lastUpdated && idx.lastUpdated !== 'Unavailable' ? (
                  <span className="truncate max-w-[160px]" title={idx.lastUpdated}>
                    {idx.lastUpdated}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {/* Market Breadth & Sentiment Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Advance / Decline & Structural Bias */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-xs font-semibold text-slate-300 uppercase tracking-wide">
                Tracked Universe Breadth
              </h2>
              <span className="text-[11px] text-slate-400 font-mono">
                {breadth.withQuotes}/{breadth.totalTracked} Quoted
              </span>
            </div>

            {/* Advance / Decline Bar */}
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs font-mono">
                <span className="text-emerald-400 font-medium">Advances: {breadth.advances}</span>
                <span className="text-slate-400">Unch: {breadth.unchanged}</span>
                <span className="text-rose-400 font-medium">Declines: {breadth.declines}</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden flex">
                <div style={{ width: `${(breadth.advances / totalForBars) * 100}%` }} className="bg-emerald-500 h-full" />
                <div style={{ width: `${(breadth.unchanged / totalForBars) * 100}%` }} className="bg-slate-600 h-full" />
                <div style={{ width: `${(breadth.declines / totalForBars) * 100}%` }} className="bg-rose-500 h-full" />
              </div>
            </div>

            {/* Rule-Based Structural Bias */}
            <div className="mt-5 space-y-1.5">
              <div className="flex justify-between text-xs font-mono">
                <span className="text-sky-400 font-medium">Bullish Bias: {breadth.bullishBias}</span>
                <span className="text-slate-400">Neutral: {breadth.neutralBias}</span>
                <span className="text-amber-400 font-medium">Bearish Bias: {breadth.bearishBias}</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden flex">
                <div style={{ width: `${(breadth.bullishBias / totalForBiasBars) * 100}%` }} className="bg-sky-500 h-full" />
                <div style={{ width: `${(breadth.neutralBias / totalForBiasBars) * 100}%` }} className="bg-slate-600 h-full" />
                <div style={{ width: `${(breadth.bearishBias / totalForBiasBars) * 100}%` }} className="bg-amber-500 h-full" />
              </div>
              {(breadth.withAnalytics < breadth.withQuotes || (breadth.partialAnalytics ?? 0) > 0) && (
                <div className="text-[10px] text-slate-500 font-mono">
                  Complete bias on {completeBiasCount}/{breadth.withQuotes} securities
                  {(breadth.partialAnalytics ?? 0) > 0
                    ? ` (${breadth.partialAnalytics} partial score(s) excluded — conservative shrinkage toward zero, not neutral)`
                    : ''}
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-slate-800 text-[11px] text-slate-400 flex items-center justify-between gap-2">
            <span>Tracked Universe Tone:</span>
            <span
              className={`font-semibold font-mono ${
                breadth.sentimentTone === 'BULLISH'
                  ? 'text-emerald-400'
                  : breadth.sentimentTone === 'BEARISH'
                  ? 'text-rose-400'
                  : 'text-slate-300'
              }`}
            >
              {breadth.sentimentLabel}
              {breadth.averageChangePercent !== null ? ` (${formatSignedPercent(breadth.averageChangePercent)})` : ''}
            </span>
          </div>
        </div>

        {/* Top Bullish Setups */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold text-emerald-400 uppercase tracking-wide flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5" />
              Top Bullish Candidates
            </h2>
            <button
              onClick={() => onNavigate('liquidity')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              Liquidity Board <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="space-y-2">
            {bullishStocks.length === 0 ? (
              <div className="text-xs text-slate-500 py-4 font-sans">
                {analyzedStocks.length === 0
                  ? 'Awaiting historical candles to compute candidate rankings.'
                  : 'No tracked securities currently meet bullish score threshold (≥ +20).'}
              </div>
            ) : (
              bullishStocks.slice(0, 4).map((s) => (
                <div
                  key={s.symbol}
                  onClick={() => onSelectStock(s.symbol)}
                  className="flex items-center justify-between p-2 rounded hover:bg-slate-800/80 transition-colors cursor-pointer text-xs"
                >
                  <div>
                    <div className="font-semibold text-white font-mono">{s.symbol}</div>
                    <div className="text-[11px] text-slate-400">{s.sector}</div>
                  </div>
                  <div className="text-right">
                    <div className={`font-mono font-semibold tabular-nums ${getPriceChangeColorClass(s.change)}`}>
                      {formatSignedPercent(s.changePercent)}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400">
                      Score: {formatSignedNumber(s.score.totalScore, 0)}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Top Bearish Setups */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold text-rose-400 uppercase tracking-wide flex items-center gap-1.5">
              <TrendingDown className="w-3.5 h-3.5" />
              Top Bearish Candidates
            </h2>
            <button
              onClick={() => onNavigate('scanner')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              Scanner <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="space-y-2">
            {bearishStocks.length === 0 ? (
              <div className="text-xs text-slate-500 py-4 font-sans">
                {analyzedStocks.length === 0
                  ? 'Awaiting historical candles to compute candidate rankings.'
                  : 'No tracked securities currently meet bearish score threshold (≤ -20).'}
              </div>
            ) : (
              bearishStocks.slice(0, 4).map((s) => (
                <div
                  key={s.symbol}
                  onClick={() => onSelectStock(s.symbol)}
                  className="flex items-center justify-between p-2 rounded hover:bg-slate-800/80 transition-colors cursor-pointer text-xs"
                >
                  <div>
                    <div className="font-semibold text-white font-mono">{s.symbol}</div>
                    <div className="text-[11px] text-slate-400">{s.sector}</div>
                  </div>
                  <div className="text-right">
                    <div className={`font-mono font-semibold tabular-nums ${getPriceChangeColorClass(s.change)}`}>
                      {formatSignedPercent(s.changePercent)}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400">
                      Score: {formatSignedNumber(s.score.totalScore, 0)}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Sector Relative Strength & Recently Detected Order Blocks */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Sector Strength */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold text-slate-300 uppercase tracking-wide">Sector Dynamics</h2>
            <button
              onClick={() => onNavigate('xray')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              Full X-Ray Heatmap <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="space-y-2.5">
            {sectors.length === 0 ? (
              <div className="text-xs text-slate-500 py-4 font-sans">No sector data available.</div>
            ) : (
              sectors.map((sec) => (
                <div key={sec.symbol} className="text-xs">
                  <div className="flex justify-between items-center mb-1">
                    <span className="font-medium text-slate-200">{sec.name}</span>
                    <span className={`font-mono font-semibold tabular-nums ${getPriceChangeColorClass(sec.changePercent)}`}>
                      {formatSignedPercent(sec.changePercent)}
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                    <div
                      style={{ width: `${Math.min(100, Math.max(8, Math.abs(sec.changePercent) * 35))}%` }}
                      className={`h-full ${sec.changePercent > 0 ? 'bg-emerald-500' : sec.changePercent < 0 ? 'bg-rose-500' : 'bg-slate-600'}`}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Recently Detected Order Blocks */}
        <div className="lg:col-span-2 bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Box className="w-4 h-4 text-sky-400" />
              <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
                Recently Detected Order Block Candidates
              </h2>
            </div>
            <button
              onClick={() => onNavigate('orderblocks')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              OB Scanner <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px] font-mono">
                  <th className="py-2 px-2">Symbol</th>
                  <th className="py-2 px-2">Type</th>
                  <th className="py-2 px-2">Zone Bounds</th>
                  <th className="py-2 px-2">Displacement</th>
                  <th className="py-2 px-2">BOS</th>
                  <th className="py-2 px-2">Status</th>
                  <th className="py-2 px-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {allOrderBlocks.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-500 font-sans">
                      {analyzedStocks.length === 0
                        ? 'Historical OHLCV candles are required before order block zones can be detected.'
                        : 'No qualifying order block candidates detected in the current lookback window.'}
                    </td>
                  </tr>
                ) : (
                  allOrderBlocks.map((ob) => {
                    const isBull = ob.direction === 'BULLISH_DEMAND';
                    return (
                      <tr key={ob.id} className="hover:bg-slate-800/40 transition-colors">
                        <td className="py-2 px-2 font-bold text-white">{ob.symbol}</td>
                        <td className="py-2 px-2">
                          <span className={`text-[11px] font-semibold ${isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {isBull ? 'Bull Demand' : 'Bear Supply'}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-slate-300 tabular-nums">
                          Rs. {ob.low} - Rs. {ob.high}
                        </td>
                        <td className="py-2 px-2 text-slate-300 tabular-nums">
                          {ob.displacementPercent}%
                        </td>
                        <td className="py-2 px-2">
                          {ob.hasBreakOfStructure ? (
                            <span className="text-sky-400 font-semibold">Yes</span>
                          ) : (
                            <span className="text-slate-400">No</span>
                          )}
                        </td>
                        <td className="py-2 px-2">
                          <span className={`text-[11px] ${ob.status === 'FRESH' ? 'text-emerald-400 font-semibold' : 'text-slate-400'}`}>
                            {ob.status}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-right">
                          <button
                            onClick={() => onSelectStock(ob.symbol)}
                            className="text-[11px] text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                          >
                            View Chart
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Watchlist & Journal Activity row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Default Watchlist Quick View */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-xs font-semibold text-slate-300 uppercase tracking-wide">
                {defaultWatchlist?.name || 'Watchlist'}
              </h2>
              <span className="text-[11px] text-slate-400">Primary Core Watchlist</span>
            </div>
            <button
              onClick={() => onNavigate('watchlists')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              Manage Watchlists <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="divide-y divide-slate-800/60">
            {watchlistQuotes.slice(0, 5).map((stock) => {
              const hasQuote = stock.dataAvailable !== false && stock.lastPrice > 0;
              return (
                <div
                  key={stock.symbol}
                  onClick={() => onSelectStock(stock.symbol)}
                  className="py-2 flex items-center justify-between hover:bg-slate-800/40 px-2 rounded cursor-pointer transition-colors text-xs"
                >
                  <div>
                    <span className="font-semibold text-white font-mono">{stock.symbol}</span>
                    <span className="text-slate-400 text-[11px] ml-2">{stock.companyName}</span>
                  </div>
                  <div className="text-right font-mono tabular-nums">
                    <div className={hasQuote ? 'text-white font-medium' : 'text-slate-500'}>
                      {formatPriceINR(hasQuote ? stock.lastPrice : null)}
                    </div>
                    <div className={`text-[11px] font-semibold ${getPriceChangeColorClass(hasQuote ? stock.change : null)}`}>
                      {hasQuote ? formatSignedPercent(stock.changePercent) : 'N/A'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Recent Journal Activity */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-xs font-semibold text-slate-300 uppercase tracking-wide">
                Recent Trading Journal Activity
              </h2>
              <span className="text-[11px] text-slate-400">Performance Log</span>
            </div>
            <button
              onClick={() => onNavigate('journal')}
              className="text-[11px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              Full Journal <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          <div className="divide-y divide-slate-800/60">
            {recentTrades.slice(0, 4).map((trade) => {
              const isWin = trade.netPnL > 0;
              return (
                <div key={trade.id} className="py-2 px-2 flex items-center justify-between text-xs">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-white">{trade.symbol}</span>
                      <span className={`text-[10px] px-1.5 py-0.2 rounded font-mono ${trade.direction === 'LONG' ? 'bg-emerald-950 text-emerald-400' : 'bg-rose-950 text-rose-400'}`}>
                        {trade.direction}
                      </span>
                      <span className="text-[11px] text-slate-400 font-mono">{trade.date}</span>
                    </div>
                    <div className="text-[11px] text-slate-400 truncate max-w-xs">{trade.notes}</div>
                  </div>
                  <div className="text-right font-mono tabular-nums">
                    <div className={`font-semibold ${isWin ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {isWin ? '+' : ''}Rs. {trade.netPnL.toLocaleString('en-IN')}
                    </div>
                    <div className="text-[10px] text-slate-400">
                      R:R {trade.riskRewardAchieved}x
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
