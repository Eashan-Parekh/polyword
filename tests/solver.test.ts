/**
 * The solver in isolation: scoring, candidate elimination, knowledge,
 * strategies, endgame rules and determinism. The game's own `scoreGuess` is the
 * reference throughout.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALL_CORRECT, scoreGuess } from '../src/shared/feedback.ts';
import { STRATEGIES, type StrategyName } from '../src/shared/jobs.ts';
import { deriveKnowledge, describeKnowledge, satisfies, type Observation } from '../src/shared/knowledge.ts';
import { Lexicon } from '../src/solver/lexicon.ts';
import { Solver, historyOf } from '../src/solver/solver.ts';
import { STRATEGY_IMPLEMENTATIONS } from '../src/solver/registry.ts';
import { Evaluator, entropyOf, expectedRemainingOf, isCandidate } from '../src/solver/strategies.ts';
import { play, seededRandom, seededSession, summarize } from '../scripts/solver-harness.ts';
import { dictionary } from './helpers.ts';

const lexicon = new Lexicon(dictionary.words);
const eligible = dictionary.words.filter((w) => !dictionary.neverAnswers.includes(w));
const P = (marks: string) => [...marks].reduce((sum, m, i) => sum + 'BYG'.indexOf(m) * 3 ** i, 0);
const solver = (strategy: StrategyName = 'entropy', words = lexicon, seed = 0) =>
  new Solver(words, { strategy, seed, neverAnswers: dictionary.neverAnswers, commonAnswers: dictionary.commonAnswers, auditLimit: 100_000 });
/** Every eligible word that would have produced the whole history, by the game's own scoring. */
const bruteForce = (history: readonly Observation[], pool: readonly string[] = eligible) =>
  pool.filter((word) => history.every(({ guess, pattern }) => scoreGuess(word, guess) === pattern));
const words = (s: Solver, boardId: number) => Array.from(s.node(boardId).candidates, (i) => s.lexicon.words[i]!);

test('the fast scorer agrees with the game on repeated-letter cases', () => {
  const cases: [string, string, string][] = [
    ['abbey', 'babes', 'YYGGB'],
    ['geese', 'eerie', 'YGBBG'],
    ['creep', 'eerie', 'YYYBB'],
    ['abide', 'speed', 'BBYBY'],
    ['hello', 'llama', 'YYBBB'],
    ['eerie', 'geese', 'BGYBG'],
    ['mamma', 'amass', 'YYYBB'],
    ['sassy', 'sissy', 'GBGGG'],
    ['crane', 'crane', 'GGGGG'],
  ];
  for (const [secret, guess, marks] of cases) {
    assert.equal(scoreGuess(secret, guess), P(marks), `game: ${guess} vs ${secret}`);
    const g = lexicon.indexOf(guess)!;
    const s = lexicon.indexOf(secret)!;
    assert.equal(lexicon.pattern(g, s), P(marks), `general: ${guess} vs ${secret}`);
    const out = new Uint8Array(1);
    lexicon.patternsInto(g, Uint16Array.of(s), 1, out);
    assert.equal(out[0], P(marks), `fast: ${guess} vs ${secret}`);
  }
});

test('the fast scorer agrees with scoreGuess on every repeated-letter guess against a sample of answers', () => {
  // `npm run solver:verify` checks all 160 million pairs; this is a quick slice.
  const random = seededRandom(7);
  const secrets = Uint16Array.from({ length: 1500 }, () => random(lexicon.size));
  const out = new Uint8Array(secrets.length);
  let checked = 0;
  for (let g = 0; g < lexicon.size; g++) {
    if (lexicon.distinct[g] && random(8) !== 0) continue; // all repeated-letter guesses, 1 in 8 others
    lexicon.patternsInto(g, secrets, secrets.length, out);
    for (let k = 0; k < secrets.length; k++) {
      const expected = scoreGuess(lexicon.words[secrets[k]!]!, lexicon.words[g]!);
      if (out[k] !== expected) assert.fail(`${lexicon.words[g]} vs ${lexicon.words[secrets[k]!]}: ${out[k]} != ${expected}`);
      checked++;
    }
  }
  assert.ok(checked > 5_000_000);
});

test('candidate elimination matches a brute-force filter by the game, and never drops the answer', () => {
  const random = seededRandom(11);
  const s = solver();
  for (let board = 0; board < 300; board++) {
    const secret = eligible[random(eligible.length)]!;
    const history: Observation[] = [];
    for (let turn = 0; turn < 4; turn++) {
      // Arbitrary guesses (not the solver's), weighted towards repeated letters.
      const guess = dictionary.words[random(dictionary.words.length)]!;
      const observation = { guess, pattern: scoreGuess(secret, guess) };
      history.push(observation);
      s.observe(board, [observation]);
      assert.deepEqual(words(s, board), bruteForce(history), `board ${board} after ${JSON.stringify(history)}`);
      assert.ok(words(s, board).includes(secret));
    }
  }
});

test('letter knowledge is exactly equivalent to consistency with the feedback', () => {
  const random = seededRandom(5);
  for (let trial = 0; trial < 400; trial++) {
    const secret = eligible[random(eligible.length)]!;
    const history = Array.from({ length: 1 + random(3) }, () => {
      const guess = dictionary.words[random(dictionary.words.length)]!;
      return { guess, pattern: scoreGuess(secret, guess) };
    });
    const knowledge = deriveKnowledge(history);
    assert.deepEqual(knowledge.contradictions, []);
    const fits = new Set(bruteForce(history, dictionary.words));
    for (let k = 0; k < 300; k++) {
      const word = dictionary.words[random(dictionary.words.length)]!;
      assert.equal(satisfies(word, knowledge), fits.has(word), `${word} after ${JSON.stringify(history)}`);
    }
    for (const word of fits) assert.ok(satisfies(word, knowledge));
  }
});

test('knowledge tracks fixed letters, misplaced letters, absent letters and letter counts', () => {
  // Answer "creep", guess "eerie": E yellow, E yellow, R yellow, I gray, E gray.
  const k = deriveKnowledge([{ guess: 'eerie', pattern: scoreGuess('creep', 'eerie') }]);
  assert.equal(scoreGuess('creep', 'eerie'), P('YYYBB'));
  assert.deepEqual(k.fixed, [null, null, null, null, null]);
  assert.deepEqual([k.min.get('e'), k.max.get('e')], [2, 2], 'two yellows and a gray: exactly two Es');
  assert.deepEqual([k.min.get('r'), k.max.get('r')], [1, undefined]);
  assert.equal(k.max.get('i'), 0);
  assert.ok([0, 1, 4].every((i) => k.excluded[i]!.has('e')) && k.excluded[2]!.has('r'));
  assert.equal(describeKnowledge(k), 'known _____; has ER; not I');
  assert.ok(satisfies('creep', k));
  assert.ok(!satisfies('crepe', k), 'E at position 5 was ruled out');
  // Answer "geese", guess "eerie": E yellow, E green, R and I gray, E green.
  const g = deriveKnowledge([{ guess: 'eerie', pattern: scoreGuess('geese', 'eerie') }]);
  assert.equal(scoreGuess('geese', 'eerie'), P('YGBBG'));
  assert.deepEqual(g.fixed, [null, 'e', null, null, 'e']);
  assert.deepEqual([g.min.get('e'), g.max.get('e')], [3, undefined], 'no gray E, so no upper bound');
});

test('impossible feedback is detected and reported, never answered with an invented word', () => {
  const s = solver();
  // A yellow S after a gray S in the same guess cannot come from the game.
  s.observe(0, [{ guess: 'sassy', pattern: P('BBYBB') }]);
  const decision = s.decide(0, 5);
  assert.equal(decision.remaining, 0);
  assert.match(decision.reason, /No candidate fits/);
  assert.ok(dictionary.words.includes(decision.guess), 'still a legal guess');
  assert.ok(deriveKnowledge(historyOf(s.node(0))).contradictions.length > 0);

  // Two consistent-looking rows that no word satisfies together.
  s.observe(1, [
    { guess: 'crane', pattern: P('BGGGG') }, // says the answer is not crane
    { guess: 'crane', pattern: ALL_CORRECT },
  ]);
  assert.equal(s.decide(1, 4).remaining, 0);
  assert.ok(s.anomalies.length >= 1);
});

test('all green leaves exactly the guessed word', () => {
  const s = solver();
  const node = s.observe(0, [{ guess: 'crane', pattern: ALL_CORRECT }]);
  assert.deepEqual(words(s, 0), ['crane']);
  assert.equal(node.depth, 1);
  assert.equal(s.decide(0, 5).guess, 'crane');
});

test('boards with the same history share one node; different boards stay independent', () => {
  const s = solver();
  s.observe(0, [{ guess: 'crane', pattern: P('BBBBB') }]);
  s.observe(1, [{ guess: 'crane', pattern: P('BBBBB') }]);
  s.observe(2, [{ guess: 'crane', pattern: P('GBBBB') }]);
  assert.equal(s.node(0), s.node(1));
  assert.notEqual(s.node(0), s.node(2));
  assert.ok(words(s, 2).every((w) => w[0] === 'c'));
  assert.ok(words(s, 0).every((w) => !/[crane]/.test(w)));
  s.observe(1, [{ guess: 'hoist', pattern: P('GBBBB') }]);
  assert.notEqual(s.node(0), s.node(1), 'board 0 did not move');
  assert.equal(s.node(0).depth, 1);
});

test('entropy and expected remaining follow their definitions', () => {
  const small = new Lexicon(['abcde', 'abcdf', 'abcdg', 'abxyz', 'qrstu']);
  const ev = new Evaluator(small);
  const candidates = Uint16Array.of(0, 1, 2, 3);
  // "qrstu" shares no letters: one group of 4.
  let split = ev.split(4, candidates);
  assert.deepEqual([split.buckets, entropyOf(split, 4), expectedRemainingOf(split, 4)], [1, 0, 4]);
  // "abcde" against the four: GGGGG (itself), GGGGB, GGGGB, GGBBB -> groups of 1, 2, 1.
  split = ev.split(0, candidates);
  assert.equal(split.buckets, 3);
  assert.equal(split.solves, true);
  assert.ok(Math.abs(entropyOf(split, 4) - 1.5) < 1e-12, 'H = -(1/4 log 1/4 + 1/2 log 1/2 + 1/4 log 1/4) = 1.5 bits');
  assert.equal(expectedRemainingOf(split, 4), (1 + 4 + 1 - 1) / 4, 'sum of squares / n, the winning group leaves 0');
});

test('entropy prefers a word outside the candidates when it separates them better', () => {
  const s = solver();
  // After "hills" shows _ILLS, a dozen words fit and no candidate can tell them apart well.
  const history = [{ guess: 'hills', pattern: P('BGGGG') }];
  s.observe(0, history);
  const fits = words(s, 0);
  assert.ok(fits.length >= 8, fits.join(' '));
  const decision = s.decide(0, 5);
  assert.ok(!fits.includes(decision.guess), `expected an outside word, got ${decision.guess}`);
  const ev = new Evaluator(lexicon);
  const candidates = s.node(0).candidates;
  const bestCandidateBits = Math.max(...Array.from(candidates, (c) => entropyOf(ev.split(c, candidates), candidates.length)));
  assert.ok(decision.bits > bestCandidateBits, `${decision.bits} vs ${bestCandidateBits}`);
  assert.match(decision.reason, /Not a possible answer itself/);
});

test('endgame: one candidate is played, two candidates play one of them, the last attempt plays a candidate', () => {
  const s = solver();
  s.observe(0, [{ guess: 'hills', pattern: P('BGGGG') }]);
  const fits = words(s, 0);
  assert.ok(fits.includes(s.decide(0, 1).guess), 'last attempt');
  s.observe(1, [{ guess: 'crane', pattern: scoreGuess('crank', 'crane') }]);
  const two = words(s, 1);
  if (two.length === 2) assert.ok(two.includes(s.decide(1, 4).guess));
  s.observe(2, [{ guess: 'crane', pattern: ALL_CORRECT }]);
  assert.equal(s.decide(2, 3).guess, 'crane');
});

test('endgame with two attempts left maximises the chance of winning in time', () => {
  for (const strategy of ['entropy', 'expected_size'] as const) {
    const s = solver(strategy);
    s.observe(0, [{ guess: 'hills', pattern: P('BGGGG') }]);
    const { candidates } = s.node(0);
    const n = candidates.length;
    const decision = s.decide(0, 2);
    const ev = new Evaluator(lexicon);
    const groups = ev.split(lexicon.indexOf(decision.guess)!, candidates).buckets;
    let best = 0;
    for (let w = 0; w < lexicon.size; w++) best = Math.max(best, ev.split(w, candidates).buckets);
    assert.equal(groups, best, `${strategy}: P(win) ${groups}/${n} should be the best possible ${best}/${n}`);
  }
});

test('the frequency baseline plays the fitting word with the most common letters', () => {
  const small = new Lexicon(['aaaaa', 'abcde', 'abxyz', 'qrstu', 'abcdz']);
  const ev = new Evaluator(small);
  const choice = STRATEGY_IMPLEMENTATIONS.frequency.choose(ev, { candidates: Uint16Array.of(1, 2, 4), attemptsRemaining: 6, seed: 0 });
  // Letters among abcde, abxyz, abcdz: a,b in 3; c,d,z in 2; e,x,y in 1. abcdz scores highest.
  assert.equal(small.words[choice.guess], 'abcdz');
});

test('every strategy plays only legal words, and the baselines only fitting ones', () => {
  for (const strategy of Object.keys(STRATEGIES) as StrategyName[]) {
    const s = solver(strategy);
    s.observe(0, [{ guess: 'crane', pattern: scoreGuess('stout', 'crane') }]);
    const decision = s.decide(0, 5);
    assert.ok(dictionary.words.includes(decision.guess), strategy);
    if (strategy === 'frequency' || strategy === 'random') assert.ok(isCandidate(s.node(0).candidates, lexicon.indexOf(decision.guess)!));
    assert.ok(decision.reason.length > 0 && decision.reason.length <= 200);
    assert.ok(Number.isFinite(decision.bits) && decision.bits >= 0);
  }
});

test('decisions are deterministic: same seed, same game; the random strategy depends on its seed', () => {
  const game = (strategy: StrategyName, seed: number, order: number[]) => {
    const { session } = seededSession(dictionary, 40, 3);
    const s = new Solver(lexicon, { strategy, seed, neverAnswers: dictionary.neverAnswers, commonAnswers: dictionary.commonAnswers });
    const told = new Array(40).fill(0);
    const moves = new Map<number, string[]>();
    for (let round = 0; round < 6; round++) {
      for (const id of order) {
        const view = session.board(id);
        s.observe(id, view.guesses.slice(told[id]).map((g) => ({ guess: g.word, pattern: g.pattern })));
        told[id] = view.revision;
        if (view.status !== 'active') continue;
        const { guess } = s.decide(id, view.attemptsRemaining);
        session.guess(id, guess);
        moves.set(id, [...(moves.get(id) ?? []), guess]);
      }
    }
    return [...moves].sort((a, b) => a[0] - b[0]);
  };
  const forward = Array.from({ length: 40 }, (_, i) => i);
  const backward = [...forward].reverse();
  assert.deepEqual(game('entropy', 0, forward), game('entropy', 0, backward), 'independent of board order');
  assert.deepEqual(game('random', 9, forward), game('random', 9, backward), 'random, fixed seed');
  assert.notDeepEqual(game('random', 9, forward), game('random', 10, forward), 'random, another seed');
});

test('a full game: every strategy solves real boards within the attempt limit without ever discarding an answer', () => {
  for (const strategy of Object.keys(STRATEGIES) as StrategyName[]) {
    const { session, secrets } = seededSession(dictionary, 200, 21);
    const result = play(session, dictionary, { strategy, secrets });
    const stats = summarize(result);
    assert.equal(result.solved + result.failed, 200);
    assert.ok(result.guessesPerBoard.every((g) => g >= 1 && g <= 6));
    assert.deepEqual(result.anomalies, []);
    const floor = strategy === 'random' ? 70 : strategy === 'frequency' ? 85 : 99;
    assert.ok(stats.solvedPct >= floor, `${strategy} solved ${stats.solvedPct}%`);
  }
});

test('six-guess failure: out of attempts, the board is lost and the solver stops', () => {
  const { session, secrets } = seededSession(dictionary, 50, 8, 2);
  const result = play(session, dictionary, { strategy: 'entropy', secrets });
  assert.ok(result.failed > 0, 'two attempts are not enough for most boards');
  for (let id = 0; id < 50; id++) {
    const view = session.board(id);
    assert.ok(view.revision <= 2);
    if (view.status === 'lost') assert.equal(view.revision, 2);
    assert.notEqual(view.status, 'active');
  }
});
