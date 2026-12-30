import { useEffect, useState } from 'react';
import { Sun, Moon, Upload, BookOpen, Menu, LogIn } from 'lucide-react';
import type { MarketIndexSummary, DataSourceType } from '../../types/market.ts';
import type { AppUser } from '../../services/authService.ts';
import {
  formatSignedPercent,
  getFeedStateDisplay,
  getPriceChangeColorClass,
  type MarketFeedState
} from '../../utils/marketFormat.ts';
import { formatCooldownDuration } from '../../utils/marketSync.ts';
import { PriceFlash } from '../common/PriceFlash.tsx';

interface NavbarProps {
  isDiagnosticMode?: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  indices: MarketIndexSummary[];
  dataSource: DataSourceType;
  feedState?: MarketFeedState;
  rateLimitUntilMs?: number | null;
  candleRateLimitUntilMs?: number | null;
  currentUser: AppUser | null;
  onOpenAuth: () => void;
  onOpenImporter: () => void;
  onOpenGuide: () => void;
  onToggleMobileMenu: () => void;
}

export function Navbar({
  isDiagnosticMode = false,
  theme,
  onToggleTheme,
  indices,
  dataSource,
  feedState,
  rateLimitUntilMs = null,
  candleRateLimitUntilMs = null,
  currentUser,
  onOpenAuth,
  onOpenImporter,
  onOpenGuide,
  onToggleMobileMenu
}: NavbarProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const activeCooldownUntil = Math.max(rateLimitUntilMs ?? 0, candleRateLimitUntilMs ?? 0);

  useEffect(() => {
    if (activeCooldownUntil <= Date.now()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= activeCooldownUntil) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeCooldownUntil]);

  const cooldownRemainingSec = activeCooldownUntil > nowMs
    ? Math.max(1, Math.ceil((activeCooldownUntil - nowMs) / 1000))
    : 0;
  const nifty = indices.find(i => i.symbol === 'NIFTY');
  const bankNifty = indices.find(i => i.symbol === 'BANKNIFTY');
  const vix = indices.find(i => i.symbol === 'VIX');

  const effectiveState: MarketFeedState = feedState
    ? feedState
    : dataSource === 'CSV_UPLOADED'
    ? 'CSV_DATASET'
    : dataSource === 'LIVE_UPSTOX'
    ? 'CONNECTED_UPSTOX'
    : 'DEMO_MODE';
  const badgeInfo = isDiagnosticMode
    ? { badge: 'DIAGNOSTICS • POLLING PAUSED', tone: 'amber' }
    : getFeedStateDisplay(effectiveState);

  const badgeToneClass =
    badgeInfo.tone === 'emerald'
      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
      : badgeInfo.tone === 'sky'
      ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
      : badgeInfo.tone === 'rose'
      ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
      : 'bg-amber-500/20 text-amber-300 border-amber-500/40';

  const renderIndexTicker = (idx: MarketIndexSummary | undefined, labelFallback: string, isCurrency = true) => {
    if (!idx) return null;
    const isAvailable = idx.dataAvailable !== false && Number.isFinite(idx.lastPrice) && idx.lastPrice > 0;
    const valueText = isAvailable
      ? isCurrency
        ? `Rs. ${idx.lastPrice.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : idx.lastPrice.toFixed(2)
      : 'N/A';

    return (
      <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0 font-mono">
        <span className="font-semibold text-slate-400">
          {idx.name || labelFallback}
          {idx.isDemoData ? ' (Demo)' : ''}
        </span>
        <PriceFlash value={isAvailable ? idx.lastPrice : null}>
          <span className={`font-medium tabular-nums ${isAvailable ? 'text-slate-100' : 'text-slate-500'}`}>
            {valueText}
          </span>
        </PriceFlash>
        {isAvailable && (
          <span className={`tabular-nums font-semibold ${getPriceChangeColorClass(idx.change)}`}>
            {formatSignedPercent(idx.changePercent)}
          </span>
        )}
      </div>
    );
  };

  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-4 px-4 py-2.5 border-b border-slate-800 bg-slate-950/95 backdrop-blur-sm">
      {/* Zone 1: Single text element wordmark */}
      <div className="flex items-center gap-3 shrink-0">
        <button
          onClick={onToggleMobileMenu}
          className="lg:hidden p-1.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-slate-400"
          aria-label="Toggle navigation menu"
        >
          <Menu className="w-5 h-5" />
        </button>
        <a href="#overview" className="flex items-center gap-2 group text-white">
          <div className="w-6 h-6 rounded bg-sky-500/20 border border-sky-400/40 flex items-center justify-center font-bold text-sky-400 text-xs font-mono">
            MP
          </div>
          <span className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0 group-hover:text-sky-400 transition-colors">
            MarketPulse India
          </span>
        </a>
      </div>

      {/* Zone 2: Index Ticker with Accurate Feed Status Label */}
      <div className="hidden md:flex items-center gap-3 text-xs text-slate-300 overflow-x-auto no-scrollbar min-w-0 flex-1 justify-center">
        <span className={`px-2 py-0.5 rounded text-[10px] font-bold border font-mono tracking-tight whitespace-nowrap shrink-0 ${badgeToneClass}`}>
          {badgeInfo.badge}
          {cooldownRemainingSec > 0 ? ` • ${formatCooldownDuration(cooldownRemainingSec)}` : ''}
        </span>

        {renderIndexTicker(nifty, 'NIFTY 50', true)}
        {nifty && bankNifty && <span className="text-slate-700" aria-hidden="true">|</span>}
        {renderIndexTicker(bankNifty, 'NIFTY BANK', true)}
        {vix && (
          <>
            <span className="text-slate-700" aria-hidden="true">|</span>
            {renderIndexTicker(vix, 'INDIA VIX', false)}
          </>
        )}
      </div>

      {/* Zone 3: Primary Action + Controls */}
      <div className="flex items-center gap-2 shrink-0">
        <button
          onClick={onOpenGuide}
          className="flex items-center gap-1.5 p-2 sm:px-3 sm:py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded transition-colors whitespace-nowrap cursor-pointer"
          title="Methodology, calculations & risk disclaimer"
          aria-label="Platform Guide"
        >
          <BookOpen className="w-3.5 h-3.5 text-sky-400" />
          <span className="hidden md:inline">Platform Guide</span>
        </button>

        <button
          onClick={onOpenImporter}
          className="flex items-center gap-1.5 p-2 sm:px-3 sm:py-1.5 text-xs font-medium text-white bg-sky-600 hover:bg-sky-500 rounded transition-colors whitespace-nowrap cursor-pointer shadow-sm"
          title="Import historical OHLCV CSV file"
          aria-label="Import CSV"
        >
          <Upload className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Import CSV</span>
        </button>

        <button
          onClick={onOpenAuth}
          className={`flex items-center gap-1.5 p-2 sm:px-3 sm:py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer border ${
            currentUser
              ? 'bg-emerald-950/60 hover:bg-emerald-900/60 text-emerald-300 border-emerald-700/60'
              : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-700'
          }`}
          title={currentUser ? `Logged in: ${currentUser.displayName}` : 'Sign In / Switch Trader'}
          aria-label="Account & Persistence"
        >
          {currentUser ? (
            <>
              <div className="w-4 h-4 rounded-full bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-[10px] text-emerald-400 font-bold">
                {currentUser.displayName.charAt(0).toUpperCase()}
              </div>
              <span className="hidden sm:inline font-mono">{currentUser.displayName.split(' ')[0]}</span>
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
            </>
          ) : (
            <>
              <LogIn className="w-3.5 h-3.5 text-slate-400" />
              <span className="hidden sm:inline">Sign In</span>
            </>
          )}
        </button>

        <button
          onClick={onToggleTheme}
          className="p-1.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-800 transition-colors cursor-pointer"
          aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
        >
          {theme === 'dark' ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-400" />}
        </button>
      </div>
    </header>
  );
}
