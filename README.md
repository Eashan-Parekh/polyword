# Polyword

A local, offline multi-board Wordle-style game: from 1 to 12,580 boards, each with its own unique hidden word. Phase 1 of a project that will add an AI solver.

## Run

Needs Node 22.18 or newer (it runs the TypeScript server directly).

```bash
npm install
```

Play (built version, http://127.0.0.1:8787):

```bash
npm run build && npm start
```

Develop (hot reload, http://localhost:5173):

```bash
npm run dev
```

| Command | What it does |
| --- | --- |
| `npm test` | Automated tests, including the 10,000-board stress test |
| `npm run typecheck` | TypeScript check |
| `npm run stress` | Timed stress run; `npm run stress -- 12000` for another size |
| `npm run bench:live` | Load test of live updates |
| `npm run bench:jobs` | Mock jobs over a maximum-size session |
| `npm run dict:build` | Rebuild `data/*.txt` from the npm word lists |
| `npm run dict:check` | Validate the lists and print statistics |

## Controls

Type letters, `Enter`, `Backspace`. `←` / `→` change board. `Enter` on a finished board opens the next unsolved one. Click a card or a square in the overview map to open a board.

## Architecture

```
src/shared   rules and the public API contract (safe for anyone to import)
src/engine   dictionary, sessions, secrets            (server side only)
src/server   HTTP wrapper and event stream, localhost only
src/client   React UI; talks to the game only through the API
src/jobs     solver job control and the sandbox     (server side only)
src/solver   code that runs in the sandboxed worker; mock only
```

- `scoreGuess(secret, guess)` in `src/shared/feedback.ts` is the one scoring function. It returns a base-3 number from 0 to 242.
- `src/engine/session.ts` stores all boards in typed arrays (about 24 bytes per board at six attempts). Secrets are in ES private fields.
- `src/shared/api.ts` defines `GameApi`, used by the UI and, later, the solver. `revealAnswer` is a separate interface and works only on finished boards.
- The UI keeps one status character per board, fetches details only for boards on screen, and virtualizes the grid.

A test fails if `client`, `solver` or `shared` import the engine or server. The secrecy guarantee assumes the solver follows that boundary; solver jobs additionally enforce it at runtime in a sandboxed process.

## Live updates

Any change to a session, from any client, appears in the UI without reloading. The indicator beside the title shows Live, Reconnecting or Ended. See [docs/live-updates.md](docs/live-updates.md) for revisions, events and recovery.

## Solver jobs

"Solver jobs" in the game header starts, pauses, resumes and cancels jobs. Only a mock exists, and it uses up real attempts. Jobs run in a sandboxed process and need macOS. See [docs/solver-jobs.md](docs/solver-jobs.md).

## Words

| List | Size | Source |
| --- | --- | --- |
| `data/guesses.txt` | 12,653 | [an-array-of-english-words](https://github.com/words/an-array-of-english-words) (MIT) |
| `data/answers.txt` | 2,061 | [wordlist-english](https://github.com/jacksonrayhamilton/wordlist-english) / SCOWL frequency tiers 10-35, without most plurals and past tenses |

Sessions of up to 2,061 boards use only common answers. Larger ones use all of those plus obscure words, because every board needs a different one.

`data/blocked-answers.txt` lists offensive words that are accepted as guesses but never chosen as secrets. It is hand-written and may miss some; add words there (restart the server, and run `npm run dict:build` to refresh the answer list).

See each package's license file for attribution terms before redistributing the lists.

## Known limitations

- Sessions live in server memory: restarting the server ends them, and only the 20 most recently used are kept.
- A guess applies to one board. There is no "send this guess to every board" control (the API supports batches).
- The answer list was filtered by simple rules, not reviewed word by word.
- Restarting a session ends it for other tabs watching it.
- No real solver yet.
- Reloading the page returns to the menu; use "Resume".
- No automated UI tests.
