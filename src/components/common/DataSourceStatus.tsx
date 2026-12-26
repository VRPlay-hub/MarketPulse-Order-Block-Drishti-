import { Database, AlertCircle, CheckCircle2, Clock } from 'lucide-react';
import type { DataSourceType } from '../../types/market.js';
import { getFeedStateDisplay, type MarketFeedState } from '../../utils/marketFormat.js';

interface DataSourceStatusProps {
  dataSource: DataSourceType;
  feedState?: MarketFeedState;
  lastUpdated: string;
  serverCheckedAt?: string;
  onOpenImporter?: () => void;
}

export function DataSourceStatus({
  dataSource,
  feedState,
  lastUpdated,
  serverCheckedAt,
  onOpenImporter
}: DataSourceStatusProps) {
  const effectiveState: MarketFeedState = feedState
    ? feedState
    : dataSource === 'CSV_UPLOADED'
    ? 'CSV_DATASET'
    : dataSource === 'LIVE_UPSTOX'
    ? 'CONNECTED_UPSTOX'
    : 'DEMO_MODE';
  const info = getFeedStateDisplay(effectiveState);

  const labelColor =
    info.tone === 'emerald'
      ? 'text-emerald-400'
      : info.tone === 'sky'
      ? 'text-sky-400'
      : info.tone === 'rose'
      ? 'text-rose-400'
      : 'text-amber-400';

  return (
    <div className="flex flex-wrap items-center gap-3 text-xs bg-slate-900/80 border border-slate-800 rounded px-3 py-1.5 text-slate-300">
      <div className="flex items-center gap-1.5">
        <Database className="w-3.5 h-3.5 text-slate-400" />
        <span className="font-medium text-slate-200">Source:</span>
        <span className={`${labelColor} font-bold flex items-center gap-1 font-mono`}>
          {info.tone === 'emerald' ? (
            <CheckCircle2 className="w-3.5 h-3.5 inline shrink-0" />
          ) : info.tone === 'sky' ? (
            <Clock className="w-3.5 h-3.5 inline shrink-0" />
          ) : (
            <AlertCircle className="w-3.5 h-3.5 inline shrink-0" />
          )}
          {info.badge}
        </span>
      </div>

      <span className="text-slate-600 hidden sm:inline" aria-hidden="true">·</span>

      <div className="hidden sm:flex items-center gap-1 text-slate-400 font-mono text-[11px] tabular-nums">
        <span>Market: {lastUpdated || 'Unavailable'}</span>
        {serverCheckedAt && effectiveState !== 'DEMO_MODE' && (
          <span className="text-slate-500 ml-1">(Checked: {serverCheckedAt})</span>
        )}
      </div>

      {onOpenImporter && (
        <>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <button
            onClick={onOpenImporter}
            className="text-xs text-sky-400 hover:text-sky-300 hover:underline transition-colors whitespace-nowrap cursor-pointer"
          >
            Import Historical CSV
          </button>
        </>
      )}
    </div>
  );
}
