import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { activatePlaybackQueue } from '../lib/playback-queue.js';
import { claimWatchPlayback, updatePlaybackQueueSession } from '../lib/playback-queue-session.js';
import { SQLiteWorkerSessionStore } from '../lib/sqlite-session-store.js';

describe('SQLite session worker store', () => {
  let directory;
  let store;

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'my-youtube-sessions-'));
    store = new SQLiteWorkerSessionStore(join(directory, 'sessions.db'));
    await store.ready;
  });

  after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  function invoke(method, ...args) {
    return new Promise((resolve, reject) => {
      store[method](...args, (error, value) => error ? reject(error) : resolve(value));
    });
  }

  it('persists session callbacks through an asynchronous worker boundary', async () => {
    let synchronous = true;
    const pending = new Promise((resolve, reject) => {
      store.set('session-1', {
        cookie: { maxAge: 60_000 },
        userId: 'worker-user',
      }, error => {
        try {
          assert.equal(synchronous, false);
          error ? reject(error) : resolve();
        } catch (failure) {
          reject(failure);
        }
      });
    });
    synchronous = false;
    await pending;
    assert.equal((await invoke('get', 'session-1')).userId, 'worker-user');
    assert.equal(await invoke('length'), 1);
  });

  it('destroys a session without blocking the caller thread', async () => {
    await invoke('destroy', 'session-1');
    assert.equal(await invoke('get', 'session-1'), null);
  });

  it('refreshes expiry without overwriting session data saved by another request', async () => {
    const sid = 'session-queue';
    const expires = new Date(Date.now() + 60_000).toISOString();
    const refreshedExpiry = new Date(Date.now() + 120_000).toISOString();
    await invoke('set', sid, { cookie: { expires }, playbackQueue: ['current', 'next'] });
    const snapshot = await invoke('get', sid);
    await invoke('set', sid, { cookie: { expires }, playbackQueue: ['current'] });
    await invoke('touch', sid, { ...snapshot, cookie: { expires: refreshedExpiry } });

    assert.deepEqual((await invoke('get', sid)).playbackQueue, ['current']);
    const database = new Database(join(directory, 'sessions.db'), { readonly: true });
    try {
      const row = database.prepare('SELECT expires_at FROM sessions WHERE sid = ?').get(sid);
      assert.equal(row.expires_at, Date.parse(refreshedExpiry));
    } finally {
      database.close();
    }
  });

  it('leaves expired and removed sessions unavailable after touch', async () => {
    const expired = { cookie: { expires: new Date(0).toISOString() } };
    const current = { cookie: { maxAge: 60_000 } };
    await invoke('set', 'expired', expired);
    await invoke('touch', 'expired', current);
    assert.equal(await invoke('get', 'expired'), null);
    await invoke('set', 'removed', current);
    await invoke('destroy', 'removed');
    await invoke('touch', 'removed', current);
    assert.equal(await invoke('get', 'removed'), null);
  });

  it('accepts only one queue update based on a shared session snapshot across workers', async () => {
    const sid = 'queue-snapshot';
    const second = new SQLiteWorkerSessionStore(join(directory, 'sessions.db'));
    try {
      await invoke('set', sid, { cookie: { maxAge: 60_000 }, playbackQueue: ['current', 'next'] });
      const snapshot = await store.readSerializedSession(sid);
      const cleared = JSON.stringify({ ...JSON.parse(snapshot), playbackQueue: ['current'] });
      const added = JSON.stringify({ ...JSON.parse(snapshot), playbackQueue: ['current', 'next', 'added'] });
      const results = await Promise.all([
        store.compareAndSetSession(sid, snapshot, cleared),
        second.compareAndSetSession(sid, snapshot, added),
      ]);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await second.readSerializedSession(sid), results[0] ? cleared : added);
      await invoke('destroy', sid);
      assert.equal(await second.compareAndSetSession(sid, snapshot, added), false);
    } finally {
      await second.close();
    }
  });

  it('keeps the newer watch owner when an older watch is still preparing its queue', async () => {
    const sid = 'watch-ownership';
    const session = { cookie: { maxAge: 60_000 }, userId: 'worker-user' };
    await invoke('set', sid, session);
    const request = { sessionID: sid, sessionStore: store, session };
    const oldAttempt = 'a'.repeat(24);
    const newAttempt = 'b'.repeat(24);
    const preparing = Promise.withResolvers();
    const release = Promise.withResolvers();
    await claimWatchPlayback(request, oldAttempt);
    const older = updatePlaybackQueueSession(request, async () => {
      preparing.resolve();
      await release.promise;
      return { ...activatePlaybackQueue(null, 'QUEUEOLD001'), playbackAttemptId: oldAttempt };
    }, oldAttempt);
    try {
      await preparing.promise;
      await claimWatchPlayback(request, newAttempt);
      const newer = await updatePlaybackQueueSession(request, () => ({
        ...activatePlaybackQueue(null, 'QUEUENEW001'), playbackAttemptId: newAttempt,
      }), newAttempt);
      assert.equal(newer.playbackAttemptId, newAttempt);
    } finally {
      release.resolve();
      assert.equal(await older, null);
    }
    const stored = await invoke('get', sid);
    assert.equal(stored.playbackQueue.playbackAttemptId, newAttempt);
    assert.equal(stored.playbackQueue.items[0].videoId, 'QUEUENEW001');
  });

  it('does not let an older initial watch claim replace a newer owner on retry', async () => {
    const sid = 'watch-claim-order';
    const session = { cookie: { maxAge: 60_000 }, userId: 'worker-user' };
    await invoke('set', sid, session);
    const oldAttempt = 'a'.repeat(24);
    const newAttempt = 'b'.repeat(24);
    const firstWrite = Promise.withResolvers();
    const release = Promise.withResolvers();
    let pauseFirst = true;
    const sessionStore = {
      readSerializedSession: id => store.readSerializedSession(id),
      async compareAndSetSession(id, expected, replacement) {
        if (pauseFirst) {
          pauseFirst = false;
          firstWrite.resolve();
          await release.promise;
        }
        return store.compareAndSetSession(id, expected, replacement);
      },
    };
    const request = { sessionID: sid, sessionStore, session };
    const older = claimWatchPlayback(request, oldAttempt);
    try {
      await firstWrite.promise;
      await claimWatchPlayback(request, newAttempt);
      const newer = await updatePlaybackQueueSession(request, () => ({
        ...activatePlaybackQueue(null, 'QUEUENEW001'), playbackAttemptId: newAttempt,
      }), newAttempt);
      assert.equal(newer.playbackAttemptId, newAttempt);
    } finally {
      release.resolve();
      await older;
    }
    const stale = await updatePlaybackQueueSession(request, () => ({
      ...activatePlaybackQueue(null, 'QUEUEOLD001'), playbackAttemptId: oldAttempt,
    }), oldAttempt);
    assert.equal(stale, null);
    const stored = await invoke('get', sid);
    assert.equal(stored.playbackQueue.playbackAttemptId, newAttempt);
  });

  it('restores access to persisted sessions after the worker exits', async () => {
    const sid = 'worker-exit';
    const session = { cookie: { maxAge: 60_000 }, userId: 'worker-user' };
    await invoke('set', sid, session);
    const failedWorker = store.active.worker;
    await failedWorker.terminate();

    assert.deepEqual(await Promise.all([invoke('get', sid), invoke('get', sid)]), [session, session]);
    assert.notEqual(store.active.worker, failedWorker);
    await invoke('destroy', sid);
    assert.equal(await invoke('get', sid), null);
  });

  it('rejects readiness if the worker exits during startup', async () => {
    const starting = new SQLiteWorkerSessionStore(join(directory, 'startup-exit.db'));
    const rejected = assert.rejects(starting.ready, /worker exited/);
    await starting.active.worker.terminate();
    await rejected;
    await starting.close();
  });

  it('allows concurrent workers to open and migrate a legacy session database', async () => {
    const databasePath = join(directory, 'legacy.db');
    const database = new Database(databasePath);
    const session = JSON.stringify({ userId: 'legacy-user' });
    const expires = Date.now() + 60_000;
    const stores = [];
    try {
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE sessions (sid TEXT PRIMARY KEY, expire NOT NULL, sess TEXT NOT NULL)');
      const insert = database.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
      insert.run('numeric-session', expires, session);
      insert.run('iso-session', new Date(expires).toISOString(), session);

      database.exec('BEGIN IMMEDIATE');
      for (let index = 0; index < 4; index++) {
        stores.push(new SQLiteWorkerSessionStore(databasePath));
      }
      const readiness = Promise.allSettled(stores.map(candidate => candidate.ready));
      await delay(1_000);
      database.exec('COMMIT');
      assert.deepEqual(await readiness, stores.map(() => ({ status: 'fulfilled', value: undefined })));
      for (const candidate of stores) {
        assert.equal(await candidate.readSerializedSession('numeric-session'), session);
        assert.equal(await candidate.readSerializedSession('iso-session'), session);
      }
    } finally {
      database.close();
      await Promise.all(stores.map(candidate => candidate.close()));
    }
  });
});
