/**
 * The real solver running in sandboxed workers through the job manager:
 * solving, events, pause and resume, recovery, crashes, and checks that
 * nothing it does depends on anything but public information.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { GameService } from '../src/engine/gameService.ts';
import { JobManager } from '../src/jobs/manager.ts';
import { solverProgram } from '../src/jobs/sandbox.ts';
import { createApp } from '../src/server/app.ts';
import type { SessionEvent, SolverEventData } from '../src/shared/events.ts';
import { scoreGuess } from '../src/shared/feedback.ts';
import type { JobRequest, JobState, StrategyName } from '../src/shared/jobs.ts';
import { Lexicon } from '../src/solver/lexicon.ts';
import { Solver } from '../src/solver/solver.ts';
import { seededRandom, seededSession } from '../scripts/solver-harness.ts';
import { dictionary } from './helpers.ts';
import { until } from './liveHelpers.ts';

const DECISION_KEYS = ['boardId', 'boardRevision', 'guess', 'remaining', 'eliminated', 'mode', 'bits', 'expectedRemaining', 'groups', 'winProbability', 'evaluated', 'computeMs', 'reused'];
const skip = process.platform !== 'darwin' && 'the sandbox is macOS only';
const eligible = dictionary.words.filter((w) => !dictionary.neverAnswers.includes(w));

/** A service whose first session has known answers, and a manager. */
async function setup(boards: number, seed: number, maxAttempts = 6) {
  const service = new GameService(dictionary, { random: seededRandom(seed) });
  const manager = new JobManager(service, dictionary);
  const { sessionId } = await service.createSession({ boardCount: boards, maxAttempts });
  const { secrets } = seededSession(dictionary, boards, seed);
  const job = async (request: Partial<JobRequest> & Pick<JobRequest, 'boards'>, start = true) => {
    const { jobId } = await manager.createJob(sessionId, { delayMs: 0, ...request });
    if (start) await manager.jobAction(sessionId, jobId, 'start');
    return jobId;
  };
  const reaches = async (jobId: string, state: JobState, ms = 20_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const info = await manager.getJob(sessionId, jobId);
      if (info.state === state) return info;
      if (Date.now() > deadline) assert.fail(`job is ${info.state}, wanted ${state}`);
      await sleep(5);
    }
  };
  const events = () => service.readEvents(sessionId, 0, 1_000_000).events!;
  const solverEvents = <T extends SolverEventData['type']>(type: T) =>
    events().filter((e): e is SessionEvent & Extract<SolverEventData, { type: T }> => e.type === type);
  const board = async (id: number) => (await service.getBoards(sessionId, [id]))[0]!;
  /** Every published decision, with its job id, in order. */
  const decisions = (jobId?: string) =>
    solverEvents('solver.decisions')
      .filter((e) => jobId === undefined || e.solverId === jobId)
      .flatMap((e) => e.decisions.map((d) => ({ ...d, solverId: e.solverId, strategy: e.strategy })));
  return { service, manager, sessionId, secrets, job, reaches, events, solverEvents, board, decisions };
}

/** Waits for an asynchronous condition. */
async function eventually(condition: () => Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Candidates for a board's public history, computed independently with the game's scoring. */
const fitting = (history: readonly { guess: string; pattern: number }[]) =>
  eligible.filter((w) => history.every((h) => scoreGuess(w, h.guess) === h.pattern));

test('the worker runs the real solver under the sandbox, with only solver and shared code readable', () => {
  const program = solverProgram();
  assert.match(program.entry, /\/src\/solver\/worker\/main\.ts$/);
  assert.deepEqual(program.codeDirs.map((d) => d.split('/').slice(-2).join('/')), ['src/solver', 'src/shared']);
});

test('one board, solved through the sandbox, with the events in order', { skip, timeout: 30_000 }, async () => {
  const ctx = await setup(1, 101);
  try {
    const jobId = await ctx.job({ boards: { ids: [0] } });
    const done = await ctx.reaches(jobId, 'completed');
    const view = await ctx.board(0);
    assert.equal(view.status, 'won');
    assert.deepEqual([done.solved, done.failed, done.guesses], [1, 0, view.revision]);
    assert.equal(view.guesses.at(-1)!.word, ctx.secrets[0]);

    // Per turn: the decision, then the guess with its feedback. Completion comes last.
    const flow = ctx.events()
      .filter((e) => e.type !== 'solver.progress')
      .map((e) => e.type);
    const expected = ['board.created', 'solver.started'];
    for (let i = 0; i < view.revision; i++) expected.push('solver.decisions', 'board.guesses');
    expected.push('solver.completed');
    assert.deepEqual(flow, expected);

    const decisions = ctx.decisions(jobId);
    const guesses = ctx.events().flatMap((e) => (e.type === 'board.guesses' ? e.entries : []));
    for (let i = 0; i < view.revision; i++) {
      const history = view.guesses.slice(0, i).map((g) => ({ guess: g.word, pattern: g.pattern }));
      const d = decisions[i]!;
      assert.equal(d.boardRevision, i);
      assert.equal(d.strategy, 'entropy');
      assert.equal(d.guess, view.guesses[i]!.word);
      assert.equal(d.remaining, fitting(history).length, `candidate count before guess ${i + 1}`);
      if (i > 0) assert.equal(d.eliminated, decisions[i - 1]!.remaining - d.remaining);
      assert.ok(d.evaluated >= 0 && d.computeMs >= 0 && d.groups >= 1);
      assert.deepEqual([guesses[i]!.guess, guesses[i]!.pattern, guesses[i]!.boardRevision], [view.guesses[i]!.word, view.guesses[i]!.pattern, i + 1]);
    }
    // The recorded decisions behind the inspector match what was published, plus the solver's words.
    const analysis = await ctx.manager.analyzeBoard(ctx.sessionId, 0);
    assert.deepEqual(analysis.decisions.map((d) => d.guess), decisions.map((d) => d.guess));
    assert.ok(analysis.decisions.every((d) => d.reason.length > 0 && d.solverId === jobId));
    assert.deepEqual(analysis.candidatesAfter.at(-1), 1);
  } finally {
    await ctx.manager.shutdown();
  }
});

test('sandboxed decisions equal in-process decisions from the same public history', { skip, timeout: 60_000 }, async () => {
  // If the worker could see anything beyond the public feedback, its choices
  // could differ from a solver that provably sees only that.
  const ctx = await setup(60, 202);
  try {
    const jobs: [string, StrategyName][] = [];
    for (const [i, strategy] of (['entropy', 'expected_size', 'frequency'] as const).entries()) {
      jobs.push([await ctx.job({ boards: { range: { first: i * 20, count: 20 } }, strategy, batchSize: 7 }), strategy]);
    }
    for (const [id] of jobs) await ctx.reaches(id, 'completed', 40_000);
    const lexicon = new Lexicon(dictionary.words);
    for (const [index, [jobId, strategy]] of jobs.entries()) {
      const reference = new Solver(lexicon, { strategy, neverAnswers: dictionary.neverAnswers });
      for (let id = index * 20; id < index * 20 + 20; id++) {
        const view = await ctx.board(id);
        const chosen = ctx.decisions(jobId).filter((d) => d.boardId === id);
        assert.equal(chosen.length, view.revision);
        for (let i = 0; i < view.revision; i++) {
          const expected = reference.decide(id, 6 - i);
          assert.equal(chosen[i]!.guess, expected.guess, `${strategy}, board ${id}, guess ${i + 1}`);
          reference.observe(id, [{ guess: view.guesses[i]!.word, pattern: view.guesses[i]!.pattern }]);
        }
      }
    }
  } finally {
    await ctx.manager.shutdown();
  }
});

test('many boards, several concurrent jobs with different strategies; no board is shared', { skip, timeout: 60_000 }, async () => {
  const ctx = await setup(300, 303);
  try {
    const strategies: StrategyName[] = ['entropy', 'expected_size', 'frequency', 'random'];
    const jobs = [];
    for (const [i, strategy] of strategies.entries()) jobs.push(await ctx.job({ boards: { range: { first: i * 75, count: 75 } }, strategy, batchSize: 30 }));
    await assert.rejects(ctx.job({ boards: { range: { first: 70, count: 10 } } }), { code: 'board_assigned' });
    const done = [];
    for (const id of jobs) done.push(await ctx.reaches(id, 'completed', 50_000));
    ctx.manager.assertConsistent();
    assert.deepEqual(done.map((j) => j.solved + j.failed), [75, 75, 75, 75]);
    assert.ok(done[0]!.solved >= 74 && done[1]!.solved >= 74, `smart strategies: ${done.map((j) => j.solved)}`);
    for (const d of ctx.decisions()) {
      assert.equal(jobs.indexOf(d.solverId), Math.floor(d.boardId / 75), 'each board is guessed by its own job only');
    }
    const summary = await ctx.service.getSession(ctx.sessionId);
    assert.equal(summary.active, 0);
    assert.equal(done.reduce((sum, j) => sum + j.guesses, 0), summary.guessCount);
  } finally {
    await ctx.manager.shutdown();
  }
});

test('pause and resume: a new worker rebuilds every board from public history', { skip, timeout: 60_000 }, async () => {
  const ctx = await setup(40, 404, 8);
  try {
    const jobId = await ctx.job({ boards: { range: { first: 0, count: 40 } }, batchSize: 40, delayMs: 50 });
    await eventually(async () => (await ctx.service.getSession(ctx.sessionId)).guessCount >= 40, 'first round', 15_000);
    await ctx.manager.jobAction(ctx.sessionId, jobId, 'pause');
    await until(() => ctx.manager.liveWorkers === 0, 'worker to exit');
    const before = ctx.decisions().length;
    await ctx.manager.jobAction(ctx.sessionId, jobId, 'resume');
    await ctx.reaches(jobId, 'completed', 40_000);
    // Every report made by the new worker must match the board's public history.
    const updates = ctx.decisions().slice(before);
    assert.ok(updates.length > 0);
    for (const update of updates) {
      const analysis = await ctx.manager.analyzeBoard(ctx.sessionId, update.boardId);
      const history = analysis.board.guesses.slice(0, update.boardRevision).map((g) => ({ guess: g.word, pattern: g.pattern }));
      assert.equal(update.remaining, fitting(history).length, `board ${update.boardId} at revision ${update.boardRevision}`);
      const record = analysis.decisions.find((d) => d.boardRevision === update.boardRevision && d.solverId === update.solverId)!;
      for (const word of record.sample) assert.ok(history.every((h) => scoreGuess(word, h.guess) === h.pattern), `sample ${word}`);
    }
  } finally {
    await ctx.manager.shutdown();
  }
});

test('session recovery: a job continues boards a person (or an earlier job) already played', { skip, timeout: 30_000 }, async () => {
  const ctx = await setup(5, 505);
  try {
    // Someone played two words on each board first.
    for (let id = 0; id < 5; id++) {
      await ctx.service.submitGuesses(ctx.sessionId, [{ boardId: id, guess: 'pious' }, { boardId: id, guess: 'lymph' }]);
    }
    const jobId = await ctx.job({ boards: { range: { first: 0, count: 5 } } });
    await ctx.reaches(jobId, 'completed');
    for (let id = 0; id < 5; id++) {
      const view = await ctx.board(id);
      const first = ctx.decisions().find((d) => d.boardId === id)!;
      assert.equal(first.boardRevision, 2);
      assert.equal(first.remaining, fitting(view.guesses.slice(0, 2).map((g) => ({ guess: g.word, pattern: g.pattern }))).length);
      assert.equal(view.status === 'won' ? view.guesses.at(-1)!.word : ctx.secrets[id], ctx.secrets[id]);
    }
  } finally {
    await ctx.manager.shutdown();
  }
});

test('a crashed worker fails its job; a new job picks up from the accepted guesses', { skip, timeout: 60_000 }, async () => {
  const ctx = await setup(30, 606, 8);
  try {
    const first = await ctx.job({ boards: { range: { first: 0, count: 30 } }, batchSize: 30, delayMs: 100 });
    await eventually(async () => (await ctx.service.getSession(ctx.sessionId)).guessCount >= 30, 'some guesses', 15_000);
    process.kill(ctx.manager.workerPids()[0]!, 'SIGKILL');
    assert.equal((await ctx.reaches(first, 'failed')).failure, 'worker_crashed');
    const played = (await ctx.service.getSession(ctx.sessionId)).guessCount;
    const second = await ctx.job({ boards: { range: { first: 0, count: 30 } } });
    const done = await ctx.reaches(second, 'completed', 40_000);
    assert.equal(done.solved + done.failed + (30 - done.total), 30);
    const resumed = ctx.decisions(second);
    for (const update of resumed.filter((u) => u.boardRevision > 0).slice(0, 10)) {
      const view = await ctx.board(update.boardId);
      assert.equal(update.remaining, fitting(view.guesses.slice(0, update.boardRevision).map((g) => ({ guess: g.word, pattern: g.pattern }))).length);
    }
    assert.ok((await ctx.service.getSession(ctx.sessionId)).guessCount > played);
  } finally {
    await ctx.manager.shutdown();
  }
});

test('cancelling a real solver job stops all guessing at once', { skip, timeout: 30_000 }, async () => {
  const ctx = await setup(50, 707);
  try {
    const jobId = await ctx.job({ boards: { range: { first: 0, count: 50 } }, batchSize: 10, delayMs: 30 });
    await eventually(async () => (await ctx.service.getSession(ctx.sessionId)).guessCount >= 10, 'guesses', 15_000);
    await ctx.manager.jobAction(ctx.sessionId, jobId, 'cancel');
    await ctx.reaches(jobId, 'cancelled');
    const frozen = (await ctx.service.getSession(ctx.sessionId)).guessCount;
    await sleep(200);
    assert.equal((await ctx.service.getSession(ctx.sessionId)).guessCount, frozen);
    assert.equal(ctx.manager.liveWorkers, 0);
  } finally {
    await ctx.manager.shutdown();
  }
});

test('no event, reply or error reveals an unfinished board\'s answer', { skip, timeout: 60_000 }, async () => {
  const ctx = await setup(12, 808, 3);
  const app = createApp(ctx.service, undefined, ctx.manager);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const { port } = app.address() as { port: number };
  const base = `http://127.0.0.1:${port}/api/sessions/${ctx.sessionId}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    // Error paths, while every board is unfinished.
    const bodies: string[] = [];
    for (const [path, body] of [
      ['/guesses', { guesses: [{ boardId: 0, guess: 'zzzzz' }, { boardId: 1, guess: 'ab' }, { boardId: 2, guess: 'crane', expectedRevision: 9 }, { boardId: 99, guess: 'crane' }] }],
      ['/jobs', { boards: { ids: [0] }, strategy: 'answer' }],
      ['/jobs', { boards: { ids: [0, 0] } }],
      ['/jobs/none/start', {}],
      ['/boards/0/reveal', {}],
    ] as const) {
      bodies.push(await (await post(path, body)).text());
    }
    bodies.push(await (await fetch(`${base}/boards/0/reveal`)).text());
    const all = bodies.join('\n');
    for (const secret of ctx.secrets) assert.ok(!all.includes(`"${secret}"`) && !new RegExp(`\\b${secret}\\b`).test(all), `answer ${secret} in an error`);

    // Inspection of unfinished boards, as serialised over HTTP.
    await ctx.service.submitGuesses(ctx.sessionId, [{ boardId: 3, guess: 'crane' }]);
    const fresh = JSON.parse(await (await fetch(`${base}/boards/4/analysis`)).text());
    assert.deepEqual(Object.keys(fresh).sort(), ['allowedAnswers', 'board', 'candidates', 'candidatesAfter', 'decisions']);
    assert.deepEqual(fresh.candidates.words, [], 'a board with no guesses lists no words');
    const played = JSON.parse(await (await fetch(`${base}/boards/3/analysis`)).text());
    assert.equal(played.board.status, 'active');
    const history3 = [{ guess: 'crane', pattern: played.board.guesses[0].pattern }];
    assert.deepEqual(played.candidates.words, fitting(history3).slice(0, 500), 'exactly the words consistent with the public feedback');
    assert.equal(played.candidates.total, fitting(history3).length);
    assert.ok(!('answer' in played.board) && !JSON.stringify(played.board).includes(ctx.secrets[3]!));

    // A short job (three attempts) leaves some boards lost, some won. Read the real event stream.
    const stream = new AbortController();
    const text = fetch(`${base}/events?after=0`, { signal: stream.signal }).then(async (response) => {
      let body = '';
      const reader = response.body!.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          body += new TextDecoder().decode(value);
        }
      } catch {
        // aborted
      }
      return body;
    });
    const jobId = await ctx.job({ boards: { range: { first: 0, count: 12 } } });
    await ctx.reaches(jobId, 'completed');
    await sleep(150);
    stream.abort();
    const raw = await text;
    const events = raw
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .flatMap((line) => (JSON.parse(line.slice(6)).events ?? []) as SessionEvent[]);
    assert.ok(events.some((e) => e.type === 'solver.completed'), 'the stream carried the whole job');
    for (let id = 0; id < 12; id++) {
      const view = await ctx.board(id);
      const secret = ctx.secrets[id]!;
      const mine: { guess: string }[] = events.flatMap((e): { guess: string }[] =>
        e.type === 'board.guesses' ? e.entries.filter((x) => x.boardId === id) : e.type === 'solver.decisions' ? e.decisions.filter((d) => d.boardId === id) : [],
      );
      // An answer appears on the wire for its own board only as a word the solver actually played.
      for (const item of mine) {
        if (item.guess === secret) assert.equal(view.status, 'won', `board ${id}`);
        assert.ok(!JSON.stringify({ ...item, guess: '' }).includes(secret), `board ${id}: answer outside a guess field`);
      }
      if (view.status === 'lost') assert.ok(!mine.some((item) => item.guess === secret));
    }
    for (const event of events) {
      if (event.type === 'solver.decisions') for (const d of event.decisions) assert.deepEqual(Object.keys(d).sort(), [...DECISION_KEYS].sort());
    }
  } finally {
    await ctx.manager.shutdown();
    app.closeAllConnections();
    app.close();
  }
});
