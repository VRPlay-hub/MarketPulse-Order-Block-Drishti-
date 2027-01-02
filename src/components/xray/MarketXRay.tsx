import { useState } from 'react';
import { Activity, TrendingUp, TrendingDown, Eye, Filter } from 'lucide-react';
import type { SectorSummary, StockQuote } from '../../types/market.js';
import {
  formatPriceINR,
  formatSignedPercent,
  getPriceChangeColorClass,
  hasValidRelativeVolume,
  isQuoteEligibleForAnalytics,
  isStockEligibleForDeepAnalytics,
  resolveScoreStatus
} from '../../utils/marketFormat.js';

interface MarketXRayProps {
  sectors: SectorSummary[];
  stocks: StockQuote[];
  onSelectStock: (symbol: string) => void;
}

export function MarketXRay({ sectors, stocks, onSelectStock }: MarketXRayProps) {
  const [selectedSectorName, setSelectedSectorName] = useState<string | null>(null);

  // Filter stocks by selected sector if any
  const displayedStocks = selectedSectorName
    ? stocks.filter(s => s.sector.toLowerCase().includes(selectedSectorName.toLowerCase()))
    : stocks;

  const quotedStocks = stocks.filter(s => isQuoteEligibleForAnalytics(s));
  const sortedSectors = [...sectors].sort((a, b) => b.changePercent - a.changePercent);

  // Distribution buckets for change %: < -2%, -2 to -1%, -1 to 0%, 0 to 1%, 1 to 2%, > 2%
  const distribution = [
    { label: '< -2%', count: quotedStocks.filter(s => s.changePercent < -2).length, color: 'bg-rose-600' },
    { label: '-2% to -1%', count: quotedStocks.filter(s => s.changePercent >= -2 && s.changePercent < -1).length, color: 'bg-rose-500/80' },
    { label: '-1% to 0%', count: quotedStocks.filter(s => s.changePercent >= -1 && s.changePercent < 0).length, color: 'bg-rose-400/60' },
    { label: '0% to +1%', count: quotedStocks.filter(s => s.changePercent >= 0 && s.changePercent < 1).length, color: 'bg-emerald-400/60' },
    { label: '+1% to +2%', count: quotedStocks.filter(s => s.changePercent >= 1 && s.changePercent < 2).length, color: 'bg-emerald-500/80' },
    { label: '> +2%', count: quotedStocks.filter(s => s.changePercent >= 2).length, color: 'bg-emerald-600' },
  ];

  const maxDistCount = Math.max(...distribution.map(d => d.count), 1);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-white">Market X-Ray & Sector Intelligence</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Sector breadth across the tracked NSE universe &amp; equal-weight advance/decline distribution
          </p>
        </div>

        {selectedSectorName && (
          <button
            onClick={() => setSelectedSectorName(null)}
            className="text-xs text-sky-400 hover:text-white bg-slate-900 border border-slate-800 px-3 py-1.5 rounded cursor-pointer"
          >
            Clear Sector Filter ({selectedSectorName})
          </button>
        )}
      </div>

      {/* Accurate Feed State Callout */}
      {(() => {
        const isUpstoxMode = stocks.some(s => s.isDemoData === false);
        const allUnavailable = isUpstoxMode && quotedStocks.length === 0;
        const anyClosed = isUpstoxMode && stocks.some(s => s.feedStatus === 'MARKET_CLOSED');
        if (!isUpstoxMode) {
          return (
            <div className="flex items-center justify-between px-3.5 py-2 rounded bg-amber-950/40 border border-amber-600/40 text-xs text-amber-200">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500 text-slate-950 uppercase shrink-0">
                  DEMO DATA — NOT LIVE MARKET DATA
                </span>
                <span className="text-slate-300">
                  Sector heatmaps, advance/decline ratios, and constituent quotes are synthetic demonstration simulations. Not genuine NSE prices.
                </span>
              </div>
              <span className="font-mono text-amber-400 text-[10px] hidden sm:inline">DEMO SIMULATION</span>
            </div>
          );
        }
        if (allUnavailable) {
          return (
            <div className="flex items-center justify-between px-3.5 py-2 rounded bg-rose-950/40 border border-rose-600/40 text-xs text-rose-200">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500 text-white uppercase shrink-0">
                  DATA UNAVAILABLE
                </span>
                <span className="text-slate-300">
                  No genuine Upstox quotes are currently available to derive sector breadth or return distributions.
                </span>
              </div>
              <span className="font-mono text-rose-400 text-[10px] hidden sm:inline">NO SYNTHETIC FALLBACK</span>
            </div>
          );
        }
        return (
          <div className={`flex items-center justify-between px-3.5 py-2 rounded text-xs ${
            anyClosed
              ? 'bg-sky-950/40 border border-sky-600/40 text-sky-200'
              : 'bg-emerald-950/40 border border-emerald-600/40 text-emerald-200'
          }`}>
            <div className="flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
                anyClosed ? 'bg-sky-500 text-slate-950' : 'bg-emerald-500 text-slate-950'
              }`}>
                {anyClosed ? 'MARKET CLOSED — UPSTOX DATA' : 'UPSTOX QUOTES (NSE)'}
              </span>
              <span className="text-slate-300">
                Sector metrics derived dynamically from {quotedStocks.length}/{stocks.length} tracked NSE quotes (equal-weight, not official sector index levels).
              </span>
            </div>
            <span className={`font-mono text-[10px] hidden sm:inline ${anyClosed ? 'text-sky-400' : 'text-emerald-400'}`}>
              TRACKED UNIVERSE
            </span>
          </div>
        );
      })()}

      {/* Sector Heatmap Grid */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
            Tracked Sector Performance Heatmap (Click to Filter Constituents)
          </h2>
          <span className="text-[11px] font-mono text-slate-400">Share of Tracked Equities</span>
        </div>

        {sortedSectors.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500 font-mono">
            Sector heatmap unavailable — no valid market quotes returned.
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
            {sortedSectors.map((sec) => {
              const isUp = sec.changePercent > 0;
              const isDown = sec.changePercent < 0;
              const isSelected = selectedSectorName?.toLowerCase() === sec.name.toLowerCase();
              return (
                <div
                  key={sec.symbol}
                  onClick={() => setSelectedSectorName(isSelected ? null : sec.name.replace('Nifty ', ''))}
                  className={`p-3 rounded border transition-all cursor-pointer flex flex-col justify-between ${
                    isSelected
                      ? 'ring-2 ring-sky-400 bg-slate-800'
                      : isUp
                      ? 'bg-emerald-950/40 border-emerald-800/60 hover:bg-emerald-900/40'
                      : isDown
                      ? 'bg-rose-950/40 border-rose-800/60 hover:bg-rose-900/40'
                      : 'bg-slate-950/60 border-slate-800 hover:bg-slate-900/60'
                  }`}
                >
                  <div>
                    <div className="font-semibold text-xs text-white truncate">{sec.name}</div>
                    <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                      Share of Tracked: {sec.weightInNifty}%
                    </div>
                  </div>

                  <div className="mt-4 pt-2 border-t border-slate-800/60">
                    <div className={`text-base font-bold font-mono tabular-nums ${getPriceChangeColorClass(sec.changePercent)}`}>
                      {formatSignedPercent(sec.changePercent)}
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono mt-0.5 flex justify-between">
                      <span>A/D: {sec.advancing}/{sec.declining}</span>
                      <span className="text-slate-400">{sec.avgVolumeMultiplier > 0 ? `${sec.avgVolumeMultiplier}x Vol` : 'Vol N/A'}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Return Distribution Histogram & Volume Comparison */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Percentage-Change Distribution */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
            Tracked Universe Percentage Change Distribution ({quotedStocks.length} quoted)
          </h2>
          <div className="space-y-2 pt-2">
            {distribution.map((bucket) => (
              <div key={bucket.label} className="text-xs font-mono flex items-center gap-3">
                <span className="w-24 text-slate-400 shrink-0">{bucket.label}</span>
                <div className="flex-1 h-4 bg-slate-950 rounded overflow-hidden">
                  <div
                    style={{ width: `${(bucket.count / maxDistCount) * 100}%` }}
                    className={`h-full ${bucket.color} transition-all duration-300`}
                  />
                </div>
                <span className="w-8 text-right text-white font-semibold tabular-nums">{bucket.count}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Leading vs Lagging Sectors Leaders */}
        <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
            Sector Gainers &amp; Drags Breakdown
          </h2>
          <div className="divide-y divide-slate-800/60 text-xs">
            {sortedSectors.slice(0, 5).map((sec) => (
              <div key={sec.symbol} className="py-2.5 flex items-center justify-between">
                <div>
                  <span className="font-semibold text-white font-mono">{sec.name}</span>
                  <div className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5">
                    <span>
                      Top: <strong className={`font-mono ${getPriceChangeColorClass(sec.topGainerChange)}`}>{sec.topGainer} ({formatSignedPercent(sec.topGainerChange)})</strong>
                    </span>
                    <span>·</span>
                    <span>
                      Drag: <strong className={`font-mono ${getPriceChangeColorClass(sec.topLoserChange)}`}>{sec.topLoser} ({formatSignedPercent(sec.topLoserChange)})</strong>
                    </span>
                  </div>
                </div>
                <div className="text-right font-mono">
                  <span className={`font-bold tabular-nums ${getPriceChangeColorClass(sec.changePercent)}`}>
                    {formatSignedPercent(sec.changePercent)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Filtered Constituent Stocks Table */}
      <div className="bg-slate-900/60 border border-slate-800 rounded p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-200 uppercase tracking-wide">
            {selectedSectorName ? `Constituents in ${selectedSectorName}` : 'All NSE Constituents'} ({displayedStocks.length})
          </h2>
          {selectedSectorName && (
            <span className="text-[11px] font-mono text-sky-400">Sector Focus Active</span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2 px-3">Symbol</th>
                <th className="py-2 px-3">Sector</th>
                <th className="py-2 px-3 text-right">Price (Rs.)</th>
                <th className="py-2 px-3 text-right">Change %</th>
                <th className="py-2 px-3 text-right">RelVol</th>
                <th className="py-2 px-3 text-center">Bias</th>
                <th className="py-2 px-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {displayedStocks.map((stock) => {
                const hasQuote = isQuoteEligibleForAnalytics(stock);
                const hasAnalytics = isStockEligibleForDeepAnalytics(stock);
                const hasRvol = hasValidRelativeVolume(stock);
                const sStatus = hasAnalytics ? resolveScoreStatus(stock.score) : 'UNAVAILABLE';
                return (
                  <tr key={stock.symbol} className="hover:bg-slate-800/40">
                    <td className="py-2 px-3 font-bold text-white">{stock.symbol}</td>
                    <td className="py-2 px-3 font-sans text-slate-400">{stock.sector}</td>
                    <td className="py-2 px-3 text-right text-white tabular-nums">
                      {hasQuote ? formatPriceINR(stock.lastPrice) : 'N/A'}
                    </td>
                    <td className={`py-2 px-3 text-right tabular-nums font-semibold ${hasQuote ? getPriceChangeColorClass(stock.change) : 'text-slate-400'}`}>
                      {hasQuote ? formatSignedPercent(stock.changePercent) : 'N/A'}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums">
                      {hasRvol ? `${stock.relativeVolume}x` : <span className="text-slate-400">N/A</span>}
                    </td>
                    <td className="py-2 px-3 text-center">
                      {sStatus === 'COMPLETE' ? (
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${
                          stock.bias === 'BULLISH' ? 'bg-emerald-950 text-emerald-300' : stock.bias === 'BEARISH' ? 'bg-rose-950 text-rose-300' : 'bg-slate-800 text-slate-300'
                        }`}>
                          {stock.bias}
                        </span>
                      ) : sStatus === 'PARTIAL' ? (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-amber-950/80 text-amber-200 border border-amber-700/80"
                          title="Partial inputs — conservative shrinkage toward zero; excluded from directional bias"
                        >
                          PARTIAL
                        </span>
                      ) : (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-slate-900 text-slate-400 border border-slate-700">N/A</span>
                      )}
                    </td>
                  <td className="py-2 px-3 text-right">
                    <button
                      onClick={() => onSelectStock(stock.symbol)}
                      className="text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                    >
                      Open Chart
                    </button>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
