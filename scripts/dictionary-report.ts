import { ANSWERS_PATH, BLOCKED_PATH, GUESSES_PATH, readWordFile } from '../src/engine/loadDictionary.ts';
import { isWellFormedWord } from '../src/shared/words.ts';

export function validateLists(guesses: string[], answers: string[], blocked: string[] = []): string[] {
  const problems: string[] = [];
  for (const [name, list] of [['guesses', guesses], ['answers', answers]] as const) {
    const malformed = list.filter((w) => !isWellFormedWord(w));
    if (malformed.length) problems.push(`${name}: ${malformed.length} malformed entries, e.g. "${malformed[0]}"`);
    const duplicates = list.length - new Set(list).size;
    if (duplicates) problems.push(`${name}: ${duplicates} duplicates`);
  }
  const valid = new Set(guesses);
  const orphans = answers.filter((w) => !valid.has(w));
  if (orphans.length) problems.push(`answers missing from guesses: ${orphans.slice(0, 5).join(', ')}`);
  const banned = new Set(blocked);
  const offensive = answers.filter((w) => banned.has(w));
  if (offensive.length) problems.push(`blocked words in answers: ${offensive.length}`);
  if (guesses.length < 10_000 || guesses.length > 15_000) {
    problems.push(`guess list has ${guesses.length} words; expected 10,000-15,000`);
  }
  return problems;
}

export function report(): void {
  const guesses = readWordFile(GUESSES_PATH);
  const answers = readWordFile(ANSWERS_PATH);
  const blocked = readWordFile(BLOCKED_PATH);
  const letters = new Map<string, number>();
  for (const word of guesses) for (const c of word) letters.set(c, (letters.get(c) ?? 0) + 1);
  const top = [...letters].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const repeated = answers.filter((w) => new Set(w).size < w.length).length;

  console.log(`Valid guesses:               ${guesses.length}`);
  console.log(`Common answers:              ${answers.length}`);
  const banned = new Set(blocked);
  const extended = guesses.length - answers.length - guesses.filter((w) => banned.has(w)).length;
  console.log(`Extended-only words:         ${extended}`);
  console.log(`Never used as answers:       ${guesses.length - answers.length - extended}`);
  console.log(`Answers with repeat letters: ${repeated}`);
  console.log(`Most frequent letters:       ${top.map(([c, n]) => `${c}:${n}`).join(' ')}`);

  const problems = validateLists(guesses, answers, blocked);
  if (problems.length) {
    console.error('VALIDATION FAILED\n  ' + problems.join('\n  '));
    process.exitCode = 1;
  } else {
    console.log('Validation:                  OK');
  }
}
