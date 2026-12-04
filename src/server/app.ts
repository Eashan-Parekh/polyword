import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { GameError } from '../engine/errors.ts';
import type { GameService } from '../engine/gameService.ts';
import type { JobManager } from '../jobs/manager.ts';
import type { JobAction, JobRequest } from '../shared/jobs.ts';
import { streamEvents } from './eventStream.ts';
import type { ErrorCode, GuessRequest } from '../shared/api.ts';

const MAX_BODY_BYTES = 1_000_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const STATUS_FOR: Partial<Record<ErrorCode, number>> = {
  session_not_found: 404,
  board_not_found: 404,
  job_not_found: 404,
  board_assigned: 409,
  invalid_transition: 409,
  job_limit: 429,
  session_limit: 429,
  solver_unavailable: 503,
};

export function createApp(service: GameService, staticDir?: string, jobs?: JobManager): Server {
  return createServer((req, res) => {
    handle(service, jobs, staticDir, req, res).catch((error: unknown) => {
      if (error instanceof GameError) {
        send(res, STATUS_FOR[error.code] ?? 400, { error: error.code, message: error.message });
      } else {
        console.error(error);
        send(res, 500, { error: 'internal', message: 'Internal error' });
      }
    });
  });
}

async function handle(
  service: GameService,
  jobs: JobManager | undefined,
  staticDir: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Local app: refuse other Host names so a web page cannot reach it via DNS rebinding.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (!LOCAL_HOSTS.has(host)) return send(res, 403, { error: 'forbidden', message: 'Local access only' });

  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  if (!path.startsWith('/api/')) return serveStatic(staticDir, path, res);

  const [, , resource, sessionId, action, boardId, verb] = path.split('/');
  const method = req.method;

  if (resource === 'rules' && method === 'GET') return send(res, 200, await service.getRules());
  if (resource === 'solver' && sessionId === 'concurrency' && method === 'POST' && jobs) {
    const { maxRunning } = await readJson(req);
    return send(res, 200, await jobs.setConcurrency(maxRunning as number));
  }
  if (resource !== 'sessions') return notFound(res);

  if (!sessionId) {
    if (method !== 'POST') return notFound(res);
    const body = await readJson(req);
    const { boardCount, maxAttempts } = body;
    if (typeof boardCount !== 'number' || (maxAttempts !== undefined && typeof maxAttempts !== 'number')) {
      throw new GameError('invalid_config', 'boardCount and maxAttempts must be numbers');
    }
    return send(res, 201, await service.createSession({ boardCount, maxAttempts }));
  }

  if (!action) {
    if (method === 'GET') return send(res, 200, await service.getSession(sessionId));
    if (method === 'DELETE') {
      await service.deleteSession(sessionId);
      return send(res, 200, {});
    }
    return notFound(res);
  }

  if (action === 'jobs' && jobs) {
    const jobId = boardId; // fifth path segment
    if (method === 'GET' && !verb) {
      return send(res, 200, jobId ? await jobs.getJob(sessionId, jobId) : await jobs.listJobs(sessionId));
    }
    if (method !== 'POST') return notFound(res);
    const body = await readJson(req); // also enforces the JSON content type
    if (!jobId) return send(res, 201, await jobs.createJob(sessionId, body as unknown as JobRequest));
    return send(res, 200, await jobs.jobAction(sessionId, jobId, verb as JobAction));
  }

  if (action === 'statuses' && method === 'GET') {
    return send(res, 200, { statuses: await service.getStatuses(sessionId) });
  }
  if (action === 'snapshot' && method === 'GET') {
    return send(res, 200, await service.getSnapshot(sessionId));
  }
  if (action === 'events' && method === 'GET') {
    // A reconnecting EventSource sends Last-Event-ID, which is newer than the original URL.
    const after = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
    if (typeof after !== 'string' || !/^\d{1,15}$/.test(after)) {
      throw new GameError('invalid_request', 'after must be a revision number');
    }
    await service.getSession(sessionId); // 404 before any stream headers are sent
    return streamEvents(service, res, sessionId, Number(after));
  }
  if (action === 'boards' && verb === 'analysis' && method === 'GET' && jobs) {
    if (!/^\d+$/.test(boardId ?? '')) throw new GameError('board_not_found', 'No such board');
    return send(res, 200, await jobs.analyzeBoard(sessionId, Number(boardId)));
  }
  if (method !== 'POST') return notFound(res);

  if (action === 'boards' && boardId === undefined) {
    const { boardIds } = await readJson(req);
    if (!Array.isArray(boardIds) || !boardIds.every((id) => Number.isInteger(id))) {
      throw new GameError('invalid_request', 'boardIds must be an array of integers');
    }
    return send(res, 200, { boards: await service.getBoards(sessionId, boardIds as number[]) });
  }
  if (action === 'boards' && verb === 'reveal') {
    // Number('') is 0, so insist on digits before converting.
    if (!/^\d+$/.test(boardId ?? '')) throw new GameError('board_not_found', 'No such board');
    await readJson(req);
    return send(res, 200, { answer: await service.revealAnswer(sessionId, Number(boardId)) });
  }
  if (action === 'guesses') {
    const { guesses } = await readJson(req);
    if (!Array.isArray(guesses) || !guesses.every(isGuessRequest)) {
      throw new GameError('invalid_request', 'guesses must be an array of {boardId, guess}');
    }
    return send(res, 200, await service.submitGuesses(sessionId, guesses));
  }
  return notFound(res);
}

function isGuessRequest(value: unknown): value is GuessRequest {
  const g = value as GuessRequest | null;
  return (
    typeof g === 'object' &&
    g !== null &&
    Number.isInteger(g.boardId) &&
    typeof g.guess === 'string' &&
    (g.expectedRevision === undefined || Number.isInteger(g.expectedRevision))
  );
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring JSON forces a CORS preflight for cross-site callers, which we never approve.
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new GameError('invalid_request', 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new GameError('invalid_request', 'Request body too large');
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
  } catch {
    // fall through to the error below
  }
  throw new GameError('invalid_request', 'Body must be a JSON object');
}

function serveStatic(staticDir: string | undefined, path: string, res: ServerResponse): void {
  if (!staticDir) return notFound(res);
  const file = normalize(join(staticDir, path === '/' ? 'index.html' : path));
  if (!file.startsWith(normalize(staticDir) + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return notFound(res);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function notFound(res: ServerResponse): void {
  send(res, 404, { error: 'not_found', message: 'Not found' });
}
