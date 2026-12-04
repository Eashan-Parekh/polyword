import { LIMITS, STATUS_BY_CODE } from '../shared/api.ts';
import type { BoardView, GuessView, SessionConfig, SessionSummary, StatusCode } from '../shared/api.ts';
import { ALL_CORRECT, decodePattern, scoreGuess } from '../shared/feedback.ts';
import type { SessionEvent, SolverEventData } from '../shared/events.ts';
import { isWellFormedWord, normalizeWord } from '../shared/words.ts';
import type { Dictionary } from './dictionary.ts';
import { GameError } from './errors.ts';
import { EventLog } from './eventLog.ts';
import { sample, secureRandomInt, type RandomInt } from './random.ts';

/** Enough for one guess on every board of the largest session (3 events each at most). */
export const DEFAULT_LOG_CAPACITY = 50_000;

const CODES: readonly StatusCode[] = ['a', 'w', 'l'];
const ACTIVE = 0;
const WON = 1;
const LOST = 2;

/**
 * All boards of one game, stored as parallel typed arrays (about
 * 4 + 3 * maxAttempts bytes per board) instead of one object per board.
 * Secrets live in ES private fields, so holding a Session reference does not
 * give access to them.
 */
export class Session {
  readonly id: string;
  readonly boardCount: number;
  readonly maxAttempts: number;

  readonly #dictionary: Dictionary;
  readonly #answers: Uint16Array;
  readonly #guessIds: Uint16Array;
  readonly #patterns: Uint8Array;
  readonly #used: Uint8Array;
  readonly #status: Uint8Array;
  readonly #tally: [number, number, number];
  #guessCount = 0;
  /** Owned here so that no change to a board can happen without being logged. */
  readonly #log: EventLog;

  constructor(id: string, dictionary: Dictionary, config: SessionConfig, random: RandomInt = secureRandomInt, logCapacity = DEFAULT_LOG_CAPACITY) {
    const { boardCount, maxAttempts = LIMITS.defaultAttempts } = config;
    const maxBoards = dictionary.answerCapacity;
    if (!Number.isInteger(boardCount) || boardCount < 1 || boardCount > maxBoards) {
      throw new GameError('invalid_config', `Board count must be a whole number from 1 to ${maxBoards}`);
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < LIMITS.minAttempts || maxAttempts > LIMITS.maxAttempts) {
      throw new GameError('invalid_config', `Attempts must be from ${LIMITS.minAttempts} to ${LIMITS.maxAttempts}`);
    }
    this.id = id;
    this.boardCount = boardCount;
    this.maxAttempts = maxAttempts;
    this.#dictionary = dictionary;

    // Common words first; rare words only for the overflow. Then shuffle so a
    // board's number says nothing about which pool its answer came from.
    const common = dictionary.commonAnswerIds;
    let answers = sample(common, Math.min(boardCount, common.length), random);
    if (boardCount > common.length) {
      answers = answers.concat(sample(dictionary.rareIds, boardCount - common.length, random));
      answers = sample(answers, answers.length, random);
    }
    this.#answers = Uint16Array.from(answers);
    this.#guessIds = new Uint16Array(boardCount * maxAttempts);
    this.#patterns = new Uint8Array(boardCount * maxAttempts);
    this.#used = new Uint8Array(boardCount);
    this.#status = new Uint8Array(boardCount);
    this.#tally = [boardCount, 0, 0];
    this.#log = new EventLog(logCapacity);
    this.#log.append({ type: 'board.created', firstBoardId: 0, boardCount, maxAttempts });
  }

  get revision(): number {
    return this.#log.revision;
  }

  eventsAfter(revision: number, limit: number): SessionEvent[] | null {
    return this.#log.after(revision, limit);
  }

  /** Records solver progress in the same ordered stream. Does not touch any board. */
  recordSolverEvent(event: SolverEventData): void {
    if (!event.type.startsWith('solver.')) throw new GameError('invalid_request', 'Not a solver event');
    if ('boardId' in event) this.#assertBoard(event.boardId);
    this.#log.append(event);
  }

  summary(): SessionSummary {
    const [active, won, lost] = this.#tally;
    return { sessionId: this.id, boardCount: this.boardCount, maxAttempts: this.maxAttempts, active, won, lost, guessCount: this.#guessCount, revision: this.#log.revision };
  }

  statuses(): string {
    let out = '';
    for (let i = 0; i < this.boardCount; i++) out += CODES[this.#status[i]!];
    return out;
  }

  board(boardId: number): BoardView {
    this.#assertBoard(boardId);
    const used = this.#used[boardId]!;
    const base = boardId * this.maxAttempts;
    const guesses: GuessView[] = [];
    for (let i = base; i < base + used; i++) {
      const pattern = this.#patterns[i]!;
      guesses.push({ word: this.#dictionary.words[this.#guessIds[i]!]!, pattern, feedback: decodePattern(pattern) });
    }
    return {
      boardId,
      status: STATUS_BY_CODE[CODES[this.#status[boardId]!]!],
      revision: used,
      attemptsRemaining: this.#status[boardId] === ACTIVE ? this.maxAttempts - used : 0,
      guesses,
    };
  }

  /** Applies one guess to one board. Throws without changing anything if the guess is rejected. */
  guess(boardId: number, raw: string, expectedRevision?: number): BoardView {
    this.#assertBoard(boardId);
    if (expectedRevision !== undefined && expectedRevision !== this.#used[boardId]) {
      throw new GameError('stale_revision', 'That board has changed since you last saw it');
    }
    if (this.#status[boardId] !== ACTIVE) throw new GameError('board_finished', 'That board is already finished');
    const word = normalizeWord(raw);
    if (!isWellFormedWord(word)) throw new GameError('invalid_word', 'Guesses must be exactly five letters');
    const guessId = this.#dictionary.idOf(word);
    if (guessId === undefined) throw new GameError('not_in_dictionary', 'Not in the word list');

    const answerId = this.#answers[boardId]!;
    const pattern = scoreGuess(this.#dictionary.words[answerId]!, word);
    const used = this.#used[boardId]!;
    const slot = boardId * this.maxAttempts + used;
    this.#guessIds[slot] = guessId;
    this.#patterns[slot] = pattern;
    this.#used[boardId] = used + 1;
    this.#guessCount++;

    const next = pattern === ALL_CORRECT ? WON : used + 1 === this.maxAttempts ? LOST : ACTIVE;
    if (next !== ACTIVE) {
      this.#status[boardId] = next;
      this.#tally[ACTIVE]--;
      this.#tally[next]++;
    }

    const ref = { boardId, boardRevision: used + 1 };
    const view = this.board(boardId);
    this.#log.append({ type: 'board.guess_submitted', ...ref, guess: word });
    this.#log.append({
      type: 'board.feedback_generated',
      ...ref,
      guess: word,
      pattern,
      status: view.status,
      attemptsRemaining: view.attemptsRemaining,
      guessCount: this.#guessCount,
    });
    if (next === WON) this.#log.append({ type: 'board.completed', ...ref, attemptsUsed: used + 1 });
    if (next === LOST) this.#log.append({ type: 'board.failed', ...ref });
    return view;
  }

  revealAnswer(boardId: number): string {
    this.#assertBoard(boardId);
    if (this.#status[boardId] === ACTIVE) {
      throw new GameError('invalid_request', 'The answer is hidden until the board is finished');
    }
    return this.#dictionary.words[this.#answers[boardId]!]!;
  }

  #assertBoard(boardId: number): void {
    if (!Number.isInteger(boardId) || boardId < 0 || boardId >= this.boardCount) {
      throw new GameError('board_not_found', `No board ${boardId} in this session`);
    }
  }
}
