/**
 * Plays the solver against real game sessions in one process, for benchmarks
 * and tests. This harness is trusted code: it creates the sessions, so it can
 * learn the answers (by replaying the same seeded draw) to check that the
 * solver never discards one. The solver itself is only ever handed what a
 * player sees: guesses and their feedback.
 */
import type { Dictionary } from '../src/engine/dictionary.ts';
import type { RandomInt } from '../src/engine/random.ts';
import { Session } from '../src/engine/session.ts';
import type { StrategyName } from '../src/shared/jobs.ts';
import { Lexicon } from '../src/solver/lexicon.ts';
import type { LookaheadSettings } from '../src/solver/lookahead.ts';
import { Solver, historyOf } from '../src/solver/solver.ts';
import { isCandidate } from '../src/solver/strategies.ts';

/** Deterministic `RandomInt` (mulberry32), so that a seed fixes every answer. */
export function seededRandom(seed: number): RandomInt {
  let state = seed >>> 0;
  return (bound) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * bound | 0;
  };
}

/** A session with seeded answers, plus those answers (learned from an identical twin). */
export function seededSession(dictionary: Dictionary, boardCount: number, seed: number, maxAttempts = 6) {
  const session = new Session('bench', dictionary, { boardCount, maxAttempts }, seededRandom(seed));
  const twin = new Session('twin', dictionary, { boardCount, maxAttempts: 1 }, seededRandom(seed));
  const secrets: string[] = [];
  for (let id = 0; id < boardCount; id++) {
    twin.guess(id, dictionary.words[0]!);
    secrets.push(twin.revealAnswer(id));
  }
  return { session, secrets };
}

export interface PlayResult {
  strategy: StrategyName;
  boards: number;
  solved: number;
  failed: number;
  /** Guesses used on each board (maxAttempts on a lost board). */
  guessesPerBoard: number[];
  /** Whether each board was won. */
  won: boolean[];
  /** Index t: mean candidates left after feedback on guess t+1, over boards that made that guess. */
  candidatesAfterTurn: number[];
  /** Total time spent choosing guesses, and the number of choices. */
  decideMs: number;
  decisions: number;
  wallMs: number;
  nodes: number;
  /** Feedback patterns computed while scoring guesses. */
  work: number;
  rssMb: number;
  heapMb: number;
  /** CPU time of the whole process (user + system), and its peak resident memory. */
  cpuMs: number;
  maxRssMb: number;
  /** Bytes of candidate arrays in the solver's decision tree at the end, in MB (excludes object overhead). */
  candidateMb: number;
  anomalies: string[];
}

export interface PlayOptions {
  strategy: StrategyName;
  seed?: number;
  /** If given, assert after every feedback that the board's answer is still a candidate. */
  secrets?: readonly string[];
  batchSize?: number;
  lookahead?: Partial<LookaheadSettings>;
  rareWeight?: number;
}

/**
 * Plays every board to the end, one round at a time like a job does:
 * observe new feedback, choose, submit with the board's revision.
 */
export function play(session: Session, dictionary: Dictionary, options: PlayOptions): PlayResult {
  const start = performance.now();
  const lexicon = new Lexicon(dictionary.words);
  const solver = new Solver(lexicon, {
    strategy: options.strategy,
    seed: options.seed ?? 0,
    neverAnswers: dictionary.neverAnswers,
    commonAnswers: dictionary.commonAnswers,
    lookahead: options.lookahead,
    rareWeight: options.rareWeight,
  });
  const result = playWith(solver, session, options);
  const memory = process.memoryUsage();
  const tree = solver.treeStats();
  const usage = process.resourceUsage();
  return {
    ...result,
    cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000,
    maxRssMb: usage.maxRSS / 1024,
    wallMs: performance.now() - start,
    rssMb: memory.rss / 2 ** 20,
    heapMb: memory.heapUsed / 2 ** 20,
    candidateMb: tree.candidateBytes / 2 ** 20,
  };
}

function playWith(s: Solver, session: Session, options: PlayOptions): Omit<PlayResult, 'wallMs' | 'rssMb' | 'heapMb' | 'candidateMb' | 'cpuMs' | 'maxRssMb'> {
  const told = new Int32Array(session.boardCount);
  const after: { sum: number; count: number }[] = [];
  let active = Array.from({ length: session.boardCount }, (_, i) => i);
  let decideMs = 0;
  let decisions = 0;

  const check = (boardId: number) => {
    const node = s.node(boardId);
    const count = node.depth;
    after[count - 1] ??= { sum: 0, count: 0 };
    after[count - 1]!.sum += node.candidates.length;
    after[count - 1]!.count++;
    if (options.secrets) {
      const answer = s.lexicon.indexOf(options.secrets[boardId]!)!;
      if (!isCandidate(node.candidates, answer)) {
        throw new Error(`board ${boardId}: answer ${options.secrets[boardId]} eliminated after ${JSON.stringify(historyOf(node))}`);
      }
    }
  };

  while (active.length > 0) {
    const next: number[] = [];
    for (const boardId of active) {
      const view = session.board(boardId);
      const fresh = view.guesses.slice(told[boardId]).map((g) => ({ guess: g.word, pattern: g.pattern }));
      told[boardId] = view.revision;
      for (const observation of fresh) {
        s.observe(boardId, [observation]);
        check(boardId);
      }
      if (view.status !== 'active') {
        s.forget(boardId);
        continue;
      }
      const t = performance.now();
      const decision = s.decide(boardId, view.attemptsRemaining);
      decideMs += performance.now() - t;
      decisions++;
      session.guess(boardId, decision.guess, view.revision);
      next.push(boardId);
    }
    active = next;
  }

  // The final feedback of each board was observed in the last pass above.
  const guessesPerBoard: number[] = [];
  const won: boolean[] = [];
  for (let id = 0; id < session.boardCount; id++) {
    const view = session.board(id);
    guessesPerBoard.push(view.revision);
    won.push(view.status === 'won');
  }
  const solved = won.filter(Boolean).length;
  return {
    strategy: options.strategy,
    boards: session.boardCount,
    solved,
    failed: session.boardCount - solved,
    guessesPerBoard,
    won,
    candidatesAfterTurn: after.map((a) => a.sum / a.count),
    decideMs,
    decisions,
    nodes: s.nodes,
    work: s.evaluator.work,
    anomalies: [...s.anomalies],
  };
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Statistics over the boards that were solved; failed boards are counted separately. */
export function summarize(result: PlayResult) {
  const wins = result.guessesPerBoard.filter((_, i) => result.won[i]);
  const sorted = [...wins].sort((a, b) => a - b);
  const histogram: number[] = [];
  for (const g of wins) histogram[g] = (histogram[g] ?? 0) + 1;
  return {
    meanGuesses: mean(wins),
    median: sorted.length ? sorted[(sorted.length - 1) >> 1]! : NaN,
    max: sorted.at(-1) ?? NaN,
    solvedPct: (100 * result.solved) / result.boards,
    histogram,
    msPerGuess: result.decideMs / result.decisions,
  };
}
