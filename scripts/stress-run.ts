import assert from 'node:assert/strict';
import { GameService } from '../src/engine/gameService.ts';
import { loadDictionary } from '../src/engine/loadDictionary.ts';
import { Session } from '../src/engine/session.ts';
import { scoreGuess } from '../src/shared/feedback.ts';

/**
 * Creates a large session, plays every board to the end with a different guess
 * sequence per board, and checks each board against an independent model.
 */
export async function stress(boardCount = 10_000, log: (line: string) => void = () => {}): Promise<void> {
  const dictionary = loadDictionary();
  const words = dictionary.words;
  const timed = async <T>(label: string, task: () => T | Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await task();
    log(`${label.padEnd(44)}${(performance.now() - start).toFixed(1).padStart(8)} ms`);
    return result;
  };

  const before = process.memoryUsage().arrayBuffers;
  const session = await timed(`Create ${boardCount.toLocaleString()} boards`, () => new Session('stress', dictionary, { boardCount }));
  log(`Board storage (typed arrays)                ${((process.memoryUsage().arrayBuffers - before) / 1024).toFixed(0).padStart(8)} KB`);

  const guessFor = (board: number, turn: number) => words[(board * 31 + turn * 997) % words.length]!;
  let guessesMade = 0;
  await timed('Play every board to completion', () => {
    for (let turn = 0; turn < session.maxAttempts; turn++) {
      for (let id = 0; id < boardCount; id++) {
        if (session.board(id).status !== 'active') continue;
        session.guess(id, guessFor(id, turn));
        guessesMade++;
      }
    }
  });
  log(`Guesses made                                ${String(guessesMade).padStart(8)}`);

  await timed('Verify independent state and unique answers', () => {
    const secrets = new Set<string>();
    for (let id = 0; id < boardCount; id++) {
      const board = session.board(id);
      assert.notEqual(board.status, 'active');
      const secret = session.revealAnswer(id);
      secrets.add(secret);
      board.guesses.forEach((g, turn) => {
        assert.equal(g.word, guessFor(id, turn), `board ${id} holds another board's guess`);
        assert.equal(g.pattern, scoreGuess(secret, g.word), `board ${id} has wrong feedback`);
      });
      if (board.status === 'lost') assert.equal(board.guesses.length, session.maxAttempts);
      else assert.equal(board.guesses.at(-1)!.word, secret);
    }
    assert.equal(secrets.size, boardCount, 'duplicate answers');
    const { won, lost, active } = session.summary();
    assert.deepEqual([won + lost, active], [boardCount, 0]);
  });

  await timed('Status string for all boards', () => session.statuses());

  const service = new GameService(dictionary);
  const { sessionId } = await service.createSession({ boardCount });
  await timed('One batch guess on every board (public API)', () =>
    service.submitGuesses(sessionId, Array.from({ length: boardCount }, (_, boardId) => ({ boardId, guess: 'crane' }))),
  );
}
