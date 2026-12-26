import { ShieldAlert, Radio, Clock, AlertTriangle } from 'lucide-react';
import type { DataSourceType } from '../../types/market.js';
import { getFeedStateDisplay, type MarketFeedState } from '../../utils/marketFormat.js';

interface RiskDisclaimerBannerProps {
  dataSource?: DataSourceType;
  feedState?: MarketFeedState;
  lastTickTime?: string;
  serverCheckedAt?: string;
  isPollingActive?: boolean;
}

export function RiskDisclaimerBanner({
  dataSource = 'DEMO_SYNTHETIC',
  feedState,
  lastTickTime,
  serverCheckedAt,
  isPollingActive
}: RiskDisclaimerBannerProps) {
  const effectiveState: MarketFeedState = feedState
    ? feedState
    : dataSource === 'CSV_UPLOADED'
    ? 'CSV_DATASET'
    : dataSource === 'LIVE_UPSTOX'
    ? (isPollingActive ? 'PERIODICALLY_REFRESHED' : 'CONNECTED_UPSTOX')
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
    effectiveState === 'LIVE_QUOTES' || effectiveState === 'PERIODICALLY_REFRESHED'
      ? Radio
      : effectiveState === 'MARKET_CLOSED' || effectiveState === 'LAST_CLOSE'
      ? Clock
      : effectiveState === 'STALE_DATA' || effectiveState === 'DATA_UNAVAILABLE'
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
        {serverCheckedAt && effectiveState !== 'DEMO_MODE' && (
          <span className="text-slate-400">· Checked: {serverCheckedAt}</span>
        )}
      </div>
    </div>
  );
}
