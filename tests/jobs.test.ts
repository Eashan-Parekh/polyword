import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { GameService, type GameServiceOptions } from '../src/engine/gameService.ts';
import { JobManager, type JobManagerOptions } from '../src/jobs/manager.ts';
import { ACTIONS, TRANSITIONS } from '../src/jobs/states.ts';
import { createApp } from '../src/server/app.ts';
import type { SessionEvent } from '../src/shared/events.ts';
import { TERMINAL_STATES, type JobAction, type JobState, type ToWorker } from '../src/shared/jobs.ts';
import { dictionary } from './helpers.ts';
import { openClient, startServer, until } from './liveHelpers.ts';

const skip = process.platform !== 'darwin' && 'the sandbox is macOS only';
const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));
const misbehaving = (mode: string) => ({ entry: `${fixtures}/worker.ts`, codeDirs: [fixtures], args: [mode] });

/** Events a job emits for every guess; `types()` leaves them out to show the lifecycle. */
const PER_GUESS = ['solver.progress', 'solver.decisions'];

type Options = JobManagerOptions & { boards?: number; attempts?: number; service?: GameServiceOptions; words?: boolean };

/** A service, a manager and a session; always shut down afterwards. */
function jobTest(name: string, options: Options, body: (ctx: Context) => Promise<void>) {
  test(name, { skip, timeout: 30_000 }, async () => {
    const ctx = await setup(options);
    try {
      await body(ctx);
      ctx.manager.assertConsistent();
    } finally {
      await ctx.manager.shutdown();
    }
  });
}

type Context = Awaited<ReturnType<typeof setup>>;

async function setup({ boards = 20, attempts = 20, service: serviceOptions, ...options }: Options) {
  const service = new GameService(dictionary, serviceOptions);
  const manager = new JobManager(service, dictionary, options);
  const { sessionId } = await service.createSession({ boardCount: boards, maxAttempts: attempts });

  const create = (first = 0, count = boards, delayMs = 20, batchSize = 50) =>
    manager.createJob(sessionId, { boards: { range: { first, count } }, delayMs, batchSize });
  const act = (jobId: string, action: JobAction) => manager.jobAction(sessionId, jobId, action);
  const start = async (...args: Parameters<typeof create>) => {
    const job = await create(...args);
    await act(job.jobId, 'start');
    return job.jobId;
  };
  const info = (jobId: string) => manager.getJob(sessionId, jobId);
  const reaches = async (jobId: string, state: JobState) => {
    const deadline = Date.now() + 15_000;
    while ((await info(jobId)).state !== state) {
      if (Date.now() > deadline) assert.fail(`job is ${(await info(jobId)).state}, wanted ${state}`);
      await sleep(5);
    }
    return info(jobId);
  };
  const events = () => service.readEvents(sessionId, 0, 1_000_000).events!;
  const types = (jobId: string) =>
    events()
      .filter((e): e is SessionEvent & { solverId: string; type: string } => 'solverId' in e && e.solverId === jobId)
      .map((e) => e.type)
      .filter((t) => !PER_GUESS.includes(t));
  const guessCount = async () => (await service.getSession(sessionId)).guessCount;
  return { service, manager, sessionId, create, act, start, info, reaches, events, types, guessCount };
}

test('the transition table is closed: terminal states lead nowhere and every action is legal', () => {
  for (const state of TERMINAL_STATES) assert.deepEqual(TRANSITIONS[state], []);
  for (const table of Object.values(ACTIONS)) {
    for (const [from, to] of Object.entries(table)) assert.ok(TRANSITIONS[from as JobState].includes(to!), `${from} -> ${to}`);
  }
  const reachable = new Set<JobState>(['created']);
  for (const state of reachable) TRANSITIONS[state].forEach((next) => reachable.add(next));
  assert.equal(reachable.size, Object.keys(TRANSITIONS).length);
});

const invalid = async (ctx: Context, jobId: string, allowed: JobAction[]) => {
  const before = await ctx.info(jobId);
  for (const action of ['start', 'pause', 'resume', 'cancel', 'explode', '__proto__'] as JobAction[]) {
    if (allowed.includes(action)) continue;
    await assert.rejects(ctx.act(jobId, action), { code: 'invalid_transition' }, `${action} while ${before.state}`);
  }
  assert.equal((await ctx.info(jobId)).state, before.state);
};

jobTest('lifecycle: created, queued, running, paused, resumed, completed', { boards: 4, attempts: 3, maxRunning: 1 }, async (ctx) => {
  const blocker = await ctx.start(0, 2, 5000);
  const { jobId, state } = await ctx.create(2, 2, 0);
  assert.equal(state, 'created');
  await invalid(ctx, jobId, ['start', 'cancel']);
  assert.equal((await ctx.act(jobId, 'start')).state, 'queued');
  await invalid(ctx, jobId, ['pause', 'cancel']);
  assert.equal((await ctx.act(jobId, 'pause')).state, 'paused');
  await invalid(ctx, jobId, ['resume', 'cancel']);
  assert.equal((await ctx.act(jobId, 'resume')).state, 'queued');
  await ctx.reaches(blocker, 'running');
  await invalid(ctx, blocker, ['pause', 'cancel']);
  await ctx.act(blocker, 'cancel');
  const done = await ctx.reaches(jobId, 'completed');
  assert.deepEqual([done.pending, done.solved + done.failed, done.failure], [0, 2, null]);
  await invalid(ctx, jobId, []);
  assert.deepEqual(ctx.types(jobId), ['solver.paused', 'solver.resumed', 'solver.started', 'solver.completed']);
});

jobTest('pausing a running job stops its process and all guessing; resuming continues', {}, async (ctx) => {
  const jobId = await ctx.start(0, 20, 10);
  await until(() => ctx.manager.liveWorkers === 1, 'worker');
  while ((await ctx.guessCount()) < 40) await sleep(5);
  assert.equal((await ctx.act(jobId, 'pause')).state, 'paused');
  await until(() => ctx.manager.liveWorkers === 0, 'worker to exit');
  const frozen = await ctx.guessCount();
  await sleep(150);
  assert.equal(await ctx.guessCount(), frozen);
  const paused = await ctx.info(jobId);
  assert.equal(paused.pending, 20 - paused.solved - paused.failed, 'a paused job keeps its unfinished boards');
  assert.ok(paused.pending > 0);
  await ctx.act(jobId, 'resume');
  while ((await ctx.guessCount()) <= frozen) await sleep(5);
  await ctx.act(jobId, 'cancel');
});

test('history is delivered in full to a new worker, then only what is new', { skip }, async () => {
  const sent: ToWorker[] = [];
  const ctx = await setup({ boards: 1, attempts: 6, onWorkerSend: (line) => sent.push(JSON.parse(line)) });
  try {
    await ctx.service.submitGuesses(ctx.sessionId, [{ boardId: 0, guess: 'crane' }, { boardId: 0, guess: 'slate' }]);
    await ctx.start(0, 1, 5);
    await until(() => ctx.manager.liveWorkers === 0, 'completion', 10_000);
    const turns = sent.filter((m) => m.type === 'turn');
    assert.deepEqual(turns[0]!.boards[0]!.newGuesses.map((g) => g.guess), ['crane', 'slate']);
    for (const turn of turns.slice(1)) assert.ok(turn.boards[0]!.newGuesses.length === 0, 'repeated history');
  } finally {
    await ctx.manager.shutdown();
  }
});

jobTest('cancel: running goes through cancelling; created, queued and paused cancel at once', { maxRunning: 1 }, async (ctx) => {
  const running = await ctx.start(0, 5, 5000);
  const queued = await ctx.start(5, 5);
  const created = (await ctx.create(10, 5)).jobId;
  const paused = await ctx.start(15, 5);
  await ctx.act(paused, 'pause');
  await ctx.reaches(running, 'running');
  for (const id of [queued, created, paused]) {
    assert.equal((await ctx.act(id, 'cancel')).state, 'cancelled');
    assert.deepEqual(ctx.types(id).at(-1), 'solver.cancelled');
  }
  assert.equal((await ctx.act(running, 'cancel')).state, 'cancelling');
  await invalid(ctx, running, []);
  const done = await ctx.reaches(running, 'cancelled');
  assert.equal(done.pending, 0);
  assert.equal(ctx.manager.liveWorkers, 0);
  const frozen = await ctx.guessCount();
  await sleep(100);
  assert.equal(await ctx.guessCount(), frozen);
});

jobTest('a board belongs to at most one unfinished job; cancelling frees it', { boards: 10, maxRunning: 0 }, async (ctx) => {
  const a = (await ctx.create(0, 5)).jobId;
  await assert.rejects(ctx.create(4, 3), { code: 'board_assigned' });
  await assert.rejects(ctx.manager.createJob(ctx.sessionId, { boards: { ids: [9, 0] } }), { code: 'board_assigned' });
  const rest = await ctx.manager.createJob(ctx.sessionId, { boards: { unassigned: { count: 100 } } });
  assert.equal(rest.total, 5, 'the failed requests claimed nothing');
  await assert.rejects(ctx.manager.createJob(ctx.sessionId, { boards: { unassigned: { count: 1 } } }), { code: 'invalid_request' });
  await ctx.act(a, 'cancel');
  assert.equal((await ctx.create(0, 5)).total, 5);
});

jobTest('two simultaneous requests for the same boards cannot both succeed', { maxRunning: 0 }, async (ctx) => {
  const results = await Promise.allSettled([ctx.create(0, 10), ctx.create(5, 10), ctx.create(9, 1)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

jobTest('multiple jobs work on separate groups of boards at the same time', { boards: 90, attempts: 4, maxRunning: 3 }, async (ctx) => {
  const jobs = [await ctx.start(0, 30, 20, 10), await ctx.start(30, 30, 20, 10), await ctx.start(60, 20, 20, 10)];
  await until(() => ctx.manager.liveWorkers === 3, 'three workers');
  const done = [];
  for (const id of jobs) done.push(await ctx.reaches(id, 'completed'));
  assert.deepEqual(done.map((j) => j.solved + j.failed), [30, 30, 20]);
  // Every decision stays within its own job's group.
  for (const event of ctx.events()) {
    if (event.type !== 'solver.decisions') continue;
    for (const d of event.decisions) assert.equal(jobs.indexOf(event.solverId), Math.floor(d.boardId / 30), `board ${d.boardId}`);
  }
  assert.equal(done.reduce((sum, j) => sum + j.guesses, 0), await ctx.guessCount());
  const boards = await ctx.service.getBoards(ctx.sessionId, [80, 89]);
  assert.ok(boards.every((b) => b.revision === 0), 'unassigned boards are untouched');
});

jobTest('a board finished by someone else is released at once; the last one completes the job', { boards: 2, attempts: 1, maxRunning: 0 }, async (ctx) => {
  const jobId = await ctx.start(0, 2);
  await ctx.service.submitGuesses(ctx.sessionId, [{ boardId: 0, guess: 'crane' }]);
  assert.equal((await ctx.info(jobId)).pending, 1);
  ctx.manager.assertConsistent();
  await ctx.service.submitGuesses(ctx.sessionId, [{ boardId: 1, guess: 'crane' }]);
  const done = await ctx.info(jobId);
  assert.deepEqual([done.state, done.pending, done.solved + done.failed], ['completed', 0, 2]);
  await assert.rejects(ctx.create(0, 2), { code: 'invalid_request' }, 'finished boards cannot be reassigned');
});

for (const [mode, failure] of [
  ['crash', 'worker_crashed'],
  ['heap', 'worker_crashed'],
  ['hang', 'turn_timeout'],
  ['memory', 'memory_limit'],
  ['not-json', 'protocol_violation'],
  ['reveal', 'protocol_violation'],
  ['extra-field', 'protocol_violation'],
  ['extra-guess-field', 'protocol_violation'],
  ['other-board', 'protocol_violation'],
  ['duplicate-board', 'protocol_violation'],
  ['wrong-seq', 'protocol_violation'],
  ['proto', 'protocol_violation'],
  ['oversize', 'protocol_violation'],
  ['bad-words', 'no_progress'],
  ['bad-stats', 'protocol_violation'],
  ['bad-sample', 'protocol_violation'],
  ['bad-mode', 'protocol_violation'],
  ['bad-probability', 'protocol_violation'],
] as const) {
  const limits = { turnTimeoutMs: mode === 'hang' ? 300 : 15_000, ...(mode === 'memory' && { maxRssMb: 200 }), ...(mode === 'heap' && { heapMb: 64 }) };
  jobTest(`worker "${mode}" fails its job with ${failure} and releases everything`, { program: misbehaving(mode), limits }, async (ctx) => {
    const jobId = await ctx.start(0, 3, 0);
    const done = await ctx.reaches(jobId, 'failed');
    assert.equal(done.failure, failure);
    assert.equal(done.pending, 0);
    await until(() => ctx.manager.liveWorkers === 0, 'no process left');
    assert.equal(await ctx.guessCount(), 0, 'nothing it sent was applied');
    assert.deepEqual(ctx.types(jobId), ['solver.started', 'solver.failed']);
    assert.ok(!JSON.stringify(ctx.events()).includes('<script>'));
    assert.equal((await ctx.create(0, 3)).total, 3, 'boards can be reassigned');
  });
}

jobTest('a worker that replies twice to one turn is stopped', { program: misbehaving('flood') }, async (ctx) => {
  const jobId = await ctx.start(0, 3, 200);
  assert.equal((await ctx.reaches(jobId, 'failed')).failure, 'protocol_violation');
});

jobTest('a worker killed from outside fails only its own job; queued work carries on', { maxRunning: 1 }, async (ctx) => {
  const first = await ctx.start(0, 5, 5000);
  const second = await ctx.start(5, 5, 5000);
  await ctx.reaches(first, 'running');
  await sleep(100);
  const progress = await ctx.guessCount();
  process.kill(ctx.manager.workerPids()[0]!, 'SIGKILL');
  assert.equal((await ctx.reaches(first, 'failed')).failure, 'worker_crashed');
  assert.ok((await ctx.guessCount()) >= progress, 'accepted guesses survive the crash');
  await ctx.reaches(second, 'running');
});

jobTest('concurrent workers are limited; the rest wait in order', { boards: 40, maxRunning: 2 }, async (ctx) => {
  const jobs = [];
  for (let i = 0; i < 5; i++) jobs.push(await ctx.start(i * 8, 8, 5000));
  await sleep(100);
  assert.equal(ctx.manager.liveWorkers, 2);
  const states = async () => (await ctx.manager.listJobs(ctx.sessionId)).jobs.map((j) => j.state);
  assert.deepEqual(await states(), ['running', 'running', 'queued', 'queued', 'queued']);
  await ctx.act(jobs[0]!, 'cancel');
  await ctx.reaches(jobs[2]!, 'running');
  assert.deepEqual(await states(), ['cancelled', 'running', 'running', 'queued', 'queued']);
  assert.equal(ctx.manager.liveWorkers, 2);
});

jobTest('limits on jobs, batch size and delay; finished records are bounded', { maxRunning: 0, maxActiveJobs: 2, maxFinishedJobs: 3 }, async (ctx) => {
  await ctx.create(0, 1);
  await ctx.create(1, 1);
  await assert.rejects(ctx.create(2, 1), { code: 'job_limit' });
  for (const bad of [{ batchSize: 501 }, { batchSize: 0 }, { delayMs: -1 }, { delayMs: 10_001 }]) {
    await assert.rejects(ctx.manager.createJob(ctx.sessionId, { boards: { ids: [5] }, ...bad }), { code: 'invalid_request' });
  }
  for (const boards of [null, {}, { ids: [99] }, { ids: [3, 3] }, { range: { first: -1, count: 1 } }]) {
    await assert.rejects(ctx.manager.createJob(ctx.sessionId, { boards } as never), (e: { code?: string }) => !!e.code);
  }
  for (const job of (await ctx.manager.listJobs(ctx.sessionId)).jobs) await ctx.act(job.jobId, 'cancel');
  for (let i = 0; i < 6; i++) await ctx.act((await ctx.create(i, 1)).jobId, 'cancel');
  assert.equal((await ctx.manager.listJobs(ctx.sessionId)).jobs.length, 3);
});

test('backpressure: turns are lock-step and no larger than the batch size', { skip }, async () => {
  const sent: ToWorker[] = [];
  const ctx = await setup({ boards: 2000, program: misbehaving('slow'), onWorkerSend: (l) => sent.push(JSON.parse(l)) });
  try {
    await ctx.start(0, 2000, 0, 25);
    await until(() => sent.length === 2, 'init and first turn');
    await sleep(250); // the worker answers after 400 ms
    assert.equal(sent.length, 2, 'a second turn was sent before the first was answered');
    await until(() => sent.length === 3, 'second turn');
    for (const message of sent) if (message.type === 'turn') assert.ok(message.boards.length <= 25);
  } finally {
    await ctx.manager.shutdown();
  }
});

jobTest('sessions with unfinished jobs are not evicted', { service: { maxSessions: 2 }, maxRunning: 0 }, async (ctx) => {
  const job = await ctx.create(0, 1);
  const other = (await ctx.service.createSession({ boardCount: 1 })).sessionId;
  const third = (await ctx.service.createSession({ boardCount: 1 })).sessionId;
  await ctx.service.getSession(ctx.sessionId); // still there, though it is the oldest
  await assert.rejects(ctx.service.getSession(other), { code: 'session_not_found' });
  await ctx.manager.createJob(third, { boards: { ids: [0] } });
  await assert.rejects(ctx.service.createSession({ boardCount: 1 }), { code: 'session_limit' });
  await ctx.act(job.jobId, 'cancel');
  await ctx.service.createSession({ boardCount: 1 });
  await assert.rejects(ctx.service.getSession(ctx.sessionId), { code: 'session_not_found' }, 'unpinned once cancelled');
});

jobTest('deleting a session stops its workers and forgets its jobs', {}, async (ctx) => {
  const jobId = await ctx.start(0, 20, 5);
  await until(() => ctx.manager.liveWorkers === 1, 'worker');
  await sleep(60);
  await ctx.service.deleteSession(ctx.sessionId);
  await until(() => ctx.manager.liveWorkers === 0, 'worker to exit');
  await assert.rejects(ctx.manager.getJob(ctx.sessionId, jobId), { code: 'job_not_found' });
  await sleep(50);
});

test('job events reach live clients, and a disconnected one recovers', { skip }, async () => {
  const server = await startServer();
  const manager = new JobManager(server.service, dictionary);
  const { sessionId } = await server.service.createSession({ boardCount: 6, maxAttempts: 3 });
  const client = await openClient(server.base, server.service, sessionId, 60);
  try {
    const seen: string[] = [];
    client.store.onSolverEvent((e) => seen.push(e.type));
    client.store.ensureBoard(0);
    await until(() => !!client.store.board(0) && client.store.connection === 'live', 'client');
    const job = await manager.createJob(sessionId, { boards: { unassigned: { count: 6 } }, delayMs: 100, batchSize: 6 });
    await manager.jobAction(sessionId, job.jobId, 'start');
    await until(() => seen.includes('solver.decisions'), 'first guesses');
    client.dropConnection();
    await manager.jobAction(sessionId, job.jobId, 'pause');
    await manager.jobAction(sessionId, job.jobId, 'resume');
    const revision = async () => (await server.service.getSession(sessionId)).revision;
    while ((await manager.getJob(sessionId, job.jobId)).state !== 'completed') await sleep(10);
    const end = await revision();
    await until(() => client.store.revision === end, 'recovery');
    for (const type of ['solver.started', 'solver.paused', 'solver.resumed', 'solver.progress', 'solver.completed']) {
      assert.ok(seen.includes(type), `missing ${type}`);
    }
    assert.equal(client.stats.resyncs, 0);
    assert.equal(client.store.statuses, (await server.service.getSnapshot(sessionId)).statuses);
    const expected = server.service.readEvents(sessionId, 1, 10_000).events!.filter((e) => e.type.startsWith('solver.'));
    assert.deepEqual(seen, expected.map((e) => e.type), 'every solver event, once, in order');
  } finally {
    client.stop();
    await manager.shutdown();
    server.stop();
  }
});

test('job control over HTTP', { skip }, async () => {
  const service = new GameService(dictionary);
  const manager = new JobManager(service, dictionary);
  const app = createApp(service, undefined, manager);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const { port } = app.address() as { port: number };
  const { sessionId } = await service.createSession({ boardCount: 5 });
  const base = `http://127.0.0.1:${port}/api/sessions/${sessionId}/jobs`;
  const post = (url: string, body: unknown = {}) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const strategy of ['x', '../evil.ts', 'constructor', '__proto__', 7]) {
      assert.equal((await post(base, { boards: { ids: [0, 1] }, strategy })).status, 400, `strategy ${String(strategy)}`);
    }
    const created = await post(base, { boards: { ids: [0, 1] }, delayMs: 5000, program: 'evil.ts', strategy: 'expected_size' });
    assert.equal(created.status, 201);
    const { jobId, strategy } = (await created.json()) as { jobId: string; strategy: string };
    assert.equal(strategy, 'expected_size', 'the request picks from a fixed list; other fields are ignored');
    assert.equal((await post(`${base}/${jobId}/start`)).status, 200);
    assert.equal((await post(`${base}/${jobId}/start`)).status, 409);
    assert.equal((await post(base, { boards: { ids: [1] } })).status, 409);
    assert.equal((await post(`${base}/${jobId}/pause`)).status, 200);
    assert.equal((await post(`${base}/${jobId}/resume`)).status, 200);
    assert.equal((await post(`${base}/${jobId}/reveal`)).status, 409);
    assert.equal((await post(`${base}/nope/pause`)).status, 404);
    assert.equal((await fetch(`${base}/${jobId}/pause`, { method: 'POST' })).status, 400, 'JSON content type required');
    assert.equal((await post(`${base}/${jobId}/cancel`)).status, 200);
    const list = (await (await fetch(base)).json()) as { jobs: unknown[]; solver: { available: boolean } };
    assert.deepEqual([list.jobs.length, list.solver.available], [1, true]);
  } finally {
    await manager.shutdown();
    app.closeAllConnections();
    app.close();
  }
});
