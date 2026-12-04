import { GameService } from '../src/engine/gameService.ts';
import { loadDictionary, readWordFile, GUESSES_PATH, ANSWERS_PATH } from '../src/engine/loadDictionary.ts';
import { Session } from '../src/engine/session.ts';

export const dictionary = loadDictionary();
export const guesses = readWordFile(GUESSES_PATH);
export const answers = readWordFile(ANSWERS_PATH);

export const newSession = (boardCount: number, maxAttempts?: number) =>
  new Session('test', dictionary, { boardCount, maxAttempts });

export const newService = () => new GameService(dictionary);

/** Finishes every board (losing or winning) and returns each board's secret. */
export function revealAll(session: Session): string[] {
  const secrets: string[] = [];
  for (let id = 0; id < session.boardCount; id++) {
    while (session.board(id).status === 'active') session.guess(id, 'fuzzy');
    secrets.push(session.revealAnswer(id));
  }
  return secrets;
}

/** A valid word that is not the secret of this one-attempt-or-more session's board. */
export function wrongGuess(secret: string): string {
  return secret === 'crane' ? 'slate' : 'crane';
}
