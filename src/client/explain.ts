/**
 * Turns recorded solver decisions and public feedback into sentences. Every
 * sentence states a recorded number (from the worker's decision record) or a
 * fact that follows from the feedback (derived here with the game's rules).
 * Nothing is inferred about why the solver "thought" something beyond the
 * rule it recorded using.
 */
import type { DecisionMode } from '../shared/events.ts';
import { decodePattern, type Pattern } from '../shared/feedback.ts';
import { deriveKnowledge, type Knowledge, type Observation } from '../shared/knowledge.ts';
import type { DecisionRecord } from '../shared/jobs.ts';

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth'];
const n = (x: number) => x.toLocaleString('en-US');
const pct = (p: number) => `${(100 * p).toFixed(p >= 0.9995 || p <= 0.0005 ? 0 : 1)}%`;

export const MODE_LABEL: Record<DecisionMode, string> = {
  only: 'Only one candidate',
  pair: 'Two candidates',
  last: 'Last attempt',
  two_left: 'Exact endgame (2 left)',
  lookahead: 'Lookahead search',
  entropy: 'Information gain',
  expected_size: 'Fewest expected',
  frequency: 'Letter frequency',
  random: 'Random fitting word',
  none: 'No candidate fits',
};

/** What the rule that decided does, in one sentence, with the recorded numbers. */
export function ruleSentence(d: DecisionRecord, attemptsLeft: number): string {
  switch (d.mode) {
    case 'only':
      return 'Only one word fitted the feedback, so the solver played it.';
    case 'pair':
      return attemptsLeft >= 2
        ? 'Two words fitted; playing one of them either wins now or identifies the other for the next guess.'
        : 'Two words fitted with one attempt left: whichever it played, the chance was 50%.';
    case 'last':
      return `Last attempt: only a fitting word can win, so it played one (${d.winProbability === null ? 'chance not recorded' : `${pct(d.winProbability)} chance`}).`;
    case 'two_left':
      return `Two attempts left: switched to an exact search of every guess for the best chance to win in time${d.winProbability === null ? '' : ` (${pct(d.winProbability)})`}.`;
    case 'lookahead':
      return `Switched to endgame optimisation because ${attemptsLeft} attempts remained: it searched for the guess most likely to win in time${d.winProbability === null ? '' : ` (${pct(d.winProbability)})`}, not only the most informative one.`;
    case 'entropy':
      return `Selected because it maximises expected information gain: ${d.bits.toFixed(2)} bits, dividing ${n(d.remaining)} candidates into ${n(d.groups)} feedback groups.`;
    case 'expected_size':
      return `Selected because it leaves the fewest candidates on average: about ${d.expectedRemaining.toFixed(1)} of ${n(d.remaining)}.`;
    case 'frequency':
      return `Baseline: the fitting word whose letters are most common among the ${n(d.remaining)} candidates.`;
    case 'random':
      return `Baseline: a random fitting word (one of ${n(d.remaining)}), from a seeded generator.`;
    case 'none':
      return 'No word fitted the feedback; the solver played an arbitrary legal word.';
  }
}

/** Facts learned from one guess's feedback, given what was known before it. */
export function learned(before: Knowledge, after: Knowledge): string[] {
  const facts: string[] = [];
  for (let i = 0; i < 5; i++) {
    if (after.fixed[i] && !before.fixed[i]) facts.push(`Confirmed the ${ORDINAL[i]} letter is ${after.fixed[i]!.toUpperCase()}.`);
  }
  const found = [...after.min].filter(([l, c]) => c > (before.min.get(l) ?? 0) && after.fixed.filter((f) => f === l).length < c).map(([l]) => l.toUpperCase());
  if (found.length) facts.push(`Found ${found.join(', ')} elsewhere in the word.`);
  const ruledOut = [...after.max].filter(([l, c]) => c === 0 && before.max.get(l) !== 0).map(([l]) => l.toUpperCase());
  if (ruledOut.length) facts.push(`Ruled out ${ruledOut.join(', ')}.`);
  const capped = [...after.max].filter(([l, c]) => c > 0 && before.max.get(l) !== c).map(([l, c]) => `${l.toUpperCase()} at most ${c}×`);
  if (capped.length) facts.push(`Letter counts: ${capped.join(', ')}.`);
  return facts;
}

export interface TurnStory {
  index: number;
  guess: string;
  pattern: Pattern;
  feedback: ReturnType<typeof decodePattern>;
  /** Candidates before and after the feedback of this guess (public computation). */
  before: number;
  after: number;
  decision: DecisionRecord | null;
  attemptsLeft: number;
  facts: string[];
}

/** One entry per guess on the board, joining feedback, candidate counts and the decision behind it. */
export function tellBoard(
  guesses: readonly { word: string; pattern: Pattern }[],
  candidatesAfter: readonly number[],
  initialCandidates: number,
  decisions: readonly DecisionRecord[],
  maxAttempts: number,
): TurnStory[] {
  const history: Observation[] = [];
  let known = deriveKnowledge([]);
  return guesses.map((g, index) => {
    history.push({ guess: g.word, pattern: g.pattern });
    const next = deriveKnowledge(history);
    const facts = learned(known, next);
    known = next;
    // The newest decision for this position that played this word (a resumed job may have decided twice).
    const decision = [...decisions].reverse().find((d) => d.boardRevision === index && d.guess === g.word) ?? null;
    return {
      index,
      guess: g.word,
      pattern: g.pattern,
      feedback: decodePattern(g.pattern),
      before: index === 0 ? initialCandidates : candidatesAfter[index - 1]!,
      after: candidatesAfter[index]!,
      decision,
      attemptsLeft: maxAttempts - index,
      facts,
    };
  });
}
