import { test } from 'node:test';
import { stress } from '../scripts/stress-run.ts';

test('10,000 boards: unique answers and independent state', () => stress(10_000));
