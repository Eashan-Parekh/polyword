import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_STRATEGY, STRATEGIES, TERMINAL_STATES, type JobAction, type JobInfo, type JobList, type StrategyName } from '../../shared/jobs.ts';
import { api } from '../api.ts';
import { useStore, type GameStore } from '../store.ts';

const REFRESH_MS = 200;

/** Job controls and status. It re-reads the job list whenever the stream reports solver activity. */
export function JobPanel({ store }: { store: GameStore }) {
  const { sessionId, boardCount } = useStore(store, (s) => s.summary);
  const connection = useStore(store, (s) => s.connection);
  const [list, setList] = useState<JobList | null>(null);
  const [error, setError] = useState('');
  const [first, setFirst] = useState('1');
  const [count, setCount] = useState(String(Math.min(boardCount, 100)));
  const [delay, setDelay] = useState('500');
  const [strategy, setStrategy] = useState<StrategyName>(DEFAULT_STRATEGY);
  const [busy, setBusy] = useState(false);
  /** Only the reply to the newest request is shown, so a slow one cannot undo a later one. */
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.listJobs(sessionId);
      if (mine === latest.current) setList(next);
    } catch (e) {
      if (mine === latest.current) setError(e instanceof Error ? e.message : 'Could not load jobs');
    }
  }, [sessionId]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = null;
        void refresh();
      }, REFRESH_MS);
    };
    const offEvents = store.onSolverEvent(soon);
    const offResync = store.onResync(soon);
    return () => {
      offEvents();
      offResync();
      if (timer) clearTimeout(timer);
    };
  }, [store, refresh]);

  // On opening, and again after a reconnect.
  useEffect(() => void refresh(), [refresh, connection]);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const start = () =>
    run(async () => {
      const job = await api.createJob(sessionId, {
        boards: { range: { first: Number(first) - 1, count: Number(count) } },
        delayMs: Number(delay),
        strategy,
      });
      await api.jobAction(sessionId, job.jobId, 'start');
    });

  const act = (job: JobInfo, action: JobAction) => run(() => api.jobAction(sessionId, job.jobId, action));

  return (
    <section className="jobs" aria-label="Solver jobs">
      <strong>AI solver.</strong>{' '}
      <span className="muted">
        It plays real guesses on the boards you assign and learns only from their feedback. Its guesses use up attempts.
      </span>
      {list && !list.solver.available && <p className="error">{list.solver.reason}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <label>
          From board
          <input type="number" min={1} max={boardCount} value={first} onChange={(e) => setFirst(e.target.value)} />
        </label>
        <label>
          Boards
          <input type="number" min={1} max={boardCount} value={count} onChange={(e) => setCount(e.target.value)} />
        </label>
        <label>
          Strategy
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as StrategyName)}>
            {(Object.keys(STRATEGIES) as StrategyName[]).map((name) => (
              <option key={name} value={name}>
                {STRATEGIES[name]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Pause between turns (ms)
          <input type="number" min={0} max={10000} value={delay} onChange={(e) => setDelay(e.target.value)} />
        </label>
        <button className="primary" disabled={busy || !list?.solver.available}>
          Start job
        </button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {list?.jobs.length === 0 && <p className="muted">No jobs yet.</p>}
      {list?.jobs.map((job, i) => (
        <div className="job" key={job.jobId} data-state={job.state}>
          <span title={STRATEGIES[job.strategy]}>
            Job {i + 1} <span className="muted">{job.strategy.replace('_', ' ')}</span>
          </span>
          <b>{job.state}</b>
          <progress max={job.total} value={job.solved + job.failed} aria-label="Boards finished" />
          <span className="muted">
            {job.solved + job.failed} of {job.total} finished ({job.solved} won, {job.failed} lost), {job.guesses}{' '}
            guesses{job.failure ? `. Reason: ${job.failure.replace(/_/g, ' ')}` : ''}
          </span>
          <span className="job-actions">
            {(job.state === 'running' || job.state === 'queued') && (
              <button disabled={busy} onClick={() => void act(job, 'pause')}>
                Pause
              </button>
            )}
            {job.state === 'paused' && (
              <button disabled={busy} onClick={() => void act(job, 'resume')}>
                Resume
              </button>
            )}
            {job.state === 'created' && (
              <button disabled={busy} onClick={() => void act(job, 'start')}>
                Start
              </button>
            )}
            {!TERMINAL_STATES.includes(job.state) && job.state !== 'cancelling' && (
              <button disabled={busy} onClick={() => void act(job, 'cancel')}>
                Cancel
              </button>
            )}
          </span>
        </div>
      ))}
    </section>
  );
}
