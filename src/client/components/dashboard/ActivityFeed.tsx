import { useMemo, useState } from 'react';
import type { FeedKind, SolverMonitor } from '../../monitor.ts';
import { useThrottled } from '../../useThrottled.ts';

const KINDS: [FeedKind | 'all', string][] = [
  ['all', 'All'],
  ['job', 'Jobs'],
  ['solved', 'Solved'],
  ['lost', 'Lost'],
  ['narrowed', 'Narrowed'],
  ['endgame', 'Endgame'],
];

/** The most recent meaningful events across all boards, newest first, batched and capped by the monitor. */
export function ActivityFeed({ monitor, interval, onSelect }: { monitor: SolverMonitor; interval: number | null; onSelect: (id: number) => void }) {
  const feed = useThrottled(monitor.subscribe, () => monitor.feed, interval);
  const [kind, setKind] = useState<FeedKind | 'all'>('all');
  const [job, setJob] = useState('all');
  const [board, setBoard] = useState('');
  const jobs = useMemo(() => [...new Set(feed.map((e) => e.jobId).filter((id): id is string => !!id))], [feed]);
  const boardFilter = Number(board) >= 1 ? Number(board) - 1 : null;
  const shown = useMemo(
    () =>
      feed
        .filter((e) => (kind === 'all' || e.kind === kind || (kind === 'narrowed' && e.kind === 'eliminated')) && (job === 'all' || e.jobId === job) && (boardFilter === null || e.boardId === boardFilter))
        .slice(-150)
        .reverse(),
    [feed, kind, job, boardFilter],
  );
  return (
    <section className="feed" aria-label="Activity">
      <header className="feed-head">
        <h3>Activity</h3>
        <select aria-label="Filter by kind" value={kind} onChange={(e) => setKind(e.target.value as FeedKind | 'all')}>
          {KINDS.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <select aria-label="Filter by job" value={job} onChange={(e) => setJob(e.target.value)}>
          <option value="all">All jobs</option>
          {jobs.map((id) => (
            <option key={id} value={id}>
              {monitor.jobLabel(id)}
            </option>
          ))}
        </select>
        <input type="number" min={1} aria-label="Filter by board number" placeholder="Board #" value={board} onChange={(e) => setBoard(e.target.value)} />
      </header>
      <ol className="feed-list" aria-live="off">
        {shown.length === 0 && <li className="muted">Nothing yet{feed.length ? ' for this filter' : ''}.</li>}
        {shown.map((entry) => (
          <li key={entry.id} className={`feed-item ${entry.kind}`}>
            <time className="muted">{new Date(entry.at).toLocaleTimeString([], { hour12: false })}</time>
            {entry.boardId !== undefined ? (
              <button className="link" onClick={() => onSelect(entry.boardId!)}>
                {entry.text}
              </button>
            ) : (
              <span>{entry.text}</span>
            )}
          </li>
        ))}
      </ol>
      <small className="muted feed-note">
        Highlights only (at most a few per turn); every guess is on its board. Inspect a board for its full history.
      </small>
    </section>
  );
}
