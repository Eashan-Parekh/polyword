# Solver jobs and worker isolation

Only a **mock** solver exists. It ignores feedback and plays arbitrary words to exercise job control. Its guesses use up real attempts.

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

A worker receives: the public dictionary, `maxAttempts`, and per turn board ids, revisions, attempts left, new guess/feedback pairs and the outcome of its last guesses (error codes only).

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
| `POST /api/sessions/:id/jobs` | `{boards, batchSize?, delayMs?}`; boards is `{ids}`, `{range:{first,count}}` or `{unassigned:{count}}` |
| `GET /api/sessions/:id/jobs/:jobId` | status and progress |
| `POST .../:jobId/start`, `pause`, `resume`, `cancel` | control |

## Events

Published into the session's event log, so ordering, reconnection and resync work as described in `live-updates.md`: `solver.started`, `paused`, `resumed`, `cancelled`, `completed`, `failed`, `progress` and `guess_selected`. `solverId` is the job id. Feedback is not repeated in a solver event; `board.feedback_generated` carries it. A resync does not replay events, so the UI re-reads the job list.

## Resource limits (`JobManager` options)

| Limit | Default |
| --- | --- |
| Worker processes at once (others queue) | 2 |
| Unfinished jobs, all sessions | 32 |
| Finished job records per session | 20 |
| Boards per turn | 50 (max 500) |
| Time to answer a turn | 10 s |
| Worker heap / resident memory | 192 MB / 512 MB (checked every 500 ms) |
| Reply size | 256 KB |
| Turns in a row with no accepted guess | 5 |

Backpressure: turns are lock step, so one is outstanding per worker. Sessions with unfinished jobs (including paused) are never evicted; if every slot is protected, creating a session fails with `session_limit`. Deleting a session explicitly kills its jobs.

## Phase 3: adding a real solver

1. Replace `chooseGuess` in `src/solver/worker/main.ts`, and implement `Strategy` (`src/solver/types.ts`) there.
2. Keep all solver code under `src/solver` (and `src/shared`). It can read nothing else, including `node_modules`. The server must never import it.
3. Rebuild candidates from `newGuesses`; a new process gets full history.
4. Answer each turn within the time limit; lower `batchSize` for expensive strategies.
5. Candidate lists per board cost about 305 MB at maximum size, above one worker's comfort; share lists between boards with equal histories.
6. Answers are unique across a session, but a job learns only about its own boards.
7. To publish candidate counts, extend the protocol and its validator, then emit `solver.candidates_updated` from the manager. Keep the exact-fields rule.
8. Remove the "mock" labels, and make `strategy` a value the server chooses from a fixed list.

## Known limitations

- Solver jobs work on macOS only.
- CPU use is not capped beyond the turn timeout.
- Memory is polled, so a very fast allocation can briefly exceed the limit.
- If the server is killed with SIGKILL, a worker that ignores the closed pipe would be left running (still sandboxed). The mock exits.
- The boundary confines the worker. It does not authenticate other programs on this machine using the HTTP API.
- A session replaced from another tab takes its jobs with it.
- With the job panel open, the large board on short screens scrolls.
