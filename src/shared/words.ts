export const WORD_LENGTH = 5;

const WORD_RE = /^[a-z]{5}$/;

export function normalizeWord(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isWellFormedWord(word: string): boolean {
  return WORD_RE.test(word);
}
