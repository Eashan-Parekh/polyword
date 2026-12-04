/**
 * Reads what a worker sends. The worker is assumed hostile: anything other
 * than exactly one well-formed reply to the current turn is a violation, and
 * only freshly built objects leave this file.
 */
import type { DecisionMode } from '../shared/events.ts';
import type { FromWorker, WorkerGuess } from '../shared/jobs.ts';

export const MAX_LINE_BYTES = 256 * 1024;
const MAX_GUESS_CHARS = 16;
const MAX_REASON_CHARS = 200;
const MAX_SAMPLE = 5;
/** More candidates than any word list the worker could have been given. */
const MAX_COUNT = 0x10000;
const WORD = /^[a-z]{5}$/;

const GUESS_KEYS = [
  'boardId', 'guess', 'reason', 'remaining', 'eliminated', 'bits', 'expectedRemaining', 'sample',
  'mode', 'groups', 'winProbability', 'evaluated', 'computeMs', 'reused',
];
const MODES: ReadonlySet<unknown> = new Set<DecisionMode>(['only', 'pair', 'last', 'two_left', 'lookahead', 'entropy', 'expected_size', 'frequency', 'random', 'none']);
/** Guesses one decision may report having scored: generous, but bounded. */
const MAX_EVALUATED = 100_000_000;
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COUNT;
const isMeasure = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;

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
    if (!hasExactly(item, GUESS_KEYS)) return null;
    const { boardId, guess, reason, remaining, eliminated, bits, expectedRemaining, sample } = item;
    const { mode, groups, winProbability, evaluated, computeMs, reused } = item;
    // Only boards offered in this turn, each at most once.
    if (typeof boardId !== 'number' || !boards.has(boardId) || seen.has(boardId)) return null;
    if (typeof guess !== 'string' || guess.length > MAX_GUESS_CHARS) return null;
    if (typeof reason !== 'string' || reason.length > MAX_REASON_CHARS) return null;
    // Statistics are shown to people, so they must at least be plausible numbers.
    if (!isCount(remaining) || !isCount(eliminated)) return null;
    if (!isMeasure(bits, 16) || !isMeasure(expectedRemaining, MAX_COUNT)) return null;
    if (!Array.isArray(sample) || sample.length > MAX_SAMPLE || !sample.every((w) => typeof w === 'string' && WORD.test(w))) return null;
    if (!MODES.has(mode) || !Number.isInteger(groups) || (groups as number) < 0 || (groups as number) > 243) return null;
    if (winProbability !== null && !isMeasure(winProbability, 1)) return null;
    if (!Number.isInteger(evaluated) || (evaluated as number) < 0 || (evaluated as number) > MAX_EVALUATED) return null;
    if (!isMeasure(computeMs, 3_600_000) || typeof reused !== 'boolean') return null;
    seen.add(boardId);
    guesses.push({
      boardId,
      guess,
      reason,
      remaining,
      eliminated,
      bits,
      expectedRemaining,
      sample: [...(sample as string[])],
      mode: mode as DecisionMode,
      groups: groups as number,
      winProbability: winProbability as number | null,
      evaluated: evaluated as number,
      computeMs,
      reused,
    });
  }
  return { type: 'actions', seq, guesses };
}
