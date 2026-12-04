/** Returns an integer in [0, bound). */
export type RandomInt = (bound: number) => number;

/** Unbiased, cryptographically strong; answers cannot be predicted from earlier sessions. */
export const secureRandomInt: RandomInt = (bound) => {
  const limit = 2 ** 32 - (2 ** 32 % bound);
  const buffer = new Uint32Array(1);
  do crypto.getRandomValues(buffer);
  while (buffer[0]! >= limit);
  return buffer[0]! % bound;
};

/** Uniform sample of `count` distinct items, in random order (partial Fisher-Yates). */
export function sample<T>(items: readonly T[], count: number, random: RandomInt): T[] {
  const pool = items.slice();
  for (let i = 0; i < count; i++) {
    const j = i + random(pool.length - i);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  pool.length = count;
  return pool;
}
