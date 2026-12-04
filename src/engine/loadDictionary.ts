import { readFileSync } from 'node:fs';
import { Dictionary } from './dictionary.ts';

export const GUESSES_PATH = new URL('../../data/guesses.txt', import.meta.url);
export const ANSWERS_PATH = new URL('../../data/answers.txt', import.meta.url);

export const BLOCKED_PATH = new URL('../../data/blocked-answers.txt', import.meta.url);

export function readWordFile(path: URL): string[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
}

export function loadDictionary(): Dictionary {
  return new Dictionary(readWordFile(GUESSES_PATH), readWordFile(ANSWERS_PATH), readWordFile(BLOCKED_PATH));
}
