import type { ErrorCode, GameApi, RevealApi } from '../shared/api.ts';
import type { JobApi } from '../shared/jobs.ts';

export class ApiError extends Error {
  readonly code: ErrorCode | 'internal' | 'offline';
  constructor(code: ApiError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    data = await response.json();
  } catch {
    throw new ApiError('offline', 'Cannot reach the game server');
  }
  if (!response.ok) {
    const { error, message } = data as { error: ApiError['code']; message: string };
    throw new ApiError(error, message);
  }
  return data as T;
}

const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;

export const api: GameApi & RevealApi & JobApi = {
  listJobs: (id) => request('GET', `${session(id)}/jobs`),
  setConcurrency: (maxRunning) => request('POST', '/solver/concurrency', { maxRunning }),
  analyzeBoard: (id, boardId) => request('GET', `${session(id)}/boards/${boardId}/analysis`),
  createJob: (id, job) => request('POST', `${session(id)}/jobs`, job),
  jobAction: (id, jobId, action) => request('POST', `${session(id)}/jobs/${encodeURIComponent(jobId)}/${action}`, {}),
  getRules: () => request('GET', '/rules'),
  createSession: (config) => request('POST', '/sessions', config),
  getSession: (id) => request('GET', session(id)),
  getStatuses: async (id) => (await request<{ statuses: string }>('GET', `${session(id)}/statuses`)).statuses,
  getSnapshot: (id) => request('GET', `${session(id)}/snapshot`),
  getBoards: async (id, boardIds) =>
    (await request<{ boards: Awaited<ReturnType<GameApi['getBoards']>> }>('POST', `${session(id)}/boards`, { boardIds }))
      .boards,
  submitGuesses: (id, guesses) => request('POST', `${session(id)}/guesses`, { guesses }),
  deleteSession: async (id) => void (await request('DELETE', session(id))),
  revealAnswer: async (id, boardId) =>
    (await request<{ answer: string }>('POST', `${session(id)}/boards/${boardId}/reveal`, {})).answer,
};
