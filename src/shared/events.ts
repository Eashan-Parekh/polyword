/**
 * Live updates. Every session has one ordered event log; each event takes the
 * next session revision. See docs/live-updates.md for the model.
 * Nothing here ever carries a secret word.
 */
import type { SessionSummary, BoardStatus } from './api.ts';
import type { Pattern } from './feedback.ts';
import type { JobFailure, JobState } from './jobs.ts';

interface BoardRef {
  boardId: number;
  /** Accepted guesses on this board, counting this change. */
  boardRevision: number;
}

export type GameEventData =
  /** Covers a whole range, so that creating 12,000 boards is one event. */
  | { type: 'board.created'; firstBoardId: number; boardCount: number; maxAttempts: number }
  | ({ type: 'board.guess_submitted'; guess: string } & BoardRef)
  | ({
      type: 'board.feedback_generated';
      guess: string;
      pattern: Pattern;
      status: BoardStatus;
      attemptsRemaining: number;
      /** Accepted guesses in the whole session so far. */
      guessCount: number;
    } & BoardRef)
  /** The board was solved. */
  | ({ type: 'board.completed'; attemptsUsed: number } & BoardRef)
  /** The board ran out of attempts. */
  | ({ type: 'board.failed' } & BoardRef);

/**
 * Job lifecycle and activity. `solverId` is the job id. Only a mock solver exists.
 * In solver events, `boardRevision` is the revision the board was at.
 */
export type SolverEventData = { solverId: string } & (
  | { type: 'solver.started'; strategy: string; boardCount: number }
  | ({ type: 'solver.guess_selected'; guess: string; reason: string; expectedInformationBits?: number } & BoardRef)
  | ({ type: 'solver.feedback_received'; guess: string; pattern: Pattern } & BoardRef)
  | ({ type: 'solver.candidates_updated'; remaining: number; sample?: string[] } & BoardRef)
  | { type: 'solver.completed'; outcome: 'finished' | 'cancelled' | 'error'; solved: number; failed: number }
  | { type: 'solver.paused' }
  | { type: 'solver.resumed' }
  | { type: 'solver.cancelled' }
  | { type: 'solver.failed'; failure: JobFailure }
  | { type: 'solver.progress'; state: JobState; solved: number; failed: number; pending: number; guesses: number }
);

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
