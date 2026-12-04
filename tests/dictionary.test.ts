import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateLists } from '../scripts/dictionary-report.ts';
import { Dictionary } from '../src/engine/dictionary.ts';
import { answers, guesses } from './helpers.ts';

test('shipped lists are valid', () => {
  assert.deepEqual(validateLists(guesses, answers), []);
});

test('every entry is five lowercase letters, unique, and answers are valid guesses', () => {
  for (const word of [...guesses, ...answers]) assert.match(word, /^[a-z]{5}$/);
  assert.equal(new Set(guesses).size, guesses.length);
  assert.equal(new Set(answers).size, answers.length);
  const valid = new Set(guesses);
  assert.ok(answers.every((word) => valid.has(word)));
});

test('validator and Dictionary reject bad data', () => {
  assert.ok(validateLists(['Crane', 'abc', 'slate', 'slate'], ['zzzzz']).length >= 3);
  assert.throws(() => new Dictionary(['CRANE'], []));
  assert.throws(() => new Dictionary(['crane', 'crane'], []));
  assert.throws(() => new Dictionary(['crane'], ['slate']));
});
