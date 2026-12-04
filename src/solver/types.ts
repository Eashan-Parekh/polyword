/**
 * Phase 3 contract for a real strategy. Nothing implements it yet.
 *
 * Code in this folder may import from ../shared only (a test enforces it). It
 * runs in a sandboxed worker process (worker/main.ts) and learns nothing but
 * what arrives in the messages of ../shared/jobs.ts.
 */
import type { TurnBoard } from '../shared/jobs.ts';

export interface PositionKnowledge {
  /** The solved letter at each of the five positions, if known. */
  fixed: (string | null)[];
  /** Letters ruled out at each position. */
  excluded: string[][];
  /** Bounds on how often each letter occurs in the answer. */
  letterCounts: Record<string, { min: number; max: number }>;
}

export interface GuessChoice {
  guess: string;
  /** For the visualiser: why this word. */
  reason: string;
  expectedInformationBits?: number;
  expectedRemaining?: number;
}

/** One per board, never shared between boards. */
export interface SolverBoardState {
  boardId: number;
  /** Indices into the strategy's word list that fit all feedback so far. */
  candidates: Uint16Array;
  knowledge: PositionKnowledge;
  lastChoice: GuessChoice | null;
}

export interface Strategy {
  readonly name: string;
  initialState(boardId: number): SolverBoardState;
  /** Narrow the candidates using only the feedback newly reported for the board. */
  observe(state: SolverBoardState, board: TurnBoard): SolverBoardState;
  choose(state: SolverBoardState): GuessChoice;
}

