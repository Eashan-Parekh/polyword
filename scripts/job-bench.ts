/** Runs MOCK jobs (no solving) over a maximum-size session and reports the cost. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { GameService } from '../src/engine/gameService.ts';
import { loadDictionary } from '../src/engine/loadDictionary.ts';
import { JobManager } from '../src/jobs/manager.ts';

const dictionary = loadDictionary();
const service = new GameService(dictionary);
const manager = new JobManager(service, dictionary.words, { maxRunning: 4 });
const boards = (await service.getRules()).maxBoards;
const { sessionId } = await service.createSession({ boardCount: boards });
const quarter = Math.ceil(boards / 4);

const jobs = [];
for (let i = 0; i < 4; i++) {
  const job = await manager.createJob(sessionId, { boards: { range: { first: i * quarter, count: quarter } }, delayMs: 0, batchSize: 500 });
  jobs.push(job.jobId);
}
const start = performance.now();
for (const id of jobs) await manager.jobAction(sessionId, id, 'start');

let peakWorkerMb = 0;
let peakServerMb = 0;
let worstStall = 0;
let last = performance.now();
const stall = setInterval(() => {
  worstStall = Math.max(worstStall, performance.now() - last - 10);
  last = performance.now();
}, 10);
for (;;) {
  const pids = manager.workerPids();
  if (pids.length) {
    try {
      const rss = execFileSync('/bin/ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' }).trim().split('\n');
      peakWorkerMb = Math.max(peakWorkerMb, ...rss.map((kb) => Number(kb) / 1024));
    } catch {
      // a worker exited between listing and asking
    }
  }
  peakServerMb = Math.max(peakServerMb, process.memoryUsage().rss / 1048576);
  const states = (await manager.listJobs(sessionId)).jobs.map((j) => j.state);
  if (states.every((s) => s === 'completed' || s === 'failed')) break;
  await new Promise((r) => setTimeout(r, 100));
}
clearInterval(stall);
const summary = await service.getSession(sessionId);
const done = (await manager.listJobs(sessionId)).jobs;
assert.ok(done.every((j) => j.state === 'completed'), JSON.stringify(done));
assert.equal(summary.active, 0);
manager.assertConsistent();
console.log(`MOCK jobs: ${boards} boards, 4 workers, ${summary.guessCount} guesses in ${((performance.now() - start) / 1000).toFixed(1)} s`);
console.log(`events logged ${summary.revision}; peak worker RSS ${peakWorkerMb.toFixed(0)} MB; server RSS ${peakServerMb.toFixed(0)} MB; worst event-loop stall ~${worstStall.toFixed(0)} ms`);
await manager.shutdown();
