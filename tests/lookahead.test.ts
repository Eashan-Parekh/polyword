/**
 * The Phase 3.5 strategies: the exact endgame planner, the lookahead and
 * weighted strategies, and the 14 boards the original entropy strategy lost.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALL_CORRECT, scoreGuess } from '../src/shared/feedback.ts';
import type { StrategyName } from '../src/shared/jobs.ts';
import { Lexicon } from '../src/solver/lexicon.ts';
import { Planner } from '../src/solver/planner.ts';
import { RARE_ANSWER_WEIGHT, Solver } from '../src/solver/solver.ts';
import { Evaluator, isCandidate } from '../src/solver/strategies.ts';
import { dictionary } from './helpers.ts';

/** The answers the Phase 3 entropy strategy lost on the full 12,580-answer benchmark (scripts/solver-failures.ts). */
const ENTROPY_LOSSES = ['javas', 'kinks', 'zines', 'zills', 'zests', 'joked', 'sazes', 'sooks', 'kacks', 'vells', 'vaded', 'vills', 'sines', 'vanes'];
/** Of those, the ones the lookahead strategy still loses: all were below certainty with four attempts left. */
const LOOKAHEAD_LOSSES = ['zills', 'zests', 'joked', 'sazes', 'vills', 'sines'];

const lexicon = new Lexicon(dictionary.words);
const solverFor = (strategy: StrategyName) =>
  new Solver(lexicon, { strategy, neverAnswers: dictionary.neverAnswers, commonAnswers: dictionary.commonAnswers });

/** One game, scored by the game's own function; returns the guesses played. */
function playOne(solver: Solver, boardId: number, secret: string, attempts = 6): { won: boolean; guesses: string[] } {
  const guesses: string[] = [];
  for (let left = attempts; left > 0; left--) {
    const { guess } = solver.decide(boardId, left);
    guesses.push(guess);
    const pattern = scoreGuess(secret, guess);
    solver.observe(boardId, [{ guess, pattern }]);
    assert.ok(isCandidate(solver.node(boardId).candidates, lexicon.indexOf(secret)!), `${secret} eliminated`);
    if (pattern === ALL_CORRECT) return { won: true, guesses };
  }
  return { won: false, guesses };
}

test('the 14 entropy losses reproduce exactly, every time', () => {
  const solver = solverFor('entropy');
  ENTROPY_LOSSES.forEach((secret, i) => assert.equal(playOne(solver, i, secret).won, false, secret));
  // A second, independent solver makes the same moves.
  const again = solverFor('entropy');
  for (const [i, secret] of ENTROPY_LOSSES.entries()) {
    const a = playOne(solverFor('entropy'), 100 + i, secret).guesses;
    assert.deepEqual(playOne(again, 200 + i, secret).guesses, a);
  }
});

test('lookahead wins 8 of those 14 and loses only the 6 it could not save', { timeout: 120_000 }, () => {
  const solver = solverFor('lookahead');
  const lost = ENTROPY_LOSSES.filter((secret, i) => !playOne(solver, i, secret).won);
  assert.deepEqual(lost, LOOKAHEAD_LOSSES);
});

test('kinks: with four attempts left, lookahead plays a guess that guarantees the win', () => {
  // Entropy played "ginks" here (31 candidates, P(win) 0.968); "bings" wins every case.
  const solver = solverFor('lookahead');
  solver.observe(0, [
    { guess: 'tares', pattern: scoreGuess('kinks', 'tares') },
    { guess: 'lound', pattern: scoreGuess('kinks', 'lound') },
  ]);
  const decision = solver.decide(0, 4);
  assert.equal(decision.remaining, 31);
  assert.equal(decision.mode, 'lookahead');
  assert.equal(decision.winProbability, 1);
  assert.match(decision.reason, /ginks, would give 96\.8%/);
});

/** Exhaustive V(S, a) over a tiny word list, straight from the definition. */
function bruteForce(words: string[], candidates: string[], attempts: number): number {
  if (candidates.length === 0) return 0;
  if (attempts === 0) return 0;
  let best = 0;
  for (const g of words) {
    const groups = new Map<number, string[]>();
    for (const c of candidates) groups.set(scoreGuess(c, g), [...(groups.get(scoreGuess(c, g)) ?? []), c]);
    let p = 0;
    for (const [pattern, group] of groups) {
      p += (group.length / candidates.length) * (pattern === ALL_CORRECT ? 1 : bruteForce(words, group, attempts - 1));
    }
    best = Math.max(best, p);
  }
  return best;
}

test('the planner matches an exhaustive search on small word lists', () => {
  const words = ['bills', 'fills', 'gills', 'hills', 'kills', 'mills', 'pills', 'sills', 'tills', 'wills', 'begot', 'mufti', 'whomp', 'fight', 'kemps', 'thump'].sort();
  const small = new Lexicon(words);
  const ev = new Evaluator(small);
  // Search everything at every level, so the planner must be exact.
  const planner = new Planner(ev, new Float64Array(words.length).fill(1), { breadth: 100, innerBreadth: 100, budget: 1e12 });
  const ills = words.filter((w) => w.endsWith('ills'));
  const candidates = Uint16Array.from(ills.map((w) => small.indexOf(w)!)).sort();
  for (const attempts of [1, 2, 3, 4]) {
    const expected = bruteForce(words, ills, attempts);
    assert.ok(Math.abs(planner.positionValue(candidates, attempts) - expected) < 1e-9, `a=${attempts}: ${expected}`);
    const best = planner.best(candidates, attempts);
    assert.ok(Math.abs(best.p - expected) < 1e-9);
    assert.ok(Math.abs(planner.guessValue(best.guess, candidates, attempts) - expected) < 1e-9);
  }
});

test('the planner weighs candidates by the prior', () => {
  const words = ['aaaab', 'aaaac', 'zzzzz'];
  const small = new Lexicon(words);
  const weights = Float64Array.of(1, 0.25, 1);
  const planner = new Planner(new Evaluator(small), weights, { breadth: 10, innerBreadth: 10, budget: 1e9 });
  const candidates = Uint16Array.of(0, 1);
  assert.equal(planner.positionValue(candidates, 1), 1 / 1.25, 'one attempt: the heavier word wins 80% of the time');
  assert.equal(planner.positionValue(candidates, 2), 1);
});

test('weighted: the prior changes which fitting word is played, never which words fit', () => {
  const weighted = solverFor('weighted');
  const plain = solverFor('lookahead');
  const history = [{ guess: 'tares', pattern: scoreGuess('bound', 'tares') }];
  weighted.observe(0, history);
  plain.observe(0, history);
  assert.deepEqual(weighted.node(0).candidates, plain.node(0).candidates);
  // Last attempt: weighted plays a common word when one fits; uniform has no reason to.
  const fits = Array.from(weighted.node(0).candidates, (i) => lexicon.words[i]!);
  assert.ok(fits.some((w) => dictionary.commonAnswers.includes(w)) && fits.some((w) => !dictionary.commonAnswers.includes(w)));
  const last = weighted.decide(0, 1);
  assert.ok(dictionary.commonAnswers.includes(last.guess), last.guess);
  assert.ok(!dictionary.commonAnswers.includes(plain.decide(0, 1).guess), 'uniform takes the first fitting word');
  assert.equal(RARE_ANSWER_WEIGHT, 0.1);
  assert.throws(() => new Solver(lexicon, { strategy: 'weighted', neverAnswers: [] }), /common-answer list/);
});

test('decisions record what decided them: mode, groups, evaluations, timing, reuse', () => {
  const solver = solverFor('lookahead');
  const first = solver.decide(0, 6);
  assert.equal(first.mode, 'entropy');
  assert.equal(first.reused, false);
  assert.equal(first.evaluated, lexicon.size);
  assert.ok(first.groups > 100 && first.computeMs > 0);
  const again = solver.decide(1, 6);
  assert.deepEqual([again.guess, again.reused, again.evaluated], [first.guess, true, 0]);
  solver.observe(2, [{ guess: 'crane', pattern: ALL_CORRECT }]);
  assert.equal(solver.decide(2, 5).mode, 'only');
});
