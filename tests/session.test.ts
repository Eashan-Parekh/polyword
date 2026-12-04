import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLOCKED_PATH, readWordFile } from '../src/engine/loadDictionary.ts';
import { Session } from '../src/engine/session.ts';
import { dictionary, newService, newSession, revealAll, wrongGuess } from './helpers.ts';

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test('invalid words are rejected without using an attempt', () => {
  const session = newSession(1);
  assert.throws(() => session.guess(0, 'abc'), code('invalid_word'));
  assert.throws(() => session.guess(0, 'toolong'), code('invalid_word'));
  assert.throws(() => session.guess(0, 'ab1de'), code('invalid_word'));
  assert.throws(() => session.guess(0, 'qzxvk'), code('not_in_dictionary'));
  assert.equal(session.board(0).attemptsRemaining, 6);
  assert.equal(session.board(0).guesses.length, 0);
});

test('input is normalised', () => {
  assert.equal(newSession(1).guess(0, '  CrAnE ').guesses[0]!.word, 'crane');
});

test('six wrong guesses lose the board and a seventh is refused', () => {
  const make = () => new Session('t', dictionary, { boardCount: 1 }, () => 0);
  const wrong = wrongGuess(revealAll(make())[0]!);
  const session = make();
  for (let i = 0; i < 6; i++) {
    const board = session.guess(0, wrong);
    assert.equal(board.attemptsRemaining, 5 - i);
    assert.equal(board.status, i === 5 ? 'lost' : 'active');
  }
  assert.throws(() => session.guess(0, 'crane'), code('board_finished'));
  assert.deepEqual([session.summary().lost, session.summary().active], [1, 0]);
});

test('guessing the secret wins and freezes the board', () => {
  // A zero random source makes selection repeatable, so a twin reveals the secret.
  const make = () => new Session('t', dictionary, { boardCount: 1 }, () => 0);
  const secret = revealAll(make())[0]!;
  const session = make();
  session.guess(0, wrongGuess(secret));
  const board = session.guess(0, secret);
  assert.equal(board.status, 'won');
  assert.equal(board.attemptsRemaining, 0);
  assert.deepEqual(board.guesses[1]!.feedback, Array(5).fill('correct'));
  assert.equal(session.summary().won, 1);
  assert.throws(() => session.guess(0, secret), code('board_finished'));
});

test('boards are independent', () => {
  const session = newSession(3);
  const first = session.guess(1, 'crane');
  assert.equal(session.board(0).guesses.length, 0);
  assert.equal(session.board(2).guesses.length, 0);
  session.guess(0, 'slate');
  assert.deepEqual(session.board(1), first);
});

test('secrets are unique and are valid dictionary words', () => {
  const secrets = revealAll(newSession(1500));
  assert.equal(new Set(secrets).size, 1500);
  const common = new Set(dictionary.commonAnswerIds.map((id) => dictionary.words[id]));
  assert.ok(secrets.every((word) => common.has(word)), 'small sessions use common answers only');
});

test('the largest possible session uses every allowed word exactly once', () => {
  const secrets = revealAll(newSession(dictionary.answerCapacity, 1));
  assert.equal(new Set(secrets).size, dictionary.answerCapacity);
  const blocked = readWordFile(BLOCKED_PATH);
  assert.equal(dictionary.answerCapacity, dictionary.words.length - blocked.length);
  assert.ok(blocked.every((word) => !secrets.includes(word)), 'a blocked word was chosen as a secret');
  assert.ok(blocked.every((word) => dictionary.idOf(word) !== undefined), 'blocked words stay valid guesses');
});

test('configuration is validated', () => {
  for (const boardCount of [0, -1, 1.5, NaN, dictionary.answerCapacity + 1]) {
    assert.throws(() => newSession(boardCount), code('invalid_config'));
  }
  for (const attempts of [0, 21, 2.5]) assert.throws(() => newSession(1, attempts), code('invalid_config'));
});

test('secrets are not reachable through a session or its public views', () => {
  const session = newSession(5);
  assert.deepEqual(Object.keys(session).sort(), ['boardCount', 'id', 'maxAttempts']);
  assert.deepEqual(Object.keys(session.board(0)).sort(), ['attemptsRemaining', 'boardId', 'guesses', 'revision', 'status']);
  assert.deepEqual(Object.keys(newService()), []);
  assert.throws(() => session.revealAnswer(0), code('invalid_request'));
  assert.throws(() => session.board(5), code('board_not_found'));
});

test('the session counts accepted guesses only', () => {
  const session = newSession(3);
  assert.equal(session.summary().guessCount, 0);
  session.guess(0, 'crane');
  assert.throws(() => session.guess(1, 'qzxvk'));
  assert.equal(session.summary().guessCount, 1);
});

test('batch guesses report each outcome separately', async () => {
  const service = newService();
  const { sessionId } = await service.createSession({ boardCount: 3 });
  const { results, summary } = await service.submitGuesses(sessionId, [
    { boardId: 0, guess: 'crane' },
    { boardId: 1, guess: 'qzxvk' },
    { boardId: 9, guess: 'crane' },
    { boardId: 2, guess: 'slate' },
  ]);
  assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.error)), ['ok', 'not_in_dictionary', 'board_not_found', 'ok']);
  assert.equal(summary.boardCount, 3);
  assert.equal((await service.getBoards(sessionId, [1]))[0]!.guesses.length, 0);
  await service.deleteSession(sessionId);
  await assert.rejects(service.getSession(sessionId), code('session_not_found'));
});
