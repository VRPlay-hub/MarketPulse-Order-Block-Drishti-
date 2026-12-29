import { useEffect, useState } from 'react';
import { ShieldAlert, Radio, Clock, AlertTriangle } from 'lucide-react';
import type { DataSourceType } from '../../types/market.js';
import { getFeedStateDisplay, type MarketFeedState } from '../../utils/marketFormat.js';
import { formatCooldownDuration } from '../../utils/marketSync.ts';

interface RiskDisclaimerBannerProps {
  dataSource?: DataSourceType;
  feedState?: MarketFeedState;
  lastTickTime?: string;
  serverCheckedAt?: string;
  isPollingActive?: boolean;
  refreshIntervalSec?: number;
  rateLimitUntilMs?: number | null;
  candleRateLimitUntilMs?: number | null;
}

export function RiskDisclaimerBanner({
  dataSource = 'DEMO_SYNTHETIC',
  feedState,
  lastTickTime,
  serverCheckedAt,
  isPollingActive,
  refreshIntervalSec,
  rateLimitUntilMs = null,
  candleRateLimitUntilMs = null
}: RiskDisclaimerBannerProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const quoteCooldownSec = (rateLimitUntilMs ?? 0) > nowMs
    ? Math.max(1, Math.ceil(((rateLimitUntilMs ?? 0) - nowMs) / 1000))
    : 0;
  const candleCooldownSec = (candleRateLimitUntilMs ?? 0) > nowMs
    ? Math.max(1, Math.ceil(((candleRateLimitUntilMs ?? 0) - nowMs) / 1000))
    : 0;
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

  const effectiveState: MarketFeedState = feedState
    ? feedState
    : dataSource === 'CSV_UPLOADED'
    ? 'CSV_DATASET'
    : dataSource === 'LIVE_UPSTOX'
    ? (refreshIntervalSec === 0
        ? 'CACHED_MANUAL_MODE'
        : isPollingActive
        ? 'PERIODICALLY_REFRESHED'
        : 'CONNECTED_UPSTOX')
    : 'DEMO_MODE';

  const display = getFeedStateDisplay(effectiveState);

  const toneClasses = {
    emerald: {
      bar: 'bg-emerald-950/70 border-b border-emerald-600/60 text-emerald-200',
      badge: 'bg-emerald-500 text-slate-950',
      icon: 'text-emerald-400',
      meta: 'text-emerald-300',
      dot: 'bg-emerald-400'
    },
    sky: {
      bar: 'bg-sky-950/70 border-b border-sky-600/60 text-sky-200',
      badge: 'bg-sky-500 text-slate-950',
      icon: 'text-sky-400',
      meta: 'text-sky-300',
      dot: 'bg-sky-400'
    },
    amber: {
      bar: 'bg-amber-950/60 border-b border-amber-600/60 text-amber-200',
      badge: 'bg-amber-500 text-slate-950',
      icon: 'text-amber-400',
      meta: 'text-amber-300',
      dot: 'bg-amber-400'
    },
    rose: {
      bar: 'bg-rose-950/70 border-b border-rose-600/60 text-rose-200',
      badge: 'bg-rose-500 text-white',
      icon: 'text-rose-400',
      meta: 'text-rose-300',
      dot: 'bg-rose-400'
    },
    slate: {
      bar: 'bg-slate-900/90 border-b border-slate-700 text-slate-200',
      badge: 'bg-slate-600 text-white',
      icon: 'text-slate-400',
      meta: 'text-slate-300',
      dot: 'bg-slate-400'
    }
  }[display.tone];

  const IconComponent =
    effectiveState === 'LIVE_QUOTES' ||
    effectiveState === 'LIVE_QUOTES_WITH_ANALYTICS' ||
    effectiveState === 'PERIODICALLY_REFRESHED'
      ? Radio
      : effectiveState === 'MARKET_CLOSED' ||
        effectiveState === 'LAST_CLOSE' ||
        effectiveState === 'CACHED_MANUAL_MODE'
      ? Clock
      : effectiveState === 'STALE_DATA' ||
        effectiveState === 'DATA_UNAVAILABLE' ||
        effectiveState === 'LIVE_QUOTES_CANDLES_RATE_LIMITED' ||
        effectiveState === 'PARTIAL_DATA' ||
        effectiveState === 'AUTH_EXPIRED'
      ? AlertTriangle
      : ShieldAlert;

  return (
    <div className={`${toneClasses.bar} px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-3`}>
      <div className="flex items-center gap-2.5">
        <span className={`px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide shrink-0 ${toneClasses.badge}`}>
          {display.badge}
        </span>
        <div className="flex items-center gap-1.5 text-slate-200">
          <IconComponent className={`w-3.5 h-3.5 shrink-0 ${toneClasses.icon}`} />
          <span>{display.description}</span>
        </div>
      </div>
      <div className={`flex flex-wrap items-center gap-2 font-mono text-[11px] shrink-0 ${toneClasses.meta}`}>
        <span className={`w-2 h-2 rounded-full ${toneClasses.dot}`}></span>
        <span>
          {effectiveState === 'DEMO_MODE'
            ? 'MODE: DEMO SIMULATION'
            : effectiveState === 'CSV_DATASET'
            ? 'MODE: CUSTOM CSV'
            : lastTickTime
            ? `Market: ${lastTickTime}`
            : 'Market: Awaiting quote'}
        </span>
        {quoteCooldownSec > 0 && (
          <span className="text-amber-300 font-semibold">· Quote retry: {formatCooldownDuration(quoteCooldownSec)}</span>
        )}
        {candleCooldownSec > 0 && (
          <span className="text-amber-300 font-semibold">· Candle retry: {formatCooldownDuration(candleCooldownSec)}</span>
        )}
        {serverCheckedAt && effectiveState !== 'DEMO_MODE' && (
          <span className="text-slate-400">· Checked: {serverCheckedAt}</span>
        )}
      </div>
    </div>
  );
}
