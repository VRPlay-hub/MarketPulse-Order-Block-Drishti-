import type { CandleResponseMeta } from '../../services/marketDataClient.ts';
import { formatISTDateISO, formatISTTime } from '../../utils/marketFormat.ts';

export type ChartFreshnessSource = 'Live' | 'Cache' | 'Stale' | 'Demo' | 'Unavailable';

export interface ChartFreshnessSummary {
  sourceLabel: ChartFreshnessSource;
  upstreamTimeLabel: string;
  probeLabel: string | null;
  awaitingElapsedSec: number | null;
  awaitingElapsedLabel: string | null;
  brokerDelayNote: string;
}

export function formatElapsedDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatProbeTime(meta: CandleResponseMeta | null): string {
  if (typeof meta?.intradayProbeAtMs === 'number' && Number.isFinite(meta.intradayProbeAtMs) && meta.intradayProbeAtMs > 0) {
    return formatISTTime(meta.intradayProbeAtMs);
  }
  if (typeof meta?.intradayProbeAtIST === 'string' && meta.intradayProbeAtIST.trim().length > 0) {
    return meta.intradayProbeAtIST.trim();
  }
  return 'Unknown';
}

/**
 * Read-only diagnostic summary for the chart status bar.
 * Distinguishes displayed bars' source/fetch time from the last intraday probe
 * (empty/cache/stale/error/unknown), and only attributes delay to the broker
 * when a genuine successful non-cached upstream fetch completed at/after the expected slot.
 */
export function buildChartFreshnessSummary(params: {
  meta: CandleResponseMeta | null;
  awaitingSlot: string | null;
  isStale?: boolean;
}): ChartFreshnessSummary {
  const { meta, awaitingSlot, isStale = false } = params;

  let sourceLabel: ChartFreshnessSource = 'Unavailable';
  if (isStale || meta?.cacheTier === 'stale_preserved') {
    sourceLabel = 'Stale';
  } else if (meta?.cacheTier === 'live_developing' || meta?.cacheTier === 'full_fetch') {
    sourceLabel = 'Live';
  } else if (meta?.cacheTier === 'cached_developing' || meta?.cacheTier === 'cached_historical') {
    sourceLabel = 'Cache';
  } else if (meta?.cacheTier === 'demo') {
    sourceLabel = 'Demo';
  }

  const upstreamMs =
    typeof meta?.upstreamFetchedAtMs === 'number' && Number.isFinite(meta.upstreamFetchedAtMs) && meta.upstreamFetchedAtMs > 0
      ? meta.upstreamFetchedAtMs
      : null;
  const upstreamTimeLabel =
    upstreamMs !== null
      ? formatISTTime(upstreamMs)
      : typeof meta?.upstreamFetchedAtIST === 'string' && meta.upstreamFetchedAtIST.trim().length > 0
      ? meta.upstreamFetchedAtIST.trim()
      : 'Unknown';

  const probeStatus = meta?.intradayProbeStatus ?? null;
  const probeMs =
    typeof meta?.intradayProbeAtMs === 'number' && Number.isFinite(meta.intradayProbeAtMs) && meta.intradayProbeAtMs > 0
      ? meta.intradayProbeAtMs
      : null;
  const probeTimeLabel = formatProbeTime(meta);

  let probeLabel: string | null = null;
  if (probeStatus === 'EMPTY') {
    probeLabel = `Intraday: Empty (${probeTimeLabel})`;
  } else if (probeStatus === 'ERROR') {
    probeLabel = 'Intraday: Error';
  } else if (probeStatus === 'STALE' && sourceLabel !== 'Stale') {
    probeLabel = `Intraday: Stale (${probeTimeLabel})`;
  } else if (probeStatus === 'CACHE' && sourceLabel !== 'Cache') {
    probeLabel = `Intraday: Cache (${probeTimeLabel})`;
  }

  let slotMs: number | null = null;
  let awaitingElapsedSec: number | null = null;
  let awaitingElapsedLabel: string | null = null;
  if (awaitingSlot && meta && Number.isFinite(meta.serverFetchedAtMs) && meta.serverFetchedAtMs > 0) {
    const istDateISO = formatISTDateISO(meta.serverFetchedAtMs);
    const parsedSlot = Date.parse(`${istDateISO}T${awaitingSlot}:00+05:30`);
    if (Number.isFinite(parsedSlot)) {
      slotMs = parsedSlot;
      awaitingElapsedSec = Math.max(0, Math.floor((meta.serverFetchedAtMs - slotMs) / 1000));
      awaitingElapsedLabel = formatElapsedDuration(awaitingElapsedSec);
    }
  }

  const effectiveProbeMs = probeStatus !== null && probeStatus !== 'SKIPPED' ? probeMs : upstreamMs;
  const probedAfterSlot = slotMs !== null && effectiveProbeMs !== null && effectiveProbeMs >= slotMs;

  let brokerDelayNote: string;
  if (probeStatus === 'EMPTY') {
    brokerDelayNote = probedAfterSlot
      ? `Successful upstream intraday check at ${probeTimeLabel} returned empty — broker had no bar after ${awaitingSlot} IST; displayed bars are from ${sourceLabel} (${upstreamTimeLabel}).`
      : `Intraday check at ${probeTimeLabel} returned empty (not verified after ${awaitingSlot ?? 'slot'} IST); displayed bars are from ${sourceLabel} (${upstreamTimeLabel}).`;
  } else if (probeStatus === 'ERROR') {
    brokerDelayNote = `Intraday probe failed — showing preserved ${sourceLabel} bars (${upstreamTimeLabel}); delay cannot be attributed to broker.`;
  } else if (sourceLabel === 'Stale' || probeStatus === 'STALE') {
    brokerDelayNote = 'Preserved last valid bar after an upstream error or cooldown — not a fresh broker response.';
  } else if (sourceLabel === 'Cache' || probeStatus === 'CACHE') {
    brokerDelayNote = awaitingSlot
      ? 'Served from short-TTL local cache — may lag the broker until the next upstream fetch.'
      : 'Response came from server cache; upstream fetch time is retained above.';
  } else if (upstreamTimeLabel === 'Unknown' && effectiveProbeMs === null) {
    brokerDelayNote = 'Upstream candle fetch timestamp is unavailable; local vs broker delay cannot be attributed.';
  } else if (awaitingSlot && (probeStatus === 'DATA' || (probeStatus === null && sourceLabel === 'Live'))) {
    brokerDelayNote = probedAfterSlot
      ? `Fresh upstream check at ${probeStatus === 'DATA' ? probeTimeLabel : upstreamTimeLabel} after ${awaitingSlot} IST returned the prior bar — broker publication delay or no new bar yet.`
      : `Last upstream fetch (${probeStatus === 'DATA' ? probeTimeLabel : upstreamTimeLabel}) completed before ${awaitingSlot} IST — cannot attribute delay to broker yet.`;
  } else if (sourceLabel === 'Live') {
    brokerDelayNote = 'Response came from a live upstream candle fetch.';
  } else {
    brokerDelayNote = 'Informational feed freshness diagnostic only.';
  }

  return {
    sourceLabel,
    upstreamTimeLabel,
    probeLabel,
    awaitingElapsedSec,
    awaitingElapsedLabel,
    brokerDelayNote
  };
}
