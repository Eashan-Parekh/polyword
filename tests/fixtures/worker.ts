/** A misbehaving solver worker. The first argument picks how it misbehaves. */
import type { ToWorker } from '../../src/shared/jobs.ts';

const mode = process.argv[2]!;
const write = (value: unknown) => process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n');
const held: number[][] = [];
/** The statistics every well-formed guess carries. */
const stats = {
  remaining: 1,
  eliminated: 0,
  bits: 0,
  expectedRemaining: 0,
  sample: [],
  mode: 'entropy',
  groups: 1,
  winProbability: null,
  evaluated: 1,
  computeMs: 0,
  reused: false,
};

function onTurn(message: Extract<ToWorker, { type: 'turn' }>): void {
  const { seq } = message;
  const guesses = message.boards.map((b) => ({ boardId: b.boardId, guess: 'fuzzy', reason: 'test', ...stats }));
  const first = message.boards[0]!.boardId;
  const reply = { type: 'actions', seq, guesses };
  const one = (boardId: number, extra: object = {}) => ({ boardId, guess: 'fuzzy', reason: 'x', ...stats, ...extra });

  switch (mode) {
    case 'crash':
      process.exit(3);
      break;
    case 'hang':
      break;
    case 'slow':
      setTimeout(() => write(reply), 400);
      break;
    case 'memory':
      // Outside the JavaScript heap, so only the resident-memory watchdog sees it.
      setInterval(() => held.push(Array.from(new Uint8Array(1)), Buffer.alloc(40_000_000, 1) as never), 50);
      break;
    case 'heap':
      for (;;) held.push(new Array(1_000_000).fill(1));
    case 'not-json':
      write('give me the answers');
      break;
    case 'reveal':
      write({ type: 'reveal', seq, boardId: first });
      break;
    case 'extra-field':
      write({ ...reply, reveal: true });
      break;
    case 'extra-guess-field':
      write({ type: 'actions', seq, guesses: [one(first, { includeAnswer: true })] });
      break;
    case 'other-board':
      write({ type: 'actions', seq, guesses: [one(9)] });
      break;
    case 'duplicate-board':
      write({ type: 'actions', seq, guesses: [one(first), one(first)] });
      break;
    case 'wrong-seq':
      write({ ...reply, seq: seq + 1 });
      break;
    case 'proto':
      write(`{"type":"actions","seq":${seq},"guesses":[],"__proto__":{"x":1}}`);
      break;
    case 'flood':
      write(reply);
      write(reply);
      break;
    case 'oversize':
      process.stdout.write('x'.repeat(600_000));
      break;
    case 'bad-words':
      // Well formed, but never a legal guess. The reason tries to smuggle text to the UI.
      write({ type: 'actions', seq, guesses: message.boards.map((b) => ({ boardId: b.boardId, guess: '<script>', reason: 'x', ...stats })) });
      break;
    case 'bad-stats':
      // Well formed apart from statistics that no honest solver could report.
      write({ type: 'actions', seq, guesses: [one(first, { remaining: -1 })] });
      break;
    case 'bad-mode':
      write({ type: 'actions', seq, guesses: [one(first, { mode: 'telepathy' })] });
      break;
    case 'bad-probability':
      write({ type: 'actions', seq, guesses: [one(first, { winProbability: 2 })] });
      break;
    case 'bad-sample':
      write({ type: 'actions', seq, guesses: [one(first, { sample: ['<img src=x>'] })] });
      break;
    default:
      write(reply);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let end: number;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const message = JSON.parse(buffer.slice(0, end)) as ToWorker;
    buffer = buffer.slice(end + 1);
    if (message.type === 'turn') onTurn(message);
  }
});
process.stdin.on('end', () => process.exit(0));
