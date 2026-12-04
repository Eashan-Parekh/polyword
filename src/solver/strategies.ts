/**
 * Guess selection. Every strategy sees only the public word list and the set of
 * candidate answers that fit the feedback so far. See docs/solver.md for the
 * mathematics.
 */
import { ALL_CORRECT, PATTERN_COUNT } from '../shared/feedback.ts';
import type { StrategyName } from '../shared/jobs.ts';
import type { Lexicon } from './lexicon.ts';

export interface Choice {
  /** Index into the lexicon. */
  guess: number;
  reason: string;
  /** Expected information from this guess, in bits. */
  bits: number;
  /** Expected number of candidates left after it (0 if it is the answer). */
  expectedRemaining: number;
  /** Which rule decided; recorded so that explanations describe what actually happened. */
  mode?: DecisionMode;
  /** Feedback groups the chosen guess splits the candidates into. */
  groups?: number;
  /** Probability of winning within the attempts left, when the rule computed it exactly. */
  winProbability?: number | null;
}

export type { DecisionMode } from '../shared/events.ts';
import type { DecisionMode } from '../shared/events.ts';

export interface Context {
  /** Sorted lexicon indices. */
  candidates: Uint16Array;
  attemptsRemaining: number;
  /** Deterministic per position in the game, for the random strategy. */
  seed: number;
}

/** n * log2(n), for every possible bucket size. */
const NLOG2N = new Float64Array(0x10001);
for (let n = 2; n < NLOG2N.length; n++) NLOG2N[n] = n * Math.log2(n);

/** How one guess splits a candidate set. */
export interface Split {
  /** Non-empty feedback patterns. */
  buckets: number;
  /** Sum over buckets of size * log2(size). */
  sumNLogN: number;
  /** Sum over buckets of size squared. */
  sumSquares: number;
  /** The guess is itself a candidate (it can produce all green). */
  solves: boolean;
}

export interface WeightedSplit {
  buckets: number;
  total: number;
  sumWLogW: number;
  sumWN: number;
  best: number;
  solveWeight: number;
}

/** Scratch space for scoring guesses; one per solver, never shared between calls in flight. */
export class Evaluator {
  readonly lexicon: Lexicon;
  readonly #patterns = new Uint8Array(0x10000);
  readonly #counts = new Uint32Array(PATTERN_COUNT);
  readonly #touched = new Uint8Array(PATTERN_COUNT);
  /** Pattern computations done, for benchmarks. */
  work = 0;
  /** Guesses scored, for explanations ("evaluated N guesses"). */
  scored = 0;
  readonly #weightSum = new Float64Array(PATTERN_COUNT);
  readonly #weightMax = new Float64Array(PATTERN_COUNT);

  constructor(lexicon: Lexicon) {
    this.lexicon = lexicon;
  }

  /**
   * Splits `candidates` by the feedback `guess` would get, with each word
   * weighted by its prior probability (unnormalised). Fields mean the same as
   * `Split`, plus: total weight, sum of W_k log2 W_k, sum of W_k n_k, the sum
   * over groups of the heaviest word, and the guess's own weight if it fits.
   */
  weightedSplit(guess: number, candidates: Uint16Array, weights: Float64Array): WeightedSplit {
    const n = candidates.length;
    const patterns = this.#patterns;
    const counts = this.#counts;
    const touched = this.#touched;
    const sums = this.#weightSum;
    const maxes = this.#weightMax;
    this.lexicon.patternsInto(guess, candidates, n, patterns);
    this.work += n;
    this.scored++;
    let buckets = 0;
    let total = 0;
    for (let k = 0; k < n; k++) {
      const p = patterns[k]!;
      const w = weights[candidates[k]!]!;
      total += w;
      if (counts[p]++ === 0) {
        touched[buckets++] = p;
        sums[p] = w;
        maxes[p] = w;
      } else {
        sums[p]! += w;
        if (w > maxes[p]!) maxes[p] = w;
      }
    }
    const solveWeight = counts[ALL_CORRECT]! > 0 ? sums[ALL_CORRECT]! : 0;
    let sumWLogW = 0;
    let sumWN = 0;
    let best = 0;
    for (let b = 0; b < buckets; b++) {
      const p = touched[b]!;
      const w = sums[p]!;
      if (w > 0) sumWLogW += w * Math.log2(w);
      sumWN += w * counts[p]!;
      best += maxes[p]!;
      counts[p] = 0;
    }
    return { buckets, total, sumWLogW, sumWN, best, solveWeight };
  }

  /**
   * The candidates grouped by feedback, as new arrays (safe to keep while
   * other evaluations reuse this evaluator's scratch space). The all-green
   * group, if any, is reported separately.
   */
  partition(guess: number, candidates: Uint16Array): { groups: Uint16Array[]; solved: boolean } {
    const n = candidates.length;
    const patterns = this.#patterns;
    this.lexicon.patternsInto(guess, candidates, n, patterns);
    this.work += n;
    const counts = new Uint32Array(PATTERN_COUNT);
    for (let k = 0; k < n; k++) counts[patterns[k]!]!++;
    const starts = new Uint32Array(PATTERN_COUNT);
    let at = 0;
    for (let p = 0; p < PATTERN_COUNT; p++) {
      starts[p] = at;
      at += counts[p]!;
    }
    const sorted = new Uint16Array(n);
    const fill = starts.slice();
    for (let k = 0; k < n; k++) sorted[fill[patterns[k]!]!++] = candidates[k]!;
    const groups: Uint16Array[] = [];
    for (let p = 0; p < PATTERN_COUNT; p++) {
      if (counts[p] === 0 || p === ALL_CORRECT) continue;
      groups.push(sorted.subarray(starts[p]!, starts[p]! + counts[p]!));
    }
    return { groups, solved: counts[ALL_CORRECT]! > 0 };
  }

  split(guess: number, candidates: Uint16Array): Split {
    const n = candidates.length;
    const patterns = this.#patterns;
    const counts = this.#counts;
    const touched = this.#touched;
    this.lexicon.patternsInto(guess, candidates, n, patterns);
    this.work += n;
    this.scored++;
    let buckets = 0;
    for (let k = 0; k < n; k++) {
      const p = patterns[k]!;
      if (counts[p]++ === 0) touched[buckets++] = p;
    }
    const solves = counts[ALL_CORRECT]! > 0;
    let sumNLogN = 0;
    let sumSquares = 0;
    for (let b = 0; b < buckets; b++) {
      const p = touched[b]!;
      const c = counts[p]!;
      sumNLogN += NLOG2N[c]!;
      sumSquares += c * c;
      counts[p] = 0;
    }
    return { buckets, sumNLogN, sumSquares, solves };
  }
}

/** Shannon entropy of the feedback, in bits, with every candidate equally likely. */
export const entropyOf = (split: Split, n: number): number => Math.max(0, Math.log2(n) - split.sumNLogN / n);

/** Expected candidates left; a guess that is the answer leaves none. */
export const expectedRemainingOf = (split: Split, n: number): number => (split.sumSquares - (split.solves ? 1 : 0)) / n;

export function isCandidate(candidates: Uint16Array, word: number): boolean {
  // Candidate arrays are sorted ascending.
  let lo = 0;
  let hi = candidates.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = candidates[mid]!;
    if (v === word) return true;
    if (v < word) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

const fmt = (x: number, digits = 2) => x.toFixed(digits);
const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/**
 * Searches every word in the lexicon (or only the candidates) for the best
 * score. Candidates are tried first, so on equal scores a candidate wins, then
 * the lower index; `perfect` lets the search stop early when nothing can beat
 * a candidate that splits every remaining word apart.
 */
function search(
  ev: Evaluator,
  ctx: Context,
  score: (split: Split, n: number) => number,
  options: { candidatesOnly?: boolean } = {},
): { guess: number; split: Split } {
  const { candidates } = ctx;
  const n = candidates.length;
  let best = -1;
  let bestScore = -Infinity;
  let bestSplit: Split | null = null;
  const consider = (word: number) => {
    const split = ev.split(word, candidates);
    const s = score(split, n);
    if (s > bestScore) {
      best = word;
      bestScore = s;
      bestSplit = split;
    }
    return split;
  };
  for (let k = 0; k < n; k++) {
    const split = consider(candidates[k]!);
    // Every candidate in its own group, and this guess may win outright:
    // no guess scores higher under any of the objectives here.
    if (split.buckets === n) return { guess: best, split: bestSplit! };
  }
  if (!options.candidatesOnly) {
    for (let word = 0; word < ev.lexicon.size; word++) {
      if (!isCandidate(candidates, word)) consider(word);
    }
  }
  return { guess: best, split: bestSplit! };
}

/** Rules that are optimal whatever the strategy, under equally likely candidates. */
function endgame(ev: Evaluator, ctx: Context, name: string): Choice | null {
  const { candidates, attemptsRemaining } = ctx;
  const n = candidates.length;
  const words = ev.lexicon.words;
  if (n === 1) {
    return { guess: candidates[0]!, reason: `Only ${words[candidates[0]!]} fits the feedback.`, bits: 0, expectedRemaining: 0, mode: 'only', groups: 1, winProbability: 1 };
  }
  if (n === 2) {
    // A candidate wins now half the time and otherwise names the answer.
    const guess = candidates[0]!;
    return { guess, reason: `Two words fit; guessing one either wins or leaves the other.`, bits: 1, expectedRemaining: 0.5, mode: 'pair', groups: 2, winProbability: attemptsRemaining >= 2 ? 1 : 0.5 };
  }
  if (attemptsRemaining === 1) {
    const { guess, split } = search(ev, ctx, entropyOf, { candidatesOnly: true });
    return {
      guess,
      reason: `Last attempt: only a word that fits can win (1 in ${n.toLocaleString('en-US')}).`,
      bits: entropyOf(split, n),
      expectedRemaining: expectedRemainingOf(split, n),
      mode: 'last',
      groups: split.buckets,
      winProbability: 1 / n,
    };
  }
  if (attemptsRemaining === 2) {
    // P(win within two) = (number of feedback groups) / n: in each group the
    // last guess picks one of its words. Maximise that, then the strategy's
    // own score breaks ties.
    const secondary = name === 'expected_size' ? (s: Split, m: number) => -expectedRemainingOf(s, m) : entropyOf;
    const { guess, split } = search(ev, ctx, (s, m) => s.buckets * 1e6 + secondary(s, m));
    return {
      guess,
      reason: `Two attempts left: splits ${plural(n, 'candidate')} into ${plural(split.buckets, 'group')}, ${fmt((100 * split.buckets) / n, 1)}% to win in time.`,
      bits: entropyOf(split, n),
      expectedRemaining: expectedRemainingOf(split, n),
      mode: 'two_left',
      groups: split.buckets,
      winProbability: split.buckets / n,
    };
  }
  return null;
}

export interface Strategy {
  readonly name: StrategyName;
  choose(ev: Evaluator, ctx: Context): Choice;
}

const entropy: Strategy = {
  name: 'entropy',
  choose(ev, ctx) {
    const done = endgame(ev, ctx, this.name);
    if (done) return done;
    const n = ctx.candidates.length;
    const { guess, split } = search(ev, ctx, entropyOf);
    const bits = entropyOf(split, n);
    const fits = split.solves ? '' : ' Not a possible answer itself.';
    return {
      guess,
      reason: `Most information: ${fmt(bits)} bits expected, splitting ${plural(n, 'candidate')} into ${plural(split.buckets, 'group')}.${fits}`,
      bits,
      expectedRemaining: expectedRemainingOf(split, n),
      mode: 'entropy',
      groups: split.buckets,
      winProbability: null,
    };
  },
};

const expectedSize: Strategy = {
  name: 'expected_size',
  choose(ev, ctx) {
    const done = endgame(ev, ctx, this.name);
    if (done) return done;
    const n = ctx.candidates.length;
    const { guess, split } = search(ev, ctx, (s, m) => -expectedRemainingOf(s, m));
    const expected = expectedRemainingOf(split, n);
    const fits = split.solves ? '' : ' Not a possible answer itself.';
    return {
      guess,
      reason: `Fewest left on average: about ${fmt(expected)} of ${plural(n, 'candidate')} expected to remain.${fits}`,
      bits: entropyOf(split, n),
      expectedRemaining: expected,
      mode: 'expected_size',
      groups: split.buckets,
      winProbability: null,
    };
  },
};

/** Baseline: the fitting word whose letters are most common among the words that fit. */
const frequency: Strategy = {
  name: 'frequency',
  choose(ev, ctx) {
    const { candidates } = ctx;
    const n = candidates.length;
    const lex = ev.lexicon;
    const columns = [lex.c0, lex.c1, lex.c2, lex.c3, lex.c4];
    const anywhere = new Uint32Array(26);
    const at = new Uint32Array(5 * 26);
    for (let k = 0; k < n; k++) {
      const w = candidates[k]!;
      const mask = lex.mask[w]!;
      for (let l = 0; l < 26; l++) if (mask & (1 << l)) anywhere[l]!++;
      for (let p = 0; p < 5; p++) at[p * 26 + columns[p]![w]!]!++;
    }
    let best = candidates[0]!;
    let bestScore = -1;
    for (let k = 0; k < n; k++) {
      const w = candidates[k]!;
      const mask = lex.mask[w]!;
      let score = 0;
      for (let l = 0; l < 26; l++) if (mask & (1 << l)) score += anywhere[l]!;
      for (let p = 0; p < 5; p++) score += at[p * 26 + columns[p]![w]!]!;
      if (score > bestScore) {
        best = w;
        bestScore = score;
      }
    }
    const split = ev.split(best, candidates);
    return {
      guess: best,
      reason: `Letter frequency: the fitting word whose letters are most common among ${plural(n, 'candidate')}.`,
      bits: entropyOf(split, n),
      expectedRemaining: expectedRemainingOf(split, n),
      mode: 'frequency',
      groups: split.buckets,
      winProbability: null,
    };
  },
};

/** Baseline floor: any word that fits, chosen by a seeded generator. */
const random: Strategy = {
  name: 'random',
  choose(ev, ctx) {
    const { candidates } = ctx;
    const n = candidates.length;
    const guess = candidates[mulberry32(ctx.seed) % n]!;
    const split = ev.split(guess, candidates);
    return {
      guess,
      reason: `Random: one of ${plural(n, 'word')} that fit, picked by a seeded generator.`,
      bits: entropyOf(split, n),
      expectedRemaining: expectedRemainingOf(split, n),
      mode: 'random',
      groups: split.buckets,
      winProbability: null,
    };
  },
};

/** The Phase 3 strategies; registry.ts adds the lookahead ones. */
export const BASE_STRATEGIES = {
  entropy,
  expected_size: expectedSize,
  frequency,
  random,
} satisfies Record<string, Strategy>;

/** FNV-1a, 32 bits. */
export function hash32(text: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** One output of the mulberry32 generator for this state. */
function mulberry32(state: number): number {
  let t = (state + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}
