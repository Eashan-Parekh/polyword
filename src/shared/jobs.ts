/**
 * Solver jobs: the public shape of the job API, and the whole vocabulary that
 * passes between the game server and a sandboxed solver worker.
 * Nothing in either direction can express a secret word.
 */
import type { BoardStatus, BoardView, ErrorCode } from './api.ts';
import type { DecisionMode, DecisionSummary } from './events.ts';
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

/** The guess-selection strategies a job can use. See docs/solver.md. */
export const STRATEGIES = {
  entropy: 'Most information (entropy)',
  expected_size: 'Fewest expected candidates',
  frequency: 'Letter frequency (baseline)',
  random: 'Random fitting word (baseline)',
  lookahead: 'Lookahead: win within the attempts left',
  weighted: 'Lookahead, common answers weighted',
} as const;

export type StrategyName = keyof typeof STRATEGIES;
export const DEFAULT_STRATEGY: StrategyName = 'entropy';

export const isStrategyName = (value: unknown): value is StrategyName =>
  typeof value === 'string' && Object.hasOwn(STRATEGIES, value);

export const JOB_LIMITS = {
  /** Worker processes allowed at once, across all sessions (the setting's upper bound). */
  maxWorkers: 4,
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
  strategy?: StrategyName;
  /** Seeds the random strategy (0 to 2^31 - 1). The others are deterministic anyway. */
  seed?: number;
}

export interface JobInfo {
  jobId: string;
  sessionId: string;
  strategy: StrategyName;
  seed: number;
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
  batchSize: number;
  delayMs: number;
  /** When it first started running, and when it reached a final state (epoch ms). */
  startedAt: number | null;
  finishedAt: number | null;
  /** Time spent in the running state. */
  activeMs: number;
}

export interface JobList {
  jobs: JobInfo[];
  solver: {
    available: boolean;
    reason: string | null;
    /** Worker processes allowed at once (all sessions), and how many are running. */
    maxRunning: number;
    running: number;
    maxWorkers: number;
  };
}

/** A decision as recorded for inspection: the published numbers plus the solver's own words. */
export interface DecisionRecord extends DecisionSummary {
  solverId: string;
  strategy: StrategyName;
  /** The solver's explanation, plain text. */
  reason: string;
  /** Up to five candidates that fitted the feedback when it decided. */
  sample: string[];
  /** When the decision reached the server (epoch ms). */
  at: number;
}

/** Everything public about one board, for the inspector. Never includes an unfinished board's answer. */
export interface BoardAnalysis {
  board: BoardView;
  /** Every word the rules allow as an answer: the candidates before any guess. */
  allowedAnswers: number;
  /** After each guess: how many allowed answers still fit all feedback so far. */
  candidatesAfter: number[];
  /** Allowed answers fitting all feedback now (all words consistent with the public history). */
  candidates: { total: number; words: string[]; truncated: boolean };
  decisions: DecisionRecord[];
}

export interface JobApi {
  listJobs(sessionId: string): Promise<JobList>;
  /** Sets how many worker processes may run at once (1 to JOB_LIMITS.maxWorkers). */
  setConcurrency(maxRunning: number): Promise<JobList['solver']>;
  analyzeBoard(sessionId: string, boardId: number): Promise<BoardAnalysis>;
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

export interface WorkerInit {
  type: 'init';
  maxAttempts: number;
  /** Every accepted guess. */
  words: readonly string[];
  /** Accepted guesses that the rules never use as answers (the offensive-word list). */
  neverAnswers: readonly string[];
  /** The public common-answer list (data/answers.txt), used only by the `weighted` prior. */
  commonAnswers: readonly string[];
  strategy: StrategyName;
  seed: number;
  /** Reply within this long; boards not reached are offered again next turn. */
  budgetMs: number;
}

export type ToWorker =
  | WorkerInit
  /** `results` answers the previous `actions`; `boards` are the ones to guess now. */
  | { type: 'turn'; seq: number; results: TurnResult[]; boards: TurnBoard[] };

export interface WorkerGuess {
  boardId: number;
  guess: string;
  /** Plain text for people, at most 200 characters. */
  reason: string;
  /** Candidate answers that fit all feedback the worker has seen for this board. */
  remaining: number;
  /** Candidates removed by the feedback since the worker's previous guess on this board. */
  eliminated: number;
  /** Expected information from this guess, in bits. */
  bits: number;
  /** Expected candidates left after this guess. */
  expectedRemaining: number;
  /** Up to five remaining candidates, for inspection. */
  sample: string[];
  mode: DecisionMode;
  groups: number;
  winProbability: number | null;
  evaluated: number;
  computeMs: number;
  reused: boolean;
}

/** The only message a worker may send, exactly once per turn. */
export interface FromWorker {
  type: 'actions';
  seq: number;
  guesses: WorkerGuess[];
}
