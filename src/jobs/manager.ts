/**
 * Owns solver jobs and board assignments. It runs on the trusted side but holds
 * no secrets: it plays through GameService's public methods, and is the only
 * thing a worker's messages ever reach.
 */
import { GameError } from '../engine/errors.ts';
import type { GameService } from '../engine/gameService.ts';
import type { SolverEventData } from '../shared/events.ts';
import {
  JOB_LIMITS,
  TERMINAL_STATES,
  type BoardSelection,
  type JobAction,
  type JobApi,
  type JobFailure,
  type JobInfo,
  type JobList,
  type JobRequest,
  type JobState,
  type TurnBoard,
  type TurnResult,
} from '../shared/jobs.ts';
import { checkIsolation, solverProgram, type IsolationStatus, type WorkerProgram } from './sandbox.ts';
import { ACTIONS, TRANSITIONS } from './states.ts';
import { WorkerProcess, type WorkerLimits } from './workerProcess.ts';

export interface JobManagerOptions {
  /** Worker processes alive at once. Further jobs wait in the queue. */
  maxRunning?: number;
  /** Unfinished jobs across all sessions. */
  maxActiveJobs?: number;
  /** Finished job records kept per session. */
  maxFinishedJobs?: number;
  limits?: Partial<WorkerLimits>;
  // Server-side only (tests); never reachable from the HTTP API.
  program?: WorkerProgram;
  isolation?: () => Promise<IsolationStatus>;
  onWorkerSend?: (line: string) => void;
}

/** Turns in a row without an accepted guess before a job is given up on. */
const MAX_IDLE_TURNS = 5;

interface Job {
  id: string;
  sessionId: string;
  state: JobState;
  failure: JobFailure | null;
  total: number;
  /** Boards locked to this job. Iteration order is the turn order. */
  pending: Set<number>;
  solved: number;
  failed: number;
  guesses: number;
  batchSize: number;
  delayMs: number;
  started: boolean;
  worker: WorkerProcess | null;
  unpin: (() => void) | null;
}

export class JobManager implements JobApi {
  readonly #service: GameService;
  readonly #words: Promise<readonly string[]>;
  readonly #options;
  readonly #limits: WorkerLimits;
  readonly #jobs = new Map<string, Job>();
  /** sessionId -> boardId -> the one unfinished job that holds it. */
  readonly #owners = new Map<string, Map<number, Job>>();
  readonly #queue: Job[] = [];
  /** Live worker processes, including ones being killed. */
  readonly #workers = new Set<WorkerProcess>();
  readonly #unhook: () => void;

  constructor(service: GameService, words: readonly string[], options: JobManagerOptions = {}) {
    this.#service = service;
    this.#words = Promise.resolve(words);
    this.#options = { maxRunning: 2, maxActiveJobs: 32, maxFinishedJobs: 20, ...options };
    this.#limits = { turnTimeoutMs: 10_000, heapMb: 192, maxRssMb: 512, ...options.limits };
    this.#unhook = service.observe({
      boardFinished: (sessionId, boardId, status) => this.#boardFinished(sessionId, boardId, status === 'won'),
      sessionClosed: (sessionId) => this.#sessionClosed(sessionId),
    });
  }

  get liveWorkers(): number {
    return this.#workers.size;
  }

  /** Process ids of live workers, for tests. */
  workerPids(): number[] {
    return [...this.#workers].map((w) => w.pid!);
  }

  async listJobs(sessionId: string): Promise<JobList> {
    await this.#service.getSession(sessionId);
    const isolation = await this.#isolation();
    return {
      jobs: [...this.#jobs.values()].filter((j) => j.sessionId === sessionId).map(info),
      solver: { ...isolation, maxRunning: this.#options.maxRunning },
    };
  }

  async getJob(sessionId: string, jobId: string): Promise<JobInfo> {
    return info(this.#job(sessionId, jobId));
  }

  async createJob(sessionId: string, request: JobRequest): Promise<JobInfo> {
    const isolation = await this.#isolation();
    if (!isolation.available) throw new GameError('solver_unavailable', isolation.reason!);
    const batchSize = bounded(request.batchSize, JOB_LIMITS.defaultBatchSize, 1, JOB_LIMITS.maxBatchSize, 'batchSize');
    const delayMs = bounded(request.delayMs, JOB_LIMITS.defaultDelayMs, 0, JOB_LIMITS.maxDelayMs, 'delayMs');
    const { statuses } = await this.#service.getSnapshot(sessionId);

    // No await from here on, so checking and claiming boards cannot interleave.
    const active = [...this.#jobs.values()].filter((j) => !isTerminal(j)).length;
    if (active >= this.#options.maxActiveJobs) {
      throw new GameError('job_limit', `At most ${this.#options.maxActiveJobs} unfinished jobs`);
    }
    const owners = this.#owners.get(sessionId) ?? new Map<number, Job>();
    const boards = select(request.boards, statuses, owners);
    if (boards.length === 0) throw new GameError('invalid_request', 'No unfinished, unassigned boards were selected');

    const job: Job = {
      id: crypto.randomUUID(),
      sessionId,
      state: 'created',
      failure: null,
      total: boards.length,
      pending: new Set(boards),
      solved: 0,
      failed: 0,
      guesses: 0,
      batchSize,
      delayMs,
      started: false,
      worker: null,
      // Taken last-but-atomic: throws if the session vanished meanwhile.
      unpin: this.#service.pin(sessionId),
    };
    for (const boardId of boards) owners.set(boardId, job);
    this.#owners.set(sessionId, owners);
    this.#jobs.set(job.id, job);
    this.#progress(job);
    return info(job);
  }

  async jobAction(sessionId: string, jobId: string, action: JobAction): Promise<JobInfo> {
    const job = this.#job(sessionId, jobId);
    const next = Object.hasOwn(ACTIONS, action) ? ACTIONS[action][job.state] : undefined;
    if (!next) throw new GameError('invalid_transition', `Cannot ${String(action)} a ${job.state} job`);

    this.#move(job, next);
    if (action === 'start') this.#queue.push(job);
    if (action === 'resume') {
      this.#emit(job, { type: 'solver.resumed', solverId: job.id });
      this.#queue.push(job);
    }
    if (action === 'pause') {
      // A paused job holds its boards but no process. A new worker is told the
      // boards' public history again on resume.
      this.#unqueue(job);
      job.worker?.stop();
      job.worker = null;
      this.#emit(job, { type: 'solver.paused', solverId: job.id });
    }
    if (action === 'cancel') {
      this.#unqueue(job);
      if (next === 'cancelling') job.worker!.stop(); // finished off when it exits
      else this.#finish(job);
    }
    this.#progress(job);
    this.#pump();
    return info(job);
  }

  /** Kills every worker. For server shutdown. */
  async shutdown(): Promise<void> {
    this.#unhook();
    this.#queue.length = 0;
    const workers = [...this.#workers];
    workers.forEach((w) => w.stop());
    await Promise.all(workers.map((w) => w.exited));
  }

  /** Throws if the assignment tables disagree with the jobs. For tests. */
  assertConsistent(): void {
    for (const job of this.#jobs.values()) {
      if (isTerminal(job)) {
        if (job.pending.size || job.unpin) throw new Error('finished job still holds resources');
        continue;
      }
      for (const id of job.pending) {
        if (this.#owners.get(job.sessionId)?.get(id) !== job) throw new Error(`board ${id} not owned by its job`);
      }
    }
    for (const owners of this.#owners.values()) {
      for (const [id, job] of owners) {
        if (isTerminal(job) || !job.pending.has(id)) throw new Error(`stale owner for board ${id}`);
      }
    }
  }

  #isolation(): Promise<IsolationStatus> {
    return (this.#options.isolation ?? checkIsolation)();
  }

  #pump(): void {
    while (this.#queue.length > 0 && this.#workers.size < this.#options.maxRunning) {
      const job = this.#queue.shift()!;
      this.#move(job, 'running');
      if (!job.started) this.#emit(job, { type: 'solver.started', solverId: job.id, strategy: 'mock', boardCount: job.total });
      job.started = true;
      this.#progress(job);
      this.#run(job).catch((error: unknown) => {
        console.error('solver job failed:', error);
        this.#fail(job, 'internal_error');
      });
    }
  }

  async #run(job: Job): Promise<void> {
    const worker = new WorkerProcess(this.#options.program ?? solverProgram(), this.#limits, this.#options.onWorkerSend);
    this.#workers.add(worker);
    job.worker = worker;
    void worker.exited.then((failure) => {
      this.#workers.delete(worker);
      if (job.worker === worker) {
        job.worker = null;
        if (job.state === 'cancelling') {
          this.#move(job, 'cancelled');
          this.#finish(job);
          this.#progress(job);
        } else if (failure) this.#fail(job, failure);
      }
      this.#pump();
    });
    /** True while this worker is still the one that should be driving the job. */
    const current = () => job.worker === worker && job.state === 'running';

    const { maxAttempts } = await this.#service.getSession(job.sessionId);
    const words = await this.#words;
    if (!current()) return;
    worker.send({ type: 'init', maxAttempts, words });

    /** Board revisions this worker process has been told about. */
    const told = new Map<number, number>();
    let results: TurnResult[] = [];
    let idle = 0;
    for (let seq = 1; current(); seq++) {
      const ids: number[] = [];
      for (const id of job.pending) if (ids.push(id) === job.batchSize) break;
      const views = await this.#service.getBoards(job.sessionId, ids);
      if (!current()) return;
      const boards: TurnBoard[] = views
        .filter((view) => view.status === 'active')
        .map((view) => ({
          boardId: view.boardId,
          revision: view.revision,
          attemptsRemaining: view.attemptsRemaining,
          newGuesses: view.guesses.slice(told.get(view.boardId) ?? 0).map((g) => ({ guess: g.word, pattern: g.pattern })),
        }));
      for (const board of boards) told.set(board.boardId, board.revision);

      const reply = await worker.turn({ type: 'turn', seq, results, boards });
      if (!current()) return;

      const revisions = new Map(boards.map((b) => [b.boardId, b.revision]));
      for (const { boardId, guess, reason } of reply.guesses) {
        // Text from the worker is shown only if it is a plain word.
        if (!/^[a-z]{5}$/.test(guess)) continue;
        this.#emit(job, { type: 'solver.guess_selected', solverId: job.id, boardId, boardRevision: revisions.get(boardId)!, guess, reason });
      }
      const outcome = await this.#service.submitGuesses(
        job.sessionId,
        reply.guesses.map(({ boardId, guess }) => ({ boardId, guess, expectedRevision: revisions.get(boardId)! })),
      );
      results = outcome.results.map((result): TurnResult => {
        if (!result.ok) return { boardId: result.boardId, accepted: false, error: result.error };
        const last = result.board.guesses.at(-1)!;
        told.set(result.boardId, result.board.revision);
        return {
          boardId: result.boardId,
          accepted: true,
          guess: last.word,
          pattern: last.pattern,
          status: result.board.status,
          revision: result.board.revision,
        };
      });
      const accepted = results.filter((r) => r.accepted).length;
      job.guesses += accepted;
      // Rotate this batch to the back of the line.
      for (const id of ids) if (job.pending.delete(id)) job.pending.add(id);
      // The last boards may have finished during that call: report the final count.
      if (job.state === 'completed') this.#progress(job);
      if (!current()) return;
      idle = accepted > 0 ? 0 : idle + 1;
      if (idle >= MAX_IDLE_TURNS) return this.#fail(job, 'no_progress');
      this.#progress(job);
      if (job.delayMs > 0) await new Promise((r) => setTimeout(r, job.delayMs));
      else await new Promise((r) => setImmediate(r));
    }
  }

  #boardFinished(sessionId: string, boardId: number, won: boolean): void {
    const owners = this.#owners.get(sessionId);
    const job = owners?.get(boardId);
    if (!job) return;
    // Released at once, whoever made the final guess.
    owners!.delete(boardId);
    job.pending.delete(boardId);
    if (won) job.solved++;
    else job.failed++;
    if (job.pending.size > 0) return;
    this.#unqueue(job);
    if (job.state === 'cancelling') return;
    this.#move(job, 'completed');
    job.worker?.stop();
    job.worker = null;
    this.#progress(job);
    this.#emit(job, { type: 'solver.completed', solverId: job.id, outcome: 'finished', solved: job.solved, failed: job.failed });
    this.#finish(job);
    this.#pump();
  }

  #fail(job: Job, failure: JobFailure): void {
    if (job.state !== 'running') return;
    job.failure = failure;
    this.#move(job, 'failed');
    job.worker?.stop();
    job.worker = null;
    this.#progress(job);
    this.#emit(job, { type: 'solver.failed', solverId: job.id, failure });
    this.#finish(job);
  }

  /** Releases everything a job holds once it is in a terminal state. */
  #finish(job: Job): void {
    if (job.state === 'cancelled') this.#emit(job, { type: 'solver.cancelled', solverId: job.id });
    const owners = this.#owners.get(job.sessionId);
    for (const id of job.pending) owners?.delete(id);
    job.pending.clear();
    if (owners?.size === 0) this.#owners.delete(job.sessionId);
    job.unpin?.();
    job.unpin = null;
    const finished = [...this.#jobs.values()].filter((j) => j.sessionId === job.sessionId && isTerminal(j));
    for (const old of finished.slice(0, -this.#options.maxFinishedJobs)) this.#jobs.delete(old.id);
  }

  /** An explicit delete takes the session's jobs with it. */
  #sessionClosed(sessionId: string): void {
    for (const job of this.#jobs.values()) {
      if (job.sessionId !== sessionId) continue;
      this.#unqueue(job);
      job.worker?.stop();
      job.worker = null;
      job.state = 'cancelled'; // anything still in flight for it does nothing
      job.pending.clear();
      job.unpin = null;
      this.#jobs.delete(job.id);
    }
    this.#owners.delete(sessionId);
  }

  #move(job: Job, next: JobState): void {
    if (!TRANSITIONS[job.state].includes(next)) throw new Error(`Illegal job transition ${job.state} -> ${next}`);
    job.state = next;
  }

  #unqueue(job: Job): void {
    const at = this.#queue.indexOf(job);
    if (at !== -1) this.#queue.splice(at, 1);
  }

  #progress(job: Job): void {
    const { state, solved, failed, guesses } = job;
    this.#emit(job, { type: 'solver.progress', solverId: job.id, state, solved, failed, pending: job.pending.size, guesses });
  }

  #emit(job: Job, event: SolverEventData): void {
    try {
      this.#service.publishSolverEvent(job.sessionId, event);
    } catch (error) {
      // The session was deleted under us; there is nobody left to tell.
      if (!(error instanceof GameError && error.code === 'session_not_found')) throw error;
    }
  }

  #job(sessionId: string, jobId: string): Job {
    const job = this.#jobs.get(jobId);
    if (!job || job.sessionId !== sessionId) throw new GameError('job_not_found', 'No such job in this session');
    return job;
  }
}

const isTerminal = (job: Job) => TERMINAL_STATES.includes(job.state);

function info(job: Job): JobInfo {
  const { id: jobId, sessionId, state, failure, total, solved, failed, guesses } = job;
  return { jobId, sessionId, strategy: 'mock', state, failure, total, pending: job.pending.size, solved, failed, guesses };
}

function bounded(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new GameError('invalid_request', `${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function select(selection: BoardSelection, statuses: string, owners: ReadonlyMap<number, unknown>): number[] {
  const bad = (): never => {
    throw new GameError('invalid_request', 'boards must be {ids}, {range: {first, count}} or {unassigned: {count}}');
  };
  const wholeFrom = (value: unknown, min: number) => Number.isInteger(value) && (value as number) >= min;
  const free = (id: number) => statuses[id] === 'a' && !owners.has(id);
  const conflict = (ids: number[]) => {
    const taken = ids.filter((id) => owners.has(id));
    if (taken.length) {
      throw new GameError('board_assigned', `${taken.length} of those boards already belong to a job (first: board ${taken[0]! + 1})`);
    }
  };
  if (typeof selection !== 'object' || selection === null) return bad();
  if ('ids' in selection) {
    const { ids } = selection;
    if (!Array.isArray(ids) || !ids.every((id) => wholeFrom(id, 0) && id < statuses.length)) return bad();
    conflict(ids);
    // Explicitly named boards must all be usable; nothing is silently dropped.
    if (new Set(ids).size !== ids.length || !ids.every(free)) {
      throw new GameError('invalid_request', 'Board ids must be unique and unfinished');
    }
    return [...ids];
  }
  if ('range' in selection) {
    const { first, count } = selection.range ?? {};
    if (!wholeFrom(first, 0) || !wholeFrom(count, 1)) return bad();
    const ids: number[] = [];
    for (let id = first; id < Math.min(statuses.length, first + count); id++) ids.push(id);
    conflict(ids);
    return ids.filter(free);
  }
  if ('unassigned' in selection) {
    const { count } = selection.unassigned ?? {};
    if (!wholeFrom(count, 1)) return bad();
    const ids: number[] = [];
    for (let id = 0; id < statuses.length && ids.length < count; id++) if (free(id)) ids.push(id);
    return ids;
  }
  return bad();
}
