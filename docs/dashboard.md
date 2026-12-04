# AI dashboard

"AI dashboard" in the game header switches the game screen to a live view of the solver. "Play" switches back; the choice is remembered for the tab. Everything on the dashboard comes from the session's public event stream and from public API reads.

## Layout

| Area | Shows | Source |
| --- | --- | --- |
| Metrics | boards, being solved, solved, failed, success rate, average guesses (solved boards), total guesses, guesses per second (last 5 s), elapsed time, active jobs, worker use, average decision time | session summary (stream), job list, monitor |
| Controls | strategy, boards (next unassigned or a range), batch size, pause per turn, start; worker concurrency (1 to 4, all sessions); each job's pause, resume, cancel and details | job API |
| Display rate | Live (50 ms), 4 per second, 1 per second, Paused | client only |
| Board grid | every board as a mini Wordle with its rows, feedback, attempts used, status and candidate count; filters (all, active, solved, failed, touched by the AI), sorting (number, fewest or most candidates, recently active), find by number | store (boards on screen), monitor (candidate counts) |
| Inspector | the selected board: attempts, candidates now, strategy, what the feedback has established (fixed letters, letters elsewhere, eliminated letters), and for every guess its feedback, candidates before and after, the rule that decided it, the solver's own explanation, expected bits, expected remaining, feedback groups, win probability where computed, guesses scored and compute time; the list of words that still fit | `GET /boards/:id/analysis` |
| Activity | highlights across all boards: jobs starting, pausing, finishing; boards solved or lost; boards narrowing to five or fewer candidates or eliminating 1,000+; endgame searches; one summary line per turn. Filter by kind, job or board | monitor |

The display rate controls only how often the page redraws. It never slows the solver; the job's "Pause/turn ms" does, and only when set.

## Explanations are recorded, not generated

Each decision the worker makes is sent with what decided it (`mode`: information gain, lookahead search, exact two-left endgame, last attempt, one or two candidates, baseline) and the numbers it computed (`bits`, `expectedRemaining`, `groups`, `winProbability`, `evaluated`, `computeMs`, whether it was `reused` from a board in the same position), plus the solver's own one-line reason. The server validates these and stores them per board.

The inspector's sentences (`src/client/explain.ts`) only restate those fields, or facts that follow from the feedback under the game's rules (for example "Confirmed the third letter is A", computed with `deriveKnowledge` in `src/shared/knowledge.ts`). A guess with no recorded decision (made by a person) is labelled as such and given no reasoning.

## Architecture

```
SSE stream ─> GameStore (boards on screen, statuses, counters)
                 │ onSolverEvent / onGuesses
                 ▼
            SolverMonitor (latest decision per board, job stats, feed ≤ 400, 5 s rate window)
                 │ subscribe (throttled to the display rate)
                 ▼
   Metrics · AiGrid (windowed cards) · ActivityFeed · Inspector ──> GET /analysis (on selection, re-read when that board changes)
```

- **Windowing.** Only rows on screen exist in the DOM (about 40 cards on a 1600×1000 window, whatever the session size).
- **Per-card subscriptions.** A card re-renders only when its own board or its own solver record changes, at most at the display rate.
- **Bounded client memory.** One small record per board the solver touched, at most 400 feed entries, a few seconds of rate samples. Board histories are held only for boards shown, as before. Full decision history is fetched per board on demand.
- **Reconnection.** The store resumes from the last applied revision; a whole maximum-size job fits in the event log, so a reconnecting client replays it. If a client ever needs a snapshot instead, the monitor says that activity during the gap is summarised only in the counters, rather than guessing.

## Security

- The dashboard reads only public data: the event stream, board views, the job list, and the analysis endpoint.
- The analysis endpoint computes candidates from the board's public guesses and patterns with the game's scoring function (`src/shared/candidates.ts`); it never touches the answer. For an unfinished board it lists the words that fit the feedback, in dictionary order; that list contains the answer only in the sense that the feedback allows it, exactly as a person could work out. A board with no guesses lists no words.
- The answer appears only for finished boards: the last guess of a won board, or the existing reveal endpoint for a lost one, which refuses unfinished boards.
- Tests read the serialised SSE stream, the analysis responses and error responses over HTTP and check that no unfinished board's answer appears except as a word the solver actually played or a word consistent with public feedback (`tests/solverJobs.test.ts`).

## Performance (measured)

Measured on the machine in `solver-benchmark.md`.

| What | Result |
| --- | --- |
| Client data layer following a 12,580-board entropy job, 2 workers (`npm run bench:dashboard`) | 233 events, 44 stream messages, 16 MB; 52 ms total to apply (0.8% of the run), worst message 8.3 ms; no resyncs |
| The same with lookahead, 4 workers | 296 events, 62 messages; 73 ms total, worst 8.6 ms |
| Browser, 12,580-board session during a full-speed job | 3 long tasks (over 50 ms) in 22 s, longest 74 ms |
| Browser interactions on 12,580 boards (click to DOM updated) | filter 2.8 to 6.4 ms, sort 2.5 to 4.3 ms, scroll 0.8 ms; about 40 cards and 2,340 DOM nodes |

Limitation of the browser numbers: the browser pane was hidden while measuring, so frame rate could not be measured (hidden pages get throttled animation frames and timers), and the interaction times exclude painting.
