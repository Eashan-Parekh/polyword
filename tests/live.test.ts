import assert from 'node:assert/strict';
import { get, type IncomingMessage } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { GameStore } from '../src/client/store.ts';
import type { ChangeFrame, SolverEventData } from '../src/shared/events.ts';
import { newService } from './helpers.ts';
import { openClient, startServer, until } from './liveHelpers.ts';

type Client = Awaited<ReturnType<typeof openClient>>;
type Server = Awaited<ReturnType<typeof startServer>>;

const everyBoard = (count: number, guess: string) => Array.from({ length: count }, (_, boardId) => ({ boardId, guess }));

async function caughtUp(server: Server, client: Client, sessionId: string) {
  const { revision } = await server.service.getSession(sessionId);
  await until(() => client.store.revision === revision, `revision ${revision}`);
}

/** The mirror must equal the server for statuses, counters and every held board. */
async function assertMirrors(server: Server, client: Client, sessionId: string, boardIds: number[]) {
  const truth = await server.service.getSnapshot(sessionId);
  assert.equal(client.store.statuses, truth.statuses);
  const { active, won, lost, guessCount } = client.store.summary;
  assert.deepEqual([active, won, lost, guessCount], [truth.summary.active, truth.summary.won, truth.summary.lost, truth.summary.guessCount]);
  for (const id of boardIds) {
    const [real] = await server.service.getBoards(sessionId, [id]);
    await until(() => client.store.board(id)?.revision === real!.revision, `board ${id}`);
    assert.deepEqual(client.store.board(id), real);
  }
}

/** Runs a test with a server, and always shuts everything down. */
function live(name: string, body: (server: Server, track: (c: Client) => Client) => Promise<void>, options = {}) {
  test(name, async () => {
    const server = await startServer(options);
    const clients: Client[] = [];
    try {
      await body(server, (client) => (clients.push(client), client));
    } finally {
      clients.forEach((c) => c.stop());
      server.stop();
    }
  });
}

live('several clients receive the same changes without reloading', async (server, track) => {
  const { sessionId } = await server.service.createSession({ boardCount: 5 });
  const clients: Client[] = [];
  for (let i = 0; i < 3; i++) clients.push(track(await openClient(server.base, server.service, sessionId)));
  clients.forEach((c) => c.store.ensureBoard(2));
  await until(() => clients.every((c) => c.store.board(2) && c.store.connection === 'live'), 'clients to load');
  await server.service.submitGuesses(sessionId, [{ boardId: 2, guess: 'crane' }, { boardId: 4, guess: 'slate' }]);
  for (const client of clients) {
    await caughtUp(server, client, sessionId);
    await assertMirrors(server, client, sessionId, [2]);
    assert.equal(client.store.board(4), undefined, 'unviewed boards are not stored');
    assert.equal(client.stats.connections, 1, 'one stream per session, not per board');
  }
});

live('a dropped client reconnects and recovers exactly what it missed', async (server, track) => {
  const { sessionId } = await server.service.createSession({ boardCount: 10 });
  const client = track(await openClient(server.base, server.service, sessionId, 60));
  client.store.ensureBoard(3);
  await until(() => !!client.store.board(3) && client.store.connection === 'live', 'load');
  const seen = client.store.revision;
  client.dropConnection();
  assert.equal(client.store.connection, 'reconnecting');
  await server.service.submitGuesses(sessionId, everyBoard(10, 'crane'));
  assert.equal(client.store.revision, seen);
  await caughtUp(server, client, sessionId);
  assert.equal(client.store.connection, 'live');
  assert.equal(client.stats.resyncs, 0, 'replayed from the log, no snapshot needed');
  assert.ok(client.stats.urls.at(-1)!.endsWith(`after=${seen}`));
  await assertMirrors(server, client, sessionId, [3]);
});

live(
  'a client too far behind is resynchronised from a snapshot',
  async (server, track) => {
    const { sessionId } = await server.service.createSession({ boardCount: 40, maxAttempts: 2 });
    const client = track(await openClient(server.base, server.service, sessionId, 60));
    client.store.ensureBoard(7);
    await until(() => !!client.store.board(7) && client.store.connection === 'live', 'load');
    client.dropConnection();
    // Eighty separate requests, eighty events: more than the log keeps.
    for (const word of ['crane', 'slate']) {
      for (let id = 0; id < 40; id++) await server.service.submitGuesses(sessionId, [{ boardId: id, guess: word }]);
    }
    await caughtUp(server, client, sessionId);
    assert.equal(client.stats.resyncs, 1);
    await assertMirrors(server, client, sessionId, [7]);
    assert.equal(client.store.summary.active, 0);
    // Following continues normally afterwards.
    server.service.publishSolverEvent(sessionId, { type: 'solver.completed', solverId: 's', outcome: 'finished', solved: 0, failed: 40 });
    await caughtUp(server, client, sessionId);
  },
  { logCapacity: 20 },
);

live('large session: a maximum-size turn arrives in batches', async (server, track) => {
  const { maxBoards } = await server.service.getRules();
  const { sessionId } = await server.service.createSession({ boardCount: maxBoards });
  const client = track(await openClient(server.base, server.service, sessionId));
  client.store.ensureBoard(0);
  client.store.ensureBoard(maxBoards - 1);
  await until(() => !!client.store.board(0) && client.store.connection === 'live', 'load');
  await server.service.submitGuesses(sessionId, everyBoard(maxBoards, 'crane'));
  await caughtUp(server, client, sessionId);
  assert.equal(client.stats.resyncs, 0);
  assert.ok(client.stats.frames <= 20, `${client.stats.frames} frames`);
  await assertMirrors(server, client, sessionId, [0, maxBoards - 1]);
});

live('high frequency: thousands of separate updates are batched and none are lost', async (server, track) => {
  const { sessionId } = await server.service.createSession({ boardCount: 500, maxAttempts: 6 });
  const client = track(await openClient(server.base, server.service, sessionId));
  for (let id = 0; id < 20; id++) client.store.ensureBoard(id);
  await until(() => !!client.store.board(19) && client.store.connection === 'live', 'load');
  const words = ['crane', 'slate', 'build', 'fuzzy', 'whomp', 'gawky'];
  for (let i = 0; i < 3000; i++) {
    await server.service.submitGuesses(sessionId, [{ boardId: i % 500, guess: words[Math.floor(i / 500)]! }]);
    if (i % 100 === 99) await new Promise((r) => setImmediate(r));
  }
  await caughtUp(server, client, sessionId);
  assert.ok(client.stats.frames < 300, `${client.stats.frames} frames for 3,000 operations`);
  await assertMirrors(server, client, sessionId, Array.from({ length: 20 }, (_, i) => i));
});

live('solver events reach followers in order', async (server, track) => {
  const { sessionId } = await server.service.createSession({ boardCount: 1 });
  const client = track(await openClient(server.base, server.service, sessionId));
  const got: string[] = [];
  client.store.onSolverEvent((e: SolverEventData) => got.push(e.type));
  server.service.publishSolverEvent(sessionId, { type: 'solver.started', solverId: 'a', strategy: 'x', boardCount: 1 });
  server.service.publishSolverEvent(sessionId, { type: 'solver.completed', solverId: 'a', outcome: 'finished', solved: 0, failed: 0 });
  await caughtUp(server, client, sessionId);
  assert.deepEqual(got, ['solver.started', 'solver.completed']);
});

live('deleting a session ends its streams and releases listeners', async (server, track) => {
  const { sessionId } = await server.service.createSession({ boardCount: 1 });
  const client = track(await openClient(server.base, server.service, sessionId));
  await until(() => client.store.connection === 'live', 'live');
  await server.service.deleteSession(sessionId);
  await until(() => client.store.connection === 'closed', 'closed');
  assert.equal(server.service.listenerCount(sessionId), 0);
});

live('Last-Event-ID resumes a standard EventSource; bad cursors are refused', async (server) => {
  const { sessionId } = await server.service.createSession({ boardCount: 1 });
  // Two separate requests: revisions 2 and 3.
  await server.service.submitGuesses(sessionId, [{ boardId: 0, guess: 'crane' }]);
  await server.service.submitGuesses(sessionId, [{ boardId: 0, guess: 'slate' }]);
  const url = `${server.base}/sessions/${sessionId}/events`;
  const abort = new AbortController();
  const response = await fetch(`${url}?after=0`, { headers: { 'Last-Event-ID': '2' }, signal: abort.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  let text = '';
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes('event: changes')) break;
  }
  abort.abort();
  const frame = JSON.parse(/^data: (.*)$/m.exec(text)![1]!) as ChangeFrame;
  assert.equal(frame.from, 3);
  assert.equal(frame.sessionId, sessionId);
  assert.equal((await fetch(`${url}?after=-1`)).status, 400);
  assert.equal((await fetch(`${server.base}/sessions/nope/events`)).status, 404);
});

// Stale and out-of-order input, applied to the store directly.
async function fixture(boardCount = 3) {
  const service = newService();
  const { sessionId } = await service.createSession({ boardCount });
  const { summary, statuses } = await service.getSnapshot(sessionId);
  const store = new GameStore(service, summary, statuses, 5);
  const frame = (after: number): ChangeFrame => {
    const events = service.readEvents(sessionId, after, 1000).events!;
    return { sessionId, from: events[0]!.revision, to: events.at(-1)!.revision, events };
  };
  return { service, sessionId, store, frame };
}

test('duplicate and stale frames, snapshots and replies are ignored', async () => {
  const { service, sessionId, store, frame } = await fixture();
  const oldSnapshot = await service.getSnapshot(sessionId);
  store.ensureBoard(0);
  await until(() => !!store.board(0), 'load');
  const first = await service.submitGuesses(sessionId, [{ boardId: 0, guess: 'fuzzy' }]);
  const firstFrame = frame(1);
  await service.submitGuesses(sessionId, [{ boardId: 0, guess: 'crane' }]);
  assert.equal(store.applyFrame(frame(1)), true);
  const held = store.board(0)!;
  const state = [store.revision, store.statuses, store.summary.guessCount];

  assert.equal(store.applyFrame(firstFrame), true);
  store.apply(first.results, first.summary);
  store.applySnapshot(oldSnapshot);
  assert.equal(store.board(0), held, 'an older reply must not replace a newer board');
  assert.deepEqual([store.revision, store.statuses, store.summary.guessCount], state);
});

test('a gap in the stream is reported and repaired by resync', async () => {
  const { service, sessionId, store } = await fixture();
  store.ensureBoard(0);
  await until(() => !!store.board(0), 'load');
  await service.submitGuesses(sessionId, [{ boardId: 0, guess: 'fuzzy' }]);
  await service.submitGuesses(sessionId, [{ boardId: 1, guess: 'fuzzy' }]);
  const events = service.readEvents(sessionId, 2, 10).events!; // skips revision 2
  assert.equal(store.applyFrame({ sessionId, from: 3, to: events.at(-1)!.revision, events }), false);
  assert.equal(store.revision, 1, 'nothing after a gap is applied');
  await store.resync();
  assert.equal(store.revision, (await service.getSession(sessionId)).revision);
  await until(() => store.board(0)!.revision === 1, 'board re-read');
});

test('a board read overtaken by an event is read again', async () => {
  const { service, sessionId, frame } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reads = 0;
  const slow = Object.assign(Object.create(service), {
    getBoards: async (id: string, ids: number[]) => {
      const result = await service.getBoards(id, ids); // taken before the guess
      if (++reads === 1) await gate;
      return result;
    },
  });
  const { summary, statuses } = await service.getSnapshot(sessionId);
  const store = new GameStore(slow, summary, statuses, 5);
  store.ensureBoard(1);
  await until(() => reads === 1, 'read to start');
  await service.submitGuesses(sessionId, [{ boardId: 1, guess: 'fuzzy' }]);
  store.applyFrame(frame(1));
  release();
  await until(() => store.board(1)?.revision === 1, 'fresh read');
  assert.equal(reads, 2);
});

test('one board change leaves every other board object, and one render pass', async () => {
  const { service, sessionId, frame } = await fixture(50);
  const { summary, statuses } = await service.getSnapshot(sessionId);
  const queue: (() => void)[] = [];
  const store = new GameStore(service, summary, statuses, 5, (task) => queue.push(task));
  let renders = 0;
  store.subscribe(() => renders++);
  for (let i = 0; i < 50; i++) store.ensureBoard(i);
  await until(() => !!store.board(49), 'load');
  queue.splice(0).forEach((task) => task());
  renders = 0;
  const before = Array.from({ length: 50 }, (_, i) => store.board(i));
  for (const word of ['fuzzy', 'crane', 'slate']) {
    const after = store.revision;
    await service.submitGuesses(sessionId, [{ boardId: 7, guess: word }]);
    store.applyFrame(frame(after));
  }
  assert.equal(queue.length, 1, 'three frames before a repaint schedule one notification');
  queue.splice(0).forEach((task) => task());
  assert.equal(renders, 1);
  before.forEach((view, i) => assert.equal(store.board(i) === view, i !== 7, `board ${i}`));
});

live(
  'a client that stops reading does not queue without limit, and is told to resync',
  async (server) => {
    const { sessionId } = await server.service.createSession({ boardCount: 12_000, maxAttempts: 6 });
    const response = await new Promise<IncomingMessage>((done) => get(`${server.base}/sessions/${sessionId}/events?after=1`, done));
    response.pause();
    // Large events (a whole session's guesses each) fill the socket; then many
    // small ones wrap the log past the stalled reader's position.
    for (const word of ['crane', 'slate', 'build']) {
      await server.service.submitGuesses(sessionId, everyBoard(12_000, word));
      await sleep(100);
    }
    for (let id = 0; id < 3_000; id++) await server.service.submitGuesses(sessionId, [{ boardId: id, guess: 'fuzzy' }]);
    let text = '';
    response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
    response.resume();
    await until(() => text.includes('event: resync'), 'resync notice', 10_000);
    response.destroy();
  },
  { logCapacity: 2_000 },
);
