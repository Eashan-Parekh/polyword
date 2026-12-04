import { execFile } from 'node:child_process';
import type { ToWorker } from '../shared/jobs.ts';
import type { JobFailure, FromWorker } from '../shared/jobs.ts';
import { MAX_LINE_BYTES, parseActions } from './protocol.ts';
import { spawnSandboxed, type WorkerProgram } from './sandbox.ts';

export interface WorkerLimits {
  turnTimeoutMs: number;
  heapMb: number;
  /** Resident memory, which the heap limit does not cover (typed arrays, buffers). */
  maxRssMb: number;
}

interface Waiting {
  seq: number;
  boards: ReadonlySet<number>;
  resolve: (reply: FromWorker) => void;
}

/**
 * One sandboxed worker, driven in lock step: at most one turn is outstanding,
 * which is the backpressure in both directions.
 */
export class WorkerProcess {
  readonly pid: number | undefined;
  /** Settles when the process is gone. `failure` is null if we stopped it. */
  readonly exited: Promise<JobFailure | null>;

  readonly #child;
  readonly #limits: WorkerLimits;
  #waiting: Waiting | null = null;
  #failure: JobFailure | null = null;
  #stopped = false;
  #buffer = '';
  #turnTimer: NodeJS.Timeout | null = null;
  readonly #onSend: ((line: string) => void) | undefined;

  constructor(program: WorkerProgram, limits: WorkerLimits, onSend?: (line: string) => void) {
    this.#limits = limits;
    this.#onSend = onSend;
    const child = (this.#child = spawnSandboxed(program, { heapMb: limits.heapMb }));
    this.pid = child.pid;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.#read(chunk));
    // Worker diagnostics are drained and discarded; they never reach clients.
    child.stderr.resume();
    child.stdin.on('error', () => {}); // a dead worker is reported through 'close'

    const watchdog = setInterval(() => this.#checkMemory(), 500);
    this.exited = new Promise((resolve) => {
      const done = () => {
        clearInterval(watchdog);
        this.#clearTurn();
        resolve(this.#failure ?? (this.#stopped ? null : 'worker_crashed'));
      };
      child.on('error', done);
      child.on('close', done);
    });
  }

  send(message: ToWorker): void {
    const line = JSON.stringify(message) + '\n';
    this.#onSend?.(line);
    this.#child.stdin.write(line);
  }

  /** Sends a turn and waits for the reply. Never settles if the worker is killed. */
  turn(message: Extract<ToWorker, { type: 'turn' }>): Promise<FromWorker> {
    return new Promise((resolve) => {
      this.#waiting = { seq: message.seq, boards: new Set(message.boards.map((b) => b.boardId)), resolve };
      this.#turnTimer = setTimeout(() => this.#fail('turn_timeout'), this.#limits.turnTimeoutMs);
      this.send(message);
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#waiting = null;
    this.#child.kill('SIGKILL');
  }

  #fail(failure: JobFailure): void {
    if (this.#stopped) return;
    this.#failure ??= failure;
    this.#waiting = null;
    this.#child.kill('SIGKILL');
  }

  #clearTurn(): void {
    if (this.#turnTimer) clearTimeout(this.#turnTimer);
    this.#turnTimer = null;
  }

  #read(chunk: string): void {
    if (this.#stopped || this.#failure) return;
    this.#buffer += chunk;
    let end: number;
    while ((end = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      const waiting = this.#waiting;
      // Output nobody asked for is as much a violation as malformed output.
      const reply = waiting && line.length <= MAX_LINE_BYTES ? parseActions(line, waiting.seq, waiting.boards) : null;
      if (!reply) return this.#fail('protocol_violation');
      this.#waiting = null;
      this.#clearTurn();
      waiting!.resolve(reply);
    }
    if (this.#buffer.length > MAX_LINE_BYTES) this.#fail('protocol_violation');
  }

  #checkMemory(): void {
    if (!this.pid) return;
    execFile('/bin/ps', ['-o', 'rss=', '-p', String(this.pid)], (error, stdout) => {
      if (!error && Number(stdout) / 1024 > this.#limits.maxRssMb) this.#fail('memory_limit');
    });
  }
}
