/**
 * Checks the solver's fast feedback scorer against the game's own `scoreGuess`
 * for every (guess, secret) pair of the real dictionary (about 160 million).
 * Any difference would let the solver discard a real answer.
 */
import { loadDictionary } from '../src/engine/loadDictionary.ts';
import { scoreGuess } from '../src/shared/feedback.ts';
import { Lexicon } from '../src/solver/lexicon.ts';

const { words } = loadDictionary();
const lexicon = new Lexicon(words);
const everyWord = Uint16Array.from(words.keys());
const row = new Uint8Array(words.length);
const start = performance.now();
let mismatches = 0;
for (let g = 0; g < words.length; g++) {
  lexicon.patternsInto(g, everyWord, everyWord.length, row);
  const guess = words[g]!;
  for (let s = 0; s < words.length; s++) {
    const expected = scoreGuess(words[s]!, guess);
    if (row[s] !== expected || lexicon.pattern(g, s) !== expected) {
      if (mismatches++ < 10) console.error(`MISMATCH guess=${guess} secret=${words[s]} game=${expected} fast=${row[s]} general=${lexicon.pattern(g, s)}`);
    }
  }
}
const pairs = words.length ** 2;
console.log(`${pairs.toLocaleString('en-US')} pairs checked in ${((performance.now() - start) / 1000).toFixed(1)} s: ${mismatches} mismatches`);
if (mismatches > 0) process.exit(1);
