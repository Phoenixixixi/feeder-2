export interface BroadcastDeviceInfo {
  clientId: string;
  role: 'pids' | 'admin';
  accountName: string;
  connectedAt: string;
}

export interface BroadcastPresenceSummary {
  total: number;
  pidsCount: number;
  adminCount: number;
  devices: BroadcastDeviceInfo[];
}

export interface BroadcastCommand {
  commandId: string;
  action: 'play' | 'stop';
  issuedAtMs: number;
  expiresAtMs: number;
  serverNowMs?: number;
  scheduleId?: string;
  whooshTrainNo?: string;
  feederTrainNo?: string;
  departureTime?: string;
  announcementType?: string;
  audioUrlId?: string;
  audioUrlEn?: string;
  label?: string;
  includeChime?: boolean;
  triggeredBy?: string;
}

export interface TriggerBroadcastPayload {
  scheduleId?: string;
  whooshTrainNo?: string;
  feederTrainNo?: string;
  departureTime?: string;
  announcementType?: string;
  audioUrlId?: string;
  audioUrlEn?: string;
  label?: string;
  includeChime?: boolean;
  triggeredBy?: string;
}

export interface TriggerBroadcastResponse {
  ok: boolean;
  command: BroadcastCommand;
  deliveredClients: number;
  summary: BroadcastPresenceSummary;
}

let serverClockOffsetMs = 0;
let hasSyncedServerClock = false;

export function getServerClockOffsetMs(): number {
  return serverClockOffsetMs;
}

export function getSyncedNowDate(): Date {
  return new Date(Date.now() + serverClockOffsetMs);
}

export function hasServerClockSynced(): boolean {
  return hasSyncedServerClock;
}

function applyServerTimestampSample(serverNowMs: number, rttMs = 0) {
  if (!Number.isFinite(serverNowMs) || serverNowMs <= 0) return;
  const estimatedServerNow = serverNowMs + rttMs / 2;
  const sampleOffset = estimatedServerNow - Date.now();
  if (!hasSyncedServerClock || Math.abs(sampleOffset - serverClockOffsetMs) > 2500) {
    serverClockOffsetMs = Math.round(sampleOffset);
  } else {
    // Smooth small jitter to avoid 1s visual clock jumps
    serverClockOffsetMs = Math.round(serverClockOffsetMs * 0.7 + sampleOffset * 0.3);
  }
  hasSyncedServerClock = true;
}

/**
 * Syncs client clock with server WIB timestamp using RTT midpoint compensation
 * so devices with skewed Windows/BIOS clocks still announce on the exact second.
 */
export async function syncServerClock(): Promise<number> {
  try {
    const t0 = performance.now();
    const res = await fetch('/api/time', { cache: 'no-store' });
    const t1 = performance.now();
    if (!res.ok) return serverClockOffsetMs;
    const data = await res.json();
    if (typeof data?.serverNowMs === 'number') {
      applyServerTimestampSample(data.serverNowMs, Math.max(0, t1 - t0));
    }
  } catch {
    // ignore transient offline state
  }
  return serverClockOffsetMs;
}

/**
 * Runs a 500ms precision ticker backed by a lightweight inline Web Worker so Chrome/Edge
 * background tab throttling (which slows setInterval to 15-60s) never delays scheduled announcements.
 */
export function startPrecisionClockTicker(onTick: () => void): () => void {
  let worker: Worker | null = null;
  let workerUrl: string | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;

  const safeTick = () => {
    try {
      onTick();
    } catch {
      // ignore
    }
  };

  if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
    try {
      const code = `setInterval(function(){ postMessage(1); }, 500);`;
      const blob = new Blob([code], { type: 'application/javascript' });
      workerUrl = URL.createObjectURL(blob);
      worker = new Worker(workerUrl);
      worker.onmessage = safeTick;
    } catch {
      worker = null;
    }
  }

  if (!worker) {
    fallbackTimer = setInterval(safeTick, 500);
  }

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void syncServerClock();
      safeTick();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      worker = null;
    }
    if (workerUrl) {
      try {
        URL.revokeObjectURL(workerUrl);
      } catch {
        // ignore
      }
      workerUrl = null;
    }
    if (fallbackTimer !== null) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

export interface BroadcastStreamCallbacks {
  clientId: string;
  role: 'pids' | 'admin';
  accountName: string;
  onCommand: (command: BroadcastCommand) => void;
  onPresence?: (summary: BroadcastPresenceSummary) => void;
  onConnectionChange?: (connected: boolean) => void;
}

const PROCESSED_BROADCAST_STORAGE_KEY = 'feeder_pids_processed_broadcast_ids';
const processedBroadcastIds = new Set<string>();

function loadPersistedBroadcastIds(): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = sessionStorage.getItem(PROCESSED_BROADCAST_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === 'string' && id) {
          processedBroadcastIds.add(id);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

function recordProcessedBroadcastId(commandId: string): void {
  processedBroadcastIds.add(commandId);
  while (processedBroadcastIds.size > 150) {
    const oldest = processedBroadcastIds.values().next().value;
    if (!oldest) break;
    processedBroadcastIds.delete(oldest);
  }
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(
        PROCESSED_BROADCAST_STORAGE_KEY,
        JSON.stringify(Array.from(processedBroadcastIds).slice(-100))
      );
    } catch {
      // ignore storage errors
    }
  }
}

loadPersistedBroadcastIds();

/**
 * Subscribes this device/tab to the real-time Server-Sent Events broadcast stream,
 * with automatic reconnection and fallback state reconciliation if SSE drops.
 */
export function subscribeBroadcastStream(opts: BroadcastStreamCallbacks): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let closed = false;
  let eventSource: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  let isSseConnected = false;

  const dispatchIfNew = (cmd: BroadcastCommand | null | undefined, maxPlayAgeMs?: number) => {
    if (!cmd || !cmd.commandId || processedBroadcastIds.has(cmd.commandId)) return;
    const nowSynced = Date.now() + serverClockOffsetMs;
    if (typeof cmd.expiresAtMs === 'number' && cmd.expiresAtMs < nowSynced - 2000) {
      return;
    }
    if (
      maxPlayAgeMs !== undefined &&
      cmd.action === 'play' &&
      typeof cmd.issuedAtMs === 'number' &&
      nowSynced - cmd.issuedAtMs > maxPlayAgeMs
    ) {
      return;
    }
    recordProcessedBroadcastId(cmd.commandId);
    opts.onCommand(cmd);
  };

  const buildUrl = () => {
    const params = new URLSearchParams({
      clientId: opts.clientId,
      role: opts.role,
      accountName: opts.accountName || 'Akun Utama (Default)',
    });
    return `/api/broadcast/stream?${params.toString()}`;
  };

  const stopFallbackPoller = () => {
    if (fallbackPollTimer !== null) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  };

  const startFallbackPoller = () => {
    if (fallbackPollTimer !== null || closed) return;
    fallbackPollTimer = setInterval(() => {
      if (closed || isSseConnected) return;
      void fetch('/api/broadcast/state', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data || closed) return;
          if (typeof data.serverNowMs === 'number') {
            applyServerTimestampSample(data.serverNowMs);
          }
          if (data.summary) {
            opts.onPresence?.(data.summary);
          }
          if (data.lastCommand) {
            // Only accept recently-issued play commands over fallback polling to prevent mid-playback restarts
            dispatchIfNew(data.lastCommand, 5000);
          }
        })
        .catch(() => {});
    }, 3000);
  };

  const connect = () => {
    if (closed) return;
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }

    try {
      const es = new EventSource(buildUrl());
      eventSource = es;

      es.addEventListener('hello', (ev: MessageEvent) => {
        if (closed) return;
        isSseConnected = true;
        stopFallbackPoller();
        opts.onConnectionChange?.(true);
        try {
          const data = JSON.parse(ev.data);
          if (typeof data?.serverNowMs === 'number') {
            applyServerTimestampSample(data.serverNowMs);
          }
          if (data?.summary) {
            opts.onPresence?.(data.summary);
          }
          // Only trigger an active broadcast on reconnect if it was issued very recently (< 4s ago)
          if (data?.lastCommand) {
            dispatchIfNew(data.lastCommand, 4000);
          }
        } catch {
          // ignore malformed payload
        }
      });

      es.addEventListener('presence', (ev: MessageEvent) => {
        if (closed) return;
        try {
          const summary = JSON.parse(ev.data) as BroadcastPresenceSummary;
          opts.onPresence?.(summary);
        } catch {
          // ignore
        }
      });

      es.addEventListener('broadcast', (ev: MessageEvent) => {
        if (closed) return;
        try {
          const cmd = JSON.parse(ev.data) as BroadcastCommand;
          if (typeof cmd?.serverNowMs === 'number') {
            applyServerTimestampSample(cmd.serverNowMs);
          }
          dispatchIfNew(cmd);
        } catch {
          // ignore
        }
      });

      es.addEventListener('ping', (ev: MessageEvent) => {
        if (closed) return;
        try {
          const data = JSON.parse(ev.data);
          if (typeof data?.serverNowMs === 'number') {
            applyServerTimestampSample(data.serverNowMs);
          }
        } catch {
          // ignore
        }
      });

      es.onerror = () => {
        if (closed) return;
        isSseConnected = false;
        opts.onConnectionChange?.(false);
        try {
          es.close();
        } catch {
          // ignore
        }
        if (eventSource === es) {
          eventSource = null;
        }
        startFallbackPoller();
        if (reconnectTimer === null) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 3000);
        }
      };
    } catch {
      isSseConnected = false;
      opts.onConnectionChange?.(false);
      startFallbackPoller();
    }
  };

  void syncServerClock();
  connect();

  return () => {
    closed = true;
    isSseConnected = false;
    stopFallbackPoller();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }
  };
}

export async function triggerBroadcastPlayback(
  payload: TriggerBroadcastPayload
): Promise<TriggerBroadcastResponse> {
  const res = await fetch('/api/broadcast/play', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal mengirim siaran ke seluruh perangkat.');
  }
  return data as TriggerBroadcastResponse;
}

export async function stopBroadcastPlayback(
  triggeredBy?: string
): Promise<TriggerBroadcastResponse> {
  const res = await fetch('/api/broadcast/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ triggeredBy: triggeredBy || 'Dashboard Admin' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Gagal menghentikan siaran di seluruh perangkat.');
  }
  return data as TriggerBroadcastResponse;
}
