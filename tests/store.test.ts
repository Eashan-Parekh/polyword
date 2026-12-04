import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { GameStore } from '../src/client/store.ts';
import type { GameApi } from '../src/shared/api.ts';
import { newService } from './helpers.ts';

async function flakyStore(failures: number, code?: string) {
  const service = newService();
  const summary = await service.createSession({ boardCount: 2 });
  let reads = 0;
  const api: GameApi = Object.assign(Object.create(service), {
    getBoards: async (id: string, boardIds: number[]) => {
      if (++reads <= failures) throw Object.assign(new Error('offline'), { code });
      return service.getBoards(id, boardIds);
    },
  });
  const store = new GameStore(api, summary, 'aa', 5);
  store.subscribe(() => {});
  return { store, reads: () => reads };
}

test('a failed board read is retried and the error clears', async () => {
  const { store, reads } = await flakyStore(2);
  store.ensureBoard(0);
  store.ensureBoard(1);
  await sleep(0);
  assert.equal(store.loadError, 'offline');
  await sleep(80);
  assert.equal(reads(), 3);
  assert.ok(store.board(0) && store.board(1));
  assert.equal(store.loadError, null);
});

test('an expired session is not retried', async () => {
  const { store, reads } = await flakyStore(99, 'session_not_found');
  store.ensureBoard(0);
  await sleep(50);
  assert.equal(reads(), 1);
  assert.equal(store.loadError, 'offline');
});
