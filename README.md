# Polyword

A local Wordle-style game with up to **12,580 boards at once**, each hiding a different five-letter word, and an **AI that solves them in real time** while you watch it think.

The AI plays fair: it never sees the answers. It makes real guesses, reads the green/yellow/gray feedback like a person would, rules out every word that no longer fits, and chooses its next guess mathematically. It runs in a separate process locked down by the operating system, so even a buggy or malicious solver could not read the answers.

## What it does

- **Play** any number of boards yourself, from 1 to 12,580, with live updates across tabs.
- **Watch the AI** on the *AI dashboard*: live metrics, every board filling in as it is solved, and an inspector that shows, for each guess, the feedback, how many possible answers remained, and why the AI chose that word (with the numbers it actually computed).
- **Compare strategies**: information gain (entropy), fewest expected candidates, an endgame lookahead that plays to win within the attempts left, a version that favours common words, and two simple baselines.

## How the AI works

1. **Candidates.** Every allowed answer starts as possible. After each guess, it keeps only the words that would have produced exactly the feedback seen, using the game's own scoring rule (checked against all 160 million word pairs).
2. **Choosing a guess.** Early on it picks the word that gives the most expected information (Shannon entropy over the feedback patterns), searching all 12,653 valid guesses, including words that cannot be the answer but split the candidates well.
3. **Endgame.** With few attempts left, the `lookahead` strategy computes the probability of winning in time for each guess and plays the best, rather than only the most informative.
4. **Scale.** Boards with the same history share one computation, so 12,580 boards cost about as much as the decision tree they walk.

Details and the mathematics: [docs/solver.md](docs/solver.md).

## Results

All 12,580 possible answers, six attempts (full tables: [docs/solver-benchmark.md](docs/solver-benchmark.md)):

| Strategy | Average guesses (solved boards) | Solved | Lost |
| --- | --- | --- | --- |
| `entropy` | 4.063 | 99.89% | 14 |
| `lookahead` | 4.066 | 99.95% | 6 |
| `weighted` (common answers favoured) | 4.091 | 99.94% | 7 |
| `frequency` (baseline) | 4.274 | 89.67% | 1,299 |

On the 2,061 common answers, `weighted` averages 3.754 guesses with no losses. Sandboxed workers solve all 12,580 boards in about 6.5 s with `entropy` (two workers) and about 30 s with `lookahead` (four workers).

## Fair play and security

- The server is the only holder of the answers; they live in private fields and never appear in any API response, event or error for an unfinished board.
- The solver runs in a child process under a deny-by-default macOS sandbox (`sandbox-exec`) plus Node's permission model: no file access beyond its own code, no network, no other processes. It talks to the server only through a validated line-by-line protocol.
- A hostile test program attempts 20 ways to escape (read files, connect out, signal the server, and more); all are refused. Without the sandbox, all 18 of the attacks that apply would succeed.
- Tests read the real network responses to confirm no unfinished answer leaks.

Solver jobs need macOS; the game itself runs anywhere Node runs.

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
| `npm run bench:jobs` | Real solver jobs in sandboxed workers; `npm run bench:jobs -- 10000 entropy 2` for boards, strategy, workers |
| `npm run bench:solver` | Compares all strategies on identical seeded answer sets; writes `docs/solver-benchmark.md` (about 6 minutes) |
| `npm run bench:dashboard` | Cost for a client to follow a maximum-size job over the live stream |
| `npm run solver:failures -- lookahead` | Replays every board a strategy loses on all 12,580 answers, with win probabilities per step |
| `npm run solver:verify` | Checks the solver's scorer against the game's on every pair of words (about 15 s) |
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
src/solver   the AI solver; runs only in the sandboxed worker
```

- `scoreGuess(secret, guess)` in `src/shared/feedback.ts` is the one scoring function. It returns a base-3 number from 0 to 242.
- `src/engine/session.ts` stores all boards in typed arrays (about 24 bytes per board at six attempts). Secrets are in ES private fields.
- `src/shared/api.ts` defines `GameApi`, used by the UI and by the job manager on the solver's behalf; the solver itself only exchanges the messages in `src/shared/jobs.ts`. `revealAnswer` is a separate interface and works only on finished boards.
- The UI keeps one status character per board, fetches details only for boards on screen, and virtualizes the grid.

A test fails if `client`, `solver` or `shared` import the engine or server. The secrecy guarantee assumes the solver follows that boundary; solver jobs additionally enforce it at runtime in a sandboxed process.

## Live updates

Any change to a session, from any client, appears in the UI without reloading. The indicator beside the title shows Live, Reconnecting or Ended. See [docs/live-updates.md](docs/live-updates.md) for revisions, events and recovery.

## Solver jobs

**AI dashboard** in the game header shows the solver at work: live metrics, every board as it is played, a board inspector with the reasoning behind each guess, an activity feed, and job controls (strategy, boards, worker count, pause, resume, cancel). See [docs/dashboard.md](docs/dashboard.md). In the Play view, "Solver jobs" offers the same job controls in compact form.

The strategies are `entropy` (default), `expected_size`, `lookahead` (plays to win within the attempts left; 6 losses on all 12,580 answers against 14 for entropy) and `weighted` (lookahead that considers common answers more likely), plus two baselines. The solver uses up real attempts. Jobs run in a sandboxed process and need macOS. See [docs/solver.md](docs/solver.md) for how it works and [docs/solver-benchmark.md](docs/solver-benchmark.md) for results, and [docs/solver-jobs.md](docs/solver-jobs.md) for job control and isolation.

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
- The solver loses about 1 board in 2,000 (families like `_ills` with more words than attempts left).
- Solver jobs need macOS (`sandbox-exec`).
- Reloading the page returns to the menu; use "Resume".
- No automated UI tests.
