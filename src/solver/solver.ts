/**
 * The solver: per-board candidate sets narrowed by public feedback, and a
 * strategy that picks the next guess.
 *
 * It knows only the public word list, which words the rules never use as
 * answers, and the guesses and feedback reported for each board. Boards whose
 * histories are identical share one immutable node (their candidates are
 * necessarily identical), so a session of thousands of boards costs about as
 * much as the decision tree it walks, not one candidate list per board.
 */
import { ALL_CORRECT, scoreGuess, type Pattern } from '../shared/feedback.ts';
import type { StrategyName } from '../shared/jobs.ts';
import { deriveKnowledge, describeKnowledge, satisfies, type Observation } from '../shared/knowledge.ts';
import { Lexicon } from './lexicon.ts';
import { Planner } from './planner.ts';
import { DEFAULT_LOOKAHEAD, type LookaheadSettings } from './lookahead.ts';
import { PLANNING_STRATEGIES, STRATEGY_IMPLEMENTATIONS } from './registry.ts';
import { Evaluator, hash32, type Choice, type DecisionMode, type Strategy } from './strategies.ts';

export type { Observation } from '../shared/knowledge.ts';

export interface SolverOptions {
  strategy: StrategyName;
  seed?: number;
  /** Words the rules never choose as answers. They stay valid guesses. */
  neverAnswers?: Iterable<string>;
  /** Re-check candidate sets of at most this size against `scoreGuess` (0 = never). */
  auditLimit?: number;
  /** The public list of common answers, for the `weighted` strategy's prior. */
  commonAnswers?: Iterable<string>;
  /** Overrides RARE_ANSWER_WEIGHT (experiments only). */
  rareWeight?: number;
  /** Search settings for the planning strategies (experiments; the defaults are documented). */
  lookahead?: Partial<LookaheadSettings>;
}

/**
 * Prior weight of an allowed answer that is not on the common list, relative
 * to 1 for a common one (`weighted` strategy only). A fixed constant: it does
 * not depend on the session or on how the server draws answers.
 */
export const RARE_ANSWER_WEIGHT = 0.1;

/**
 * A position in the game tree: everything known after a sequence of guesses.
 * Shared by every board with that exact history, and never changed except to
 * cache children and choices.
 */
export interface Node {
  readonly parent: Node | null;
  /** The guess and feedback that led here from the parent. */
  readonly observation: Observation | null;
  readonly depth: number;
  /** Sorted lexicon indices of the words that fit every observation. */
  readonly candidates: Uint16Array;
  /** Set when no ordinary answer fits and the candidates were widened to every word, or none fit at all. */
  readonly anomaly: string | null;
  children: Map<string, Node> | null;
  /** Cached choices by attempts left (capped; see `Solver.#slot`). */
  readonly choices: (Choice | undefined)[];
}

/** The observations that lead to a node, oldest first. */
export function historyOf(node: Node): Observation[] {
  const out: Observation[] = [];
  for (let n: Node | null = node; n?.observation; n = n.parent) out.push(n.observation);
  return out.reverse();
}

const keyOf = (node: Node) => historyOf(node).map((o) => `${o.guess}:${o.pattern}`).join('|');

export interface Decision {
  guess: string;
  reason: string;
  /** Candidates that fit all feedback so far. */
  remaining: number;
  /** Candidates removed by the feedback received since the last decision for this board. */
  eliminated: number;
  bits: number;
  expectedRemaining: number;
  /** A few of the remaining candidates, for inspection. */
  sample: string[];
  /** The rule that decided. */
  mode: DecisionMode;
  /** Feedback groups the guess splits the candidates into. */
  groups: number;
  /** Probability of winning within the attempts left, where the rule computed it. */
  winProbability: number | null;
  /** Guesses scored to reach this decision (0 if reused). */
  evaluated: number;
  /** Milliseconds spent deciding (measured, not used in the decision). */
  computeMs: number;
  /** The decision was computed earlier for another board with the same history and reused. */
  reused: boolean;
}

export class ImpossibleStateError extends Error {}

const SAMPLE_SIZE = 5;

export class Solver {
  readonly lexicon: Lexicon;
  readonly strategy: Strategy;
  readonly evaluator: Evaluator;
  readonly root: Node;
  readonly #seed: number;
  readonly #auditLimit: number;
  readonly #weights: Float64Array | null = null;
  readonly #planner: Planner | null = null;
  readonly #lookahead: LookaheadSettings | null = null;
  readonly #boards = new Map<number, { node: Node; reported: number }>();
  /** Diagnostics for anything unexpected, never sent anywhere by itself. */
  readonly anomalies: string[] = [];
  nodes = 1;

  constructor(lexicon: Lexicon, options: SolverOptions) {
    const strategy = STRATEGY_IMPLEMENTATIONS[options.strategy];
    if (!strategy) throw new Error(`Unknown strategy ${String(options.strategy)}`);
    this.lexicon = lexicon;
    this.strategy = strategy;
    this.evaluator = new Evaluator(lexicon);
    this.#seed = options.seed ?? 0;
    this.#auditLimit = options.auditLimit ?? 64;
    const never = new Set(options.neverAnswers ?? []);
    const initial: number[] = [];
    for (let i = 0; i < lexicon.size; i++) if (!never.has(lexicon.words[i]!)) initial.push(i);
    if (initial.length === 0) throw new Error('No word can be an answer');
    if (PLANNING_STRATEGIES.has(strategy.name)) {
      const weights = new Float64Array(lexicon.size).fill(1);
      if (strategy.name === 'weighted') {
        const common = new Set(options.commonAnswers ?? []);
        if (common.size === 0) throw new Error('The weighted strategy needs the common-answer list');
        for (let i = 0; i < lexicon.size; i++) if (!common.has(lexicon.words[i]!)) weights[i] = options.rareWeight ?? RARE_ANSWER_WEIGHT;
      }
      this.#weights = weights;
      const settings = { ...DEFAULT_LOOKAHEAD, ...options.lookahead };
      this.#lookahead = settings;
      this.#planner = new Planner(this.evaluator, weights, settings);
    }
    this.root = { parent: null, observation: null, depth: 0, candidates: Uint16Array.from(initial), anomaly: null, children: null, choices: [] };
  }

  /** Size of the shared decision tree: nodes, and bytes held in candidate arrays. */
  treeStats(): { nodes: number; candidateBytes: number } {
    let nodes = 0;
    let candidateBytes = 0;
    const stack: Node[] = [this.root];
    while (stack.length) {
      const node = stack.pop()!;
      nodes++;
      candidateBytes += node.candidates.byteLength;
      if (node.children) stack.push(...node.children.values());
    }
    return { nodes, candidateBytes };
  }

  /** Boards this solver is tracking. */
  get boardCount(): number {
    return this.#boards.size;
  }

  node(boardId: number): Node {
    return this.#state(boardId).node;
  }

  /** Applies feedback for a board, in the order the guesses were made. */
  observe(boardId: number, observations: readonly Observation[]): Node {
    const state = this.#state(boardId);
    for (const observation of observations) state.node = this.#child(state.node, observation);
    return state.node;
  }

  /** The board is finished or no longer ours. */
  forget(boardId: number): void {
    this.#boards.delete(boardId);
  }

  decide(boardId: number, attemptsRemaining: number): Decision {
    const state = this.#state(boardId);
    const { node } = state;
    const n = node.candidates.length;
    const eliminated = Math.max(0, state.reported - n);
    state.reported = n;
    const sample = Array.from(node.candidates.subarray(0, SAMPLE_SIZE), (i) => this.lexicon.words[i]!);
    const started = performance.now();
    if (n === 0) {
      // Nothing fits: the feedback contradicts itself or the word list. Keep
      // playing legal words so the board finishes, and say why.
      const problem = deriveKnowledge(historyOf(node)).contradictions[0] ?? 'no word in the dictionary fits';
      const guess = this.lexicon.words[0]!;
      return {
        guess,
        reason: `No candidate fits the feedback (${problem}); playing an arbitrary legal word.`.slice(0, 200),
        remaining: 0,
        eliminated,
        bits: 0,
        expectedRemaining: 0,
        sample,
        mode: 'none',
        groups: 0,
        winProbability: 0,
        evaluated: 0,
        computeMs: performance.now() - started,
        reused: false,
      };
    }
    const slot = this.#slot(attemptsRemaining);
    let choice = node.choices[slot];
    const reused = choice !== undefined;
    const scoredBefore = this.evaluator.scored;
    if (!choice) {
      const context = {
        candidates: node.candidates,
        attemptsRemaining,
        // Only the random strategy uses it; it depends on the position, not on board order.
        seed: this.strategy.name === 'random' ? hash32(`${keyOf(node)}#${slot}`, this.#seed) : 0,
        weights: this.#weights,
        planner: this.#planner,
        limits: this.#lookahead?.limits,
      };
      choice = this.strategy.choose(this.evaluator, context);
      node.choices[slot] = choice;
    }
    const reason = node.anomaly ? `${choice.reason} (${node.anomaly})`.slice(0, 200) : choice.reason;
    return {
      guess: this.lexicon.words[choice.guess]!,
      reason,
      remaining: n,
      eliminated,
      bits: choice.bits,
      expectedRemaining: choice.expectedRemaining,
      sample,
      mode: choice.mode ?? 'none',
      groups: choice.groups ?? 0,
      winProbability: choice.winProbability ?? null,
      evaluated: this.evaluator.scored - scoredBefore,
      computeMs: performance.now() - started,
      reused,
    };
  }

  /**
   * Choices depend on attempts left only through the endgame rules: up to 3
   * for the Phase 3 strategies, up to 5 for the planning ones (they search
   * with four left).
   */
  #slot(attemptsRemaining: number): number {
    return Math.min(attemptsRemaining, PLANNING_STRATEGIES.has(this.strategy.name) ? 5 : 3);
  }

  #state(boardId: number) {
    let state = this.#boards.get(boardId);
    if (!state) {
      state = { node: this.root, reported: this.root.candidates.length };
      this.#boards.set(boardId, state);
    }
    return state;
  }

  #child(parent: Node, observation: Observation): Node {
    const index = this.lexicon.indexOf(observation.guess);
    const edge = `${index ?? observation.guess}:${observation.pattern}`;
    const cached = parent.children?.get(edge);
    if (cached) return cached;

    const history = [...historyOf(parent), observation];
    let candidates = this.#filter(parent.candidates, observation, index);
    let anomaly = parent.anomaly;
    if (candidates.length === 0 && parent.anomaly === null) {
      // Should never happen with an honest game. Look beyond the ordinary
      // answers before concluding that nothing fits.
      const everyWord = Uint16Array.from(this.lexicon.words.keys());
      candidates = this.#refilter(everyWord, history);
      anomaly = candidates.length > 0 ? 'only words outside the normal answer list fit' : 'nothing fits';
      this.anomalies.push(`after ${history.map((h) => `${h.guess}=${h.pattern}`).join(',')}: ${anomaly}`);
    }
    if (candidates.length <= this.#auditLimit) this.#audit(candidates, history);
    const node: Node = { parent, observation, depth: parent.depth + 1, candidates, anomaly, children: null, choices: [] };
    (parent.children ??= new Map()).set(edge, node);
    this.nodes++;
    return node;
  }

  /** Keeps the candidates that would have produced exactly this feedback. */
  #filter(candidates: Uint16Array, { guess, pattern }: Observation, index: number | undefined): Uint16Array {
    const out = new Uint16Array(candidates.length);
    let n = 0;
    if (index !== undefined) {
      for (let k = 0; k < candidates.length; k++) {
        const c = candidates[k]!;
        if (this.lexicon.pattern(index, c) === pattern) out[n++] = c;
      }
    } else {
      // A guess outside the solver's list: score it with the game's own function.
      for (let k = 0; k < candidates.length; k++) {
        const c = candidates[k]!;
        if (scoreGuess(this.lexicon.words[c]!, guess) === pattern) out[n++] = c;
      }
    }
    return out.slice(0, n);
  }

  #refilter(pool: Uint16Array, history: readonly Observation[]): Uint16Array {
    let candidates = pool;
    for (const observation of history) candidates = this.#filter(candidates, observation, this.lexicon.indexOf(observation.guess));
    return candidates;
  }

  /**
   * Independent check of a candidate set: every word must reproduce every
   * pattern under the game's `scoreGuess`, and satisfy the derived letter
   * knowledge. Throws on any disagreement, since it would mean the solver could
   * have discarded the answer.
   */
  #audit(candidates: Uint16Array, history: readonly Observation[]): void {
    const knowledge = deriveKnowledge(history);
    for (const c of candidates) {
      const word = this.lexicon.words[c]!;
      for (const { guess, pattern } of history) {
        if (scoreGuess(word, guess) !== pattern) throw new ImpossibleStateError(`candidate ${word} does not reproduce ${guess}=${pattern}`);
      }
      if (!satisfies(word, knowledge)) throw new ImpossibleStateError(`candidate ${word} breaks the letter constraints`);
    }
  }
}

export function isSolved(pattern: Pattern): boolean {
  return pattern === ALL_CORRECT;
}

/** Human-readable summary of what a board's feedback has established. */
export function explain(node: Node): string {
  return describeKnowledge(deriveKnowledge(historyOf(node)));
}
