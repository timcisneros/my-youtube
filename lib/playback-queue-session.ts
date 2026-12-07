import type { Request } from 'express';
import type { SessionData } from 'express-session';
import { normalizePlaybackQueue, type PlaybackQueueState } from './playback-queue.js';

type AtomicSessionStore = {
  readSerializedSession(sid: string): Promise<string | null>;
  compareAndSetSession(sid: string, expected: string, replacement: string): Promise<boolean>;
};

async function updatePlaybackSession<T>(
  req: Request,
  update: (session: SessionData) => { session: SessionData; result: T }
    | Promise<{ session: SessionData; result: T }>,
) {
  const store = req.sessionStore as typeof req.sessionStore & AtomicSessionStore;
  const sid = req.sessionID;
  for (let attempt = 0; attempt < 8; attempt++) {
    const snapshot = await store.readSerializedSession(sid);
    if (!snapshot) throw new Error('Playback session expired');
    const session = JSON.parse(snapshot) as SessionData;
    if (session.userId !== req.session.userId) throw new Error('Playback session changed');
    const updated = await update(session);
    if (updated.session === session) return updated.result;
    // Write through the store so Express only touches the request's session
    // when the response ends. Saving req.session would write its old snapshot.
    if (await store.compareAndSetSession(sid, snapshot, JSON.stringify(updated.session))) return updated.result;
  }
  throw new Error('Playback queue changed too often to apply the update');
}

function claimWatchPlayback(req: Request, playbackAttemptId: string) {
  // Capture request order once, before storage I/O. Retrying a conflicting
  // write must keep the original order.
  const startedAt = performance.timeOrigin + performance.now();
  return updatePlaybackSession(req, session => {
    const previous = session.watchPlaybackStartedAt ?? 0;
    if (previous > startedAt
      || (previous === startedAt && (session.watchPlaybackAttemptId ?? '') >= playbackAttemptId)) {
      return { session, result: undefined };
    }
    return {
      session: { ...session, watchPlaybackAttemptId: playbackAttemptId, watchPlaybackStartedAt: startedAt },
      result: undefined,
    };
  });
}

function updatePlaybackQueueSession(
  req: Request,
  update: (queue: PlaybackQueueState | null) => PlaybackQueueState | null | Promise<PlaybackQueueState | null>,
  watchPlaybackAttemptId?: string,
) {
  return updatePlaybackSession(req, async session => {
    if (watchPlaybackAttemptId && session.watchPlaybackAttemptId !== watchPlaybackAttemptId) {
      return { session, result: null };
    }
    const queue = normalizePlaybackQueue(session.playbackQueue);
    const updated = await update(queue);
    return {
      session: updated === queue ? session : { ...session, playbackQueue: updated },
      result: updated,
    };
  });
}

export { claimWatchPlayback, updatePlaybackQueueSession };
