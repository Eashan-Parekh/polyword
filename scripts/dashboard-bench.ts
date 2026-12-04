/**
 * What it costs a browser-side client to follow a maximum-size solver job:
 * a real server, sandboxed workers, the SSE stream, and the dashboard's data
 * layer (GameStore + SolverMonitor) in this process. React rendering is not
 * included; see docs/dashboard.md for the browser measurements.
 *
 *   node scripts/dashboard-bench.ts [boards] [strategy] [workers]
 */
import { JobManager } from '../src/jobs/manager.ts';
import { SolverMonitor } from '../src/client/monitor.ts';
import { isStrategyName } from '../src/shared/jobs.ts';
import { dictionary } from '../tests/helpers.ts';
import { openClient, startServer, until } from '../tests/liveHelpers.ts';

const boards = Number(process.argv[2] ?? dictionary.answerCapacity);
const strategy = process.argv[3] ?? 'entropy';
const workers = Number(process.argv[4] ?? 2);
if (!isStrategyName(strategy)) throw new Error('unknown strategy');

const server = await startServer();
const manager = new JobManager(server.service, dictionary, { maxRunning: workers });
const { sessionId } = await server.service.createSession({ boardCount: boards });
const client = await openClient(server.base, server.service, sessionId);
const monitor = new SolverMonitor(client.store);
// The dashboard shows ~50 boards at a time; hold that many, as it would.
for (let id = 0; id < 50; id++) client.store.ensureBoard(id);
await until(() => !!client.store.board(49) && client.store.connection === 'live', 'client');

// Time spent applying each stream message (store + monitor listeners run inside it).
let busy = 0;
let worst = 0;
let messages = 0;
const apply = client.store.applyFrame.bind(client.store);
client.store.applyFrame = (frame) => {
  const t = performance.now();
  const ok = apply(frame);
  const dt = performance.now() - t;
  busy += dt;
  worst = Math.max(worst, dt);
  messages++;
  return ok;
};

const share = Math.ceil(boards / workers);
const start = performance.now();
for (let i = 0; i < workers; i++) {
  const job = await manager.createJob(sessionId, { boards: { range: { first: i * share, count: share } }, delayMs: 0, batchSize: 500, strategy });
  await manager.jobAction(sessionId, job.jobId, 'start');
}
while ((await manager.listJobs(sessionId)).jobs.some((j) => j.state !== 'completed')) await new Promise((r) => setTimeout(r, 50));
const { revision, guessCount, won, lost } = await server.service.getSession(sessionId);
await until(() => client.store.revision === revision, 'client to catch up', 30_000);
const seconds = (performance.now() - start) / 1000;

console.log(`${strategy}, ${boards} boards, ${workers} workers: ${won} won, ${lost} lost, ${guessCount} guesses in ${seconds.toFixed(1)} s`);
console.log(`events: ${revision} in the log; ${client.stats.frames} stream messages (${(client.stats.bytes / 1e6).toFixed(1)} MB); resyncs ${client.stats.resyncs}`);
console.log(`client: ${busy.toFixed(0)} ms applying ${messages} messages (${((100 * busy) / (seconds * 1000)).toFixed(1)}% of the run), worst message ${worst.toFixed(1)} ms`);
console.log(`monitor: ${monitor.boards.size} boards tracked, feed ${monitor.feed.length} entries; client heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB (server and client share this process)`);
monitor.dispose();
client.stop();
await manager.shutdown();
server.stop();
