import assert from 'node:assert/strict';
import { test } from 'node:test';
import { play, seededSession, summarize } from '../scripts/solver-harness.ts';
import { stress } from '../scripts/stress-run.ts';
import { dictionary } from './helpers.ts';

test('10,000 boards: unique answers and independent state', () => stress(10_000));

test('10,000 boards solved by the entropy solver, never discarding an answer', { timeout: 120_000 }, () => {
  const { session, secrets } = seededSession(dictionary, 10_000, 77);
  // `play` throws if any board's answer ever leaves its candidate set.
  const result = play(session, dictionary, { strategy: 'entropy', secrets });
  const stats = summarize(result);
  assert.equal(result.solved + result.failed, 10_000);
  assert.ok(stats.solvedPct > 99.5, `solved ${stats.solvedPct}%`);
  assert.ok(stats.meanGuesses < 4.3, `mean ${stats.meanGuesses}`);
  assert.deepEqual(result.anomalies, []);
  assert.equal((session.summary()).active, 0);
});

test('a maximum-size solver job keeps its whole event history within the log, in order', { skip: process.platform !== 'darwin' && 'macOS sandbox', timeout: 120_000 }, async () => {
  const { GameService } = await import('../src/engine/gameService.ts');
  const { JobManager } = await import('../src/jobs/manager.ts');
  const { DEFAULT_LOG_CAPACITY } = await import('../src/engine/session.ts');
  const service = new GameService(dictionary);
  const manager = new JobManager(service, dictionary, { maxRunning: 2 });
  try {
    const boards = dictionary.answerCapacity;
    const { sessionId } = await service.createSession({ boardCount: boards });
    const half = Math.ceil(boards / 2);
    const jobs = [];
    for (let i = 0; i < 2; i++) {
      const job = await manager.createJob(sessionId, { boards: { range: { first: i * half, count: half } }, delayMs: 0, batchSize: 500 });
      await manager.jobAction(sessionId, job.jobId, 'start');
      jobs.push(job.jobId);
    }
    while ((await manager.listJobs(sessionId)).jobs.some((j) => j.state !== 'completed')) await new Promise((r) => setTimeout(r, 50));
    const { revision, active, guessCount } = await service.getSession(sessionId);
    assert.equal(active, 0);
    assert.ok(revision < 1_000, `${revision} events for ${boards} boards (was about 270,000 before batching)`);
    const events = service.readEvents(sessionId, 0, DEFAULT_LOG_CAPACITY).events;
    assert.ok(events && events.length === revision, 'nothing has left the log');
    // Every guess is in exactly one board.guesses entry, and every decision is published.
    const entries = events.flatMap((e) => (e.type === 'board.guesses' ? e.entries : []));
    assert.equal(entries.length, guessCount);
    const decisions = events.flatMap((e) => (e.type === 'solver.decisions' ? e.decisions : []));
    assert.equal(decisions.length, guessCount);
    // Each job's completion follows the last guess on its boards.
    for (const jobId of jobs) {
      const done = events.findIndex((e) => e.type === 'solver.completed' && e.solverId === jobId);
      const lastDecision = events.findLastIndex((e) => e.type === 'solver.decisions' && e.solverId === jobId);
      const lastGuesses = events.findIndex((e, i) => i > lastDecision && e.type === 'board.guesses');
      assert.ok(lastDecision < lastGuesses && lastGuesses < done, `${jobId}: decisions ${lastDecision}, guesses ${lastGuesses}, completed ${done}`);
    }
    // Progress is throttled: a few per second per job, not one per turn.
    const progress = events.filter((e) => e.type === 'solver.progress').length;
    assert.ok(progress < 120, `${progress} progress events`);
  } finally {
    await manager.shutdown();
  }
});
