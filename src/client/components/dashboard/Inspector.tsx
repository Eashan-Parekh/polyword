import { useEffect, useMemo, useState } from 'react';
import { deriveKnowledge } from '../../../shared/knowledge.ts';
import { STRATEGIES, type BoardAnalysis } from '../../../shared/jobs.ts';
import { api } from '../../api.ts';
import { MODE_LABEL, ruleSentence, tellBoard } from '../../explain.ts';
import type { SolverMonitor } from '../../monitor.ts';
import type { GameStore } from '../../store.ts';
import { useThrottled } from '../../useThrottled.ts';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

interface Props {
  store: GameStore;
  monitor: SolverMonitor;
  boardId: number | null;
  interval: number | null;
  onClose: () => void;
}

/**
 * Everything public about one board, loaded on demand: its guesses, the
 * candidates consistent with them, and the solver's recorded decisions.
 * The answer of an unfinished board is never requested or shown.
 */
export function Inspector({ store, monitor, boardId, interval, onClose }: Props) {
  if (boardId === null) {
    return (
      <section className="inspector empty-inspector" aria-label="Board inspector">
        <p className="muted">Select a board to see every guess, the feedback, how many answers remained, and why the AI chose each word.</p>
      </section>
    );
  }
  return <BoardInspector key={boardId} store={store} monitor={monitor} boardId={boardId} interval={interval} onClose={onClose} />;
}

function BoardInspector({ store, monitor, boardId, interval, onClose }: Props & { boardId: number }) {
  const board = useThrottled(store.subscribe, () => store.board(boardId), interval);
  const activity = useThrottled(monitor.subscribe, () => monitor.boards.get(boardId), interval);
  const [analysis, setAnalysis] = useState<BoardAnalysis | null>(null);
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const { sessionId, maxAttempts } = store.summary;
  useEffect(() => store.ensureBoard(boardId), [store, boardId]);

  // Re-read when the board gains a guess or a new decision is recorded for it.
  const revision = board?.revision ?? -1;
  const decided = activity?.touched ?? 0;
  useEffect(() => {
    let cancelled = false;
    api.analyzeBoard(sessionId, boardId).then(
      (next) => {
        if (!cancelled) {
          setAnalysis(next);
          setError('');
        }
      },
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'Could not load the board'),
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, boardId, revision, decided]);

  const status = analysis?.board.status ?? board?.status;
  // The answer is shown only for a finished board, through the reveal endpoint that refuses unfinished ones.
  useEffect(() => {
    if (status === 'lost') void api.revealAnswer(sessionId, boardId).then(setAnswer, () => {});
  }, [status, sessionId, boardId]);

  const story = useMemo(() => {
    if (!analysis) return [];
    return tellBoard(
      analysis.board.guesses.map((g) => ({ word: g.word, pattern: g.pattern })),
      analysis.candidatesAfter,
      analysis.allowedAnswers,
      analysis.decisions,
      maxAttempts,
    );
  }, [analysis, maxAttempts]);

  const knowledge = useMemo(() => deriveKnowledge(story.map((t) => ({ guess: t.guess, pattern: t.pattern }))), [story]);
  const pending = analysis?.decisions.filter((d) => d.boardRevision === analysis.board.revision).at(-1);
  const strategy = analysis?.decisions.at(-1)?.strategy;
  const now = analysis?.candidates.total;

  return (
    <section className="inspector" aria-label={`Board ${boardId + 1} inspector`}>
      <header className="insp-head">
        <h2>
          Board {(boardId + 1).toLocaleString()} <small className={`state ${status}`}>{status === 'won' ? 'solved' : status}</small>
        </h2>
        <button className="link" onClick={onClose} aria-label="Close inspector">
          Close
        </button>
      </header>
      {error && <p className="error">{error}</p>}
      {!analysis && !error && <p className="muted">Loading…</p>}
      {analysis && (
        <>
          <dl className="insp-facts">
            <dt>Attempts</dt>
            <dd>
              {analysis.board.revision} used, {analysis.board.attemptsRemaining} left
            </dd>
            <dt>Candidates</dt>
            <dd>{status === 'active' ? (now ?? 0).toLocaleString() : status === 'won' ? 'solved' : (now ?? 0).toLocaleString()}</dd>
            <dt>Strategy</dt>
            <dd>{strategy ? STRATEGIES[strategy] : 'no solver decisions yet'}</dd>
            {status === 'won' && (
              <>
                <dt>Answer</dt>
                <dd className="answer">{analysis.board.guesses.at(-1)!.word.toUpperCase()}</dd>
              </>
            )}
            {status === 'lost' && answer && (
              <>
                <dt>Answer</dt>
                <dd className="answer">{answer.toUpperCase()}</dd>
              </>
            )}
          </dl>

          <div className="knowledge" aria-label="What the feedback has established">
            <div className="known-row">
              {knowledge.fixed.map((letter, i) => (
                <span key={i} className={letter ? 'tile correct small' : 'tile small'} title={`Position ${i + 1}`}>
                  {letter ?? ''}
                </span>
              ))}
            </div>
            <div className="alphabet">
              {[...LETTERS].map((l) => {
                const fixed = knowledge.fixed.includes(l);
                const present = (knowledge.min.get(l) ?? 0) > 0;
                const absent = knowledge.max.get(l) === 0;
                const cls = fixed ? 'correct' : present ? 'present' : absent ? 'absent' : '';
                const max = knowledge.max.get(l);
                const title = absent ? 'eliminated' : present ? `in the word${max !== undefined ? `, exactly ${max}×` : ''}; not at ${[...knowledge.excluded.entries()].filter(([, s]) => s.has(l)).map(([i]) => i + 1).join(', ') || '–'}` : 'unknown';
                return (
                  <span key={l} className={`letter ${cls}`} title={`${l.toUpperCase()}: ${title}`}>
                    {l}
                  </span>
                );
              })}
            </div>
            <small className="muted">Green: confirmed position · yellow: in the word elsewhere · dark: eliminated</small>
          </div>

          <ol className="turns">
            {story.map((turn) => (
              <li key={turn.index} className="turn">
                <div className="turn-head">
                  <span className="turn-no">{turn.index + 1}</span>
                  <span className="tile-row">
                    {[...turn.guess].map((letter, i) => (
                      <span key={i} className={`tile small ${turn.feedback[i]}`}>
                        {letter}
                      </span>
                    ))}
                  </span>
                  <span className="counts">
                    {turn.before.toLocaleString()} → <b>{turn.after.toLocaleString()}</b>
                    <small className="muted"> {turn.after === 1 ? 'candidate' : 'candidates'}</small>
                  </span>
                </div>
                {turn.decision ? (
                  <div className="reasoning">
                    <span className={`mode ${turn.decision.mode}`}>{MODE_LABEL[turn.decision.mode]}</span>
                    <p>{ruleSentence(turn.decision, turn.attemptsLeft)}</p>
                    <p className="muted solver-words">Solver: “{turn.decision.reason}”</p>
                    <dl className="numbers">
                      <dt>Before</dt>
                      <dd>{turn.decision.remaining.toLocaleString()}</dd>
                      <dt>Expected left</dt>
                      <dd>{turn.decision.expectedRemaining.toFixed(2)}</dd>
                      <dt>Information</dt>
                      <dd>{turn.decision.bits.toFixed(2)} bits</dd>
                      <dt>Groups</dt>
                      <dd>{turn.decision.groups.toLocaleString()}</dd>
                      {turn.decision.winProbability !== null && (
                        <>
                          <dt>P(win in time)</dt>
                          <dd>{(100 * turn.decision.winProbability).toFixed(1)}%</dd>
                        </>
                      )}
                      <dt>Guesses scored</dt>
                      <dd>{turn.decision.reused ? 'reused' : turn.decision.evaluated.toLocaleString()}</dd>
                      <dt>Compute</dt>
                      <dd>{turn.decision.reused ? 'shared with a board in the same position' : `${turn.decision.computeMs.toFixed(1)} ms`}</dd>
                    </dl>
                  </div>
                ) : (
                  <p className="muted">Played by a person (or by a job whose records are gone), not by the AI.</p>
                )}
                <ul className="facts">
                  {turn.before > turn.after && (
                    <li>
                      Eliminated {(turn.before - turn.after).toLocaleString()} candidate{turn.before - turn.after === 1 ? '' : 's'} based on this feedback.
                    </li>
                  )}
                  {turn.facts.map((fact) => (
                    <li key={fact}>{fact}</li>
                  ))}
                  {turn.after <= 12 && turn.after > 1 && <li>Only {turn.after} candidates remain.</li>}
                </ul>
              </li>
            ))}
          </ol>

          {pending && status === 'active' && (
            <div className="next">
              <span className="muted">Next guess chosen:</span> <b>{pending.guess.toUpperCase()}</b> · {MODE_LABEL[pending.mode]}
            </div>
          )}

          <div className="candidates">
            <h3>
              Candidates <small className="muted">{(now ?? 0).toLocaleString()} fit the public feedback</small>
            </h3>
            {analysis.board.revision === 0 ? (
              <p className="muted">No guesses yet: every allowed answer fits.</p>
            ) : (
              <>
                <p className="words">
                  {(showAll ? analysis.candidates.words : analysis.candidates.words.slice(0, 60)).map((w) => (
                    <span key={w}>{w}</span>
                  ))}
                </p>
                {analysis.candidates.words.length > 60 && !showAll && (
                  <button className="link" onClick={() => setShowAll(true)}>
                    Show {Math.min(analysis.candidates.words.length, 500)} words
                  </button>
                )}
                {analysis.candidates.truncated && showAll && <p className="muted">First 500 shown.</p>}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
