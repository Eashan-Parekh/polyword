import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StreamSource } from '../src/client/live.ts';
import { followSession } from '../src/client/live.ts';
import { GameStore } from '../src/client/store.ts';
import { GameService, type GameServiceOptions } from '../src/engine/gameService.ts';
import { createApp } from '../src/server/app.ts';
import { dictionary } from './helpers.ts';

export async function startServer(options: GameServiceOptions = {}) {
  const service = new GameService(dictionary, options);
  const app = createApp(service);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api`;
  const stop = () => {
    app.closeAllConnections();
    app.close();
  };
  return { service, app, base, stop };
}

/** A minimal EventSource for Node, with counters the tests can inspect. */
export function testSource() {
  const stats = { connections: 0, frames: 0, bytes: 0, resyncs: 0, urls: [] as string[] };
  let abort: AbortController | null = null;
  const source: StreamSource = (url, handlers) => {
    const controller = (abort = new AbortController());
    stats.connections++;
    stats.urls.push(url);
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(String(response.status));
        handlers.open();
        let buffer = '';
        for await (const text of response.body!.pipeThrough(new TextDecoderStream())) {
          stats.bytes += text.length;
          buffer += text;
          let end: number;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1] as 'changes' | 'resync' | 'closed' | undefined;
            if (!event || controller.signal.aborted) continue;
            if (event === 'changes') stats.frames++;
            if (event === 'resync') stats.resyncs++;
            handlers.message(event, /^data: (.*)$/m.exec(block)![1]!);
          }
        }
        throw new Error('stream ended');
      } catch {
        if (!controller.signal.aborted) handlers.error();
      }
    })();
    return () => controller.abort();
  };
  /** Simulates the network dropping: the client sees an error, not a clean close. */
  const drop = (handlersError: () => void) => {
    abort?.abort();
    handlersError();
  };
  return { source, stats, drop };
}

/** A client exactly as the UI builds one: a store following the stream over HTTP. */
export async function openClient(base: string, service: GameService, sessionId: string, retryMs = 10) {
  const { summary, statuses } = await service.getSnapshot(sessionId);
  const store = new GameStore(service, summary, statuses, 5);
  store.subscribe(() => {});
  const net = testSource();
  let fail: () => void = () => {};
  const source: StreamSource = (url, handlers) => {
    fail = handlers.error;
    return net.source(url, handlers);
  };
  const stop = followSession(store, {
    source,
    base,
    retryMs,
    sessionExists: (id) => service.getSession(id).then(() => true, () => false),
  });
  return { store, stats: net.stats, stop, dropConnection: () => net.drop(fail) };
}

export async function until(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}
