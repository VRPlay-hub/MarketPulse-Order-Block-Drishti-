/**
 * Lightweight client-side multi-tab coordinator using BroadcastChannel + localStorage leader lease.
 * Prevents duplicate upstream REST polling when multiple MarketPulse tabs are open simultaneously.
 * Falls back gracefully to independent single-tab polling when browser storage/channels are unavailable.
 */

export interface TabLeaseRecord {
  tabId: string;
  updatedAt: number;
}

export interface TabCandleUpdatePayload<TCandle = unknown> {
  chartKey: string;
  candles: TCandle[];
  meta?: unknown;
}

export interface TabBroadcastMessage<TSnapshot = unknown, TCandle = unknown> {
  type: 'SNAPSHOT' | 'CANDLE_UPDATE' | 'LEADER_HEARTBEAT' | 'LEADER_RELEASE';
  tabId: string;
  timestamp: number;
  payload?: TSnapshot;
  candleUpdate?: TabCandleUpdatePayload<TCandle>;
}

export const TAB_SYNC_CHANNEL_NAME = 'marketpulse_sync_v1';
export const TAB_LEADER_LEASE_KEY = 'marketpulse_leader_lease_v1';
export const TAB_LEADER_LEASE_TTL_MS = 12000;
export const TAB_LEADER_HEARTBEAT_MS = 4000;

function generateTabId(): string {
  return `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface TabCoordinatorHandle<TSnapshot, TCandle = unknown> {
  readonly tabId: string;
  isLeader: () => boolean;
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean) => void;
  tryAcquireLeadership: () => boolean;
  broadcastSnapshot: (payload: TSnapshot) => void;
  subscribeSnapshots: (cb: (payload: TSnapshot, receivedAt: number) => void) => () => void;
  broadcastCandleUpdate: (update: TabCandleUpdatePayload<TCandle>) => void;
  subscribeCandleUpdates: (cb: (update: TabCandleUpdatePayload<TCandle>, receivedAt: number) => void) => () => void;
  release: () => void;
}

export function createTabCoordinator<TSnapshot = unknown, TCandle = unknown>(options?: {
  channelName?: string;
  leaseKey?: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  enabled?: boolean;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  isHidden?: () => boolean;
}): TabCoordinatorHandle<TSnapshot, TCandle> {
  const tabId = generateTabId();
  const channelName = options?.channelName ?? TAB_SYNC_CHANNEL_NAME;
  const leaseKey = options?.leaseKey ?? TAB_LEADER_LEASE_KEY;
  const leaseTtlMs = options?.leaseTtlMs ?? TAB_LEADER_LEASE_TTL_MS;
  const heartbeatMs = options?.heartbeatMs ?? TAB_LEADER_HEARTBEAT_MS;

  const hasWindow = typeof window !== 'undefined';
  const storage =
    options?.storage !== undefined
      ? options.storage
      : hasWindow && typeof window.localStorage !== 'undefined'
      ? window.localStorage
      : null;
  const hasStorage = Boolean(storage);
  const hasBroadcast = hasWindow && typeof BroadcastChannel !== 'undefined';
  const getIsHidden = options?.isHidden ?? (() => (typeof document !== 'undefined' ? document.hidden : false));

  let enabled = options?.enabled ?? true;
  let channel: BroadcastChannel | null = null;
  let currentlyLeader = enabled && !hasStorage;
  const snapshotListeners = new Set<(payload: TSnapshot, receivedAt: number) => void>();
  const candleListeners = new Set<(update: TabCandleUpdatePayload<TCandle>, receivedAt: number) => void>();

  const readLease = (): TabLeaseRecord | null => {
    if (!storage) return null;
    try {
      const raw = storage.getItem(leaseKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<TabLeaseRecord>;
      if (typeof parsed.tabId === 'string' && typeof parsed.updatedAt === 'number') {
        return { tabId: parsed.tabId, updatedAt: parsed.updatedAt };
      }
      return null;
    } catch {
      return null;
    }
  };

  const writeLease = (record: TabLeaseRecord): void => {
    if (!storage) return;
    try {
      storage.setItem(leaseKey, JSON.stringify(record));
    } catch {
      // Ignore storage errors in restricted contexts
    }
  };

  const clearOwnLease = (): void => {
    if (!storage) return;
    try {
      const current = readLease();
      if (current && current.tabId === tabId) {
        storage.removeItem(leaseKey);
      }
    } catch {
      // Ignore storage errors
    }
  };

  const surrenderLeadership = (): void => {
    const hadOwnLease = currentlyLeader || readLease()?.tabId === tabId;
    currentlyLeader = false;
    if (hadOwnLease) {
      clearOwnLease();
      try {
        channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
      } catch {
        // Ignore channel errors
      }
    }
  };

  const tryAcquireLeadership = (): boolean => {
    // Unauthorized, Off, or hidden tabs must NEVER acquire or hold the polling leader lease
    if (!enabled || getIsHidden()) {
      surrenderLeadership();
      return false;
    }

    if (!hasStorage) {
      currentlyLeader = true;
      return true;
    }

    const now = Date.now();
    const lease = readLease();
    if (!lease || lease.tabId === tabId || now - lease.updatedAt > leaseTtlMs) {
      writeLease({ tabId, updatedAt: now });
      const verify = readLease();
      currentlyLeader = !verify || verify.tabId === tabId;
      if (currentlyLeader) {
        try {
          channel?.postMessage({ type: 'LEADER_HEARTBEAT', tabId, timestamp: now } satisfies TabBroadcastMessage);
        } catch {
          // Ignore channel errors
        }
      }
      return currentlyLeader;
    }

    currentlyLeader = false;
    return false;
  };

  if (hasBroadcast) {
    try {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = (event: MessageEvent<TabBroadcastMessage<TSnapshot, TCandle>>) => {
        const msg = event.data;
        if (!msg || msg.tabId === tabId) return;
        if (msg.type === 'SNAPSHOT' && msg.payload !== undefined) {
          for (const cb of snapshotListeners) {
            cb(msg.payload, msg.timestamp || Date.now());
          }
        } else if (msg.type === 'CANDLE_UPDATE' && msg.candleUpdate) {
          for (const cb of candleListeners) {
            cb(msg.candleUpdate, msg.timestamp || Date.now());
          }
        } else if (msg.type === 'LEADER_RELEASE' && enabled && !getIsHidden()) {
          tryAcquireLeadership();
        }
      };
    } catch {
      channel = null;
    }
  }

  // Acquire immediately only if enabled and visible
  if (enabled) {
    tryAcquireLeadership();
  }

  const heartbeatTimer = hasWindow
    ? window.setInterval(() => {
        if (!enabled || getIsHidden()) {
          surrenderLeadership();
          return;
        }
        tryAcquireLeadership();
      }, heartbeatMs)
    : null;

  const handleVisibility = () => {
    if (!enabled || getIsHidden()) {
      surrenderLeadership();
    } else {
      tryAcquireLeadership();
    }
  };

  const handleBeforeUnload = () => {
    clearOwnLease();
    try {
      channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
    } catch {
      // Ignore close errors
    }
  };

  if (hasWindow) {
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', handleBeforeUnload);
  }

  return {
    tabId,
    isLeader: () => enabled && currentlyLeader,
    isEnabled: () => enabled,
    setEnabled: (nextEnabled: boolean) => {
      enabled = nextEnabled;
      if (!enabled) {
        surrenderLeadership();
      } else {
        tryAcquireLeadership();
      }
    },
    tryAcquireLeadership,
    broadcastSnapshot: (payload: TSnapshot) => {
      if (!channel || !enabled) return;
      try {
        channel.postMessage({
          type: 'SNAPSHOT',
          tabId,
          timestamp: Date.now(),
          payload
        } satisfies TabBroadcastMessage<TSnapshot, TCandle>);
      } catch {
        // Ignore serialization/channel errors
      }
    },
    subscribeSnapshots: (cb) => {
      snapshotListeners.add(cb);
      return () => {
        snapshotListeners.delete(cb);
      };
    },
    broadcastCandleUpdate: (update: TabCandleUpdatePayload<TCandle>) => {
      if (!channel || !enabled) return;
      try {
        channel.postMessage({
          type: 'CANDLE_UPDATE',
          tabId,
          timestamp: Date.now(),
          candleUpdate: update
        } satisfies TabBroadcastMessage<TSnapshot, TCandle>);
      } catch {
        // Ignore serialization/channel errors
      }
    },
    subscribeCandleUpdates: (cb) => {
      candleListeners.add(cb);
      return () => {
        candleListeners.delete(cb);
      };
    },
    release: () => {
      enabled = false;
      if (heartbeatTimer !== null && hasWindow) {
        window.clearInterval(heartbeatTimer);
      }
      if (hasWindow) {
        document.removeEventListener('visibilitychange', handleVisibility);
        window.removeEventListener('beforeunload', handleBeforeUnload);
      }
      surrenderLeadership();
      try {
        channel?.close();
      } catch {
        // Ignore close errors
      }
      snapshotListeners.clear();
      candleListeners.clear();
    }
  };
}
