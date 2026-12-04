/**
 * Reads what a worker sends. The worker is assumed hostile: anything other
 * than exactly one well-formed reply to the current turn is a violation, and
 * only freshly built objects leave this file.
 */
import type { FromWorker, WorkerGuess } from '../shared/jobs.ts';

export const MAX_LINE_BYTES = 256 * 1024;
const MAX_GUESS_CHARS = 16;
const MAX_REASON_CHARS = 200;

const hasExactly = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

/** Returns null for anything that is not a valid reply to turn `seq`. */
export function parseActions(line: string, seq: number, boards: ReadonlySet<number>): FromWorker | null {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return null;
  }
  if (!hasExactly(message, ['type', 'seq', 'guesses'])) return null;
  if (message.type !== 'actions' || message.seq !== seq || !Array.isArray(message.guesses)) return null;
  if (message.guesses.length > boards.size) return null;

  const seen = new Set<number>();
  const guesses: WorkerGuess[] = [];
  for (const item of message.guesses as unknown[]) {
    if (!hasExactly(item, ['boardId', 'guess', 'reason'])) return null;
    const { boardId, guess, reason } = item;
    // Only boards offered in this turn, each at most once.
    if (typeof boardId !== 'number' || !boards.has(boardId) || seen.has(boardId)) return null;
    if (typeof guess !== 'string' || guess.length > MAX_GUESS_CHARS) return null;
    if (typeof reason !== 'string' || reason.length > MAX_REASON_CHARS) return null;
    seen.add(boardId);
    guesses.push({ boardId, guess, reason });
  }
  return { type: 'actions', seq, guesses };
}
