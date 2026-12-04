import type { EventData, SessionEvent } from '../shared/events.ts';

/**
 * The most recent events of one session, in a ring buffer. Revisions start at 1
 * and have no gaps, so a reader can resume from any retained revision.
 */
export class EventLog {
  readonly capacity: number;
  readonly #ring: SessionEvent[] = [];
  #revision = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get revision(): number {
    return this.#revision;
  }

  append(data: EventData): void {
    const revision = ++this.#revision;
    this.#ring[(revision - 1) % this.capacity] = Object.freeze({ ...data, revision });
  }

  /**
   * Up to `limit` events following revision `after`, or null if that point
   * cannot be resumed from (too old, or ahead of this log).
   */
  after(after: number, limit: number): SessionEvent[] | null {
    if (after > this.#revision || after < this.#revision - this.capacity) return null;
    const events: SessionEvent[] = [];
    const last = Math.min(this.#revision, after + limit);
    for (let r = after + 1; r <= last; r++) events.push(this.#ring[(r - 1) % this.capacity]!);
    return events;
  }
}
