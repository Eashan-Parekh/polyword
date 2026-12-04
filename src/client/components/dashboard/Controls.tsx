import { useState } from 'react';
import {
  DEFAULT_STRATEGY,
  JOB_LIMITS,
  STRATEGIES,
  TERMINAL_STATES,
  type BoardSelection,
  type JobAction,
  type JobInfo,
  type JobList,
  type StrategyName,
} from '../../../shared/jobs.ts';
import { api } from '../../api.ts';
import type { SolverMonitor } from '../../monitor.ts';
import type { GameStore } from '../../store.ts';
import { formatDuration } from './Dashboard.tsx';

type Scope = 'unassigned' | 'range';

interface Props {
  store: GameStore;
  monitor: SolverMonitor;
  jobs: JobList | null;
  refresh: () => Promise<void>;
}

/** Start jobs, set worker concurrency, and control or inspect each job. */
export function Controls({ store, monitor, jobs, refresh }: Props) {
  const { sessionId, boardCount } = store.summary;
  const [strategy, setStrategy] = useState<StrategyName>(DEFAULT_STRATEGY);
  const [scope, setScope] = useState<Scope>('unassigned');
  const [first, setFirst] = useState('1');
  const [count, setCount] = useState(String(boardCount));
  const [batch, setBatch] = useState(String(JOB_LIMITS.defaultBatchSize));
  const [delay, setDelay] = useState('0');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);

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
      const boards: BoardSelection =
        scope === 'range' ? { range: { first: Number(first) - 1, count: Number(count) } } : { unassigned: { count: Number(count) } };
      const job = await api.createJob(sessionId, { boards, strategy, batchSize: Number(batch), delayMs: Number(delay) });
      await api.jobAction(sessionId, job.jobId, 'start');
    });
  const act = (job: JobInfo, action: JobAction) => run(() => api.jobAction(sessionId, job.jobId, action));
  const solver = jobs?.solver;

  return (
    <section className="controls" aria-label="Solver controls">
      <form
        className="start-form"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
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
          Boards
          <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
            <option value="unassigned">Next unassigned</option>
            <option value="range">Range from</option>
          </select>
        </label>
        {scope === 'range' && (
          <input type="number" aria-label="First board" min={1} max={boardCount} value={first} onChange={(e) => setFirst(e.target.value)} />
        )}
        <input type="number" aria-label="Number of boards" min={1} max={boardCount} value={count} onChange={(e) => setCount(e.target.value)} />
        <label title="Boards per turn sent to the worker">
          Batch
          <input type="number" min={1} max={JOB_LIMITS.maxBatchSize} value={batch} onChange={(e) => setBatch(e.target.value)} />
        </label>
        <label title="Deliberately slows the solver itself; 0 solves as fast as possible">
          Pause/turn ms
          <input type="number" min={0} max={JOB_LIMITS.maxDelayMs} value={delay} onChange={(e) => setDelay(e.target.value)} />
        </label>
        <button className="primary" disabled={busy || !solver?.available}>
          Start solving
        </button>
        <label title="Sandboxed worker processes allowed at once, across all sessions">
          Workers
          <select
            value={solver?.maxRunning ?? 2}
            disabled={!solver}
            onChange={(e) => void run(() => api.setConcurrency(Number(e.target.value)))}
          >
            {Array.from({ length: solver?.maxWorkers ?? JOB_LIMITS.maxWorkers }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </form>
      {solver && !solver.available && <p className="error">{solver.reason}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="job-list">
        {jobs?.jobs.length === 0 && <span className="muted">No jobs yet. Choose a strategy and start solving.</span>}
        {jobs?.jobs.map((job) => {
          const stats = monitor.jobStats.get(job.jobId);
          const finished = job.solved + job.failed;
          return (
            <div className="job-row" key={job.jobId} data-state={job.state}>
              <button className="link" aria-expanded={open === job.jobId} onClick={() => setOpen(open === job.jobId ? null : job.jobId)}>
                {monitor.jobLabel(job.jobId)}
              </button>
              <span className={`state ${job.state}`}>{job.state}</span>
              <span className="muted">{STRATEGIES[job.strategy]}</span>
              <progress max={job.total} value={finished} aria-label="Boards finished" />
              <span className="num">
                {finished.toLocaleString()}/{job.total.toLocaleString()}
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
              {open === job.jobId && (
                <dl className="job-details">
                  <dt>Boards</dt>
                  <dd>
                    {job.total.toLocaleString()} assigned, {job.pending.toLocaleString()} still held, {job.solved.toLocaleString()} solved,{' '}
                    {job.failed.toLocaleString()} lost
                  </dd>
                  <dt>Guesses</dt>
                  <dd>
                    {job.guesses.toLocaleString()}
                    {job.solved ? ` (${(job.guesses / Math.max(1, finished)).toFixed(2)} per finished board)` : ''}
                  </dd>
                  <dt>Running time</dt>
                  <dd>
                    {formatDuration(job.activeMs)}
                    {job.activeMs > 0 ? `, ${Math.round((job.guesses * 1000) / job.activeMs).toLocaleString()} guesses/s` : ''}
                  </dd>
                  <dt>Decisions seen</dt>
                  <dd>
                    {stats
                      ? `${stats.decisions.toLocaleString()} (${stats.computed.toLocaleString()} computed, avg ${(stats.computeMs / Math.max(1, stats.computed)).toFixed(1)} ms; ${stats.lookahead.toLocaleString()} by lookahead search)`
                      : 'none on this page yet'}
                  </dd>
                  <dt>Settings</dt>
                  <dd>
                    batch {job.batchSize}, pause {job.delayMs} ms, seed {job.seed}
                  </dd>
                  {job.failure && (
                    <>
                      <dt>Failure</dt>
                      <dd>{job.failure.replace(/_/g, ' ')}</dd>
                    </>
                  )}
                </dl>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
