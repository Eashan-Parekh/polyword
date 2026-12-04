/**
 * Strategies that aim to win within the attempts left, not only to gain
 * information:
 *
 * - `lookahead`: every possible answer equally likely. Information gain while
 *   attempts are plentiful; with four or three attempts left and a small
 *   candidate set, the guess with the highest searched probability of winning
 *   in time (see planner.ts); with two left, the exact optimum.
 * - `weighted`: the same, but answers on the public common-answer list are
 *   considered more likely than other allowed answers (a fixed prior; see
 *   docs/solver.md). No candidate is ever ruled out by the prior.
 */
import { BudgetExceeded, Planner } from './planner.ts';
import { Evaluator, isCandidate, type Choice, type Context, type Strategy, type WeightedSplit } from './strategies.ts';
import type { StrategyName } from '../shared/jobs.ts';

export interface LookaheadSettings {
  /** Largest candidate set searched, by attempts left. Beyond it, information gain decides. */
  limits: Readonly<Record<number, number>>;
  /** Non-candidate guesses tried at the decision itself. */
  breadth: number;
  /** Non-candidate guesses tried at positions inside the search. */
  innerBreadth: number;
  /** Pattern computations allowed for one decision (deterministic, unlike a clock). */
  budget: number;
}

export const DEFAULT_LOOKAHEAD: LookaheadSettings = { limits: { 3: 120, 4: 60 }, breadth: 60, innerBreadth: 15, budget: 150_000_000 };

export interface LookaheadContext extends Context {
  weights: Float64Array;
  planner: Planner;
  limits: Readonly<Record<number, number>>;
}

const pct = (p: number) => `${(100 * p).toFixed(p >= 0.9995 || p <= 0.0005 ? 0 : 1)}%`;
const count = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

const entropyOf = (s: WeightedSplit) => Math.max(0, Math.log2(s.total) - s.sumWLogW / s.total);
const expectedOf = (s: WeightedSplit) => (s.sumWN - s.solveWeight) / s.total;

/** The most informative guess under the weights: candidates first, so ties favour a fitting word. */
export function mostInformative(ev: Evaluator, candidates: Uint16Array, weights: Float64Array): { guess: number; split: WeightedSplit } {
  const n = candidates.length;
  let best = -1;
  let bestH = -Infinity;
  let bestSplit: WeightedSplit | null = null;
  const consider = (word: number) => {
    const split = ev.weightedSplit(word, candidates, weights);
    const h = entropyOf(split);
    if (h > bestH + 1e-12) {
      best = word;
      bestH = h;
      bestSplit = split;
    }
    return split;
  };
  for (const c of candidates) {
    if (consider(c).buckets === n) return { guess: best, split: bestSplit! };
  }
  for (let word = 0; word < ev.lexicon.size; word++) if (!isCandidate(candidates, word)) consider(word);
  return { guess: best, split: bestSplit! };
}

function describe(ev: Evaluator, guess: number, ctx: LookaheadContext): Pick<Choice, 'bits' | 'expectedRemaining' | 'groups'> {
  const split = ev.weightedSplit(guess, ctx.candidates, ctx.weights);
  return { bits: entropyOf(split), expectedRemaining: expectedOf(split), groups: split.buckets };
}

function heaviest(candidates: Uint16Array, weights: Float64Array): { word: number; share: number } {
  let word = candidates[0]!;
  let total = 0;
  for (const c of candidates) {
    total += weights[c]!;
    if (weights[c]! > weights[word]!) word = c;
  }
  return { word, share: weights[word]! / total };
}

function make(name: StrategyName, weighted: boolean): Strategy {
  const likely = weighted ? 'most likely ' : '';
  return {
    name,
    choose(ev, base) {
      const ctx = base as LookaheadContext;
      const { candidates, attemptsRemaining: a, weights, planner } = ctx;
      const n = candidates.length;
      const words = ev.lexicon.words;

      if (n === 1) {
        return { guess: candidates[0]!, reason: `Only ${words[candidates[0]!]} fits the feedback.`, bits: 0, expectedRemaining: 0, mode: 'only', groups: 1, winProbability: 1 };
      }
      if (n === 2 || a === 1) {
        const { word, share } = heaviest(candidates, weights);
        const reason =
          n === 2
            ? `Two words fit; playing the ${likely}one wins now or leaves the other.`
            : `Last attempt: playing the ${likely}fitting word (${pct(share)} to win).`;
        return { guess: word, reason, ...describe(ev, word, ctx), mode: n === 2 ? 'pair' : 'last', winProbability: n === 2 && a >= 2 ? 1 : share };
      }
      if (a === 2) {
        const found = planner.best(candidates, 2);
        return {
          guess: found.guess,
          reason: `Two attempts left: exact search of every guess; this one wins in time with probability ${pct(found.p)}.`,
          ...describe(ev, found.guess, ctx),
          mode: 'two_left',
          winProbability: found.p,
        };
      }

      const informative = mostInformative(ev, candidates, weights);
      const limit = ctx.limits[a];
      if (limit !== undefined && n <= limit) {
        try {
          const found = planner.best(candidates, a, [informative.guess]);
          const versus =
            found.guess === informative.guess
              ? 'It is also the most informative guess.'
              : `The most informative guess, ${words[informative.guess]}, would give ${pct(found.preferredP ?? 0)}.`;
          return {
            guess: found.guess,
            reason: `${a} attempts left: searched ${count(found.searched, 'guess')} ahead; this one wins in time with probability ${pct(found.p)}. ${versus}`,
            ...describe(ev, found.guess, ctx),
            mode: 'lookahead',
            winProbability: found.p,
          };
        } catch (error) {
          if (!(error instanceof BudgetExceeded)) throw error;
          // Too expensive to search: fall through to information gain, and say so.
          const choice = informationChoice(ctx, informative);
          return { ...choice, reason: `${choice.reason} (Lookahead skipped: over its work budget.)` };
        }
      }
      return informationChoice(ctx, informative);
    },
  };

  function informationChoice(ctx: LookaheadContext, informative: { guess: number; split: WeightedSplit }): Choice {
    const { split, guess } = informative;
    const bits = entropyOf(split);
    const fits = split.solveWeight > 0 ? '' : ' Not a possible answer itself.';
    return {
      guess,
      reason: `Most information${weighted ? ' (common answers weighted)' : ''}: ${bits.toFixed(2)} bits expected, splitting ${count(ctx.candidates.length, 'candidate')} into ${count(split.buckets, 'group')}.${fits}`,
      bits,
      expectedRemaining: expectedOf(split),
      mode: 'entropy',
      groups: split.buckets,
      winProbability: null,
    };
  }
}

export const lookahead = make('lookahead', false);
export const weighted = make('weighted', true);

export { Planner };
