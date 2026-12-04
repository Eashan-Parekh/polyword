/** Measures live updates over real HTTP: every board guessed each turn, with several followers. */
import assert from 'node:assert/strict';
import { openClient, startServer, until } from '../tests/liveHelpers.ts';

const CLIENTS = 3;
const WORDS = ['crane', 'slate', 'build', 'fuzzy', 'whomp', 'gawky'];
const server = await startServer();
const { maxBoards } = await server.service.getRules();

for (const boards of [1000, 5000, 10_000, maxBoards]) {
  const { sessionId } = await server.service.createSession({ boardCount: boards });
  const clients = await Promise.all(
    Array.from({ length: CLIENTS }, () => openClient(server.base, server.service, sessionId)),
  );
  clients.forEach((c) => { for (let i = 0; i < 40; i++) c.store.ensureBoard(i); });
  await until(() => clients.every((c) => c.store.board(39) && c.store.connection === 'live'), 'clients');

  const turns: number[] = [];
  for (const guess of WORDS) {
    const start = performance.now();
    await server.service.submitGuesses(sessionId, Array.from({ length: boards }, (_, boardId) => ({ boardId, guess })));
    const { revision } = await server.service.getSession(sessionId);
    await until(() => clients.every((c) => c.store.revision === revision), 'turn', 30_000);
    turns.push(Math.round(performance.now() - start));
  }
  const truth = await server.service.getSnapshot(sessionId);
  for (const c of clients) assert.equal(c.store.statuses, truth.statuses);
  const { stats } = clients[0]!;
  console.log(
    `${String(boards).padStart(6)} boards | turn until ${CLIENTS} clients current (ms): ${turns.join(' ')} | ` +
      `per client ${(stats.bytes / WORDS.length / 1e6).toFixed(2)} MB and ${Math.round(stats.frames / WORDS.length)} messages per turn | resyncs ${stats.resyncs}`,
  );
  clients.forEach((c) => c.stop());
  await server.service.deleteSession(sessionId);
}

// One guess at a time, as a watched solver would produce them.
const { sessionId } = await server.service.createSession({ boardCount: maxBoards });
const client = await openClient(server.base, server.service, sessionId);
await until(() => client.store.connection === 'live', 'client');
const latencies: number[] = [];
for (let i = 0; i < 100; i++) {
  const start = performance.now();
  await server.service.submitGuesses(sessionId, [{ boardId: i, guess: 'crane' }]);
  const { revision } = await server.service.getSession(sessionId);
  while (client.store.revision !== revision) await new Promise((r) => setTimeout(r, 1));
  latencies.push(performance.now() - start);
}
latencies.sort((a, b) => a - b);
console.log(`single guess to client at ${maxBoards} boards: median ${latencies[50]!.toFixed(0)} ms, p95 ${latencies[95]!.toFixed(0)} ms`);
client.stop();

// Memory held by full event logs.
const before = process.memoryUsage().heapUsed;
const ids: string[] = [];
for (let s = 0; s < 3; s++) {
  const { sessionId: id } = await server.service.createSession({ boardCount: maxBoards });
  ids.push(id);
  for (const guess of WORDS.slice(0, 2)) {
    await server.service.submitGuesses(id, Array.from({ length: maxBoards }, (_, boardId) => ({ boardId, guess })));
  }
}
console.log(`heap per session with a full 50,000-event log: ${((process.memoryUsage().heapUsed - before) / ids.length / 1e6).toFixed(1)} MB (approximate)`);
server.stop();
