import { WORD_LENGTH } from './words.ts';

export type LetterResult = 'absent' | 'present' | 'correct';

/** A whole row of feedback as one base-3 number (0..242); position 0 is the lowest digit. */
export type Pattern = number;

export const PATTERN_COUNT = 3 ** WORD_LENGTH;
export const ALL_CORRECT: Pattern = PATTERN_COUNT - 1;

const RESULTS: readonly LetterResult[] = ['absent', 'present', 'correct'];

export function decodePattern(pattern: Pattern): LetterResult[] {
  const out: LetterResult[] = [];
  for (let i = 0; i < WORD_LENGTH; i++) {
    out.push(RESULTS[pattern % 3]!);
    pattern = Math.floor(pattern / 3);
  }
  return out;
}

/**
 * Standard Wordle scoring, as a pure function of (secret, guess).
 * Exact matches are claimed first; each remaining secret letter can then mark
 * at most one guess letter as "present", scanning left to right.
 * Both arguments must already be lowercase five-letter words.
 *
 * This is public knowledge (the rules), so a solver may call it against its own
 * candidate words.
 */
export function scoreGuess(secret: string, guess: string): Pattern {
  const unmatched = new Uint8Array(26);
  let pattern = 0;
  for (let i = 0, place = 1; i < WORD_LENGTH; i++, place *= 3) {
    if (guess.charCodeAt(i) === secret.charCodeAt(i)) pattern += 2 * place;
    else unmatched[secret.charCodeAt(i) - 97]!++;
  }
  for (let i = 0, place = 1; i < WORD_LENGTH; i++, place *= 3) {
    if (guess.charCodeAt(i) === secret.charCodeAt(i)) continue;
    const letter = guess.charCodeAt(i) - 97;
    if (unmatched[letter]! > 0) {
      unmatched[letter]!--;
      pattern += place;
    }
  }
  return pattern;
}
