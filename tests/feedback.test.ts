import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALL_CORRECT, decodePattern, scoreGuess } from '../src/shared/feedback.ts';
import { answers, guesses } from './helpers.ts';

/** G = correct, Y = present, - = absent */
const score = (secret: string, guess: string) =>
  decodePattern(scoreGuess(secret, guess))
    .map((r) => ({ correct: 'G', present: 'Y', absent: '-' })[r])
    .join('');

const cases: [string, string, string, string][] = [
  ['all green', 'crane', 'crane', 'GGGGG'],
  ['all absent', 'crane', 'pithy', '-----'],
  ['correct and present mixed', 'crane', 'caret', 'GYYY-'],
  ['anagram', 'least', 'steal', 'YYYYY'],
  ['double in guess, single in secret', 'crane', 'eerie', '--Y-G'],
  ['exact match takes priority over earlier copy', 'abide', 'speed', '--Y-Y'],
  ['only the first surplus copy is yellow', 'robot', 'floor', '--YGY'],
  ['two in both', 'apple', 'puppy', 'Y-G--'],
  ['three in guess, two in secret', 'creep', 'eerie', 'YYY--'],
  ['two exact and one surplus yellow', 'geese', 'eerie', 'YG--G'],
  ['triple letter exact', 'mamma', 'mummy', 'G-GG-'],
  ['second copy green, first gray', 'those', 'geese', '---GG'],
];

for (const [name, secret, guess, expected] of cases) {
  test(`scoring: ${name} (${secret} / ${guess})`, () => assert.equal(score(secret, guess), expected));
}

test('scoring agrees with a naive reference on 20,000 pairs', () => {
  const reference = (secret: string, guess: string) => {
    const left: (string | null)[] = [...secret];
    const out = ['-', '-', '-', '-', '-'];
    [...guess].forEach((c, i) => {
      if (secret[i] === c) [out[i], left[i]] = ['G', null];
    });
    [...guess].forEach((c, i) => {
      const at = left.indexOf(c);
      if (out[i] !== 'G' && at !== -1) [out[i], left[at]] = ['Y', null];
    });
    return out.join('');
  };
  for (let i = 0; i < 20_000; i++) {
    const secret = answers[(i * 7919) % answers.length]!;
    const guess = guesses[(i * 104_729) % guesses.length]!;
    assert.equal(score(secret, guess), reference(secret, guess), `${secret} / ${guess}`);
    assert.equal(scoreGuess(secret, guess) === ALL_CORRECT, secret === guess);
  }
});
