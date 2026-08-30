import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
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
});
