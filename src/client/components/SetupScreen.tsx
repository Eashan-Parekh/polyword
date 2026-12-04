import { useState } from 'react';
import { LIMITS, type GameRules, type SessionConfig, type SessionSummary } from '../../shared/api.ts';

const PRESETS = [1, 4, 16, 100, 1000, 10_000];

interface Props {
  rules: GameRules | null;
  saved: SessionSummary | null;
  error: string | null;
  busy: boolean;
  onStart: (config: SessionConfig) => void;
  onResume: () => void;
  onRetry: () => void;
}

export function SetupScreen({ rules, saved, error, busy, onStart, onResume, onRetry }: Props) {
  const [boards, setBoards] = useState('4');
  const [attempts, setAttempts] = useState(String(LIMITS.defaultAttempts));
  const max = rules?.maxBoards ?? 1;
  const boardCount = Number(boards);
  const maxAttempts = Number(attempts);
  const boardsOk = Number.isInteger(boardCount) && boardCount >= 1 && boardCount <= max;
  const attemptsOk =
    Number.isInteger(maxAttempts) && maxAttempts >= LIMITS.minAttempts && maxAttempts <= LIMITS.maxAttempts;

  // The slider is logarithmic so that 1-100 is as easy to pick as 1,000-12,000.
  const slider = boardsOk ? Math.round((Math.log(boardCount) / Math.log(max)) * 1000) : 0;

  return (
    <main className="setup">
      <form
        className="panel setup-card"
        onSubmit={(e) => {
          e.preventDefault();
          if (rules && boardsOk && attemptsOk) onStart({ boardCount, maxAttempts });
        }}
      >
        <div className="logo" aria-hidden="true">
          {[...'WORDS'].map((c, i) => (
            <span key={i} className={['correct', 'present', 'absent', 'correct', 'present'][i]}>
              {c}
            </span>
          ))}
        </div>
        <h1>Polyword</h1>
        <p className="muted">One hidden word per board. Play one, or thousands at once.</p>

        <label htmlFor="boards">Boards</label>
        <div className="row">
          <input
            id="boards"
            type="number"
            min={1}
            max={max}
            value={boards}
            onChange={(e) => setBoards(e.target.value)}
          />
          <input
            type="range"
            aria-label="Board count slider"
            min={0}
            max={1000}
            value={slider}
            onChange={(e) => setBoards(String(Math.round(max ** (Number(e.target.value) / 1000))))}
          />
        </div>
        <div className="chips">
          {PRESETS.map((n) => (
            <button
              type="button"
              key={n}
              className={n === boardCount ? 'chip on' : 'chip'}
              onClick={() => setBoards(String(n))}
            >
              {n.toLocaleString()}
            </button>
          ))}
        </div>

        <label htmlFor="attempts">Attempts per board</label>
        <input
          id="attempts"
          type="number"
          min={LIMITS.minAttempts}
          max={LIMITS.maxAttempts}
          value={attempts}
          onChange={(e) => setAttempts(e.target.value)}
        />

        <p className="note">
          {!rules
            ? 'Connecting to the game server…'
            : !boardsOk
              ? `Choose from 1 to ${max.toLocaleString()} boards.`
              : !attemptsOk
                ? `Choose from ${LIMITS.minAttempts} to ${LIMITS.maxAttempts} attempts.`
                : boardCount > rules.commonAnswerCount
                  ? `Every answer is unique, and there are ${rules.commonAnswerCount.toLocaleString()} common answers. This session will also use obscure words for ${(boardCount - rules.commonAnswerCount).toLocaleString()} boards.`
                  : 'Every board gets a different common word.'}
        </p>
        {error && (
          <p className="error" role="alert">
            {error}{' '}
            {!rules && (
              <button type="button" className="link" onClick={onRetry}>
                Retry
              </button>
            )}
          </p>
        )}

        <button className="primary" disabled={!rules || !boardsOk || !attemptsOk || busy}>
          {busy ? 'Working…' : 'Start session'}
        </button>
        {saved && (
          <button type="button" onClick={onResume} disabled={busy}>
            Resume: {saved.boardCount.toLocaleString()} {saved.boardCount === 1 ? 'board' : 'boards'},{' '}
            {saved.active.toLocaleString()} active
          </button>
        )}
      </form>
    </main>
  );
}
