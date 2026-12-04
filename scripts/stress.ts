import { stress } from './stress-run.ts';

const count = Number(process.argv[2] ?? 10_000);
await stress(count, console.log);
console.log('PASS: all boards independent, all answers unique.');
