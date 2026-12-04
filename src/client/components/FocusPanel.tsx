import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { LetterResult } from '../../shared/feedback.ts';
import { api } from '../api.ts';
import { useStore, type GameStore } from '../store.ts';
import { Keyboard } from './Keyboard.tsx';

interface Props {
  store: GameStore;
  boardId: number;
  nextActive: (from: number) => number | null;
  onSelect: (id: number) => void;
}

/** The playable view of one board. Mounted afresh for each board (keyed by id). */
export function FocusPanel({ store, boardId, nextActive, onSelect }: Props) {
  const board = useStore(store, (s) => s.board(boardId));
  const { boardCount, maxAttempts, sessionId } = useStore(store, (s) => s.summary);
  const [draft, setDraft] = useState('');
  const [message, setMessage] = useState('');
  const [shake, setShake] = useState(0);
  const [answer, setAnswer] = useState('');
  /** Rows present when the board was first shown; only later ones animate. */
  const shownRows = useRef<number | null>(null);
  if (shownRows.current === null && board) shownRows.current = board.guesses.length;
  const pending = useRef(false);
  const currentRow = useRef<HTMLDivElement>(null);

  useEffect(() => store.ensureBoard(boardId), [store, boardId]);

  const playing = board?.status === 'active';

  // The draft is mirrored in a ref so that fast typing never reads a stale value.
  const draftRef = useRef('');
  const edit = (value: string) => {
    draftRef.current = value;
    setDraft(value);
    setMessage('');
  };

  const submit = async () => {
    const guess = draftRef.current;
    if (pending.current) return;
    if (guess.length < 5) {
      setMessage('Not enough letters');
      setShake((n) => n + 1);
      return;
    }
    pending.current = true;
    try {
      const result = await store.submit(boardId, guess);
      if (result.ok) edit('');
      else {
        setMessage(result.message);
        setShake((n) => n + 1);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not submit');
    } finally {
      pending.current = false;
    }
  };

  const press = (key: string) => {
    if (!playing) {
      const next = nextActive(boardId);
      if (key === 'Enter' && next !== null) onSelect(next);
      return;
    }
    if (key === 'Enter') void submit();
    else if (pending.current) return;
    else if (key === 'Backspace') edit(draftRef.current.slice(0, -1));
    else if (draftRef.current.length < 5) edit(draftRef.current + key);
  };

  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || (target.tagName === 'BUTTON' && (e.key === 'Enter' || e.key === ' '))) return;
    if (e.key === 'ArrowLeft') onSelect((boardId - 1 + boardCount) % boardCount);
    else if (e.key === 'ArrowRight') onSelect((boardId + 1) % boardCount);
    else if (e.key === 'Enter' || e.key === 'Backspace') press(e.key);
    else if (/^[a-z]$/i.test(e.key)) press(e.key.toLowerCase());
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  useEffect(() => {
    // Braces matter: newer browsers return a Promise here, which React would treat as a cleanup.
    currentRow.current?.scrollIntoView({ block: 'nearest' });
  }, [board?.guesses.length]);

  const letters = new Map<string, LetterResult>();
  const rank: Record<LetterResult, number> = { absent: 0, present: 1, correct: 2 };
  for (const guess of board?.guesses ?? []) {
    guess.feedback.forEach((result, i) => {
      const letter = guess.word[i]!;
      const known = letters.get(letter);
      if (known === undefined || rank[result] > rank[known]) letters.set(letter, result);
    });
  }

  const next = nextActive(boardId);
  const used = board?.guesses.length ?? 0;

  return (
    <section className={`focus ${board?.status ?? ''}`} aria-label={`Board ${boardId + 1}`}>
      <div className="focus-head">
        {boardCount > 1 && (
          <button aria-label="Previous board" onClick={() => onSelect((boardId - 1 + boardCount) % boardCount)}>
            ‹
          </button>
        )}
        <div>
          <h2>
            Board {(boardId + 1).toLocaleString()} <small>of {boardCount.toLocaleString()}</small>
          </h2>
          <span className="muted">
            {!board
              ? 'Loading…'
              : board.status === 'active'
                ? `${board.attemptsRemaining} of ${maxAttempts} attempts left`
                : board.status === 'won'
                  ? `Solved in ${used}`
                  : 'Out of attempts'}
          </span>
        </div>
        {boardCount > 1 && (
          <button aria-label="Next board" onClick={() => onSelect((boardId + 1) % boardCount)}>
            ›
          </button>
        )}
      </div>

      <div className="tiles" style={{ '--rows': maxAttempts } as CSSProperties}>
        {Array.from({ length: maxAttempts }, (_, row) => {
          const guess = board?.guesses[row];
          const isCurrent = playing && row === used;
          const text = guess?.word ?? (isCurrent ? draft : '');
          return (
            <div
              key={isCurrent ? `current-${shake}` : row}
              ref={isCurrent ? currentRow : undefined}
              className={isCurrent && shake ? 'tile-row shake' : 'tile-row'}
              aria-label={
                guess ? [...guess.word].map((c, i) => `${c} ${guess.feedback[i]}`).join(', ') : undefined
              }
            >
              {Array.from({ length: 5 }, (_, i) => (
                <div
                  key={i}
                  className={`tile ${guess ? guess.feedback[i] : text[i] ? 'filled' : ''}${guess && row >= shownRows.current! ? ' flip' : ''}`}
                  style={{ animationDelay: guess ? `${i * 110}ms` : undefined }}
                >
                  {text[i]}
                </div>
              ))}
            </div>
          );
        })}
      </div>

      <div className="message" role="status">
        {message ||
          (board?.status === 'won' ? 'You got it!' : '') ||
          (board?.status === 'lost' && answer ? `The word was ${answer.toUpperCase()}` : '')}
      </div>

      <div className="actions">
        {board?.status === 'lost' && !answer && (
          <button
            onClick={() =>
              void api.revealAnswer(sessionId, boardId).then(setAnswer, (e: Error) => setMessage(e.message))
            }
          >
            Reveal answer
          </button>
        )}
        {next !== null && (
          <button className={playing ? '' : 'primary'} onClick={() => onSelect(next)}>
            Next unsolved board
          </button>
        )}
      </div>

      <Keyboard letters={letters} disabled={!playing} onPress={press} />
    </section>
  );
}
