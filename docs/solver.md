# The solver

The solver plays Wordle the way a person does: it makes a guess, reads the green, yellow and gray feedback, rules out every word that could not have produced it, and picks the next guess. It runs in a sandboxed worker process (see [solver-jobs.md](solver-jobs.md)) and never has an answer to read.

## What the solver knows

| It receives | From |
| --- | --- |
| Every accepted guess (12,653 words) | `init` message: the same public list the game validates against |
| Which accepted guesses are never answers (the offensive-word list) | `init` message; a public rule of the game |
| Attempts left on each board | each `turn` |
| The guesses on each board and their feedback patterns | each `turn` (full history to a new process, then only what is new) |
| The public common-answer list (`data/answers.txt` without blocked words) | `init` message; read only by the `weighted` strategy |

Nothing else. Every strategy except `weighted` treats every word the rules allow as an answer (12,580 of them) as **equally likely**. `weighted` uses a fixed prior from the public common-answer list (see below). No strategy uses the session size or how the server draws answers: the prior is the same constant for every session, and it never removes a word from the candidates.

Answers are unique within a session, so a board solved by one job rules that word out for the others. The solver does not use this either: a job sees only its own boards, and the deduction would be lost on restart.

## Architecture

```
src/solver/
  lexicon.ts      words as letter codes; fast feedback scoring (checked against the game's scoreGuess)
  strategies.ts   entropy, expected size, frequency, random; endgame rules; weighted feedback groups
  planner.ts      exact probability of winning within k guesses (search with pruning, memo, budget)
  lookahead.ts    the lookahead and weighted strategies
  registry.ts     strategy names to implementations
src/shared/knowledge.ts   fixed letters, excluded positions, letter count bounds (also used by the dashboard)
  solver.ts       per-board state, shared decision tree, candidate filtering, audits
  worker/main.ts  the sandboxed process: reads init/turn, replies with guesses
```

### Candidate elimination

A board's candidates start as every possible answer. For each guess `g` with feedback `p`, a candidate `w` survives exactly when `pattern(g, w) == p`, where `pattern` is the game's own scoring rule: greens first, then each unmatched answer letter turns at most one guess letter yellow, left to right. This handles repeated letters by construction, because it is the same computation the game performs.

The solver's scorer is a faster re-implementation (letter codes, bit masks, no allocation). Because a mistake would silently discard real answers, it is verified against `scoreGuess` from `src/shared/feedback.ts`:

- `npm run solver:verify` compares all 160,098,409 (guess, word) pairs of the dictionary. Result: 0 mismatches.
- The tests compare several million pairs, every repeated-letter guess included, and compare whole candidate sets after random guess sequences with a brute-force filter that calls `scoreGuess` directly.

Two independent checks run while solving:

- **Audit.** When a board has 64 candidates or fewer, every candidate is re-scored against the whole history with `scoreGuess`, and checked against the letter knowledge. A disagreement throws, which kills the worker and fails the job (fail closed) rather than risk guessing from a wrong set.
- **Impossible states.** If no possible answer fits, the solver searches all accepted guesses (in case the never-an-answer list were wrong). If still nothing fits, it reports 0 candidates with the reason (e.g. "s is yellow after being gray") and keeps playing legal words so the board can finish. It never invents a word. An honest game never triggers this; the tests feed it inconsistent feedback on purpose.

### Letter knowledge

`knowledge.ts` derives, from the feedback alone:

- fixed letters (greens);
- letters excluded from each position (every yellow or gray position);
- for each letter, a minimum count (greens + yellows of it in one guess) and, if any copy was gray, a maximum (exactly that count);
- contradictions: two different greens in one position, a yellow after a gray of the same letter in one guess (the game never produces that), more than five required letters, a letter both fixed and absent.

For feedback the game could actually produce, a word satisfies this knowledge **exactly** when it would have produced every pattern seen; the tests check this equivalence against `scoreGuess`. It is used for explanations and auditing; filtering itself always uses scoring.

### Shared decision tree

All boards with the same history must have the same candidates, so the solver keeps one immutable **node** per distinct history and boards point at nodes. A node holds its sorted candidate list (`Uint16Array`) and its cached choice for 1, 2 or "3 or more" attempts left. With deterministic strategies, thousands of boards walk one decision tree: the 12,580-board benchmark visits about 27,000 positions, and all their candidate lists together take under 1 MB.

On resume, a new worker process receives each board's full public history and walks the tree again from the root. Nothing depends on earlier processes or on anything not in the messages.

## Guess selection

Let `S` be the candidate set, `n = |S|`, and for a guess `g` let `S_k(g)` be the candidates that would give feedback pattern `k` (243 possible patterns). All candidates are equally likely, so the probability of pattern `k` is `n_k / n` where `n_k = |S_k(g)|`.

Every strategy may guess any of the 12,653 accepted words, not only candidates, except where noted.

### Information gain (entropy) — `entropy`, the default

The expected information from `g` is the Shannon entropy of its feedback distribution:

```
H(g) = - Σ_k (n_k/n) log2(n_k/n) = log2 n - (1/n) Σ_k n_k log2 n_k
```

`H` is the expected reduction in `log2` of the number of candidates. It is at most `log2 n` (every candidate in its own group) and at most `log2 243 ≈ 7.92`. The solver computes `Σ n_k log2 n_k` from a precomputed table and picks the `g` with the largest `H`. On equal scores a candidate is preferred (it might win outright), then the earlier word in the list.

### Fewest expected candidates — `expected_size`

```
E(g) = Σ_k (n_k/n) · n_k  −  [g ∈ S]/n  =  (Σ_k n_k² − [g ∈ S]) / n
```

the expected number of candidates left after `g`, counting a win as 0 left. The solver minimises it. Compared with entropy, it punishes large groups more (squares rather than `n log n`) and gives a small explicit reward for guessing a candidate.

### Baselines

- `frequency`: only words that fit. For each letter, count the candidates containing it and the candidates with it in each position; score a word by the sum over its distinct letters and its five positions; play the highest. Cost O(n). Plays like a careful person in "hard mode".
- `random`: a uniformly random fitting word, from a generator seeded by the job's `seed` and the board's history (so the choice depends on the position, not on board order). Because boards share positions, one seed fixes, for example, a single first guess for every board, so results vary a lot between seeds; the benchmark reports ten.

### Endgame rules (all strategies except the baselines)

These are optimal under equally likely candidates, whichever objective is used elsewhere:

- `n = 1`: play it.
- `n = 2`: play one of them. It wins now with probability 1/2 and otherwise identifies the answer; a non-candidate cannot win now and needs two more guesses.
- **One attempt left**: only a candidate can win, so play one (probability `1/n`).
- **Two attempts left**: after `g`, the last guess picks one word of the feedback group, which wins with probability `1/n_k`. So

  ```
  P(win within 2 | g) = Σ_k (n_k/n)(1/n_k) = (number of non-empty groups) / n
  ```

  (the all-green group of a candidate guess counts as a group that already won). The solver maximises the number of groups exactly, over all 12,653 words, and breaks ties with its usual score. A test checks the choice against an exhaustive search.

Outside these cases neither strategy is optimal. Entropy and expected size are one-step (greedy) heuristics: they look one guess ahead and do not minimise the expected number of guesses or the failure rate. Exact optimisation needs a search over the game tree that is far more expensive; no claim of optimality is made.

### Cost

Scoring one guess against `n` candidates is `n` feedback computations. A full search costs `12,653 × n`:

| Position | n | Patterns computed | Time (this machine) |
| --- | --- | --- | --- |
| First guess | 12,580 | 159 million | about 1.85 s |
| Second guesses, all 211 positions | 12,580 in total | 159 million in total | about 1.9 s in total (slowest 0.11 s) |
| Later positions | usually < 30 | small | milliseconds |

The first guess is the same for every board, and later positions are shared, so cost grows with the size of the decision tree, not the number of boards. The worker answers within half the turn timeout; boards it has not reached by then wait for the next turn. On this machine the slowest turn (the first) uses about a fifth of the 10-second limit.

Choices that were considered:

- A precomputed 12,653 × 12,653 pattern matrix (160 MB) would make lookups faster but costs memory and about 2 s to build in every new worker. Computing patterns on demand with a fast scorer is about as fast overall, because each position is evaluated once.
- An opening book (precomputed first guesses) would remove the first-turn cost but must be regenerated whenever the word list changes; not needed at current speeds.
- Restricting the guesses searched (to candidates, or a short list) would be much faster but weaker, and the task requires considering words outside the candidates.

## Phase 3.5: why entropy lost 14 boards, and what fixed 8 of them

`npm run solver:failures [strategy]` replays every lost board on the full 12,580-answer set and records, before each guess, the attempts left, the candidates left, the guess, its feedback, and (with four attempts or fewer) the probability the guess gave of winning in time against the best found by a wide search (300 non-candidate guesses at every level).

Findings for `entropy` (all 14 losses are in `tests/lookahead.test.ts`, replayed deterministically):

- **Candidate elimination was never the cause.** The answer was a candidate at every step of every game (checked after every feedback in the harness and tests).
- **Guess selection was the main cause.** In 8 of the 14 games, with four or three attempts left, a guess existed with a higher chance of winning in time than the one entropy chose. Examples: `kinks`, four left, 31 candidates: entropy played `ginks` (0.968), while `bings` guaranteed the win. `javas`, three left, 20 candidates: `dawah` (0.950) against `caffs` (1.0). `sooks`, three left: `kedgy` (0.889) against `karzy` (1.0). Entropy maximises information, not the chance of finishing in time; near the end those differ.
- **The rest were lost earlier.** For `zills`, `vills`, `zests`, `sazes` and `sines`, no searched guess with four attempts left could guarantee a win (best 0.944 to 0.983): large families like `_ills` (11 fitting words) or `_ines` (9) entered the endgame too big. `joked` was lost by the lookahead strategy too, but the wide search found a certain guess (`whomp`) that the strategy's narrower default search misses.
- **Insufficient attempts.** Every loss is ultimately a family with more members than attempts left; for those six, avoiding it would need search from five attempts left, where positions have hundreds of candidates.

Three-step lookahead was tested rather than assumed. Searching only at three left removes 5 of the 14 losses (9 remain); adding four left removes 8 (6 remain); widening the search beyond the defaults changed nothing.

## Lookahead (`lookahead`) and the endgame planner

Let `w(x)` be the prior weight of candidate `x` (1 for every word under the uniform model), `W(S)` the total weight of a set, and `S_k(g)` the candidates that give feedback `k` to guess `g`. The probability of winning within `a` guesses from candidate set `S` with best play is

```
V(S, 1) = max_{x in S} w(x) / W(S)                                     only a fitting word can win
V(S, a) = max_g  sum_k  W(S_k(g)) / W(S) * V'(S_k(g), a - 1)            a >= 2
```

where `V'` is 1 for the all-green group (already won) and `V` otherwise. `V(S, 2)` reduces to `(sum over groups of the heaviest word) / W(S)`, the Phase 3 two-left rule generalised to weights.

The strategy plays:

| Position | Rule |
| --- | --- |
| one candidate; two candidates; last attempt | as in Phase 3 (the heaviest fitting word under weights) |
| two attempts left | the exact `V(S, 2)` optimum over all 12,653 guesses |
| three left and at most 120 candidates; four left and at most 60 | the guess with the highest searched `V(S, a)`; ties keep the most informative guess |
| anything else | the most informative guess (weighted entropy) |

Search (`planner.ts`): the decision considers the candidates plus the 60 most informative other words; positions inside the search consider the candidates plus 15. `V(·, 2)` is always searched over every word. Values are memoised per (candidate set, attempts). Groups are visited heaviest first, and a guess is abandoned as soon as its best possible total cannot beat the best guess so far; the search stops at certainty. A work budget of 150 million feedback computations per decision falls back to information gain if exceeded (deterministic, so results do not depend on machine speed). With the restricted pools, values for three or more attempts are lower bounds on the true optimum, which is why explanations say "searched". A test checks the planner against an exhaustive search on small word lists, where it must be exact.

Cost: about 4 times the CPU of entropy over the full answer set (26 s against 6.6 s in one process), almost all of it in endgame positions; 0.5 ms per guess on average, with single decisions up to about a second. Peak worker memory 289 MB in a 12,580-board job (limit 512 MB).

## Common-answer weighting (`weighted`)

The prior weight is 1 for a word on the public common-answer list and 0.1 for any other allowed answer: a fixed constant, the same in every session, independent of board count or of how the server draws answers. It changes probabilities (which guess is most informative, which fitting word to play last), never which words fit. Every rule above uses the weighted formulas: entropy `log2 W - (1/W) sum_k W_k log2 W_k`, expected remaining `sum_k (W_k / W) n_k`.

0.1 was chosen by trying 0.02, 0.1 and 0.3 on the benchmark sets (all results are in `solver-benchmark.md`), so its numbers are tuned, not held out. The tradeoff is real: on the 2,061 common answers it averages 3.754 guesses against 3.954 for uniform lookahead; on all 12,580 answers it averages 4.091 against 4.066 and loses one more board, because rare answers are treated as less likely.

## Events

Per turn of a job, the job manager publishes one `solver.decisions` event with a compact record for each guess (guess, candidates before, eliminated, mode, bits, expected remaining, groups, win probability, guesses scored, compute time, reused), then the game publishes one `board.guesses` event with every accepted guess and its feedback. The solver's sentence and sample words are kept on the server and fetched per board by the dashboard. See [live-updates.md](live-updates.md) and [dashboard.md](dashboard.md).

## Results

See [solver-benchmark.md](solver-benchmark.md) (regenerate with `npm run bench:solver`). On every possible answer (12,580 boards, six attempts), one process:

| Strategy | Mean guesses (solved) | Solved in 6 | Lost | Time |
| --- | --- | --- | --- | --- |
| entropy (Phase 3, unchanged) | 4.063 | 99.89% | 14 | 6.3 s |
| expected_size | 4.104 | 99.86% | 17 | 6.3 s |
| frequency | 4.274 | 89.67% | 1,299 | 0.3 s |
| random (10 seeds) | 4.493 to 4.846 | 81.38% to 86.58% | | 0.3 s |
| lookahead | 4.066 | 99.95% | 6 | 25.8 s |
| weighted | 4.091 | 99.94% | 7 | 24.4 s |

On the 2,061 common answers: entropy and lookahead 3.954 (0 lost), weighted 3.754 (0 lost).

None of these is optimal. Lookahead maximises the chance of winning only within its searched pool and only from four attempts left; earlier guesses are information-greedy.

## Possible improvements

- **Search from five attempts left** for positions that lead into large families; the remaining six losses need it, but those positions have hundreds of candidates.
- **An opening book** for the second guess would remove about half of the entropy strategy's cost.
- **Cross-board deduction** within a job (a solved answer cannot be another board's answer).
