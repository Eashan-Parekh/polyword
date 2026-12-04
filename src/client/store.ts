import { useSyncExternalStore } from 'react';
import { LIMITS } from '../shared/api.ts';
import type { BoardStatus, BoardView, GameApi, GuessOutcome, SessionSummary, StatusCode } from '../shared/api.ts';
import type { ChangeFrame, GuessEntry, SessionSnapshot, SolverEventData } from '../shared/events.ts';
import { isSolverEvent } from '../shared/events.ts';
import { decodePattern } from '../shared/feedback.ts';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed';

const nextFrame = (task: () => void): void => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(task);
  else queueMicrotask(task);
};

/**
 * Client-side mirror of one session. Components subscribe to just the slice
 * they draw, so a guess re-renders one board card, not the whole grid.
 *
 * Updates arrive from two directions, in any order: replies to this client's
 * own guesses, and the session's event stream. Both are safe because nothing
 * here can move backwards: a board is replaced only by a higher board revision,
 * a finished board never becomes active, and stream events are applied only in
 * session revision order.
 */
export class GameStore {
  summary: SessionSummary;
  /** One status code per board. */
  statuses: string;
  loadError: string | null = null;
  connection: ConnectionState = 'connecting';
  /** Position in the event stream: every event up to here has been applied. */
  revision: number;

  readonly #api: GameApi;
  readonly #boards = new Map<number, BoardView>();
  readonly #listeners = new Set<() => void>();
  readonly #wanted = new Set<number>();
  readonly #inFlight = new Set<number>();
  /** Boards whose read failed and is waiting to be retried. */
  readonly #failed = new Set<number>();
  readonly #retryDelay: number;
  #nextDelay: number;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Newest board revision seen for boards whose data has not arrived yet. */
  readonly #required = new Map<number, number>();
  readonly #solverListeners = new Set<(event: SolverEventData) => void>();
  readonly #guessListeners = new Set<(entries: readonly GuessEntry[], guessCount: number) => void>();
  readonly #resyncListeners = new Set<() => void>();
  readonly #schedule: (task: () => void) => void;
  #notifyPending = false;

  constructor(api: GameApi, summary: SessionSummary, statuses: string, retryDelayMs = 1000, schedule = nextFrame) {
    this.#schedule = schedule;
    this.revision = summary.revision;
    this.#retryDelay = this.#nextDelay = retryDelayMs;
    this.#api = api;
    this.summary = summary;
    this.statuses = statuses;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  board(boardId: number): BoardView | undefined {
    return this.#boards.get(boardId);
  }

  setConnection(state: ConnectionState): void {
    if (this.connection === state) return;
    this.connection = state;
    this.#emit();
  }

  onSolverEvent(listener: (event: SolverEventData) => void): () => void {
    this.#solverListeners.add(listener);
    return () => this.#solverListeners.delete(listener);
  }

  /** Accepted guesses from the stream, in order (each at most once). */
  onGuesses(listener: (entries: readonly GuessEntry[], guessCount: number) => void): () => void {
    this.#guessListeners.add(listener);
    return () => this.#guessListeners.delete(listener);
  }

  /** Called after a snapshot replaced missed events, solver events among them. */
  onResync(listener: () => void): () => void {
    this.#resyncListeners.add(listener);
    return () => this.#resyncListeners.delete(listener);
  }

  /** Requests made in the same tick are merged into as few reads as possible. */
  ensureBoard(boardId: number): void {
    if (!this.#boards.has(boardId)) this.#request(boardId);
  }

  async submit(boardId: number, guess: string): Promise<GuessOutcome> {
    const expectedRevision = this.#boards.get(boardId)?.revision;
    const { results, summary } = await this.#api.submitGuesses(this.summary.sessionId, [
      { boardId, guess, expectedRevision },
    ]);
    this.apply(results, summary);
    const result = results[0]!;
    if (!result.ok && result.error === 'stale_revision') this.#request(boardId);
    return result;
  }

  /**
   * Folds the reply to our own guesses into the mirror. It never moves the
   * stream position: the same changes will also arrive as events.
   */
  apply(results: GuessOutcome[], summary: SessionSummary): void {
    const statuses = new Map<number, BoardStatus>();
    for (const result of results) {
      if (!result.ok) continue;
      this.#putBoard(result.board);
      statuses.set(result.boardId, result.board.status);
    }
    this.#applyStatuses(statuses, summary.guessCount, summary.wonGuesses);
    this.#emit();
  }

  /**
   * Applies one stream message. Events already applied are ignored. Returns
   * false if events are missing, in which case the caller must resync().
   */
  applyFrame(frame: ChangeFrame): boolean {
    if (frame.sessionId !== this.summary.sessionId) return true;
    const statuses = new Map<number, BoardStatus>();
    let guessCount = this.summary.guessCount;
    let wonGuesses = this.summary.wonGuesses;
    let complete = true;
    let changed = false;
    for (const event of frame.events) {
      if (event.revision <= this.revision) continue;
      if (event.revision !== this.revision + 1) {
        complete = false;
        break;
      }
      this.revision = event.revision;
      changed = true;
      if (isSolverEvent(event)) this.#solverListeners.forEach((listener) => listener(event));
      else if (event.type === 'board.guesses') {
        for (const entry of event.entries) {
          this.#applyFeedback(entry);
          statuses.set(entry.boardId, entry.status);
        }
        guessCount = Math.max(guessCount, event.guessCount);
        wonGuesses = Math.max(wonGuesses, event.wonGuesses);
        this.#guessListeners.forEach((listener) => listener(event.entries, event.guessCount));
      }
    }
    if (changed) {
      this.#applyStatuses(statuses, guessCount, wonGuesses);
      this.#emit();
    }
    return complete;
  }

  /** Catches up from a snapshot after events were missed. */
  async resync(): Promise<void> {
    this.applySnapshot(await this.#api.getSnapshot(this.summary.sessionId));
  }

  applySnapshot({ summary, statuses }: SessionSnapshot): void {
    if (summary.sessionId !== this.summary.sessionId || summary.revision < this.revision) return;
    this.revision = summary.revision;
    const updates = new Map<number, BoardStatus>();
    for (let i = 0; i < statuses.length; i++) {
      if (statuses[i] !== 'a') updates.set(i, statuses[i] === 'w' ? 'won' : 'lost');
    }
    this.#applyStatuses(updates, summary.guessCount, summary.wonGuesses);
    // Any board we hold may have missed guesses. Keep showing it while re-reading.
    for (const boardId of this.#boards.keys()) this.#request(boardId);
    this.#resyncListeners.forEach((listener) => listener());
    this.#emit();
  }

  #applyFeedback(entry: GuessEntry): void {
    const { boardId, boardRevision, guess, pattern, status, attemptsRemaining } = entry;
    const board = this.#boards.get(boardId);
    if (board && boardRevision <= board.revision) return;
    if (board && boardRevision === board.revision + 1) {
      this.#boards.set(boardId, {
        boardId,
        status,
        attemptsRemaining,
        revision: boardRevision,
        guesses: [...board.guesses, { word: guess, pattern, feedback: decodePattern(pattern) }],
      });
    } else if (board || this.#wanted.has(boardId) || this.#inFlight.has(boardId)) {
      // Earlier guesses are unknown, or a read now in flight may predate this one.
      this.#required.set(boardId, boardRevision);
      if (board) this.#request(boardId);
    }
    // Boards nobody has looked at are not stored; they are read when first shown.
  }

  #putBoard(board: BoardView): void {
    const current = this.#boards.get(board.boardId);
    if (!current || board.revision > current.revision) this.#boards.set(board.boardId, board);
    if (board.revision >= (this.#required.get(board.boardId) ?? 0)) this.#required.delete(board.boardId);
  }

  /** A board only ever goes from active to finished, so this is safe to repeat. */
  #applyStatuses(updates: Map<number, BoardStatus>, guessCount: number, wonGuesses = 0): void {
    let codes: string[] | null = null;
    let { won, lost } = this.summary;
    for (const [boardId, status] of updates) {
      if (status === 'active' || this.statuses[boardId] !== 'a') continue;
      codes ??= this.statuses.split('');
      const code: StatusCode = status === 'won' ? 'w' : 'l';
      codes[boardId] = code;
      if (status === 'won') won++;
      else lost++;
    }
    if (codes) this.statuses = codes.join('');
    guessCount = Math.max(guessCount, this.summary.guessCount);
    wonGuesses = Math.max(wonGuesses, this.summary.wonGuesses);
    // Replaced only when something shown changes, to avoid needless re-renders.
    if (codes || guessCount !== this.summary.guessCount || wonGuesses !== this.summary.wonGuesses) {
      const active = this.summary.boardCount - won - lost;
      this.summary = { ...this.summary, active, won, lost, guessCount, wonGuesses };
    }
  }

  #request(boardId: number): void {
    if (this.#inFlight.has(boardId)) return;
    if (this.#wanted.size === 0) queueMicrotask(() => void this.#flush());
    this.#wanted.add(boardId);
  }

  async #flush(): Promise<void> {
    const ids = [...this.#wanted];
    this.#wanted.clear();
    ids.forEach((id) => this.#inFlight.add(id));
    try {
      for (let i = 0; i < ids.length; i += LIMITS.boardsPerRead) {
        const boards = await this.#api.getBoards(this.summary.sessionId, ids.slice(i, i + LIMITS.boardsPerRead));
        for (const board of boards) {
          // A guess may have landed while this read was in flight; never go backwards.
          this.#putBoard(board);
          this.#applyStatuses(new Map([[board.boardId, board.status]]), 0);
          this.#failed.delete(board.boardId);
        }
        if (this.#failed.size === 0) {
          this.loadError = null;
          this.#nextDelay = this.#retryDelay;
        }
        this.#emit();
      }
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : 'Could not load boards';
      // An expired session will never load; anything else is worth retrying.
      if ((error as { code?: string }).code !== 'session_not_found') {
        for (const id of ids) {
          if (!this.#boards.has(id) || this.#required.has(id)) this.#failed.add(id);
        }
        this.#scheduleRetry();
      }
      this.#emit();
    } finally {
      ids.forEach((id) => this.#inFlight.delete(id));
    }
    // Read again anything that changed while its read was on the way.
    for (const id of ids) {
      if (this.#boards.has(id) && this.#required.has(id) && !this.#failed.has(id)) this.#request(id);
    }
  }

  #scheduleRetry(): void {
    if (this.#retryTimer !== null || this.#failed.size === 0) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      // Nothing is watching once the game screen has closed.
      if (this.#listeners.size === 0) return;
      for (const id of this.#failed) {
        if (this.#boards.has(id) && !this.#required.has(id)) this.#failed.delete(id);
        else this.#request(id);
      }
      if (this.#failed.size === 0) {
        this.loadError = null;
        this.#emit();
      }
    }, this.#nextDelay);
    this.#nextDelay = Math.min(this.#nextDelay * 2, 30_000);
  }

  /** Any number of changes before the next frame cause one round of rendering. */
  #emit(): void {
    if (this.#notifyPending) return;
    this.#notifyPending = true;
    this.#schedule(() => {
      this.#notifyPending = false;
      this.#listeners.forEach((listener) => listener());
    });
  }
}

export function useStore<T>(store: GameStore, select: (store: GameStore) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store));
}
