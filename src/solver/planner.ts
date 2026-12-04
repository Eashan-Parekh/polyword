/**
 * Exact endgame search: the probability of winning within a given number of
 * guesses, and the guess that achieves it.
 *
 * With candidate set S, prior weights w (all 1 for "equally likely"), W(S) the
 * total weight, and S_k(g) the candidates that give feedback k to guess g:
 *
 *   V(S, 1) = max_{x in S} w(x) / W(S)                  only a fitting word can win
 *   V(S, a) = max_g  sum_k  W(S_k(g)) / W(S) * V'(S_k(g), a - 1)
 *
 * where V' is 1 for the all-green group (already won) and V otherwise. V(S, a)
 * is the best achievable chance of solving within a guesses; it is exact when
 * every guess is searched.
 *
 * Searching every guess at every level is exponential, so:
 * - a = 2 is always searched over the whole word list (cost 12,653 * |S|):
 *   V(S, 2) = (sum over groups of the heaviest word) / W(S).
 * - a >= 3 searches the candidates plus the `breadth` words with the most
 *   information. This is an approximation of the true optimum, stated as such
 *   in explanations and docs.
 * - Results are memoised per (set, a); a branch stops as soon as it cannot
 *   beat the best guess found so far, or reaches certainty.
 * - A work budget (pattern computations) bounds each decision; if it runs out
 *   the caller falls back to its ordinary rule. It is a count, not a clock, so
 *   results are deterministic.
 */
import type { Lexicon } from './lexicon.ts';
import { isCandidate, type Evaluator } from './strategies.ts';

export class BudgetExceeded extends Error {}

const CERTAIN = 1 - 1e-12;

export interface PlannerOptions {
  /** Non-candidate guesses searched at the top level with three or more attempts left. */
  breadth: number;
  /** The same, for positions inside the search. */
  innerBreadth: number;
  /** Pattern computations allowed per decision. */
  budget: number;
  /** Largest candidate set worth memoising. */
  memoLimit?: number;
}

export class Planner {
  readonly #ev: Evaluator;
  readonly #lexicon: Lexicon;
  readonly #weights: Float64Array;
  readonly #options: Required<PlannerOptions>;
  readonly #memo = new Map<string, number>();
  #limit = Infinity;

  constructor(ev: Evaluator, weights: Float64Array, options: PlannerOptions) {
    this.#ev = ev;
    this.#lexicon = ev.lexicon;
    this.#weights = weights;
    this.#options = { memoLimit: 96, ...options };
  }

  /** Best guess and its exact (a = 2) or searched (a >= 3) win probability; throws BudgetExceeded. */
  best(
    candidates: Uint16Array,
    attempts: number,
    preferred: readonly number[] = [],
  ): { guess: number; p: number; searched: number; preferredP: number | null } {
    this.#limit = this.#ev.work + this.#options.budget;
    if (this.#memo.size > 500_000) this.#memo.clear();
    const pool = attempts <= 2 ? [...preferred, ...this.#everyWord(candidates)] : this.#pool(candidates, preferred, this.#options.breadth);
    let best = -1;
    let bestP = -1;
    let preferredP: number | null = null;
    let searched = 0;
    for (const g of pool) {
      // Exact value for the preferred guess, so that it can be reported; bounded for the rest.
      const p = this.#valueOf(g, candidates, attempts, searched === 0 && preferred.length ? -1 : bestP);
      if (searched === 0 && preferred.length) preferredP = p;
      searched++;
      if (p > bestP + 1e-12) {
        best = g;
        bestP = p;
        if (bestP >= CERTAIN) break;
      }
    }
    return { guess: best, p: clamp(bestP), searched, preferredP: preferredP === null ? null : clamp(preferredP) };
  }

  /** Win probability of guessing `guess` now, for analysis. Throws BudgetExceeded. */
  guessValue(guess: number, candidates: Uint16Array, attempts: number): number {
    this.#limit = this.#ev.work + this.#options.budget;
    if (candidates.length === 1) return candidates[0] === guess ? 1 : attempts >= 2 ? 1 : 0;
    if (attempts === 1) return isCandidate(candidates, guess) ? this.#weights[guess]! / sum(candidates, this.#weights) : 0;
    return this.#valueOf(guess, candidates, attempts, -1);
  }

  /** Optimal (searched) win probability of a position, for analysis. Throws BudgetExceeded. */
  positionValue(candidates: Uint16Array, attempts: number): number {
    this.#limit = this.#ev.work + this.#options.budget;
    return this.value(candidates, attempts);
  }

  /** V(S, a). */
  value(candidates: Uint16Array, attempts: number): number {
    const n = candidates.length;
    if (n === 0 || attempts <= 0) return 0;
    if (n === 1) return 1;
    const w = this.#weights;
    if (attempts === 1) {
      let total = 0;
      let max = 0;
      for (const c of candidates) {
        total += w[c]!;
        if (w[c]! > max) max = w[c]!;
      }
      return max / total;
    }
    if (n === 2) return 1;
    const key = n <= this.#options.memoLimit ? `${attempts}|${candidates.join(',')}` : null;
    if (key !== null) {
      const known = this.#memo.get(key);
      if (known !== undefined) return known;
    }
    let bestP = 0;
    const pool = attempts === 2 ? this.#everyWord(candidates) : this.#pool(candidates, [], this.#options.innerBreadth);
    for (const g of pool) {
      const p = this.#valueOf(g, candidates, attempts, bestP);
      if (p > bestP) {
        bestP = p;
        if (bestP >= CERTAIN) break;
      }
    }
    if (key !== null) this.#memo.set(key, bestP);
    return bestP;
  }

  /** Value of guessing g now; returns early (with a lower value) once it cannot beat `floor`. */
  #valueOf(g: number, candidates: Uint16Array, attempts: number, floor: number): number {
    if (this.#ev.work > this.#limit) throw new BudgetExceeded();
    const w = this.#weights;
    if (attempts === 2) {
      const split = this.#ev.weightedSplit(g, candidates, w);
      return split.best / split.total;
    }
    const { groups, solved } = this.#ev.partition(g, candidates);
    let total = 0;
    for (const c of candidates) total += w[c]!;
    // Heaviest groups first, so the bound tightens quickly.
    const weighted = groups.map((group) => {
      let sum = 0;
      for (const c of group) sum += w[c]!;
      return { group, sum };
    });
    weighted.sort((x, y) => y.sum - x.sum);
    let acc = solved ? w[g]! / total : 0;
    let rest = 1 - acc;
    for (const { group, sum } of weighted) {
      const share = sum / total;
      rest -= share;
      acc += share * this.value(group, attempts - 1);
      if (acc + rest <= floor) return acc + rest; // cannot win against the best so far
    }
    return acc;
  }

  #everyWord(candidates: Uint16Array): number[] {
    // Candidates first: on equal value a fitting word may win at once.
    const pool = Array.from(candidates);
    for (let word = 0; word < this.#lexicon.size; word++) if (!isCandidate(candidates, word)) pool.push(word);
    return pool;
  }

  /** Candidates, then the most informative other words (by weighted entropy). */
  #pool(candidates: Uint16Array, preferred: readonly number[], breadth: number): number[] {
    const w = this.#weights;
    const scored: { word: number; h: number }[] = [];
    for (let word = 0; breadth > 0 && word < this.#lexicon.size; word++) {
      if (isCandidate(candidates, word)) continue;
      const s = this.#ev.weightedSplit(word, candidates, w);
      scored.push({ word, h: Math.log2(s.total) - s.sumWLogW / s.total });
    }
    scored.sort((x, y) => y.h - x.h || x.word - y.word);
    const pool = [...preferred];
    const seen = new Set(pool);
    const add = (word: number) => {
      if (!seen.has(word)) {
        seen.add(word);
        pool.push(word);
      }
    };
    for (const c of candidates) add(c);
    for (const { word } of scored.slice(0, breadth)) add(word);
    return pool;
  }
}

function sum(candidates: Uint16Array, weights: Float64Array): number {
  let total = 0;
  for (const c of candidates) total += weights[c]!;
  return total;
}

/** Rounding can leave a certain win at 0.9999999999999998. */
const clamp = (p: number) => (p >= CERTAIN ? 1 : Math.max(0, p));
