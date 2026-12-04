/**
 * Client-side view of solver activity for one session, built only from the
 * public event stream: the latest decision per board, a bounded activity feed,
 * and rates for the dashboard. Nothing here is ever more than the stream said.
 *
 * Memory is bounded: one small record per board that a solver has touched, a
 * feed of at most FEED_LIMIT entries, and a few seconds of rate samples.
 * Full per-board history is fetched on demand by the inspector instead.
 */
import type { DecisionSummary, GuessEntry, SolverEventData } from '../shared/events.ts';
import type { GameStore } from './store.ts';

export const FEED_LIMIT = 400;
/** Most entries one batch of events adds to the feed; the rest are counted in a summary line. */
const PER_BATCH = 6;
const RATE_WINDOW_MS = 5_000;

export interface BoardActivity extends DecisionSummary {
  solverId: string;
  strategy: string;
  /** Order of the last change, for "recently active" sorting. */
  touched: number;
}

export type FeedKind = 'job' | 'solved' | 'lost' | 'narrowed' | 'eliminated' | 'endgame' | 'turn';

export interface FeedEntry {
  id: number;
  at: number;
  kind: FeedKind;
  text: string;
  boardId?: number;
  jobId?: string;
}

export interface JobStats {
  decisions: number;
  computed: number;
  computeMs: number;
  lookahead: number;
}

export class SolverMonitor {
  /** Latest decision per board. */
  readonly boards = new Map<number, BoardActivity>();
  feed: readonly FeedEntry[] = [];
  readonly jobStats = new Map<string, JobStats>();
  /** Bumped on every change; components compare it to decide whether to re-render. */
  version = 0;
  /** Set after a resync: decisions published while disconnected were not seen. */
  incomplete = false;

  readonly #listeners = new Set<() => void>();
  readonly #samples: { at: number; guesses: number }[] = [];
  readonly #jobNumbers = new Map<string, number>();
  #nextFeedId = 1;
  #touch = 0;
  readonly #unsubscribe: (() => void)[];

  constructor(store: GameStore) {
    this.#unsubscribe = [
      store.onSolverEvent((event) => this.#onSolver(event)),
      store.onGuesses((entries, guessCount) => this.#onGuesses(entries, guessCount)),
      store.onResync(() => {
        this.incomplete = true;
        this.#changed();
      }),
    ];
  }

  dispose(): void {
    this.#unsubscribe.forEach((off) => off());
    this.#listeners.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Short label for a job, numbered in the order this client first saw it. */
  jobLabel(jobId: string): string {
    let n = this.#jobNumbers.get(jobId);
    if (n === undefined) this.#jobNumbers.set(jobId, (n = this.#jobNumbers.size + 1));
    return `Job ${n}`;
  }

  /** Accepted guesses per second over the last few seconds, from stream counts. */
  guessesPerSecond(now = Date.now()): number {
    this.#trim(now);
    const first = this.#samples[0];
    const last = this.#samples.at(-1);
    if (!first || !last || last.at === first.at) return 0;
    // Idle since the last sample: the rate decays to zero rather than freezing.
    const span = Math.max(now, last.at) - first.at;
    return span > 0 ? ((last.guesses - first.guesses) * 1000) / span : 0;
  }

  #trim(now: number): void {
    while (this.#samples.length > 1 && now - this.#samples[0]!.at > RATE_WINDOW_MS) this.#samples.shift();
  }

  #onSolver(event: SolverEventData): void {
    const job = this.jobLabel(event.solverId);
    switch (event.type) {
      case 'solver.decisions':
        this.#onDecisions(event.solverId, event.strategy, event.decisions);
        return;
      case 'solver.started':
        this.#add({ kind: 'job', text: `${job} started: ${event.strategy.replace('_', ' ')} on ${count(event.boardCount, 'board')}.`, jobId: event.solverId });
        break;
      case 'solver.paused':
        this.#add({ kind: 'job', text: `${job} paused.`, jobId: event.solverId });
        break;
      case 'solver.resumed':
        this.#add({ kind: 'job', text: `${job} resumed; a new worker rebuilds its boards from their public history.`, jobId: event.solverId });
        break;
      case 'solver.cancelled':
        this.#add({ kind: 'job', text: `${job} cancelled.`, jobId: event.solverId });
        break;
      case 'solver.failed':
        this.#add({ kind: 'job', text: `${job} failed: ${event.failure.replace(/_/g, ' ')}.`, jobId: event.solverId });
        break;
      case 'solver.completed':
        this.#add({ kind: 'job', text: `${job} completed: ${count(event.solved, 'board')} solved, ${event.failed} lost.`, jobId: event.solverId });
        break;
      default:
        return; // progress: shown by the job list, not the feed
    }
    this.#changed();
  }

  #onDecisions(jobId: string, strategy: string, decisions: readonly DecisionSummary[]): void {
    const job = this.jobLabel(jobId);
    const stats = this.jobStats.get(jobId) ?? { decisions: 0, computed: 0, computeMs: 0, lookahead: 0 };
    const highlights: Omit<FeedEntry, 'id' | 'at'>[] = [];
    let skipped = 0;
    for (const d of decisions) {
      const before = this.boards.get(d.boardId);
      this.boards.set(d.boardId, { ...d, solverId: jobId, strategy, touched: ++this.#touch });
      stats.decisions++;
      if (!d.reused) {
        stats.computed++;
        stats.computeMs += d.computeMs;
      }
      if (d.mode === 'lookahead') stats.lookahead++;
      const board = `Board ${(d.boardId + 1).toLocaleString('en-US')}`;
      let entry: Omit<FeedEntry, 'id' | 'at'> | null = null;
      if (d.mode === 'lookahead' && d.winProbability !== null) {
        entry = { kind: 'endgame', text: `${board}: endgame search, ${pct(d.winProbability)} to win in time with ${d.guess.toUpperCase()}.`, boardId: d.boardId, jobId };
      } else if (d.remaining <= 5 && d.remaining > 1 && (before === undefined || before.remaining > 5)) {
        entry = { kind: 'narrowed', text: `${board} narrowed its candidates to ${d.remaining}.`, boardId: d.boardId, jobId };
      } else if (d.eliminated >= 1000) {
        entry = { kind: 'eliminated', text: `${board} eliminated ${d.eliminated.toLocaleString('en-US')} candidates.`, boardId: d.boardId, jobId };
      }
      if (entry && highlights.length < PER_BATCH) highlights.push(entry);
      else if (entry) skipped++;
    }
    this.jobStats.set(jobId, stats);
    const computed = decisions.filter((d) => !d.reused);
    const ms = computed.reduce((sum, d) => sum + d.computeMs, 0);
    this.#add({
      kind: 'turn',
      text: `${job} chose ${count(decisions.length, 'guess', 'guesses')} (${computed.length} computed in ${ms.toFixed(0)} ms, ${decisions.length - computed.length} reused from boards in the same position).`,
      jobId,
    });
    highlights.forEach((h) => this.#add(h));
    if (skipped) this.#add({ kind: 'narrowed', text: `…and ${skipped} more boards made notable progress.`, jobId });
    this.#changed();
  }

  #onGuesses(entries: readonly GuessEntry[], guessCount: number): void {
    let solved = 0;
    for (const e of entries) {
      const board = `Board ${(e.boardId + 1).toLocaleString('en-US')}`;
      const activity = this.boards.get(e.boardId);
      if (activity) activity.touched = ++this.#touch;
      if (e.status === 'won') {
        if (solved++ < PER_BATCH) {
          this.#add({ kind: 'solved', text: `${board} was solved in ${count(e.boardRevision, 'guess', 'guesses')}: ${e.guess.toUpperCase()}.`, boardId: e.boardId, jobId: activity?.solverId });
        }
      } else if (e.status === 'lost') {
        this.#add({ kind: 'lost', text: `${board} ran out of attempts.`, boardId: e.boardId, jobId: activity?.solverId });
      }
    }
    if (solved > PER_BATCH) this.#add({ kind: 'solved', text: `…and ${solved - PER_BATCH} more boards solved.` });
    const now = Date.now();
    this.#samples.push({ at: now, guesses: guessCount });
    this.#trim(now);
    this.#changed();
  }

  #add(entry: Omit<FeedEntry, 'id' | 'at'>): void {
    const next = [...this.feed, { ...entry, id: this.#nextFeedId++, at: Date.now() }];
    this.feed = next.length > FEED_LIMIT ? next.slice(next.length - FEED_LIMIT) : next;
  }

  #changed(): void {
    this.version++;
    this.#listeners.forEach((listener) => listener());
  }
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const pct = (p: number) => `${(100 * p).toFixed(p >= 0.9995 ? 0 : 1)}%`;
