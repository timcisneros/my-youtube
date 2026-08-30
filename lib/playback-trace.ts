import { AsyncLocalStorage } from 'node:async_hooks';

type PlaybackTrace = {
  attemptId: string;
  startedAt: number;
};

const storage = new AsyncLocalStorage<PlaybackTrace>();
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizePlaybackAttemptId(value: unknown) {
  const attemptId = typeof value === 'string' ? value : '';
  return ATTEMPT_ID_PATTERN.test(attemptId) ? attemptId : '';
}

function runWithPlaybackTrace<T>(attemptId: unknown, callback: () => T): T {
  const sanitized = sanitizePlaybackAttemptId(attemptId);
  if (!sanitized) return callback();
  return storage.run({ attemptId: sanitized, startedAt: Date.now() }, callback);
}

function currentPlaybackTrace() {
  return storage.getStore() || null;
}

function currentPlaybackAttemptId() {
  return currentPlaybackTrace()?.attemptId || '';
}

export {
  currentPlaybackAttemptId,
  runWithPlaybackTrace,
  sanitizePlaybackAttemptId,
};
