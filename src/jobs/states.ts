import type { JobAction, JobState } from '../shared/jobs.ts';

/** Every allowed state change. Anything else is a bug or an invalid request. */
export const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  created: ['queued', 'cancelled', 'completed'],
  queued: ['running', 'paused', 'cancelled', 'completed'],
  running: ['paused', 'cancelling', 'completed', 'failed'],
  paused: ['queued', 'cancelled', 'completed'],
  cancelling: ['cancelled'],
  cancelled: [],
  completed: [],
  failed: [],
};

/** What a person may ask for, and the state it leads to. */
export const ACTIONS: Readonly<Record<JobAction, Partial<Record<JobState, JobState>>>> = {
  start: { created: 'queued' },
  pause: { queued: 'paused', running: 'paused' },
  resume: { paused: 'queued' },
  cancel: { created: 'cancelled', queued: 'cancelled', paused: 'cancelled', running: 'cancelling' },
};
