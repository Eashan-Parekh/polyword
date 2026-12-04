# Solver jobs and worker isolation

Jobs run the real solver described in [solver.md](solver.md). Its guesses use up real attempts. The strategy is chosen per job from a fixed list (`STRATEGIES` in `src/shared/jobs.ts`); the default is `entropy`.

## Architecture

```
browser ── HTTP + SSE ──> server process (holds the secrets)
                            GameService ── Session
                            JobManager  ── board assignment, queue
                                 │  one JSON line per message, stdin/stdout
                                 ▼
                            sandboxed worker process (src/solver/worker)
```

`JobManager` (`src/jobs/manager.ts`) is the only thing a worker's messages reach. It plays through `GameService`'s public methods and never sees a secret either.

## Security boundary

The worker is assumed hostile.

| Layer | What it enforces |
| --- | --- |
| Separate process | no shared memory or JavaScript objects with the server |
| macOS Seatbelt profile (`sandbox-exec`), deny by default | no file reads outside system libraries, `src/solver` and `src/shared`; no writes; no network or DNS; no signals to other processes; no new programs |
| Node permission model, `--disable-sigusr1`, heap limit | a second refusal for files, programs, threads, addons and the inspector |
| Empty environment, only stdin/stdout/stderr | nothing inherited |
| Protocol validation (`src/jobs/protocol.ts`) | exactly one reply per turn, exact fields, only the offered boards; anything else kills the worker and fails the job |

Before the first job, a probe runs under the sandbox **without** the permission model and must be refused a file read, a signal, a program launch and a connection. If it is not, or the platform has no `sandbox-exec`, jobs are refused. There is no unsandboxed fallback.

A worker receives: the public dictionary, the public list of words never used as answers, the public common-answer list, `maxAttempts`, the job's strategy name, seed and time budget, and per turn board ids, revisions, attempts left, new guess/feedback pairs and the outcome of its last guesses (error codes only).

It replies with, per board: a guess, a reason (at most 200 characters), the number of candidates and how many the latest feedback removed, expected bits and expected candidates left, up to five candidate words, and decision metadata: the rule used (`mode`, from a fixed list), feedback groups (0 to 243), win probability (0 to 1 or null), guesses scored, compute time and whether the decision was reused. Every field is checked: exact keys, counts that are whole numbers up to 65,536, finite non-negative measures, five-letter lowercase sample words.

`tests/isolation.test.ts` runs a hostile program: without the sandbox all 18 attacks succeed; with it all 20 are refused, with the kernel layer alone and with both layers.

### Tradeoffs

- A **worker thread** was rejected: it shares the server's process and can reach the main thread through the inspector or the file system.
- A **plain child process** was rejected: it can read files, call the HTTP API and signal the server into opening its debugger.
- The **Node permission model alone** is not documented by Node as a defence against malicious code, and on Node 24 does not restrict networking.
- **Containers** would be portable and could cap CPU and memory, but add infrastructure.
- `sandbox-exec` is built in and kernel enforced, but **macOS only and marked deprecated by Apple**. The probe makes a future change fail closed.

## Job lifecycle

```
created ─start─> queued ──(free slot)──> running ──(all boards finished)──> completed
                   ▲  │                   │  │  └──(crash, bad reply, limit)──> failed
            resume │  │ pause       pause │  │ cancel
                   │  ▼                   │  ▼
                  paused <────────────────┘  cancelling ──(process gone)──> cancelled
```

`created`, `queued` and `paused` jobs cancel immediately. `created`, `queued` and `paused` jobs become `completed` if other players finish all their boards. `cancelled`, `completed` and `failed` are final. Invalid requests get HTTP 409 `invalid_transition`. The allowed changes are listed in `src/jobs/states.ts`.

- **Pause** kills the worker and keeps the boards. **Resume** queues the job; a new worker receives each board's public history again. A solver must therefore be able to rebuild its state from history.
- **Failure** releases the boards. There is no automatic retry. Accepted guesses stay, so a new job continues from them.
- `failed` boards (out of attempts) are normal results; a job with lost boards still completes.

## Board assignment

- A board belongs to at most one unfinished job. Selecting a held board by id or range is refused (`board_assigned`) and claims nothing.
- Checking and claiming happen with no `await` between them, so simultaneous requests cannot overlap.
- A finished board is released at once, whoever made the last guess.
- People may still guess on assigned boards. Guesses carry `expectedRevision`, so a stale solver guess is refused without using an attempt.
- Jobs and assignments are in memory, like sessions. A server restart loses both together.

## API

| Request | Purpose |
| --- | --- |
| `GET /api/sessions/:id/jobs` | jobs and whether isolation is available |
| `POST /api/sessions/:id/jobs` | `{boards, batchSize?, delayMs?, strategy?, seed?}`; boards is `{ids}`, `{range:{first,count}}` or `{unassigned:{count}}`; strategy is `entropy` (default), `expected_size`, `frequency`, `random`, `lookahead` or `weighted` |
| `GET /api/sessions/:id/jobs/:jobId` | status, progress, timing (`startedAt`, `finishedAt`, `activeMs`) and settings |
| `GET /api/sessions/:id/boards/:boardId/analysis` | the board's public view, candidates after each guess and the words that fit now (computed from public feedback, at most 500 listed), and the solver's recorded decisions |
| `POST /api/solver/concurrency` | `{maxRunning}`, 1 to 4: worker processes allowed at once, across all sessions |
| `POST .../:jobId/start`, `pause`, `resume`, `cancel` | control |

## Events

Published into the session's event log, so ordering, reconnection and resync work as described in `live-updates.md`. Per turn: one `solver.decisions` (a compact record per guess), then the game's one `board.guesses` (every accepted guess with its feedback). Lifecycle: `solver.started`, `paused`, `resumed`, `cancelled`, `completed`, `failed`. `solver.progress` is published on every state change and otherwise at most every 500 ms per job. `solverId` is the job id.

A job's `completed` event always follows the `board.guesses` event of its last guesses: while a job's own guesses are being applied, completion waits for that event to be published. A maximum-size job publishes about 250 events in all (tested: under 1,000, with the whole history still in the log).

The solver's explanation text and sample words are not broadcast. The manager keeps every decision record per board (at most 260,000 per session, dropped with the session) for `GET .../analysis`.

## Resource limits (`JobManager` options)

| Limit | Default |
| --- | --- |
| Worker processes at once (others queue) | 2; adjustable from 1 to 4 |
| Unfinished jobs, all sessions | 32 |
| Finished job records per session | 20 |
| Boards per turn | 50 (max 500) |
| Time to answer a turn | 10 s |
| Worker heap / resident memory | 192 MB / 512 MB (checked every 500 ms) |
| Reply size | 256 KB |
| Turns in a row with no accepted guess | 5 |

Backpressure: turns are lock step, so one is outstanding per worker. Sessions with unfinished jobs (including paused) are never evicted; if every slot is protected, creating a session fails with `session_limit`. Deleting a session explicitly kills its jobs.

## Solver code rules

1. All solver code is under `src/solver` (and `src/shared`). It can read nothing else, including `node_modules`. The server never imports it (a test enforces both).
2. A worker must rebuild its state from `newGuesses`; a new process gets the full history.
3. It must answer within the time limit; it gets half of it as `budgetMs` and leaves boards it did not reach for the next turn.

## Known limitations

- Solver jobs work on macOS only.
- CPU use is not capped beyond the turn timeout.
- Memory is polled, so a very fast allocation can briefly exceed the limit.
- If the server is killed with SIGKILL, a worker that ignores the closed pipe would be left running (still sandboxed). The real worker exits when its input closes.
- The boundary confines the worker. It does not authenticate other programs on this machine using the HTTP API.
- A session replaced from another tab takes its jobs with it.
- With the job panel open, the large board on short screens scrolls.
