/**
 * MOCK SOLVER WORKER. This is not a solving algorithm: it ignores all feedback
 * and plays arbitrary dictionary words, to exercise job control end to end.
 *
 * It runs in a sandboxed child process and can only read lines from stdin and
 * write lines to stdout. A real solver (Phase 3) replaces `chooseGuess`.
 */
import type { FromWorker, ToWorker, TurnBoard } from '../../shared/jobs.ts';

let words: readonly string[] = [];

function chooseGuess(board: TurnBoard): string {
  return words[(board.boardId * 7919 + board.revision * 104_729) % words.length]!;
}

function handle(message: ToWorker): void {
  if (message.type === 'init') {
    words = message.words;
    return;
  }
  const reply: FromWorker = {
    type: 'actions',
    seq: message.seq,
    guesses: message.boards.map((board) => ({
      boardId: board.boardId,
      guess: chooseGuess(board),
      reason: 'MOCK TEST ACTION, not a solving strategy',
    })),
  };
  process.stdout.write(JSON.stringify(reply) + '\n');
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
