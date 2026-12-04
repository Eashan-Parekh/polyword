/**
 * Builds data/guesses.txt and data/answers.txt from two npm-published lists:
 *  - an-array-of-english-words (MIT; the Letterpress list): valid guesses
 *  - wordlist-english (MIT; derived from SCOWL): frequency tiers for answers
 * The output is committed, so the game itself needs neither package.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ANSWERS_PATH, BLOCKED_PATH, GUESSES_PATH, readWordFile } from '../src/engine/loadDictionary.ts';
import { isWellFormedWord, normalizeWord } from '../src/shared/words.ts';
import { report } from './dictionary-report.ts';

const require = createRequire(import.meta.url);
const broad = require('an-array-of-english-words') as string[];
const scowl = require('wordlist-english') as Record<string, string[]>;

/** SCOWL sizes up to this are everyday vocabulary. */
const ANSWER_TIERS = [10, 20, 35];
/** Hand-maintained; not used as secret words (still accepted as guesses). */
const NOT_ANSWERS = new Set(readWordFile(BLOCKED_PATH));

const clean = (list: string[]) => [...new Set(list.map(normalizeWord).filter(isWellFormedWord))].sort();

const everyWord = new Set(broad.map(normalizeWord));
const common = clean(
  ANSWER_TIERS.flatMap((tier) => [...scowl[`english/${tier}`]!, ...scowl[`english/american/${tier}`]!]),
);

/** Like standard Wordle, skip regular plurals, third-person verbs and past tenses as answers. */
function isInflection(word: string): boolean {
  if (word.endsWith('s') && !/(ss|us|is)$/.test(word) && everyWord.has(word.slice(0, 4))) return true;
  if (word.endsWith('es') && everyWord.has(word.slice(0, 3))) return true;
  if (word.endsWith('ed') && (everyWord.has(word.slice(0, 3)) || everyWord.has(word.slice(0, 4)))) return true;
  return false;
}

const broadFive = clean(broad);
const broadSet = new Set(broadFive);
const answers = common.filter((w) => broadSet.has(w) && !isInflection(w) && !NOT_ANSWERS.has(w));
const guesses = clean([...broadFive, ...answers]);

mkdirSync(new URL('.', GUESSES_PATH), { recursive: true });
writeFileSync(GUESSES_PATH, guesses.join('\n') + '\n');
writeFileSync(ANSWERS_PATH, answers.join('\n') + '\n');
report();
