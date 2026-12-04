import type { ChangeFrame } from '../shared/events.ts';
import type { GameStore } from './store.ts';

export interface StreamHandlers {
  open(): void;
  message(event: 'changes' | 'resync' | 'closed', data: string): void;
  error(): void;
}

/** Opens a server-sent event stream and returns the function that closes it. */
export type StreamSource = (url: string, handlers: StreamHandlers) => () => void;

export const eventSource: StreamSource = (url, handlers) => {
  const source = new EventSource(url);
  source.onopen = () => handlers.open();
  source.onerror = () => handlers.error();
  for (const name of ['changes', 'resync', 'closed'] as const) {
    source.addEventListener(name, (e) => handlers.message(name, (e as MessageEvent<string>).data));
  }
  return () => source.close();
};

export interface LiveOptions {
  source?: StreamSource;
  /** Resolves false once the server no longer has the session. */
  sessionExists: (sessionId: string) => Promise<boolean>;
  base?: string;
  retryMs?: number;
}

/**
 * Keeps a store following its session. Reconnection is handled here rather
 * than by EventSource, which gives up for good on an error response, and so
 * that every connection resumes from exactly what the store has applied.
 */
export function followSession(store: GameStore, options: LiveOptions): () => void {
  const { source = eventSource, sessionExists, base = '/api', retryMs = 500 } = options;
  const sessionId = store.summary.sessionId;
  let close: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = retryMs;
  /** Bumped to make callbacks from an abandoned connection do nothing. */
  let generation = 0;
  let stopped = false;

  const disconnect = () => {
    generation++;
    close?.();
    close = null;
  };

  const end = () => {
    stopped = true;
    disconnect();
    store.setConnection('closed');
  };

  const connect = () => {
    if (stopped) return;
    const mine = ++generation;
    const url = `${base}/sessions/${encodeURIComponent(sessionId)}/events?after=${store.revision}`;
    close = source(url, {
      open: () => {
        if (mine !== generation) return;
        delay = retryMs;
        store.setConnection('live');
      },
      message: (event, data) => {
        if (mine !== generation) return;
        if (event === 'closed') end();
        else if (event === 'resync' || !store.applyFrame(JSON.parse(data) as ChangeFrame)) void catchUp();
      },
      error: () => {
        if (mine === generation) void retry();
      },
    });
  };

  const catchUp = async () => {
    disconnect();
    const mine = generation;
    try {
      await store.resync();
      if (mine === generation) connect();
    } catch {
      if (mine === generation) void retry();
    }
  };

  const retry = async () => {
    disconnect();
    const mine = generation;
    store.setConnection('reconnecting');
    const exists = await sessionExists(sessionId).catch(() => true); // unreachable: keep trying
    if (stopped || mine !== generation) return;
    if (!exists) return end();
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 10_000);
  };

  store.setConnection('connecting');
  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    disconnect();
  };
}
