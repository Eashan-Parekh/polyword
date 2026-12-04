import { useEffect, useRef, useState } from 'react';

const COLORS: Record<string, string> = { a: '#3a4150', w: '#3fa66a', l: '#c8505a' };
const TARGET_HEIGHT = 120;

/** One pixel block per board on a single canvas: the whole session at a glance. */
export function StatusMap(props: { statuses: string; selected: number; onSelect: (id: number) => void }) {
  const { statuses, selected, onSelect } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(wrap.current!);
    return () => observer.disconnect();
  }, []);

  const count = statuses.length;
  const cell = Math.max(3, Math.min(14, Math.floor(Math.sqrt((width * TARGET_HEIGHT) / count))));
  const columns = Math.max(1, Math.floor(width / cell));
  const height = Math.ceil(count / columns) * cell;

  useEffect(() => {
    const el = canvas.current!;
    const ratio = window.devicePixelRatio || 1;
    el.width = width * ratio;
    el.height = height * ratio;
    const ctx = el.getContext('2d')!;
    ctx.scale(ratio, ratio);
    const size = cell > 4 ? cell - 1 : cell - 0.5;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = COLORS[statuses[i]!]!;
      ctx.fillRect((i % columns) * cell, Math.floor(i / columns) * cell, size, size);
    }
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.strokeRect((selected % columns) * cell, Math.floor(selected / columns) * cell, size, size);
  }, [statuses, selected, width, height, cell, columns, count]);

  return (
    <div className="status-map" ref={wrap}>
      <canvas
        ref={canvas}
        style={{ width, height }}
        role="img"
        aria-label="Overview of all boards; click a square to open that board"
        onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const column = Math.floor((e.clientX - box.left) / cell);
          const id = Math.floor((e.clientY - box.top) / cell) * columns + column;
          if (column < columns && id >= 0 && id < count) onSelect(id);
        }}
      />
    </div>
  );
}
