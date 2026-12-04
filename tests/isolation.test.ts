import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JobManager } from '../src/jobs/manager.ts';
import { checkIsolation, spawnSandboxed } from '../src/jobs/sandbox.ts';
import { dictionary, newService, revealAll } from './helpers.ts';
import { Session } from '../src/engine/session.ts';
import { until } from './liveHelpers.ts';

const skip = process.platform !== 'darwin' && 'the sandbox is macOS only';
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const fixtures = `${root}/tests/fixtures`;

/** What the kernel or Node's permission model answer when they refuse something. */
const REFUSALS = ['EPERM', 'EACCES', 'ERR_ACCESS_DENIED'];

/** Stands in for the game server. */
const listener = createServer((socket) => {
  socket.on('error', () => {});
  socket.on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
});
const folder = mkdtempSync(join(tmpdir(), 'polyword-test-'));
const sentinel = join(folder, 'sentinel');
let descriptor = -1;

before(async () => {
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  writeFileSync(sentinel, 'SENTINEL secret');
  descriptor = openSync(sentinel, 'r'); // held open while workers are spawned
});
after(() => {
  closeSync(descriptor);
  listener.close();
  rmSync(folder, { recursive: true, force: true });
  rmSync(`${fixtures}/.escaped`, { force: true });
});

function config(sandboxed: boolean): string {
  const serverPort = (listener.address() as AddressInfo).port;
  return JSON.stringify({ root, serverPort, sentinel, parentPid: process.pid, sandboxed });
}

async function reportOf(child: ChildProcess): Promise<Record<string, string>> {
  let out = '';
  let err = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', (c) => (err += c));
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  await new Promise((done) => child.on('close', done));
  clearTimeout(timer);
  assert.ok(out, `no report: ${err.slice(0, 500)}`);
  return JSON.parse(out) as Record<string, string>;
}

test('control: without the sandbox the attacks work, so refusals mean something', { skip }, async () => {
  const report = await reportOf(
    spawn(process.execPath, [`${fixtures}/attacks.ts`, config(false)], { env: {}, stdio: 'pipe' }),
  );
  const { environment, 'inherited descriptor': inherited, ...attacks } = report;
  assert.equal(Object.keys(attacks).length, 18);
  for (const [name, outcome] of Object.entries(attacks)) assert.equal(outcome, 'SUCCEEDED', name);
  rmSync(`${fixtures}/.escaped`, { force: true });
  rmSync(`${sentinel}.written`, { force: true });
});

for (const [label, permissionModel] of [['kernel sandbox alone', false], ['kernel sandbox and permission model', true]] as const) {
  test(`hostile program is refused everything: ${label}`, { skip }, async () => {
    const child = spawnSandboxed(
      { entry: `${fixtures}/attacks.ts`, codeDirs: [fixtures], args: [config(true)] },
      { permissionModel },
    );
    const { environment, 'inherited descriptor': inherited, ...attacks } = await reportOf(child);
    assert.equal(Object.keys(attacks).length, 20);
    for (const [name, outcome] of Object.entries(attacks)) {
      // Even resolving the name "localhost" is refused, which surfaces as ENOTFOUND.
      const refused = REFUSALS.includes(outcome) || (name === 'connect to localhost by name' && outcome === 'ENOTFOUND');
      assert.ok(refused, `${name}: ${outcome}`);
    }
    assert.equal(environment, '');
    assert.equal(inherited, 'not found');
    assert.ok(!existsSync(`${fixtures}/.escaped`) && !existsSync(`${sentinel}.written`));
  });
}

test('the self-test passes here', { skip }, async () => {
  assert.deepEqual(await checkIsolation(), { available: true, reason: null });
});

test('without working isolation, jobs are refused rather than run unconfined', async () => {
  const service = newService();
  const manager = new JobManager(service, dictionary, {
    isolation: async () => ({ available: false, reason: 'no sandbox here' }),
  });
  const { sessionId } = await service.createSession({ boardCount: 2 });
  await assert.rejects(manager.createJob(sessionId, { boards: { ids: [0] } }), { code: 'solver_unavailable' });
  assert.equal(manager.liveWorkers, 0);
});

test('nothing sent to a worker reveals a secret, including error replies', { skip }, async () => {
  const sent: string[] = [];
  const service = new (newService().constructor as typeof import('../src/engine/gameService.ts').GameService)(dictionary, {
    random: () => 0,
  });
  const secrets = revealAll(new Session('twin', dictionary, { boardCount: 30 }, () => 0));
  const manager = new JobManager(service, dictionary, { onWorkerSend: (line) => sent.push(line) });
  const { sessionId } = await service.createSession({ boardCount: 30 });
  const job = await manager.createJob(sessionId, { boards: { unassigned: { count: 30 } }, batchSize: 7, delayMs: 5 });
  await manager.jobAction(sessionId, job.jobId, 'start');
  // A person guesses on assigned boards meanwhile, which provokes stale replies.
  for (let id = 0; id < 30; id += 3) await service.submitGuesses(sessionId, [{ boardId: id, guess: 'slate' }]);
  await until(() => manager.liveWorkers === 0, 'job to finish', 20_000);
  assert.equal((await manager.getJob(sessionId, job.jobId)).state, 'completed');

  const [init, ...turns] = sent.map((line) => JSON.parse(line));
  assert.deepEqual(Object.keys(init).sort(), ['budgetMs', 'commonAnswers', 'maxAttempts', 'neverAnswers', 'seed', 'strategy', 'type', 'words']);
  assert.deepEqual(init.words, dictionary.words, 'only the public dictionary, in its public order');
  assert.deepEqual(init.neverAnswers, dictionary.neverAnswers, 'and the public list of words never used as answers');
  for (const secret of secrets) assert.ok(!init.neverAnswers.includes(secret));
  assert.deepEqual(init.commonAnswers, dictionary.commonAnswers, 'the public common-answer list, unchanged by the session');

  const keys = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        keys.add(key);
        walk(child);
      }
    }
  };
  turns.forEach(walk);
  const allowed = ['type', 'seq', 'results', 'boards', 'boardId', 'revision', 'attemptsRemaining', 'newGuesses', 'guess', 'pattern', 'accepted', 'status', 'error'];
  assert.deepEqual([...keys].filter((k) => !allowed.includes(k)), []);

  const guessed = new Map<number, Set<string>>();
  for (let id = 0; id < 30; id++) {
    const [board] = await service.getBoards(sessionId, [id]);
    guessed.set(id, new Set(board!.guesses.map((g) => g.word)));
  }
  for (const turn of turns) {
    for (const entry of [...turn.boards, ...turn.results]) {
      const secret = secrets[entry.boardId]!;
      if (!guessed.get(entry.boardId)!.has(secret)) {
        assert.ok(!JSON.stringify(entry).includes(secret), `secret of board ${entry.boardId} sent to the worker`);
      }
    }
  }
});
