/**
 * The public word list in a form that is fast to score.
 *
 * `pattern(guess, secret)` must agree with `scoreGuess` in src/shared/feedback.ts
 * (the game's own evaluator) for every pair of words. tests/solver.test.ts checks
 * it against `scoreGuess` on millions of pairs, and `npm run solver:verify`
 * checks every pair of the real dictionary.
 */
import { WORD_LENGTH, isWellFormedWord } from '../shared/words.ts';

/** Word indices are stored in 16 bits. */
export const MAX_LEXICON = 0x10000;

export class Lexicon {
  readonly words: readonly string[];
  readonly size: number;
  /** Letter codes (0..25), one array per position, for the hot loops. */
  readonly c0: Uint8Array;
  readonly c1: Uint8Array;
  readonly c2: Uint8Array;
  readonly c3: Uint8Array;
  readonly c4: Uint8Array;
  /** Letter codes, five per word, for the general scorer. */
  readonly codes: Uint8Array;
  /** Bit L is set if the word contains letter L. */
  readonly mask: Uint32Array;
  /** 1 if the word's five letters are all different. */
  readonly distinct: Uint8Array;
  readonly #index: Map<string, number>;

  constructor(words: readonly string[]) {
    if (words.length === 0 || words.length > MAX_LEXICON) throw new Error('Word list size out of range');
    const bad = words.find((w) => !isWellFormedWord(w));
    if (bad !== undefined) throw new Error(`Not a lowercase five-letter word: ${JSON.stringify(bad)}`);
    this.words = [...words];
    this.size = words.length;
    this.#index = new Map(this.words.map((w, i) => [w, i]));
    if (this.#index.size !== this.size) throw new Error('Word list has duplicates');

    const n = this.size;
    this.c0 = new Uint8Array(n);
    this.c1 = new Uint8Array(n);
    this.c2 = new Uint8Array(n);
    this.c3 = new Uint8Array(n);
    this.c4 = new Uint8Array(n);
    this.codes = new Uint8Array(n * WORD_LENGTH);
    this.mask = new Uint32Array(n);
    this.distinct = new Uint8Array(n);
    const columns = [this.c0, this.c1, this.c2, this.c3, this.c4];
    for (let i = 0; i < n; i++) {
      let mask = 0;
      for (let p = 0; p < WORD_LENGTH; p++) {
        const code = this.words[i]!.charCodeAt(p) - 97;
        columns[p]![i] = code;
        this.codes[i * WORD_LENGTH + p] = code;
        mask |= 1 << code;
      }
      this.mask[i] = mask;
      this.distinct[i] = popcount(mask) === WORD_LENGTH ? 1 : 0;
    }
  }

  indexOf(word: string): number | undefined {
    return this.#index.get(word);
  }

  /**
   * Feedback for `guess` if the answer were `secret`, as the game encodes it
   * (base 3, position 0 lowest; 0 absent, 1 present, 2 correct).
   * Greens are claimed first; then each unclaimed secret letter can turn at
   * most one guess letter yellow, left to right.
   */
  pattern(guess: number, secret: number): number {
    const g = guess * WORD_LENGTH;
    const s = secret * WORD_LENGTH;
    const codes = this.codes;
    let pattern = 0;
    /** Secret positions already used by a green or a yellow. */
    let used = 0;
    for (let i = 0, place = 1; i < WORD_LENGTH; i++, place *= 3) {
      if (codes[g + i] === codes[s + i]) {
        pattern += 2 * place;
        used |= 1 << i;
      }
    }
    for (let i = 0, place = 1; i < WORD_LENGTH; i++, place *= 3) {
      const letter = codes[g + i];
      if (letter === codes[s + i]) continue;
      for (let j = 0; j < WORD_LENGTH; j++) {
        if ((used & (1 << j)) === 0 && codes[s + j] === letter) {
          used |= 1 << j;
          pattern += place;
          break;
        }
      }
    }
    return pattern;
  }

  /**
   * Writes pattern(guess, s) for every s in `secrets` into `out`.
   * A guess with five different letters takes a shortcut: a letter is yellow
   * exactly when it is in the secret but not in that position, because no
   * other guess letter can have claimed it.
   */
  patternsInto(guess: number, secrets: Uint16Array, count: number, out: Uint8Array): void {
    const { c0, c1, c2, c3, c4, mask } = this;
    const g0 = c0[guess]!, g1 = c1[guess]!, g2 = c2[guess]!, g3 = c3[guess]!, g4 = c4[guess]!;
    if (this.distinct[guess] === 0) return this.#repeatedInto(guess, secrets, count, out);
    const b0 = 1 << g0, b1 = 1 << g1, b2 = 1 << g2, b3 = 1 << g3, b4 = 1 << g4;
    for (let k = 0; k < count; k++) {
      const s = secrets[k]!;
      const m = mask[s]!;
      out[k] =
        (c0[s] === g0 ? 2 : m & b0 ? 1 : 0) +
        3 * (c1[s] === g1 ? 2 : m & b1 ? 1 : 0) +
        9 * (c2[s] === g2 ? 2 : m & b2 ? 1 : 0) +
        27 * (c3[s] === g3 ? 2 : m & b3 ? 1 : 0) +
        81 * (c4[s] === g4 ? 2 : m & b4 ? 1 : 0);
    }
  }

  /**
   * A guess with a repeated letter. Per secret: count each guess letter among
   * the secret's non-green positions, then hand those out as yellows to the
   * guess's non-green positions from left to right (the game's rule).
   */
  #repeatedInto(guess: number, secrets: Uint16Array, count: number, out: Uint8Array): void {
    const { c0, c1, c2, c3, c4 } = this;
    const g = [c0[guess]!, c1[guess]!, c2[guess]!, c3[guess]!, c4[guess]!];
    // Slots for the guess's distinct letters (at most four of them).
    const letters: number[] = [];
    const slot = g.map((l) => {
      const at = letters.indexOf(l);
      return at === -1 ? letters.push(l) - 1 : at;
    });
    const [g0, g1, g2, g3, g4] = g as [number, number, number, number, number];
    const [k0, k1, k2, k3, k4] = slot as [number, number, number, number, number];
    const l0 = letters[0] ?? -1, l1 = letters[1] ?? -1, l2 = letters[2] ?? -1, l3 = letters[3] ?? -1;
    const n = this.#slots;
    for (let k = 0; k < count; k++) {
      const s = secrets[k]!;
      const s0 = c0[s]!, s1 = c1[s]!, s2 = c2[s]!, s3 = c3[s]!, s4 = c4[s]!;
      n[0] = n[1] = n[2] = n[3] = 0;
      let p = 0;
      if (s0 === g0) p += 2; else if (s0 === l0) n[0]++; else if (s0 === l1) n[1]++; else if (s0 === l2) n[2]++; else if (s0 === l3) n[3]++;
      if (s1 === g1) p += 6; else if (s1 === l0) n[0]++; else if (s1 === l1) n[1]++; else if (s1 === l2) n[2]++; else if (s1 === l3) n[3]++;
      if (s2 === g2) p += 18; else if (s2 === l0) n[0]++; else if (s2 === l1) n[1]++; else if (s2 === l2) n[2]++; else if (s2 === l3) n[3]++;
      if (s3 === g3) p += 54; else if (s3 === l0) n[0]++; else if (s3 === l1) n[1]++; else if (s3 === l2) n[2]++; else if (s3 === l3) n[3]++;
      if (s4 === g4) p += 162; else if (s4 === l0) n[0]++; else if (s4 === l1) n[1]++; else if (s4 === l2) n[2]++; else if (s4 === l3) n[3]++;
      if (s0 !== g0 && n[k0]! > 0) { n[k0]!--; p += 1; }
      if (s1 !== g1 && n[k1]! > 0) { n[k1]!--; p += 3; }
      if (s2 !== g2 && n[k2]! > 0) { n[k2]!--; p += 9; }
      if (s3 !== g3 && n[k3]! > 0) { n[k3]!--; p += 27; }
      if (s4 !== g4 && n[k4]! > 0) { n[k4]!--; p += 81; }
      out[k] = p;
    }
  }

  readonly #slots = new Int32Array(4);
}

function popcount(x: number): number {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
}
