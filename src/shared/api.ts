/**
 * The only contract between players (the UI, and the job manager playing for the AI solver) and
 * the game. Nothing here carries a secret word for an unfinished board.
 */
import type { SessionSnapshot } from './events.ts';
import type { LetterResult, Pattern } from './feedback.ts';

export type BoardStatus = 'active' | 'won' | 'lost';

/** One character per board, in board order. */
export type StatusCode = 'a' | 'w' | 'l';
export const STATUS_BY_CODE: Record<StatusCode, BoardStatus> = { a: 'active', w: 'won', l: 'lost' };

export const LIMITS = {
  minAttempts: 1,
  maxAttempts: 20,
  defaultAttempts: 6,
  boardsPerRead: 500,
  guessesPerBatch: 20_000,
} as const;

export interface GameRules {
  maxBoards: number;
  /** Sessions up to this size use only common words as answers. */
  commonAnswerCount: number;
  validGuessCount: number;
}

export interface SessionConfig {
  boardCount: number;
  maxAttempts?: number;
}

export interface SessionSummary {
  sessionId: string;
  boardCount: number;
  maxAttempts: number;
  active: number;
  won: number;
  lost: number;
  /** Accepted guesses across all boards. */
  guessCount: number;
  /** Guesses used on won boards, summed (so the average is wonGuesses / won). */
  wonGuesses: number;
  /** Revision of the latest event in the session's log. */
  revision: number;
}

export interface GuessView {
  word: string;
  pattern: Pattern;
  feedback: LetterResult[];
}

export interface BoardView {
  /** Zero-based index within the session. */
  boardId: number;
  status: BoardStatus;
  /** Increases by one with every accepted guess on this board, and by nothing else. */
  revision: number;
  attemptsRemaining: number;
  guesses: GuessView[];
}

export interface GuessRequest {
  boardId: number;
  guess: string;
  /** If given, the guess is refused unless the board is still at this revision. */
  expectedRevision?: number;
}

export type ErrorCode =
  | 'invalid_request'
  | 'invalid_config'
  | 'invalid_word'
  | 'not_in_dictionary'
  | 'board_finished'
  | 'stale_revision'
  | 'board_not_found'
  | 'session_not_found'
  | 'session_limit'
  | 'job_not_found'
  | 'job_limit'
  | 'board_assigned'
  | 'invalid_transition'
  | 'solver_unavailable';

export type GuessOutcome =
  | { ok: true; boardId: number; board: BoardView }
  | { ok: false; boardId: number; error: ErrorCode; message: string };

export interface GuessBatchResult {
  /** Same order as the requests. A rejected guess never uses up an attempt. */
  results: GuessOutcome[];
  summary: SessionSummary;
}

export interface GameApi {
  getRules(): Promise<GameRules>;
  createSession(config: SessionConfig): Promise<SessionSummary>;
  getSession(sessionId: string): Promise<SessionSummary>;
  getStatuses(sessionId: string): Promise<string>;
  getSnapshot(sessionId: string): Promise<SessionSnapshot>;
  getBoards(sessionId: string, boardIds: number[]): Promise<BoardView[]>;
  submitGuesses(sessionId: string, guesses: GuessRequest[]): Promise<GuessBatchResult>;
  deleteSession(sessionId: string): Promise<void>;
}

/**
 * Post-game courtesy for humans, deliberately kept out of GameApi so that a
 * solver typed against GameApi has no way to ask for an answer.
 */
export interface RevealApi {
  /** Only succeeds once the board is won or lost. */
  revealAnswer(sessionId: string, boardId: number): Promise<string>;
}
