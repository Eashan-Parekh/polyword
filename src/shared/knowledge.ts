/**
 * What the feedback so far says about the answer, in human terms: fixed
 * letters, letters ruled out per position, and how many times each letter can
 * occur. Used for explanations and as an independent consistency check on the
 * candidate set; the candidate filter itself uses the game's scoring.
 *
 * For well-formed feedback (feedback some word could produce) a word satisfies
 * this knowledge exactly when it would have produced every pattern seen. The
 * tests check that equivalence against `scoreGuess`.
 */
import { decodePattern, type Pattern } from './feedback.ts';
import { WORD_LENGTH } from './words.ts';

export interface Observation {
  guess: string;
  pattern: Pattern;
}

export interface Knowledge {
  /** The solved letter at each position, or null. */
  fixed: (string | null)[];
  /** Letters known not to be at each position. */
  excluded: Set<string>[];
  /** Fewest times each letter must occur (only letters seen in guesses). */
  min: Map<string, number>;
  /** Most times each letter can occur, where feedback capped it. */
  max: Map<string, number>;
  /** Reasons no word can fit, if any. Empty when the feedback is consistent. */
  contradictions: string[];
}

export function deriveKnowledge(history: readonly Observation[]): Knowledge {
  const k: Knowledge = {
    fixed: Array<string | null>(WORD_LENGTH).fill(null),
    excluded: Array.from({ length: WORD_LENGTH }, () => new Set<string>()),
    min: new Map(),
    max: new Map(),
    contradictions: [],
  };
  for (const { guess, pattern } of history) {
    const marks = decodePattern(pattern);
    const shown = new Map<string, number>();
    const capped = new Set<string>();
    const absentSeen = new Set<string>();
    for (let i = 0; i < WORD_LENGTH; i++) {
      const letter = guess[i]!;
      if (marks[i] === 'correct') {
        if (k.fixed[i] !== null && k.fixed[i] !== letter) k.contradictions.push(`position ${i + 1} is both ${k.fixed[i]} and ${letter}`);
        k.fixed[i] = letter;
        shown.set(letter, (shown.get(letter) ?? 0) + 1);
      } else {
        k.excluded[i]!.add(letter);
        if (marks[i] === 'present') {
          // The game marks repeated letters yellow left to right, so a yellow
          // after a gray of the same letter cannot happen.
          if (absentSeen.has(letter)) k.contradictions.push(`${guess}: ${letter} is yellow after being gray`);
          shown.set(letter, (shown.get(letter) ?? 0) + 1);
        } else {
          capped.add(letter);
          absentSeen.add(letter);
        }
      }
    }
    for (const [letter, count] of shown) k.min.set(letter, Math.max(k.min.get(letter) ?? 0, count));
    for (const letter of capped) {
      const count = shown.get(letter) ?? 0;
      k.max.set(letter, Math.min(k.max.get(letter) ?? WORD_LENGTH, count));
    }
  }
  for (const [letter, min] of k.min) {
    if (min > (k.max.get(letter) ?? WORD_LENGTH)) k.contradictions.push(`${letter} must occur at least ${min} and at most ${k.max.get(letter)} times`);
  }
  let required = 0;
  for (const min of k.min.values()) required += min;
  if (required > WORD_LENGTH) k.contradictions.push(`the feedback needs ${required} letters`);
  for (let i = 0; i < WORD_LENGTH; i++) {
    const letter = k.fixed[i];
    if (letter !== null && k.excluded[i]!.has(letter)) k.contradictions.push(`${letter} is both in and not in position ${i + 1}`);
    if (letter !== null && k.max.get(letter) === 0) k.contradictions.push(`${letter} is both fixed and absent`);
  }
  return k;
}

export function satisfies(word: string, k: Knowledge): boolean {
  const counts = new Map<string, number>();
  for (let i = 0; i < WORD_LENGTH; i++) {
    const letter = word[i]!;
    if (k.fixed[i] !== null && k.fixed[i] !== letter) return false;
    if (k.excluded[i]!.has(letter)) return false;
    counts.set(letter, (counts.get(letter) ?? 0) + 1);
  }
  for (const [letter, min] of k.min) if ((counts.get(letter) ?? 0) < min) return false;
  for (const [letter, max] of k.max) if ((counts.get(letter) ?? 0) > max) return false;
  return true;
}

/** A one-line description, e.g. "known: _R_N_; also has A; not E, S, T". */
export function describeKnowledge(k: Knowledge): string {
  const pattern = k.fixed.map((l) => (l ?? '_').toUpperCase()).join('');
  const present = [...k.min].filter(([l, n]) => n > k.fixed.filter((f) => f === l).length).map(([l]) => l.toUpperCase());
  const absent = [...k.max].filter(([, n]) => n === 0).map(([l]) => l.toUpperCase()).sort();
  const parts = [`known ${pattern}`];
  if (present.length) parts.push(`has ${present.join('')}`);
  if (absent.length) parts.push(`not ${absent.join('')}`);
  return parts.join('; ');
}
