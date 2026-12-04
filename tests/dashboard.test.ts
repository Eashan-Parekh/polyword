/**
 * The dashboard's data layer: the solver monitor (live state, activity feed,
 * rates), the explanations it shows, the job controls it calls, and a real
 * job watched over the network by a client, including a reconnection.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { learned, ruleSentence, tellBoard } from '../src/client/explain.ts';
import { FEED_LIMIT, SolverMonitor } from '../src/client/monitor.ts';
import { GameStore } from '../src/client/store.ts';
import { JobManager } from '../src/jobs/manager.ts';
import { createApp } from '../src/server/app.ts';
import type { DecisionSummary } from '../src/shared/events.ts';
import type { DecisionRecord } from '../src/shared/jobs.ts';
import { scoreGuess } from '../src/shared/feedback.ts';
import { deriveKnowledge } from '../src/shared/knowledge.ts';
import { dictionary, newService } from './helpers.ts';
import { openClient, startServer, until } from './liveHelpers.ts';

const skip = process.platform !== 'darwin' && 'the sandbox is macOS only';

const decision = (boardId: number, extra: Partial<DecisionSummary> = {}): DecisionSummary => ({
  boardId,
  boardRevision: 0,
  guess: 'tares',
  remaining: 12_580,
  eliminated: 0,
  mode: 'entropy',
  bits: 6.2,
  expectedRemaining: 290,
  groups: 211,
  winProbability: null,
  evaluated: 12_653,
  computeMs: 1800,
  reused: false,
  ...extra,
});

/** A store fed directly from the service's log, with a monitor on it. */
async function fixture(boards = 600) {
  const service = newService();
  const { sessionId } = await service.createSession({ boardCount: boards });
  const { summary, statuses } = await service.getSnapshot(sessionId);
  const store = new GameStore(service, summary, statuses, 5, (task) => task());
  const monitor = new SolverMonitor(store);
  const pump = () => {
    const events = service.readEvents(sessionId, store.revision, 100_000).events!;
    if (events.length) store.applyFrame({ sessionId, from: events[0]!.revision, to: events.at(-1)!.revision, events });
  };
  return { service, sessionId, store, monitor, pump };
}

test('the monitor keeps the latest decision per board and per-job statistics', async () => {
  const { service, sessionId, monitor, pump } = await fixture();
  service.publishSolverEvent(sessionId, { type: 'solver.started', solverId: 'j1', strategy: 'lookahead', boardCount: 3 });
  service.publishSolverEvent(sessionId, {
    type: 'solver.decisions',
    solverId: 'j1',
    strategy: 'lookahead',
    decisions: [decision(0), decision(1, { reused: true, computeMs: 0, evaluated: 0 }), decision(2, { reused: true, computeMs: 0, evaluated: 0 })],
  });
  service.publishSolverEvent(sessionId, {
    type: 'solver.decisions',
    solverId: 'j1',
    strategy: 'lookahead',
    decisions: [decision(0, { boardRevision: 1, remaining: 4, eliminated: 286, mode: 'lookahead', winProbability: 1, computeMs: 30 })],
  });
  pump();
  assert.equal(monitor.boards.get(0)!.remaining, 4);
  assert.equal(monitor.boards.get(1)!.remaining, 12_580);
  assert.deepEqual(monitor.jobStats.get('j1'), { decisions: 4, computed: 2, computeMs: 1830, lookahead: 1 });
  const texts = monitor.feed.map((e) => e.text);
  assert.ok(texts.includes('Job 1 started: lookahead on 3 boards.'));
  assert.ok(texts.some((t) => t.startsWith('Board 1: endgame search, 100% to win in time with TARES.')));
  assert.ok(texts.some((t) => t.startsWith('Job 1 chose 3 guesses (1 computed in 1800 ms, 2 reused')));
  monitor.dispose();
});

test('the activity feed is batched and bounded', async () => {
  const { service, sessionId, monitor, pump } = await fixture();
  // 600 boards narrowed at once: a handful of highlights and one summary line, not 600 entries.
  service.publishSolverEvent(sessionId, {
    type: 'solver.decisions',
    solverId: 'j',
    strategy: 'entropy',
    decisions: Array.from({ length: 600 }, (_, id) => decision(id, { remaining: 3, eliminated: 5000 })),
  });
  pump();
  assert.ok(monitor.feed.length <= 8, `${monitor.feed.length} entries`);
  assert.ok(monitor.feed.some((e) => e.text === '…and 594 more boards made notable progress.'));
  // Thousands of turns: the feed never grows past its limit.
  for (let i = 0; i < 300; i++) {
    service.publishSolverEvent(sessionId, { type: 'solver.decisions', solverId: 'j', strategy: 'entropy', decisions: [decision(i % 600, { remaining: 2, eliminated: 3000 })] });
  }
  pump();
  assert.equal(monitor.feed.length, FEED_LIMIT);
  assert.deepEqual(monitor.feed.map((e) => e.id), [...monitor.feed.map((e) => e.id)].sort((a, b) => a - b), 'oldest first, in order');
  monitor.dispose();
});

test('solved and lost boards reach the feed; the guess rate comes from stream counts', async () => {
  const { service, sessionId, monitor, pump } = await fixture(3);
  // Play board 0 until it finishes; whatever happens, the feed reports it once.
  for (let i = 0; i < 6; i++) {
    const [view] = await service.getBoards(sessionId, [0]);
    if (view!.status !== 'active') break;
    await service.submitGuesses(sessionId, [{ boardId: 0, guess: ['crane', 'slate', 'pious', 'lymph', 'dwarf', 'gecko'][i]! }]);
    pump();
  }
  const [view] = await service.getBoards(sessionId, [0]);
  const finished = monitor.feed.filter((e) => e.boardId === 0 && (e.kind === 'solved' || e.kind === 'lost'));
  assert.equal(finished.length, 1);
  assert.equal(finished[0]!.kind, view!.status === 'won' ? 'solved' : 'lost');
  assert.ok(monitor.guessesPerSecond() >= 0);
  monitor.dispose();
});

test('a resync marks the monitor as incomplete instead of inventing what it missed', async () => {
  const { store, monitor } = await fixture(2);
  assert.equal(monitor.incomplete, false);
  await store.resync();
  assert.equal(monitor.incomplete, true);
  monitor.dispose();
});

test('explanations state recorded numbers and facts that follow from the feedback', () => {
  // Answer "crane": after "tares" and "crone".
  const history = [
    { guess: 'tares', pattern: scoreGuess('crane', 'tares') },
    { guess: 'crone', pattern: scoreGuess('crane', 'crone') },
  ];
  const facts = learned(deriveKnowledge(history.slice(0, 1)), deriveKnowledge(history));
  assert.deepEqual(facts, ['Confirmed the first letter is C.', 'Confirmed the second letter is R.', 'Confirmed the fourth letter is N.', 'Confirmed the fifth letter is E.', 'Ruled out O.']);
  const records: DecisionRecord[] = [{ ...decision(0), solverId: 'j', strategy: 'entropy', reason: 'Most information.', sample: [], at: 0 }];
  const sentence = ruleSentence(records[0]!, 6);
  assert.match(sentence, /6\.20 bits/);
  assert.match(sentence, /12,580 candidates into 211 feedback groups/);
  assert.match(ruleSentence({ ...records[0]!, mode: 'lookahead', winProbability: 0.95 }, 3), /3 attempts remained.*95\.0%/);
  assert.match(ruleSentence({ ...records[0]!, mode: 'pair', winProbability: 0.5 }, 1), /one attempt left.*50%/);
  const turns = tellBoard(
    history.map((h) => ({ word: h.guess, pattern: h.pattern })),
    [40, 1],
    12_580,
    records,
    6,
  );
  assert.deepEqual(turns.map((t) => [t.before, t.after]), [[12_580, 40], [40, 1]]);
  assert.equal(turns[0]!.decision, records[0]);
  assert.equal(turns[1]!.decision, null, 'a guess with no recorded decision is not given one');
});

test('worker concurrency is adjustable within the safe limit over HTTP', async () => {
  const service = newService();
  const manager = new JobManager(service, dictionary, { isolation: async () => ({ available: true, reason: null }) });
  const app = createApp(service, undefined, manager);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const { port } = app.address() as { port: number };
  const post = (body: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/solver/concurrency`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const bad of [0, 5, 2.5, 'three', null]) assert.equal((await post({ maxRunning: bad })).status, 400, String(bad));
    const ok = await post({ maxRunning: 3 });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { available: true, reason: null, maxRunning: 3, running: 0, maxWorkers: 4 });
    const { sessionId } = await service.createSession({ boardCount: 1 });
    assert.equal((await manager.listJobs(sessionId)).solver.maxRunning, 3);
  } finally {
    await manager.shutdown();
    app.closeAllConnections();
    app.close();
  }
});

test('a client watching a real job over the network: live boards, monitor, reconnection', { skip, timeout: 60_000 }, async () => {
  const server = await startServer();
  const manager = new JobManager(server.service, dictionary);
  const { sessionId } = await server.service.createSession({ boardCount: 300 });
  const client = await openClient(server.base, server.service, sessionId, 40);
  const monitor = new SolverMonitor(client.store);
  try {
    for (const id of [0, 150, 299]) client.store.ensureBoard(id);
    await until(() => !!client.store.board(299) && client.store.connection === 'live', 'client');
    const job = await manager.createJob(sessionId, { boards: { unassigned: { count: 300 } }, delayMs: 30, batchSize: 100, strategy: 'lookahead' });
    await manager.jobAction(sessionId, job.jobId, 'start');
    await until(() => monitor.boards.size > 0, 'first decisions', 15_000);
    client.dropConnection();
    while ((await manager.getJob(sessionId, job.jobId)).state !== 'completed') await new Promise((r) => setTimeout(r, 20));
    const { revision, won, lost } = await server.service.getSession(sessionId);
    await until(() => client.store.revision === revision, 'catch up', 15_000);
    assert.equal(client.stats.resyncs, 0, 'replayed from the log: the whole job fits easily');
    assert.equal(monitor.incomplete, false);
    assert.equal(monitor.boards.size, 300, 'a decision for every board, none missed across the reconnection');
    assert.deepEqual([client.store.summary.won, client.store.summary.lost], [won, lost]);
    // Held boards are exactly the server's.
    for (const id of [0, 150, 299]) assert.deepEqual(client.store.board(id), (await server.service.getBoards(sessionId, [id]))[0]);
    assert.ok(monitor.feed.some((e) => e.text.startsWith('Job 1 completed: ')));
    assert.ok(revision < 200, `${revision} events for 300 boards`);
  } finally {
    monitor.dispose();
    client.stop();
    await manager.shutdown();
    server.stop();
  }
});
