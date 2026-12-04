import { useCallback, useEffect, useRef, useState } from 'react';
import { TERMINAL_STATES, type JobList } from '../../../shared/jobs.ts';
import { api } from '../../api.ts';
import type { SolverMonitor } from '../../monitor.ts';
import type { GameStore } from '../../store.ts';
import { DISPLAY_INTERVAL, useThrottled, useTick, type DisplayRate } from '../../useThrottled.ts';
import { ActivityFeed } from './ActivityFeed.tsx';
import { AiGrid } from './AiGrid.tsx';
import { Controls } from './Controls.tsx';
import { Inspector } from './Inspector.tsx';

const RATES: [DisplayRate, string][] = [
  ['live', 'Live'],
  ['fast', '4 / s'],
  ['slow', '1 / s'],
  ['paused', 'Paused'],
];

/**
 * The AI monitoring view. Everything it shows comes from the session's public
 * event stream (via the store and the monitor) and from public API reads.
 */
export function Dashboard({ store, monitor }: { store: GameStore; monitor: SolverMonitor }) {
  const [rate, setRate] = useState<DisplayRate>('live');
  const interval = DISPLAY_INTERVAL[rate];
  const [selected, setSelected] = useState<number | null>(null);
  const jobs = useJobs(store, monitor);

  return (
    <div className="dash">
      <Metrics store={store} monitor={monitor} jobs={jobs.list} interval={interval} />
      <div className="dash-bar">
        <Controls store={store} monitor={monitor} jobs={jobs.list} refresh={jobs.refresh} />
        <div className="rate" role="group" aria-label="Display update rate">
          <span className="muted">Display</span>
          {RATES.map(([key, label]) => (
            <button key={key} className={rate === key ? 'chip on' : 'chip'} aria-pressed={rate === key} onClick={() => setRate(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="dash-main">
        <AiGrid store={store} monitor={monitor} interval={interval} selected={selected} onSelect={setSelected} />
        <aside className="dash-side">
          <Inspector store={store} monitor={monitor} boardId={selected} interval={interval} onClose={() => setSelected(null)} />
          <ActivityFeed monitor={monitor} interval={interval} onSelect={setSelected} />
        </aside>
      </div>
    </div>
  );
}

/** The job list, re-read when the stream reports job activity (at most every 400 ms) and every second while jobs run. */
function useJobs(store: GameStore, monitor: SolverMonitor) {
  const { sessionId } = store.summary;
  const [list, setList] = useState<JobList | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.listJobs(sessionId);
      if (mine === latest.current) setList(next);
    } catch {
      // Shown as stale; the next refresh retries.
    }
  }, [sessionId]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = null;
        void refresh();
      }, 400);
    };
    const offs = [store.onSolverEvent(soon), store.onResync(soon)];
    void refresh();
    return () => {
      offs.forEach((off) => off());
      if (timer) clearTimeout(timer);
    };
  }, [store, monitor, refresh]);
  const running = list?.jobs.some((j) => j.state === 'running' || j.state === 'queued') ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [running, refresh]);
  return { list, refresh };
}

function Metrics({ store, monitor, jobs, interval }: { store: GameStore; monitor: SolverMonitor; jobs: JobList | null; interval: number | null }) {
  const summary = useThrottled(store.subscribe, () => store.summary, interval);
  useThrottled(monitor.subscribe, () => monitor.version, interval);
  const now = useTick(interval);
  const { boardCount, active, won, lost, guessCount, wonGuesses } = summary;
  const finished = won + lost;
  const live = jobs?.jobs.filter((j) => !TERMINAL_STATES.includes(j.state)) ?? [];
  const solving = live.filter((j) => j.state === 'running').reduce((sum, j) => sum + j.pending, 0);
  const starts = jobs?.jobs.map((j) => j.startedAt).filter((t): t is number => t !== null) ?? [];
  const anyRunning = live.some((j) => j.state === 'running');
  const ends = jobs?.jobs.map((j) => j.finishedAt ?? (j.state === 'running' ? now : j.startedAt)).filter((t): t is number => t !== null) ?? [];
  const elapsed = starts.length ? (anyRunning ? now : Math.max(...ends)) - Math.min(...starts) : 0;
  const speed = monitor.guessesPerSecond(now);
  const solver = jobs?.solver;
  const stats = [...monitor.jobStats.values()];
  const computed = stats.reduce((s, j) => s + j.computed, 0);
  const ms = stats.reduce((s, j) => s + j.computeMs, 0);

  const tiles: [string, string, string?][] = [
    ['Boards', boardCount.toLocaleString()],
    ['Being solved', solving.toLocaleString(), 'held by running jobs'],
    ['Solved', won.toLocaleString()],
    ['Failed', lost.toLocaleString()],
    ['Success rate', finished ? `${((100 * won) / finished).toFixed(2)}%` : '–', `of ${finished.toLocaleString()} finished`],
    ['Avg guesses', won ? (wonGuesses / won).toFixed(3) : '–', 'solved boards'],
    ['Guesses', guessCount.toLocaleString()],
    ['Speed', `${Math.round(speed).toLocaleString()}/s`, 'guesses, last 5 s'],
    ['Elapsed', formatDuration(elapsed), anyRunning ? 'running' : 'since first job started'],
    ['Active jobs', live.length.toLocaleString(), `${live.filter((j) => j.state === 'running').length} running`],
    ['Workers', solver ? `${solver.running} / ${solver.maxRunning}` : '–', solver ? `${Math.round((100 * solver.running) / solver.maxRunning)}% in use` : ''],
    ['Decision time', computed ? `${(ms / computed).toFixed(1)} ms` : '–', `avg over ${computed.toLocaleString()} computed`],
  ];
  return (
    <section className="metrics" aria-label="Solver metrics">
      {tiles.map(([label, value, note]) => (
        <div className="metric" key={label}>
          <span className="metric-label">{label}</span>
          <b className="metric-value">{value}</b>
          {note && <small className="muted">{note}</small>}
        </div>
      ))}
      <div className="metric wide">
        <span className="metric-label">Progress</span>
        <div className="progress">
          <i className="won" style={{ width: `${(won / boardCount) * 100}%` }} />
          <i className="lost" style={{ width: `${(lost / boardCount) * 100}%` }} />
        </div>
        <small className="muted">
          {active.toLocaleString()} active{monitor.incomplete ? ' · reconnected: activity during the gap is summarised in the counters only' : ''}
        </small>
      </div>
    </section>
  );
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
