import { useCallback, useEffect, useMemo, useState } from 'react';
import type { StatusCode } from '../../shared/api.ts';
import { api, ApiError } from '../api.ts';
import { followSession } from '../live.ts';
import { SolverMonitor } from '../monitor.ts';
import { Dashboard } from './dashboard/Dashboard.tsx';
import { useStore, type ConnectionState, type GameStore } from '../store.ts';
import { BoardGrid } from './BoardGrid.tsx';
import { FocusPanel } from './FocusPanel.tsx';
import { JobPanel } from './JobPanel.tsx';
import { StatusMap } from './StatusMap.tsx';

type Filter = 'all' | StatusCode;

const VIEW_KEY = 'polyword.view';

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  closed: 'Ended',
};

const sessionExists = (sessionId: string) =>
  api.getSession(sessionId).then(
    () => true,
    (error: unknown) => {
      if (error instanceof ApiError && error.code === 'session_not_found') return false;
      throw error;
    },
  );

interface Props {
  store: GameStore;
  error: string | null;
  busy: boolean;
  onRestart: () => void;
  onExit: () => void;
}

export function GameScreen({ store, error, busy, onRestart, onExit }: Props) {
  const summary = useStore(store, (s) => s.summary);
  const statuses = useStore(store, (s) => s.statuses);
  const loadError = useStore(store, (s) => s.loadError);
  const connection = useStore(store, (s) => s.connection);
  // The monitor listens before the stream starts, so that it sees every event.
  const [monitor, setMonitor] = useState<SolverMonitor | null>(null);
  useEffect(() => {
    const created = new SolverMonitor(store);
    setMonitor(created);
    const stop = followSession(store, { sessionExists });
    return () => {
      stop();
      created.dispose();
    };
  }, [store]);
  // Remembered for this tab, so that Restart keeps the dashboard open.
  const [view, setViewState] = useState<'play' | 'ai'>(() => {
    try {
      return sessionStorage.getItem(VIEW_KEY) === 'ai' ? 'ai' : 'play';
    } catch {
      return 'play';
    }
  });
  const setView = (next: 'play' | 'ai') => {
    setViewState(next);
    try {
      sessionStorage.setItem(VIEW_KEY, next);
    } catch {
      // Storage unavailable: the choice lasts until the page closes.
    }
  };
  const [selected, setSelected] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  const [jump, setJump] = useState('');
  const [showJobs, setShowJobs] = useState(false);
  const { boardCount, active, won, lost } = summary;

  const visibleIds = useMemo(() => {
    const ids: number[] = [];
    for (let i = 0; i < statuses.length; i++) if (filter === 'all' || statuses[i] === filter) ids.push(i);
    return ids;
  }, [statuses, filter]);

  /** Next board after `from` (wrapping) that is still being played. */
  const nextActive = useCallback(
    (from: number): number | null => {
      let found = statuses.indexOf('a', from + 1);
      if (found === -1) found = statuses.indexOf('a');
      return found === -1 || found === from ? null : found;
    },
    [statuses],
  );

  const tabs: [Filter, string, number][] = [
    ['all', 'All', boardCount],
    ['a', 'Active', active],
    ['w', 'Won', won],
    ['l', 'Lost', lost],
  ];
  const single = boardCount === 1;
  return (
    <div
      className="game"
      // A mouse click must not leave focus on a control, or the next Enter would
      // re-click it instead of submitting. Keyboard (Tab) focus is unaffected.
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest('button, canvas')) return;
        e.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur();
      }}
    >
      <header className="topbar">
        <strong className="brand">Polyword</strong>
        <span className={`connection ${connection}`} role="status">
          {CONNECTION_LABEL[connection]}
        </span>
        <div className="counters" aria-live="polite">
          <span className="counter active">
            <b>{active.toLocaleString()}</b> active
          </span>
          <span className="counter won">
            <b>{won.toLocaleString()}</b> won
          </span>
          <span className="counter lost">
            <b>{lost.toLocaleString()}</b> lost
          </span>
        </div>
        <div className="progress" title={`${won + lost} of ${boardCount} finished`}>
          <i className="won" style={{ width: `${(won / boardCount) * 100}%` }} />
          <i className="lost" style={{ width: `${(lost / boardCount) * 100}%` }} />
        </div>
        <div className="views" role="group" aria-label="View">
          <button className={view === 'play' ? 'chip on' : 'chip'} aria-pressed={view === 'play'} onClick={() => setView('play')}>
            Play
          </button>
          <button className={view === 'ai' ? 'chip on' : 'chip'} aria-pressed={view === 'ai'} onClick={() => setView('ai')}>
            AI dashboard
          </button>
        </div>
        {view === 'play' && (
          <button aria-expanded={showJobs} onClick={() => setShowJobs(!showJobs)}>
            Solver jobs
          </button>
        )}
        <button disabled={busy} onClick={onRestart}>
          Restart
        </button>
        <button onClick={onExit}>Menu</button>
      </header>

      {(error || loadError) && (
        <div className="banner error" role="alert">
          {error ?? loadError}
        </div>
      )}
      {connection === 'closed' && (
        <div className="banner error" role="alert">
          This session was ended on the server (replaced or expired). What you see will not change.
        </div>
      )}
      {active === 0 && (
        <div className="banner done" role="status">
          Session complete: {won.toLocaleString()} won, {lost.toLocaleString()} lost.
          <button className="primary" disabled={busy} onClick={onRestart}>
            Play again
          </button>
        </div>
      )}

      {view === 'ai' && monitor && <Dashboard store={store} monitor={monitor} />}
      {view === 'play' && showJobs && <JobPanel store={store} />}

      {view === 'play' && (
        <div className={single ? 'workspace single' : 'workspace'}>
          {!single && (
            <section className="browser">
              <div className="toolbar">
                <div className="chips">
                  {tabs.map(([key, label, count]) => (
                    <button key={key} className={filter === key ? 'chip on' : 'chip'} onClick={() => setFilter(key)}>
                      {label} <small>{count.toLocaleString()}</small>
                    </button>
                  ))}
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = Number(jump);
                    if (Number.isInteger(n) && n >= 1 && n <= boardCount) {
                      setSelected(n - 1);
                      setFilter('all');
                      setJump('');
                      (document.activeElement as HTMLElement | null)?.blur();
                    }
                  }}
                >
                  <input
                    type="number"
                    min={1}
                    max={boardCount}
                    placeholder="Board #"
                    aria-label="Jump to board number"
                    value={jump}
                    onChange={(e) => setJump(e.target.value)}
                  />
                  <button>Go</button>
                </form>
              </div>
              <StatusMap statuses={statuses} selected={selected} onSelect={setSelected} />
              <BoardGrid
                store={store}
                ids={visibleIds}
                maxAttempts={summary.maxAttempts}
                selected={selected}
                onSelect={setSelected}
              />
            </section>
          )}
          <FocusPanel key={selected} store={store} boardId={selected} nextActive={nextActive} onSelect={setSelected} />
        </div>
      )}
    </div>
  );
}
