# Revisions and live updates

## Revision model

| Revision | Where | Increases when | Starts at |
| --- | --- | --- | --- |
| Session | `SessionSummary.revision`, every event | an event is appended to the session's log (+1 per event) | 1 (`board.created`) |
| Board | `BoardView.revision`, `boardRevision` in events | a guess is accepted on that board (+1) | 0 |

- Revisions have no gaps and never decrease. Rejected guesses and reads change nothing.
- The same sequence of operations on the same secrets produces the same revisions and events.
- Solver events advance the session revision only; they never change a board.
- A guess may carry `expectedRevision` (the board revision). If the board has moved on, it is refused with `stale_revision` and costs no attempt. The UI always sends it.
- Revisions are meaningful within one session. Sessions do not survive a server restart.

## Events

Types are in `src/shared/events.ts`. Every request that has at least one guess accepted appends **one** `board.guesses` event: an entry per accepted guess, in the order applied, each with the board, its new revision, the word, the feedback pattern, the board's resulting status (`won`/`lost` when it finished) and attempts left; plus the session's guess count and the guesses used on won boards. A person's guess is a batch of one; a solver job's turn is a batch of up to 500. Rejected guesses never appear.

Until Phase 3.5 each guess was three events (`guess_submitted`, `feedback_generated`, `completed`/`failed`), and solver jobs added three more per guess, so a maximum-size job produced about 270,000 events against a log of 50,000. Batching per request carries exactly the same facts in about 250 events for the whole job, so the log keeps the entire history of even the largest session and a reconnecting client replays it instead of needing a snapshot.

`board.created` is a single event covering all boards. `solver.*` events are published by the job manager through `GameService.publishSolverEvent`; there is deliberately no HTTP route for publishing. See `solver-jobs.md`.

## Transport

Server-sent events: `GET /api/sessions/:id/events?after=<revision>`. Chosen over WebSockets because updates flow one way, commands are already HTTP requests, and it needs no dependency.

| Message | Data | Meaning |
| --- | --- | --- |
| `changes` | `{sessionId, from, to, events}` | consecutive events (the session ID is given once per message) |
| `resync` | `{sessionId, revision}` | the requested events are gone: fetch `GET /api/sessions/:id/snapshot` |
| `closed` | `{sessionId}` | the session was deleted or evicted |

- Changes within 25 ms share a message, with at most 2,000 events each.
- The server keeps a cursor per client, not a queue. A slow client lags; if the 50,000-event log wraps past it, it gets `resync`.
- Each event's revision is also the SSE `id`, per message, so `Last-Event-ID` works with a plain `EventSource`.

## Client rules (`src/client/store.ts`, `live.ts`)

- Stream events apply only in order. Old ones are ignored; a gap triggers a snapshot.
- Replies to the client's own guesses update boards but never move the stream position.
- A board is replaced only by a higher board revision. A finished board never becomes active.
- Boards never viewed are not stored; they are read when first shown.
- Rendering happens at most once per animation frame.
- On disconnect the client retries with backoff from its last applied revision.

## Limits

- Browsers allow about six HTTP/1.1 connections per origin, so about six open tabs is the practical maximum.
- A full log used about 12 MB in testing; 20 busy maximum-size sessions would be about 240 MB. Each event is now larger (a batch), but a maximum-size job's whole history is about 16 MB of JSON.
- After a resync the client re-reads every board it holds.
- Replies to guess batches still contain full board histories.
