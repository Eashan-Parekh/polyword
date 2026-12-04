/**
 * Words consistent with a board's public feedback. Pure rules: it needs only
 * the guesses and patterns anyone watching the board can see, and the game's
 * own scoring function, so it can never reveal more than the feedback does.
 */
import { scoreGuess, type Pattern } from './feedback.ts';

export interface PublicObservation {
  guess: string;
  pattern: Pattern;
}

/**
 * Narrows `pool` by each observation in turn. Returns the count after each
 * guess and the words that fit all of them (in `pool` order).
 */
export function fittingWords(pool: readonly string[], history: readonly PublicObservation[]): { after: number[]; words: string[] } {
  let words = pool as string[];
  const after: number[] = [];
  for (const { guess, pattern } of history) {
    words = words.filter((word) => scoreGuess(word, guess) === pattern);
    after.push(words.length);
  }
  return { after, words: [...words] };
}
