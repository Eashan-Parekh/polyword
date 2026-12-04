import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { newService } from './helpers.ts';

const app = createApp(newService());
let base = '';
before(async () => {
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api`;
});
after(() => app.close());

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('a game can be played over HTTP without ever receiving a secret', async () => {
  const created = await post('/sessions', { boardCount: 2 });
  assert.equal(created.status, 201);
  const { sessionId } = (await created.json()) as { sessionId: string };

  const guessed = await post(`/sessions/${sessionId}/guesses`, { guesses: [{ boardId: 0, guess: 'crane' }] });
  const text = await guessed.text();
  assert.doesNotMatch(text, /answer|secret/i);
  assert.equal((JSON.parse(text) as { results: { ok: boolean }[] }).results[0]!.ok, true);

  const statuses = await (await fetch(`${base}/sessions/${sessionId}/statuses`)).json();
  assert.match((statuses as { statuses: string }).statuses, /^[awl]{2}$/);
  assert.equal((await post(`/sessions/${sessionId}/boards/1/reveal`, {})).status, 400);
});

test('reveal needs an explicit board number', async () => {
  const { sessionId } = (await (await post('/sessions', { boardCount: 1, maxAttempts: 1 })).json()) as { sessionId: string };
  await post(`/sessions/${sessionId}/guesses`, { guesses: [{ boardId: 0, guess: 'crane' }] });
  for (const id of ['', '0x0', '0.0', '%20']) {
    assert.equal((await post(`/sessions/${sessionId}/boards/${id}/reveal`, {})).status, 404, `board id "${id}"`);
  }
  assert.equal((await post(`/sessions/${sessionId}/boards/0/reveal`, {})).status, 200);
});

test('bad requests are refused', async () => {
  assert.equal((await post('/sessions', { boardCount: '3' })).status, 400);
  assert.equal((await post('/sessions', null)).status, 400);
  assert.equal((await fetch(`${base}/sessions`, { method: 'POST', body: '{"boardCount":1}' })).status, 400);
  assert.equal((await fetch(`${base}/sessions/nope`)).status, 404);

  const foreignHost = await new Promise<number>((done) => {
    const url = new URL(`${base}/rules`);
    request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Host: 'evil.example' } }, (res) => {
      res.resume();
      done(res.statusCode!);
    }).end();
  });
  assert.equal(foreignHost, 403);
});
