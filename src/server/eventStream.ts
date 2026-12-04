import type { ServerResponse } from 'node:http';
import type { GameService } from '../engine/gameService.ts';
import type { ChangeFrame, ResyncNotice } from '../shared/events.ts';

/** Changes arriving within this window travel in one message. */
const BATCH_MS = 25;
const MAX_EVENTS_PER_FRAME = 2000;
const HEARTBEAT_MS = 15_000;

/**
 * Server-sent events for one client following one session.
 * There is no per-client queue: the client has a cursor into the session's log.
 * A slow reader just lags behind, and is told to resynchronise if the log
 * wraps past it.
 */
export function streamEvents(service: GameService, res: ServerResponse, sessionId: string, after: number): void {
  let cursor = after;
  let timer: NodeJS.Timeout | null = null;
  let draining = false;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });

  const send = (event: string, data: unknown, id: number): boolean =>
    res.write(`event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`);

  const schedule = (delay = BATCH_MS) => {
    if (!draining && !res.writableEnded) timer ??= setTimeout(flush, delay);
  };

  const flush = () => {
    timer = null;
    if (res.writableEnded || res.destroyed) return;
    const { revision, events } = service.readEvents(sessionId, cursor, MAX_EVENTS_PER_FRAME);
    let accepted = true;
    if (events === null) {
      cursor = revision;
      accepted = send('resync', { sessionId, revision } satisfies ResyncNotice, revision);
    } else if (events.length > 0) {
      const from = events[0]!.revision;
      cursor = events.at(-1)!.revision;
      accepted = send('changes', { sessionId, from, to: cursor, events } satisfies ChangeFrame, cursor);
    }
    if (!accepted) {
      draining = true;
      res.once('drain', () => {
        draining = false;
        schedule(0);
      });
    } else if (cursor < revision) schedule(0);
  };

  const unsubscribe = service.subscribe(sessionId, {
    onChange: () => schedule(),
    onClose: () => {
      send('closed', { sessionId }, cursor);
      res.end();
    },
  });
  const heartbeat = setInterval(() => !draining && res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    if (timer) clearTimeout(timer);
  });

  res.write('retry: 1000\n\n');
  flush();
}
