/**
 * Reproducible strategy comparison. Every strategy plays the same seeded answer
 * sets through real game sessions, each run in a fresh process.
 *
 *   node scripts/solver-bench.ts            all sets, all strategies; writes docs/solver-benchmark.md
 *   node scripts/solver-bench.ts --quick    one small set, printed only
 *
 * The in-process harness checks after every feedback that the answer is still
 * a candidate; a run that ever discards an answer fails.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadDictionary } from '../src/engine/loadDictionary.ts';
import { STRATEGIES, type StrategyName } from '../src/shared/jobs.ts';
import { play, seededSession, summarize, type PlayResult } from './solver-harness.ts';

const SEED = 20_261_203;
const STRATEGY_NAMES = Object.keys(STRATEGIES) as StrategyName[];

if (process.argv[2] === '--run') {
  const [boards, seed, strategy] = [Number(process.argv[3]), Number(process.argv[4]), process.argv[5] as StrategyName];
  const dictionary = loadDictionary();
  const { session, secrets } = seededSession(dictionary, boards, seed);
  const strategySeed = Number(process.argv[6] ?? 1);
  const rareWeight = process.argv[7] ? Number(process.argv[7]) : undefined;
  const result = play(session, dictionary, { strategy, secrets, seed: strategySeed, rareWeight });
  // Synchronous, so that the whole result is out before the process exits.
  writeSync(1, JSON.stringify(result) + '\n');
  process.exit(0);
}

const quick = process.argv.includes('--quick');
const dictionary = loadDictionary();
const common = dictionary.commonAnswerIds.length;
const capacity = dictionary.answerCapacity;
const sets = quick
  ? [{ boards: 500, label: '500 boards (seeded sample of common words)' }]
  : [
      { boards: common, label: `${common.toLocaleString('en-US')} boards: every common answer once (the most a common-only session has)` },
      { boards: 10_000, label: `10,000 boards: every common answer plus a seeded sample of ${(10_000 - common).toLocaleString('en-US')} others` },
      { boards: capacity, label: `${capacity.toLocaleString('en-US')} boards: every possible answer once` },
    ];

const script = fileURLToPath(import.meta.url);
const run = (boards: number, strategy: StrategyName, strategySeed = 1, rareWeight?: number) => {
  process.stderr.write(`${boards} boards, ${strategy}, seed ${strategySeed}${rareWeight ? `, rare weight ${rareWeight}` : ''}... `);
  const args = [script, '--run', String(boards), String(SEED), strategy, String(strategySeed), ...(rareWeight ? [String(rareWeight)] : [])];
  const output = execFileSync(process.execPath, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const result = JSON.parse(output) as PlayResult;
  process.stderr.write(`${(result.wallMs / 1000).toFixed(1)} s\n`);
  return result;
};
const rows: { set: string; result: PlayResult }[] = [];
for (const set of sets) {
  for (const strategy of STRATEGY_NAMES) rows.push({ set: set.label, result: run(set.boards, strategy) });
}
/** The random baseline's first guess is shared by every board, so one seed says little: run several. */
const RANDOM_SEEDS = quick ? [1, 2, 3] : Array.from({ length: 10 }, (_, i) => i + 1);
const randomRuns = sets.map((set) => ({ set, results: RANDOM_SEEDS.map((seed) => run(set.boards, 'random', seed)) }));

const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const n = (x: number) => x.toLocaleString('en-US');
const lines: string[] = [];
for (const set of sets) {
  lines.push(`### ${set.label}`, '');
  lines.push('| Strategy | Mean guesses (solved) | Median | Max | Solved in 6 | Failed | Candidates after guess 1 / 2 / 3 | ms per guess | Total s | CPU s | Peak RSS MB | Tree nodes |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const { result } of rows.filter((r) => r.set === set.label)) {
    const s = summarize(result);
    const c = result.candidatesAfterTurn;
    lines.push(
      `| ${result.strategy} | ${f(s.meanGuesses, 3)} | ${s.median} | ${s.max} | ${f(s.solvedPct, 2)}% | ${n(result.failed)} | ` +
        `${f(c[0]!, 1)} / ${f(c[1]!, 1)} / ${f(c[2]!, 2)} | ${f(s.msPerGuess, 3)} | ${f(result.wallMs / 1000, 1)} | ${f(result.cpuMs / 1000, 1)} | ${f(result.maxRssMb, 0)} | ${n(result.nodes)} |`,
    );
  }
  lines.push('', 'Guesses needed (solved boards):', '');
  lines.push('| Strategy | 1 | 2 | 3 | 4 | 5 | 6 | lost |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const { result } of rows.filter((r) => r.set === set.label)) {
    const h = summarize(result).histogram;
    lines.push(`| ${result.strategy} | ${[1, 2, 3, 4, 5, 6].map((g) => n(h[g] ?? 0)).join(' | ')} | ${n(result.failed)} |`);
  }
  lines.push('');
}

// The weighted strategy's one constant was chosen by trying these values on these sets.
const SWEEP = quick ? [] : [0.02, 0.1, 0.3];
if (SWEEP.length) {
  lines.push('### Prior weight sweep (weighted strategy)', '');
  lines.push(
    'The weight of an answer not on the common list, relative to 1 for a common one. 0.1 is the shipped value; it was picked from these runs, ' +
      'on these same answer sets, so treat its numbers as tuned rather than held-out.',
    '',
  );
  lines.push('| Rare weight | Answer set | Mean guesses (solved) | Solved in 6 | Failed | Total s |', '| --- | --- | --- | --- | --- | --- |');
  for (const weight of SWEEP) {
    for (const set of [sets[0]!, sets.at(-1)!]) {
      const result = weight === 0.1 ? rows.find((r) => r.set === set.label && r.result.strategy === 'weighted')!.result : run(set.boards, 'weighted', 1, weight);
      const s = summarize(result);
      lines.push(`| ${weight} | ${n(set.boards)} boards | ${f(s.meanGuesses, 3)} | ${f(s.solvedPct)}% | ${n(result.failed)} | ${f(result.wallMs / 1000, 1)} |`);
    }
  }
  lines.push('');
}

lines.push('### Random baseline across seeds', '');
lines.push(
  `Seeds ${RANDOM_SEEDS[0]} to ${RANDOM_SEEDS.at(-1)}. The tables above use seed 1, the job default; the last column says where it ranks among these seeds. ` +
    'Compare the ranges, not that single row. The other strategies are deterministic and have no seed.',
  '',
);
lines.push('| Answer set | Mean guesses (solved), lowest to highest | Solved in 6, lowest to highest | Mean of the solved rates | Seed 1 ranks (by solved rate) |', '| --- | --- | --- | --- | --- |');
for (const { set, results } of randomRuns) {
  const stats = results.map(summarize);
  const means = stats.map((s) => s.meanGuesses);
  const rates = stats.map((s) => s.solvedPct);
  lines.push(
    `| ${n(set.boards)} boards | ${f(Math.min(...means), 3)} to ${f(Math.max(...means), 3)} | ${f(Math.min(...rates))}% to ${f(Math.max(...rates))}% | ` +
      `${f(rates.reduce((a, b) => a + b, 0) / rates.length)}% | ${1 + rates.filter((r) => r > rates[0]!).length} of ${rates.length} |`,
  );
}
lines.push('');

const report = [
  '# Solver benchmark',
  '',
  `Generated by \`npm run bench:solver\`. Seed ${SEED}; six attempts; every strategy plays exactly the same answers through real game sessions, each run in a fresh process. ` +
    `${n(dictionary.words.length)} valid guesses; ${n(capacity)} possible answers, all treated as equally likely by the solver.`,
  '',
  `Machine: ${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB; Node ${process.version}. Times are single-threaded and include building the solver's tables.`,
  '',
  '- *Mean guesses* counts solved boards only; failures are listed separately.',
  '- *Candidates after guess k*: average number of answers still fitting the feedback, over boards that made k guesses (a solved board counts 1).',
  '- *ms per guess*: total time choosing guesses divided by guesses made. Boards with the same history share work, so this falls as sessions grow.',
  '- *CPU s* and *Peak RSS MB* are for the whole benchmark process, which also holds the game session and its event log; the sandboxed worker alone is measured by `npm run bench:jobs`.',
  '- *Tree nodes*: distinct game positions the solver evaluated; boards with identical histories share one.',
  '',
  ...lines,
].join('\n');

console.log(report);
if (!quick) writeFileSync(new URL('../docs/solver-benchmark.md', import.meta.url), report + '\n');
