import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventLog } from '../src/engine/eventLog.ts';
import { Session } from '../src/engine/session.ts';
import type { SessionEvent } from '../src/shared/events.ts';
import { dictionary, newService, newSession, revealAll, wrongGuess } from './helpers.ts';

const all = (session: Session) => session.eventsAfter(0, Infinity)!;
const fixed = (boardCount: number, maxAttempts?: number) =>
  new Session('r', dictionary, { boardCount, maxAttempts }, () => 0);

test('a new session is at revision 1 with one board.created event', () => {
  const session = newSession(12_000);
  assert.equal(session.summary().revision, 1);
  assert.deepEqual(all(session), [
    { type: 'board.created', firstBoardId: 0, boardCount: 12_000, maxAttempts: 6, revision: 1 },
  ]);
});

test('session revisions count events; board revisions count that board’s guesses', () => {
  const session = newSession(3);
  assert.equal(session.guess(1, 'fuzzy').revision >= 1, true);
  const after = session.revision;
  assert.equal(session.board(0).revision, 0);
  assert.equal(session.board(2).revision, 0);
  session.guess(0, 'crane');
  session.guess(0, 'slate');
  assert.equal(session.board(0).revision, session.board(0).guesses.length);
  assert.equal(session.board(1).revision, 1);
  assert.ok(session.revision > after);
  all(session).forEach((event, i) => assert.equal(event.revision, i + 1, 'revisions must have no gaps'));
});

test('rejected operations change no revision', () => {
  const session = newSession(2, 1);
  session.guess(0, 'crane');
  const before = [session.revision, session.board(0).revision, session.board(1).revision];
  for (const attempt of [
    () => session.guess(0, 'slate'),
    () => session.guess(1, 'qzxvk'),
    () => session.guess(1, 'abc'),
    () => session.guess(9, 'crane'),
    () => session.guess(1, 'crane', 5),
    () => session.recordSolverEvent({ type: 'solver.decisions', solverId: 's', strategy: 'entropy', decisions: [{ boardId: 9, boardRevision: 0, guess: 'crane', remaining: 1, eliminated: 0, mode: 'entropy', bits: 0, expectedRemaining: 0, groups: 1, winProbability: null, evaluated: 1, computeMs: 0, reused: false }] }),
  ]) assert.throws(attempt);
  session.board(0);
  session.statuses();
  session.summary();
  assert.deepEqual([session.revision, session.board(0).revision, session.board(1).revision], before);
});

test('a guess made against an old board revision is refused', () => {
  const session = newSession(1);
  session.guess(0, 'fuzzy', 0);
  if (session.board(0).status !== 'active') return;
  assert.throws(() => session.guess(0, 'crane', 0), { code: 'stale_revision' });
  assert.equal(session.board(0).guesses.length, 1);
});

test('one accepted guess is one board.guesses event carrying its feedback and outcome', () => {
  const secret = revealAll(fixed(1))[0]!;
  const won = fixed(1);
  won.guess(0, secret);
  const [, wonEvent] = all(won);
  assert.deepEqual(wonEvent, {
    type: 'board.guesses',
    entries: [{ boardId: 0, boardRevision: 1, guess: secret, pattern: 242, status: 'won', attemptsRemaining: 0 }],
    guessCount: 1,
    wonGuesses: 1,
    revision: 2,
  });
  const lost = fixed(1, 1);
  lost.guess(0, wrongGuess(secret));
  const [, lostEvent] = all(lost);
  assert.equal(lostEvent!.type === 'board.guesses' && lostEvent.entries[0]!.status, 'lost');
});

test('a batch of guesses is one event, in order, without the rejected ones', () => {
  const session = fixed(3, 6);
  const outcomes = session.guessBatch([
    { boardId: 0, guess: 'crane' },
    { boardId: 1, guess: 'zzzzz' },
    { boardId: 2, guess: 'slate' },
    { boardId: 0, guess: 'pious', expectedRevision: 1 },
    { boardId: 0, guess: 'lymph', expectedRevision: 0 },
  ]);
  assert.deepEqual(outcomes.map((o) => o.ok), [true, false, true, true, false]);
  const events = all(session);
  assert.equal(events.length, 2);
  const batch = events[1]!;
  assert.ok(batch.type === 'board.guesses');
  assert.deepEqual(batch.entries.map((e) => [e.boardId, e.boardRevision, e.guess]), [[0, 1, 'crane'], [2, 1, 'slate'], [0, 2, 'pious']]);
  assert.equal(batch.guessCount, 3);
  assert.deepEqual(session.guessBatch([{ boardId: 1, guess: 'qqqqq' }]).map((o) => o.ok), [false]);
  assert.equal(session.revision, 2, 'a batch with nothing accepted logs nothing');
});

test('the same operations give the same revisions and events', () => {
  const run = () => {
    const session = fixed(4);
    for (const [board, word] of [[2, 'crane'], [0, 'slate'], [2, 'fuzzy']] as const) session.guess(board, word);
    return all(session);
  };
  assert.deepEqual(run(), run());
});

test('events never carry a secret', () => {
  const secret = revealAll(fixed(1))[0]!;
  const session = fixed(1);
  const wrong = wrongGuess(secret);
  for (let i = 0; i < 6; i++) session.guess(0, wrong);
  assert.ok(!JSON.stringify(all(session)).includes(secret));
});

test('solver events share the ordered stream and leave boards untouched', async () => {
  const service = newService();
  const { sessionId } = await service.createSession({ boardCount: 2 });
  const ref = { solverId: 'one', boardId: 1, boardRevision: 0 };
  service.publishSolverEvent(sessionId, { type: 'solver.started', solverId: 'one', strategy: 'none', boardCount: 2 });
  service.publishSolverEvent(sessionId, { type: 'solver.decisions', solverId: ref.solverId, strategy: 'entropy', decisions: [{ boardId: 1, boardRevision: 0, guess: 'crane', remaining: 5, eliminated: 3, mode: 'entropy', bits: 1, expectedRemaining: 2, groups: 3, winProbability: null, evaluated: 9, computeMs: 1, reused: false }] });
  service.publishSolverEvent(sessionId, { type: 'solver.paused', solverId: 'one' });
  service.publishSolverEvent(sessionId, { type: 'solver.resumed', solverId: 'one' });
  service.publishSolverEvent(sessionId, { type: 'solver.completed', solverId: 'one', outcome: 'cancelled', solved: 0, failed: 0 });
  const { events } = service.readEvents(sessionId, 1, 100);
  assert.deepEqual(events!.map((e: SessionEvent) => e.revision), [2, 3, 4, 5, 6]);
  assert.equal((await service.getBoards(sessionId, [1]))[0]!.revision, 0);
});

test('the log keeps a window and reports when a reader has fallen out of it', () => {
  const log = new EventLog(5);
  const add = () => log.append({ type: 'solver.started', solverId: 's', strategy: 'x', boardCount: 1 });
  for (let i = 0; i < 12; i++) add();
  assert.deepEqual(log.after(7, 100)!.map((e) => e.revision), [8, 9, 10, 11, 12]);
  assert.deepEqual(log.after(9, 2)!.map((e) => e.revision), [10, 11]);
  assert.deepEqual(log.after(12, 100), []);
  assert.equal(log.after(6, 100), null, 'too old');
  assert.equal(log.after(13, 100), null, 'ahead of the log');
});
