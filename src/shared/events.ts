/**
 * Live updates. Every session has one ordered event log; each event takes the
 * next session revision. See docs/live-updates.md for the model.
 * Nothing here ever carries a secret word.
 */
import type { SessionSummary, BoardStatus } from './api.ts';
import type { Pattern } from './feedback.ts';
import type { JobFailure, JobState } from './jobs.ts';

/** One accepted guess: everything a client needs to update that board. */
export interface GuessEntry {
  boardId: number;
  /** Accepted guesses on this board, counting this one. */
  boardRevision: number;
  guess: string;
  pattern: Pattern;
  /** After this guess. A finished board is `won` or `lost`. */
  status: BoardStatus;
  attemptsRemaining: number;
}

export type GameEventData =
  /** Covers a whole range, so that creating 12,000 boards is one event. */
  | { type: 'board.created'; firstBoardId: number; boardCount: number; maxAttempts: number }
  /**
   * Every guess accepted by one request (a person's single guess, or a solver
   * job's batch), in the order applied, with its feedback and the board's new
   * status. Rejected guesses never appear.
   */
  | {
      type: 'board.guesses';
      entries: GuessEntry[];
      /** Accepted guesses in the whole session, after these. */
      guessCount: number;
      /** Sum of guesses used on won boards, after these. */
      wonGuesses: number;
    };

/** How the solver reached a decision; see docs/solver.md. */
export type DecisionMode = 'only' | 'pair' | 'last' | 'two_left' | 'lookahead' | 'entropy' | 'expected_size' | 'frequency' | 'random' | 'none';

/** The measurable facts of one solver decision, as published live. */
export interface DecisionSummary {
  boardId: number;
  /** The board's revision when the solver decided; the guess becomes revision + 1. */
  boardRevision: number;
  guess: string;
  /** Candidates that fit all feedback before this guess. */
  remaining: number;
  /** Candidates removed by the feedback since the solver's previous decision on this board. */
  eliminated: number;
  mode: DecisionMode;
  /** Expected information, bits. */
  bits: number;
  expectedRemaining: number;
  /** Feedback groups this guess splits the candidates into. */
  groups: number;
  /** Probability of winning within the attempts left, where the rule computed it. */
  winProbability: number | null;
  /** Guesses scored for this decision (0 when reused). */
  evaluated: number;
  computeMs: number;
  /** Reused from another board with the same history. */
  reused: boolean;
}

/**
 * Job lifecycle and activity. `solverId` is the job id. Every field is public.
 *
 * Per turn of a job: one `solver.decisions` (what the solver chose and why, in
 * numbers), then one `board.guesses` with the accepted guesses and their
 * feedback. A job's `completed` event always follows the `board.guesses` event
 * of its last guesses. `progress` is published on state changes and at most
 * every PROGRESS_INTERVAL_MS while running.
 */
export type SolverEventData = { solverId: string } & (
  | { type: 'solver.started'; strategy: string; boardCount: number }
  | { type: 'solver.decisions'; strategy: string; decisions: DecisionSummary[] }
  | { type: 'solver.completed'; outcome: 'finished' | 'cancelled' | 'error'; solved: number; failed: number }
  | { type: 'solver.paused' }
  | { type: 'solver.resumed' }
  | { type: 'solver.cancelled' }
  | { type: 'solver.failed'; failure: JobFailure }
  | { type: 'solver.progress'; state: JobState; solved: number; failed: number; pending: number; guesses: number }
);

export const PROGRESS_INTERVAL_MS = 500;

export type EventData = GameEventData | SolverEventData;
export type SessionEvent = EventData & { revision: number };

/** One network message: consecutive events of one session. */
export interface ChangeFrame {
  sessionId: string;
  /** Revisions of the first and last event in `events`. */
  from: number;
  to: number;
  events: SessionEvent[];
}

/** The requested events are no longer retained: fetch a snapshot instead. */
export interface ResyncNotice {
  sessionId: string;
  revision: number;
}

/** Everything needed to start (or restart) following a session, taken atomically. */
export interface SessionSnapshot {
  summary: SessionSummary;
  statuses: string;
}

export function isSolverEvent(event: EventData): event is SolverEventData {
  return event.type.startsWith('solver.');
}
