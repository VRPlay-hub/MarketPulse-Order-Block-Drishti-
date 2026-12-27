/**
 * Lightweight client-side multi-tab coordinator using BroadcastChannel + localStorage leader lease.
 * Prevents duplicate upstream REST polling when multiple MarketPulse tabs are open simultaneously.
 * Falls back gracefully to independent single-tab polling when browser storage/channels are unavailable.
 */

export interface TabLeaseRecord {
  tabId: string;
  updatedAt: number;
}

export interface TabBroadcastMessage<TSnapshot = unknown> {
  type: 'SNAPSHOT' | 'LEADER_HEARTBEAT' | 'LEADER_RELEASE';
  tabId: string;
  timestamp: number;
  payload?: TSnapshot;
}

export const TAB_SYNC_CHANNEL_NAME = 'marketpulse_sync_v1';
export const TAB_LEADER_LEASE_KEY = 'marketpulse_leader_lease_v1';
export const TAB_LEADER_LEASE_TTL_MS = 12000;
export const TAB_LEADER_HEARTBEAT_MS = 4000;

function generateTabId(): string {
  return `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface TabCoordinatorHandle<TSnapshot> {
  readonly tabId: string;
  isLeader: () => boolean;
  tryAcquireLeadership: () => boolean;
  broadcastSnapshot: (payload: TSnapshot) => void;
  subscribeSnapshots: (cb: (payload: TSnapshot, receivedAt: number) => void) => () => void;
  release: () => void;
}

export function createTabCoordinator<TSnapshot = unknown>(options?: {
  channelName?: string;
  leaseKey?: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
}): TabCoordinatorHandle<TSnapshot> {
  const tabId = generateTabId();
  const channelName = options?.channelName ?? TAB_SYNC_CHANNEL_NAME;
  const leaseKey = options?.leaseKey ?? TAB_LEADER_LEASE_KEY;
  const leaseTtlMs = options?.leaseTtlMs ?? TAB_LEADER_LEASE_TTL_MS;
  const heartbeatMs = options?.heartbeatMs ?? TAB_LEADER_HEARTBEAT_MS;

  const hasWindow = typeof window !== 'undefined';
  const hasStorage = hasWindow && typeof window.localStorage !== 'undefined';
  const hasBroadcast = hasWindow && typeof BroadcastChannel !== 'undefined';

  let channel: BroadcastChannel | null = null;
  let currentlyLeader = !hasStorage; // Without storage, assume single active tab
  const listeners = new Set<(payload: TSnapshot, receivedAt: number) => void>();

  const readLease = (): TabLeaseRecord | null => {
    if (!hasStorage) return null;
    try {
      const raw = window.localStorage.getItem(leaseKey);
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
    if (!hasStorage) return;
    try {
      window.localStorage.setItem(leaseKey, JSON.stringify(record));
    } catch {
      // Ignore storage errors in restricted contexts
    }
  };

  const clearOwnLease = (): void => {
    if (!hasStorage) return;
    try {
      const current = readLease();
      if (current && current.tabId === tabId) {
        window.localStorage.removeItem(leaseKey);
      }
    } catch {
      // Ignore storage errors
    }
  };

  const tryAcquireLeadership = (): boolean => {
    if (!hasStorage) {
      currentlyLeader = true;
      return true;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      if (currentlyLeader) {
        currentlyLeader = false;
        clearOwnLease();
        channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
      }
      return false;
    }

    const now = Date.now();
    const lease = readLease();
    if (!lease || lease.tabId === tabId || now - lease.updatedAt > leaseTtlMs) {
      writeLease({ tabId, updatedAt: now });
      const verify = readLease();
      currentlyLeader = !verify || verify.tabId === tabId;
      if (currentlyLeader) {
        channel?.postMessage({ type: 'LEADER_HEARTBEAT', tabId, timestamp: now } satisfies TabBroadcastMessage);
      }
      return currentlyLeader;
    }

    currentlyLeader = false;
    return false;
  };

  if (hasBroadcast) {
    try {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = (event: MessageEvent<TabBroadcastMessage<TSnapshot>>) => {
        const msg = event.data;
        if (!msg || msg.tabId === tabId) return;
        if (msg.type === 'SNAPSHOT' && msg.payload !== undefined) {
          for (const cb of listeners) {
            cb(msg.payload, msg.timestamp || Date.now());
          }
        } else if (msg.type === 'LEADER_RELEASE') {
          tryAcquireLeadership();
        }
      };
    } catch {
      channel = null;
    }
  }

  // Acquire immediately if visible
  tryAcquireLeadership();

  const heartbeatTimer = hasWindow
    ? window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) {
          if (currentlyLeader) {
            currentlyLeader = false;
            clearOwnLease();
            channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
          }
          return;
        }
        tryAcquireLeadership();
      }, heartbeatMs)
    : null;

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      if (currentlyLeader) {
        currentlyLeader = false;
        clearOwnLease();
        channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
      }
    } else {
      tryAcquireLeadership();
    }
  };

  const handleBeforeUnload = () => {
    clearOwnLease();
    channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
  };

  if (hasWindow) {
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', handleBeforeUnload);
  }

  return {
    tabId,
    isLeader: () => currentlyLeader,
    tryAcquireLeadership,
    broadcastSnapshot: (payload: TSnapshot) => {
      if (!channel) return;
      try {
        channel.postMessage({
          type: 'SNAPSHOT',
          tabId,
          timestamp: Date.now(),
          payload
        } satisfies TabBroadcastMessage<TSnapshot>);
      } catch {
        // Ignore serialization/channel errors
      }
    },
    subscribeSnapshots: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    release: () => {
      if (heartbeatTimer !== null && hasWindow) {
        window.clearInterval(heartbeatTimer);
      }
      if (hasWindow) {
        document.removeEventListener('visibilitychange', handleVisibility);
        window.removeEventListener('beforeunload', handleBeforeUnload);
      }
      clearOwnLease();
      try {
        channel?.postMessage({ type: 'LEADER_RELEASE', tabId, timestamp: Date.now() } satisfies TabBroadcastMessage);
        channel?.close();
      } catch {
        // Ignore close errors
      }
      listeners.clear();
    }
  };
}
