import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SolverMonitor } from '../../monitor.ts';
import type { GameStore } from '../../store.ts';
import { useThrottled } from '../../useThrottled.ts';

const CARD_WIDTH = 150;
const GAP = 10;
const OVERSCAN_ROWS = 2;

type Filter = 'all' | 'a' | 'w' | 'l' | 'solver';
type Sort = 'id' | 'fewest' | 'most' | 'recent';

const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['a', 'Active'],
  ['w', 'Solved'],
  ['l', 'Failed'],
  ['solver', 'Touched by AI'],
];

interface Props {
  store: GameStore;
  monitor: SolverMonitor;
  interval: number | null;
  selected: number | null;
  onSelect: (id: number) => void;
}

/**
 * Every board as a live mini Wordle, windowed: only the rows on screen exist
 * in the DOM, and each card re-renders only when its own board or its own
 * solver record changes (at most at the display rate).
 */
export function AiGrid({ store, monitor, interval, selected, onSelect }: Props) {
  const statuses = useThrottled(store.subscribe, () => store.statuses, interval);
  // Sorting by solver data needs a refresh when it changes; at most once a second, so cards do not jump about.
  const version = useThrottled(monitor.subscribe, () => monitor.version, interval === null ? null : Math.max(interval, 1000));
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('id');
  const [search, setSearch] = useState('');
  const maxAttempts = store.summary.maxAttempts;

  const ids = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < statuses.length; i++) {
      if (filter === 'all' || statuses[i] === filter || (filter === 'solver' && monitor.boards.has(i))) out.push(i);
    }
    const left = (id: number) => (statuses[id] === 'a' ? (monitor.boards.get(id)?.remaining ?? Infinity) : -1);
    if (sort === 'fewest') out.sort((a, b) => left(a) - left(b) || a - b);
    if (sort === 'most') out.sort((a, b) => left(b) - left(a) || a - b);
    if (sort === 'recent') out.sort((a, b) => (monitor.boards.get(b)?.touched ?? 0) - (monitor.boards.get(a)?.touched ?? 0) || a - b);
    return out;
    // `version` stands for the monitor's contents.
  }, [statuses, filter, sort, version, monitor]);

  const counts = useMemo(() => {
    let a = 0, w = 0, l = 0;
    for (let i = 0; i < statuses.length; i++) {
      const c = statuses[i];
      if (c === 'a') a++;
      else if (c === 'w') w++;
      else l++;
    }
    return { all: statuses.length, a, w, l, solver: monitor.boards.size };
  }, [statuses, version, monitor]);

  return (
    <section className="ai-grid" aria-label="Boards">
      <div className="toolbar">
        <div className="chips">
          {FILTERS.map(([key, label]) => (
            <button key={key} className={filter === key ? 'chip on' : 'chip'} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label} <small>{counts[key].toLocaleString()}</small>
            </button>
          ))}
        </div>
        <label className="sort">
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="id">Board number</option>
            <option value="fewest">Fewest candidates</option>
            <option value="most">Most candidates</option>
            <option value="recent">Recently active</option>
          </select>
        </label>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(search);
            if (Number.isInteger(n) && n >= 1 && n <= statuses.length) {
              setFilter('all');
              setSort('id');
              onSelect(n - 1);
              setSearch('');
            }
          }}
        >
          <input
            type="number"
            min={1}
            max={statuses.length}
            placeholder="Board #"
            aria-label="Find board by number"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button>Find</button>
        </form>
      </div>
      <Window store={store} monitor={monitor} ids={ids} maxAttempts={maxAttempts} interval={interval} selected={selected} onSelect={onSelect} />
    </section>
  );
}

function Window(props: { store: GameStore; monitor: SolverMonitor; ids: number[]; maxAttempts: number; interval: number | null; selected: number | null; onSelect: (id: number) => void }) {
  const { store, monitor, ids, maxAttempts, interval, selected, onSelect } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ width: 0, height: 0, top: 0 });
  const rowHeight = 52 + maxAttempts * 22 + GAP;
  const columns = Math.max(1, Math.floor((view.width + GAP) / (CARD_WIDTH + GAP)));
  const rows = Math.ceil(ids.length / columns);
  const first = Math.max(0, Math.floor(view.top / rowHeight) - OVERSCAN_ROWS);
  const last = Math.min(rows, Math.ceil((view.top + view.height) / rowHeight) + OVERSCAN_ROWS);

  const measure = () => {
    const el = scroller.current!;
    setView({ width: el.clientWidth, height: el.clientHeight, top: el.scrollTop });
  };
  useLayoutEffect(() => {
    const observer = new ResizeObserver(measure);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, []);
  // Bring a board chosen elsewhere (search, feed, overview) into view.
  useEffect(() => {
    if (selected === null || view.width === 0) return;
    const index = ids.indexOf(selected);
    if (index === -1) return;
    const el = scroller.current!;
    const top = Math.floor(index / columns) * rowHeight;
    if (top < el.scrollTop || top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top;
  }, [selected, columns, view.width === 0]);

  const cards = [];
  for (let i = first * columns; i < Math.min(last * columns, ids.length); i++) {
    const id = ids[i]!;
    cards.push(
      <AiCard
        key={id}
        store={store}
        monitor={monitor}
        boardId={id}
        maxAttempts={maxAttempts}
        interval={interval}
        selected={id === selected}
        x={(i % columns) * (CARD_WIDTH + GAP)}
        y={Math.floor(i / columns) * rowHeight}
        onSelect={onSelect}
      />,
    );
  }
  return (
    <div className="grid-scroll" ref={scroller} onScroll={measure}>
      {ids.length === 0 && <p className="muted empty">No boards in this view.</p>}
      <div className="grid-canvas" style={{ height: rows * rowHeight }}>
        {cards}
      </div>
    </div>
  );
}

interface CardProps {
  store: GameStore;
  monitor: SolverMonitor;
  boardId: number;
  maxAttempts: number;
  interval: number | null;
  selected: boolean;
  x: number;
  y: number;
  onSelect: (id: number) => void;
}

const AiCard = memo(function AiCard({ store, monitor, boardId, maxAttempts, interval, selected, x, y, onSelect }: CardProps) {
  const board = useThrottled(store.subscribe, () => store.board(boardId), interval);
  const activity = useThrottled(monitor.subscribe, () => monitor.boards.get(boardId), interval);
  // Snapshot of the touch counter, so that a fresh change can be highlighted.
  const touched = activity?.touched;
  useEffect(() => store.ensureBoard(boardId), [store, boardId]);
  const status = board?.status ?? 'loading';
  const used = board?.revision ?? 0;
  const left = status === 'active' ? activity && activity.boardRevision >= used - 1 ? candidatesLabel(activity.remaining, activity.boardRevision === used) : '' : '';

  return (
    <button
      className={`card ai ${status}${selected ? ' selected' : ''}`}
      style={{ transform: `translate(${x}px, ${y}px)`, width: CARD_WIDTH }}
      aria-label={`Board ${boardId + 1}, ${status}`}
      aria-pressed={selected}
      onClick={() => onSelect(boardId)}
    >
      <span className="card-head">
        <span>#{(boardId + 1).toLocaleString()}</span>
        <span className="badge">
          {status === 'active' ? `${used}/${maxAttempts}` : status === 'won' ? `solved in ${used}` : status}
        </span>
      </span>
      {Array.from({ length: maxAttempts }, (_, row) => {
        const guess = board?.guesses[row];
        const current = status === 'active' && row === used;
        return (
          <span className={current ? 'mini-row current' : 'mini-row'} key={row}>
            {Array.from({ length: 5 }, (_, i) => (
              <span key={i} className={guess ? `mini ${guess.feedback[i]}` : 'mini'}>
                {guess?.word[i]}
              </span>
            ))}
          </span>
        );
      })}
      <span className="card-foot" key={touched}>
        {status === 'active' ? (left || <span className="muted">not started</span>) : status === 'won' ? 'solved' : status === 'lost' ? 'out of attempts' : ''}
      </span>
    </button>
  );
});

/** Candidate count as last reported by the solver. If feedback has arrived since, it is the count before that feedback. */
function candidatesLabel(remaining: number, current: boolean): string {
  return current ? `${remaining.toLocaleString()} candidates` : `${remaining.toLocaleString()} before last guess`;
}
