/**
 * Investigates every board a strategy loses on the full answer set (all 12,580
 * possible answers, six attempts). For each loss it replays the game
 * deterministically and records, before every guess: attempts left, candidates
 * left, the guess, its feedback, and, with four attempts or fewer left, the
 * searched probability of winning in time from that position versus the
 * probability the chosen guess actually gave. That separates bad elimination
 * (never seen: the harness checks the answer is never discarded), poor guess
 * selection, and positions that no guess could save.
 *
 *   node scripts/solver-failures.ts [strategy] [--json file]
 */
import { writeFileSync } from 'node:fs';
import { loadDictionary } from '../src/engine/loadDictionary.ts';
import { decodePattern } from '../src/shared/feedback.ts';
import type { StrategyName } from '../src/shared/jobs.ts';
import { Lexicon } from '../src/solver/lexicon.ts';
import { BudgetExceeded, Planner } from '../src/solver/planner.ts';
import { Solver } from '../src/solver/solver.ts';
import { Evaluator } from '../src/solver/strategies.ts';
import { play, seededSession } from './solver-harness.ts';

const strategy = (process.argv[2] ?? 'entropy') as StrategyName;
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
const dictionary = loadDictionary();
const boards = dictionary.answerCapacity;
const { session, secrets } = seededSession(dictionary, boards, 20_261_203);
play(session, dictionary, { strategy, secrets });

const lexicon = new Lexicon(dictionary.words);
const replay = new Solver(lexicon, { strategy, neverAnswers: dictionary.neverAnswers, commonAnswers: dictionary.commonAnswers });
const evaluator = new Evaluator(lexicon);
const uniform = new Float64Array(lexicon.size).fill(1);
const planner = new Planner(evaluator, uniform, { breadth: 300, innerBreadth: 300, budget: 3_000_000_000 });
const marks = (p: number) => decodePattern(p).map((r) => (r === 'correct' ? 'G' : r === 'present' ? 'Y' : '.')).join('');
const fmt = (p: number | null) => (p === null ? '  -  ' : p.toFixed(3));

const failures = [];
for (let id = 0; id < boards; id++) {
  const view = session.board(id);
  if (view.status !== 'lost') continue;
  const steps = [];
  for (let i = 0; i < view.guesses.length; i++) {
    const { word, pattern } = view.guesses[i]!;
    const node = replay.node(id);
    const attempts = view.guesses.length - i;
    let best: number | null = null;
    let chosen: number | null = null;
    let bestGuess: string | null = null;
    if (attempts <= 4 && node.candidates.length > 1) {
      try {
        const found = planner.best(node.candidates, attempts);
        best = found.p;
        bestGuess = lexicon.words[found.guess]!;
        chosen = planner.guessValue(lexicon.indexOf(word)!, node.candidates, attempts);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
      }
    }
    steps.push({
      attemptsLeft: attempts,
      candidates: node.candidates.length,
      sample: Array.from(node.candidates.subarray(0, 12), (c) => lexicon.words[c]),
      guess: word,
      feedback: marks(pattern),
      winChanceOfGuess: chosen,
      bestWinChance: best,
      bestGuess,
    });
    replay.observe(id, [{ guess: word, pattern }]);
  }
  failures.push({ boardId: id, answer: secrets[id], steps });
}

console.log(`${strategy}: ${failures.length} of ${boards} boards lost.\n`);
for (const f of failures) {
  console.log(`Board ${f.boardId + 1}: answer ${f.answer}`);
  for (const s of f.steps) {
    console.log(
      `  ${s.attemptsLeft} left, ${String(s.candidates).padStart(5)} candidates  ${s.guess} ${s.feedback}  ` +
        `P(win) of this guess ${fmt(s.winChanceOfGuess)}, best found ${fmt(s.bestWinChance)}${s.bestGuess ? ` (${s.bestGuess})` : ''}` +
        (s.candidates <= 12 ? `  [${s.sample.join(' ')}]` : ''),
    );
  }
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(failures, null, 2));
