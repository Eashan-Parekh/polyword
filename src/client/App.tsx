import { useCallback, useEffect, useState } from 'react';
import type { GameRules, SessionConfig, SessionSummary } from '../shared/api.ts';
import { TERMINAL_STATES } from '../shared/jobs.ts';
import { api, ApiError } from './api.ts';
import { GameScreen } from './components/GameScreen.tsx';
import { SetupScreen } from './components/SetupScreen.tsx';
import { GameStore } from './store.ts';

const SAVED_KEY = 'polyword.sessionId';

async function openStore(sessionId: string): Promise<GameStore> {
  const { summary, statuses } = await api.getSnapshot(sessionId);
  return new GameStore(api, summary, statuses);
}

export function App() {
  const [rules, setRules] = useState<GameRules | null>(null);
  const [store, setStore] = useState<GameStore | null>(null);
  const [saved, setSaved] = useState<SessionSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }, []);

  /** Loads the rules and, if the server still has it, the last session. */
  const connect = useCallback(
    () =>
      run(async () => {
        setRules(await api.getRules());
        const id = localStorage.getItem(SAVED_KEY);
        if (!id) return;
        try {
          setSaved(await api.getSession(id));
        } catch (e) {
          if (!(e instanceof ApiError && e.code === 'session_not_found')) throw e;
          localStorage.removeItem(SAVED_KEY);
          setSaved(null);
        }
      }),
    [run],
  );

  useEffect(() => void connect(), [connect]);

  const forgetSaved = () => {
    localStorage.removeItem(SAVED_KEY);
    setSaved(null);
  };

  /** The server's current view of a session, or null if it no longer exists. */
  const lookUp = async (sessionId: string): Promise<SessionSummary | null> => {
    try {
      return await api.getSession(sessionId);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'session_not_found') return null;
      throw e;
    }
  };

  const start = (config: SessionConfig) =>
    run(async () => {
      const previousId = store?.summary.sessionId ?? saved?.sessionId;
      const previous = previousId ? await lookUp(previousId) : null;
      // Starting replaces the previous session, so ask if it holds unfinished work.
      const hasJobs =
        previous &&
        (await api.listJobs(previous.sessionId)).jobs.some((job) => !TERMINAL_STATES.includes(job.state));
      if (previous && previous.active > 0 && (previous.guessCount > 0 || hasJobs)) {
        const boards = `${previous.boardCount.toLocaleString()} ${previous.boardCount === 1 ? 'board' : 'boards'}`;
        if (!window.confirm(`Discard your unfinished session (${boards}) and start a new one?`)) return;
      }
      const summary = await api.createSession(config);
      setStore(await openStore(summary.sessionId));
      localStorage.setItem(SAVED_KEY, summary.sessionId);
      setSaved(null);
      if (previous) void api.deleteSession(previous.sessionId).catch(() => {});
    });

  const resume = () =>
    run(async () => {
      const current = await lookUp(saved!.sessionId);
      if (!current) {
        forgetSaved();
        throw new Error('That session has expired and can no longer be resumed.');
      }
      setStore(await openStore(current.sessionId));
    });

  const exit = () => {
    setSaved(store!.summary);
    setStore(null);
    setError(null);
  };

  if (store) {
    const { boardCount, maxAttempts, sessionId } = store.summary;
    return (
      <GameScreen
        key={sessionId}
        store={store}
        error={error}
        busy={busy}
        onRestart={() => void start({ boardCount, maxAttempts })}
        onExit={exit}
      />
    );
  }
  return (
    <SetupScreen
      rules={rules}
      saved={saved}
      error={error}
      busy={busy}
      onStart={(config) => void start(config)}
      onResume={() => void resume()}
      onRetry={() => void connect()}
    />
  );
}
