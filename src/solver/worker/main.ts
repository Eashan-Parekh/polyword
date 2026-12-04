/**
 * The solver worker. It runs in a sandboxed child process (see
 * src/jobs/sandbox.ts) and its whole world is this pipe: it reads `init` and
 * `turn` messages from stdin and writes one `actions` reply per turn to stdout.
 *
 * It learns about a board only through the public messages of
 * src/shared/jobs.ts: the word list, attempts left, and the guesses and
 * feedback on the boards it was given. It never has an answer to read.
 */
import type { FromWorker, ToWorker, TurnResult, WorkerGuess, WorkerInit } from '../../shared/jobs.ts';
import { Lexicon } from '../lexicon.ts';
import { Solver } from '../solver.ts';

let solver: Solver | null = null;
let budgetMs = 5_000;

function onInit(message: WorkerInit): void {
  solver = new Solver(new Lexicon(message.words), {
    strategy: message.strategy,
    seed: message.seed,
    neverAnswers: message.neverAnswers,
    commonAnswers: message.commonAnswers,
  });
  budgetMs = message.budgetMs;
}

/** Feedback on our own guesses from the previous turn. */
function onResults(results: readonly TurnResult[]): void {
  for (const result of results) {
    if (!result.accepted) continue; // nothing happened to the board
    solver!.observe(result.boardId, [{ guess: result.guess, pattern: result.pattern }]);
    if (result.status !== 'active') solver!.forget(result.boardId);
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;

function onTurn(message: Extract<ToWorker, { type: 'turn' }>): void {
  const started = performance.now();
  onResults(message.results);
  // Everything new is applied first, so nothing is lost if time runs out below.
  for (const board of message.boards) solver!.observe(board.boardId, board.newGuesses);

  const guesses: WorkerGuess[] = [];
  for (const board of message.boards) {
    // Boards not reached in time are offered again next turn.
    if (guesses.length > 0 && performance.now() - started > budgetMs) break;
    const decision = solver!.decide(board.boardId, board.attemptsRemaining);
    guesses.push({
      boardId: board.boardId,
      guess: decision.guess,
      reason: decision.reason.slice(0, 200),
      remaining: decision.remaining,
      eliminated: decision.eliminated,
      bits: round(decision.bits),
      expectedRemaining: round(decision.expectedRemaining),
      sample: decision.sample,
      mode: decision.mode,
      groups: decision.groups,
      winProbability: decision.winProbability === null ? null : round(decision.winProbability),
      evaluated: decision.evaluated,
      computeMs: round(decision.computeMs),
      reused: decision.reused,
    });
  }
  const reply: FromWorker = { type: 'actions', seq: message.seq, guesses };
  process.stdout.write(JSON.stringify(reply) + '\n');
}

function handle(message: ToWorker): void {
  if (message.type === 'init') onInit(message);
  else onTurn(message);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let end: number;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    handle(JSON.parse(line) as ToWorker);
  }
});
// The server went away.
process.stdin.on('end', () => process.exit(0));
