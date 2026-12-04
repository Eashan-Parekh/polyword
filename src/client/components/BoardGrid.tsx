import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore, type GameStore } from '../store.ts';

const CARD_WIDTH = 128;
const GAP = 10;
const OVERSCAN_ROWS = 2;

interface Props {
  store: GameStore;
  ids: number[];
  maxAttempts: number;
  selected: number;
  onSelect: (id: number) => void;
}

/** Windowed grid: only the rows on screen (plus a small margin) exist in the DOM. */
export function BoardGrid({ store, ids, maxAttempts, selected, onSelect }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ width: 0, height: 0, top: 0 });
  const rowHeight = 36 + maxAttempts * 22 + GAP;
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

  // Keep the selected board in view when it is chosen from elsewhere.
  useEffect(() => {
    const el = scroller.current!;
    const index = ids.indexOf(selected);
    if (index === -1 || view.width === 0) return;
    const top = Math.floor(index / columns) * rowHeight;
    if (top < el.scrollTop || top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top;
    // Deliberately not re-run when ids change: finishing a board must not yank the scroll position.
  }, [selected, columns, view.width === 0]);

  const cards = [];
  for (let i = first * columns; i < Math.min(last * columns, ids.length); i++) {
    const id = ids[i]!;
    cards.push(
      <BoardCard
        key={id}
        store={store}
        boardId={id}
        maxAttempts={maxAttempts}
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
  boardId: number;
  maxAttempts: number;
  selected: boolean;
  x: number;
  y: number;
  onSelect: (id: number) => void;
}

const BoardCard = memo(function BoardCard({ store, boardId, maxAttempts, selected, x, y, onSelect }: CardProps) {
  const board = useStore(store, (s) => s.board(boardId));
  useEffect(() => store.ensureBoard(boardId), [store, boardId]);
  const status = board?.status ?? 'loading';

  return (
    <button
      className={`card ${status}${selected ? ' selected' : ''}`}
      style={{ transform: `translate(${x}px, ${y}px)`, width: CARD_WIDTH }}
      aria-label={`Board ${boardId + 1}, ${status}`}
      aria-pressed={selected}
      onClick={() => onSelect(boardId)}
    >
      <span className="card-head">
        <span>#{boardId + 1}</span>
        <span className="badge">{status === 'active' ? `${board!.attemptsRemaining} left` : status}</span>
      </span>
      {Array.from({ length: maxAttempts }, (_, row) => {
        const guess = board?.guesses[row];
        return (
          <span className="mini-row" key={row}>
            {Array.from({ length: 5 }, (_, i) => (
              <span key={i} className={guess ? `mini ${guess.feedback[i]}` : 'mini'}>
                {guess?.word[i]}
              </span>
            ))}
          </span>
        );
      })}
    </button>
  );
});
