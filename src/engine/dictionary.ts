import { isWellFormedWord } from '../shared/words.ts';

/** Word indices are stored in 16 bits by the session. */
const MAX_WORDS = 0x10000;

export class Dictionary {
  /** Every accepted guess, sorted. A word's position here is its id. */
  readonly words: readonly string[];
  /** Ids of common words, preferred as answers. */
  readonly commonAnswerIds: readonly number[];
  /** Ids of other words usable as answers once the common pool runs out. */
  readonly rareIds: readonly number[];
  /** The common answers as words (public: data/answers.txt without blocked words). */
  readonly commonAnswers: readonly string[];
  /** Accepted guesses that are never chosen as answers (blocked words). Public, like the rest of the list. */
  readonly neverAnswers: readonly string[];
  readonly #ids: Map<string, number>;

  /** `blocked` words are accepted as guesses but are never chosen as answers. */
  constructor(guesses: readonly string[], answers: readonly string[], blocked: readonly string[] = []) {
    for (const list of [guesses, answers]) {
      const bad = list.find((w) => !isWellFormedWord(w));
      if (bad !== undefined) throw new Error(`Dictionary entry is not a lowercase five-letter word: "${bad}"`);
      if (new Set(list).size !== list.length) throw new Error('Dictionary contains duplicate entries');
    }
    this.words = [...guesses].sort();
    if (this.words.length > MAX_WORDS) throw new Error(`Dictionary exceeds ${MAX_WORDS} words`);
    this.#ids = new Map(this.words.map((w, i) => [w, i]));

    const excluded = new Set(blocked);
    const common = new Set<number>();
    for (const answer of answers) {
      const id = this.#ids.get(answer);
      if (id === undefined) throw new Error(`Answer "${answer}" is not a valid guess`);
      if (!excluded.has(answer)) common.add(id);
    }
    this.commonAnswerIds = [...common];
    this.rareIds = this.words.map((_, i) => i).filter((i) => !common.has(i) && !excluded.has(this.words[i]!));
    this.neverAnswers = this.words.filter((w) => excluded.has(w));
    this.commonAnswers = this.commonAnswerIds.map((i) => this.words[i]!);
  }

  /** Most boards one session can have, since every board needs its own answer. */
  get answerCapacity(): number {
    return this.commonAnswerIds.length + this.rareIds.length;
  }

  idOf(word: string): number | undefined {
    return this.#ids.get(word);
  }
}
