import { LIMITS } from '../shared/api.ts';
import type {
  BoardView,
  GameApi,
  GameRules,
  GuessBatchResult,
  GuessOutcome,
  GuessRequest,
  RevealApi,
  SessionConfig,
  SessionSummary,
} from '../shared/api.ts';
import type { SessionSnapshot, SolverEventData } from '../shared/events.ts';
import type { Dictionary } from './dictionary.ts';
import { GameError } from './errors.ts';
import { secureRandomInt, type RandomInt } from './random.ts';
import { Session } from './session.ts';

export interface GameServiceOptions {
  /** Least recently used sessions are dropped beyond this many. */
  maxSessions?: number;
  /** For tests only. */
  random?: RandomInt;
  /** Events retained per session for clients that need to catch up. */
  logCapacity?: number;
}

/** Server-internal notifications, for components that act on the game. */
export interface ServiceObserver {
  boardFinished(sessionId: string, boardId: number, status: 'won' | 'lost'): void;
  sessionClosed(sessionId: string): void;
}

export interface SessionListener {
  /** Something was appended to the log. Read it with readEvents. */
  onChange(): void;
  /** The session was deleted or evicted. */
  onClose(): void;
}

/** In-process implementation of the public API. The HTTP server is a thin wrapper over this. */
export class GameService implements GameApi, RevealApi {
  readonly #dictionary: Dictionary;
  readonly #sessions = new Map<string, Session>();
  readonly #maxSessions: number;
  readonly #random: RandomInt;
  readonly #logCapacity: number | undefined;
  readonly #listeners = new Map<string, Set<SessionListener>>();
  readonly #observers = new Set<ServiceObserver>();
  /** Sessions that must not be evicted, with how many holders each has. */
  readonly #pins = new Map<string, number>();

  constructor(dictionary: Dictionary, options: GameServiceOptions = {}) {
    this.#dictionary = dictionary;
    this.#maxSessions = options.maxSessions ?? 20;
    this.#random = options.random ?? secureRandomInt;
    this.#logCapacity = options.logCapacity;
  }

  async getRules(): Promise<GameRules> {
    return {
      maxBoards: this.#dictionary.answerCapacity,
      commonAnswerCount: this.#dictionary.commonAnswerIds.length,
      validGuessCount: this.#dictionary.words.length,
    };
  }

  async createSession(config: SessionConfig): Promise<SessionSummary> {
    const full = this.#sessions.size >= this.#maxSessions;
    if (full && [...this.#sessions.keys()].every((id) => this.#pins.has(id))) {
      throw new GameError('session_limit', 'Every session slot has a solver job; cancel one first');
    }
    const session = new Session(crypto.randomUUID(), this.#dictionary, config, this.#random, this.#logCapacity);
    this.#sessions.set(session.id, session);
    while (this.#sessions.size > this.#maxSessions) {
      // Prefer dropping a session nobody is watching.
      const older = [...this.#sessions.keys()].filter((id) => id !== session.id && !this.#pins.has(id));
      this.#drop(older.find((id) => !this.#listeners.has(id)) ?? older[0]!);
    }
    return session.summary();
  }

  async getSession(sessionId: string): Promise<SessionSummary> {
    return this.#session(sessionId).summary();
  }

  async getStatuses(sessionId: string): Promise<string> {
    return this.#session(sessionId).statuses();
  }

  async getSnapshot(sessionId: string): Promise<SessionSnapshot> {
    const session = this.#session(sessionId);
    // No await between the two reads, so they describe the same revision.
    return { summary: session.summary(), statuses: session.statuses() };
  }

  async getBoards(sessionId: string, boardIds: number[]): Promise<BoardView[]> {
    if (boardIds.length > LIMITS.boardsPerRead) {
      throw new GameError('invalid_request', `At most ${LIMITS.boardsPerRead} boards per read`);
    }
    const session = this.#session(sessionId);
    return boardIds.map((id) => session.board(id));
  }

  async submitGuesses(sessionId: string, guesses: GuessRequest[]): Promise<GuessBatchResult> {
    if (guesses.length > LIMITS.guessesPerBatch) {
      throw new GameError('invalid_request', `At most ${LIMITS.guessesPerBatch} guesses per batch`);
    }
    const session = this.#session(sessionId);
    const before = session.revision;
    const results = guesses.map(({ boardId, guess, expectedRevision }): GuessOutcome => {
      try {
        return { ok: true, boardId, board: session.guess(boardId, guess, expectedRevision) };
      } catch (error) {
        if (!(error instanceof GameError)) throw error;
        return { ok: false, boardId, error: error.code, message: error.message };
      }
    });
    if (session.revision !== before) {
      this.#notify(sessionId);
      for (const result of results) {
        if (!result.ok || result.board.status === 'active') continue;
        const { boardId, status } = result.board;
        this.#observers.forEach((o) => o.boardFinished(sessionId, boardId, status as 'won' | 'lost'));
      }
    }
    return { results, summary: session.summary() };
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.#drop(sessionId);
  }

  observe(observer: ServiceObserver): () => void {
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  /** Protects a session from eviction until the returned function is called. */
  pin(sessionId: string): () => void {
    this.#session(sessionId);
    this.#pins.set(sessionId, (this.#pins.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      const count = this.#pins.get(sessionId);
      if (released || count === undefined) return;
      released = true;
      if (count === 1) this.#pins.delete(sessionId);
      else this.#pins.set(sessionId, count - 1);
    };
  }

  /** Server side only: how solver jobs report progress. */
  publishSolverEvent(sessionId: string, event: SolverEventData): void {
    this.#session(sessionId).recordSolverEvent(event);
    this.#notify(sessionId);
  }

  /** Follow a session. Returns the function that stops following. */
  subscribe(sessionId: string, listener: SessionListener): () => void {
    this.#session(sessionId);
    let set = this.#listeners.get(sessionId);
    if (!set) this.#listeners.set(sessionId, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.#listeners.get(sessionId) === set) this.#listeners.delete(sessionId);
    };
  }

  listenerCount(sessionId: string): number {
    return this.#listeners.get(sessionId)?.size ?? 0;
  }

  /** Current revision and the events after `after`; `events` is null if a snapshot is needed. */
  readEvents(sessionId: string, after: number, limit: number) {
    const session = this.#session(sessionId);
    return { revision: session.revision, events: session.eventsAfter(after, limit) };
  }

  #notify(sessionId: string): void {
    this.#listeners.get(sessionId)?.forEach((listener) => listener.onChange());
  }

  #drop(sessionId: string): void {
    if (!this.#sessions.delete(sessionId)) return;
    this.#pins.delete(sessionId);
    this.#observers.forEach((o) => o.sessionClosed(sessionId));
    const listeners = this.#listeners.get(sessionId);
    this.#listeners.delete(sessionId);
    listeners?.forEach((listener) => listener.onClose());
  }

  async revealAnswer(sessionId: string, boardId: number): Promise<string> {
    return this.#session(sessionId).revealAnswer(boardId);
  }

  #session(sessionId: string): Session {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new GameError('session_not_found', 'Session not found; it may have expired');
    this.#sessions.delete(sessionId); // re-insert: Map order doubles as LRU order
    this.#sessions.set(sessionId, session);
    return session;
  }
}
