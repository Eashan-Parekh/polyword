/**
 * Solver jobs: the public shape of the job API, and the whole vocabulary that
 * passes between the game server and a sandboxed solver worker.
 * Nothing in either direction can express a secret word.
 */
import type { BoardStatus, ErrorCode } from './api.ts';
import type { Pattern } from './feedback.ts';

export type JobState =
  | 'created'
  | 'queued'
  | 'running'
  | 'paused'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed';

export const TERMINAL_STATES: readonly JobState[] = ['cancelled', 'completed', 'failed'];

export type JobAction = 'start' | 'pause' | 'resume' | 'cancel';

/** Why a job failed. A fixed vocabulary: internal error text is never exposed. */
export type JobFailure =
  | 'worker_crashed'
  | 'protocol_violation'
  | 'turn_timeout'
  | 'memory_limit'
  | 'no_progress'
  | 'isolation_unavailable'
  | 'internal_error';

export const JOB_LIMITS = {
  maxBatchSize: 500,
  defaultBatchSize: 50,
  maxDelayMs: 10_000,
  defaultDelayMs: 500,
} as const;

/** Which boards to assign. Finished boards are skipped by `range` and `unassigned`. */
export type BoardSelection =
  | { ids: number[] }
  | { range: { first: number; count: number } }
  | { unassigned: { count: number } };

export interface JobRequest {
  boards: BoardSelection;
  batchSize?: number;
  /** Pause between turns, so that a person can watch. */
  delayMs?: number;
}

export interface JobInfo {
  jobId: string;
  sessionId: string;
  /** Only the mock exists. */
  strategy: 'mock';
  state: JobState;
  failure: JobFailure | null;
  /** Boards originally assigned. */
  total: number;
  /** Assigned boards still being played; these are locked to this job. */
  pending: number;
  solved: number;
  failed: number;
  /** Accepted guesses made by this job. */
  guesses: number;
}

export interface JobList {
  jobs: JobInfo[];
  solver: { available: boolean; reason: string | null; maxRunning: number };
}

export interface JobApi {
  listJobs(sessionId: string): Promise<JobList>;
  createJob(sessionId: string, request: JobRequest): Promise<JobInfo>;
  jobAction(sessionId: string, jobId: string, action: JobAction): Promise<JobInfo>;
}

// ---- Worker protocol: one JSON object per line over stdin and stdout. ----

export interface TurnBoard {
  boardId: number;
  revision: number;
  attemptsRemaining: number;
  /** Only the guesses this worker process has not been told about yet. */
  newGuesses: { guess: string; pattern: Pattern }[];
}

export type TurnResult =
  | { boardId: number; accepted: true; guess: string; pattern: Pattern; status: BoardStatus; revision: number }
  | { boardId: number; accepted: false; error: ErrorCode };

export type ToWorker =
  | { type: 'init'; maxAttempts: number; words: readonly string[] }
  /** `results` answers the previous `actions`; `boards` are the ones to guess now. */
  | { type: 'turn'; seq: number; results: TurnResult[]; boards: TurnBoard[] };

export interface WorkerGuess {
  boardId: number;
  guess: string;
  reason: string;
}

/** The only message a worker may send, exactly once per turn. */
export interface FromWorker {
  type: 'actions';
  seq: number;
  guesses: WorkerGuess[];
}
