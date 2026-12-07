import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteDatabaseClient } from '../lib/sqlite-database-client.js';

describe('SQLite database worker boundary', () => {
  let database;

  before(async () => {
    database = createSqliteDatabaseClient();
    await database._ready;
  });

  after(async () => {
    await database.close();
  });

  it('serializes writes and reads through an asynchronous RPC contract', async () => {
    const videoId = `sqliteRpc${Date.now().toString(36)}`;
    const write = database.setDuration(videoId, 91, 'not_live');
    assert.ok(write instanceof Promise);
    await write;
    assert.equal(await database.getDuration(videoId), 91);
  });

  it('keeps ordered calls deterministic under concurrent callers', async () => {
    const videoId = `sqliteOrd${Date.now().toString(36)}`;
    await Promise.all([
      database.setDuration(videoId, 1, 'not_live'),
      database.setDuration(videoId, 2, 'not_live'),
      database.setDuration(videoId, 3, 'not_live'),
    ]);
    assert.equal(await database.getDuration(videoId), 3);
  });

  it('builds player bootstrap data from separate repositories through the worker', async () => {
    const userId = `sqlite-bootstrap-${process.pid}`;
    const videoId = 'SQLBOOTSTR1';
    await database.setVideoMetadata(videoId, 90, 'not_live', null, '', { title: 'Worker video' });
    await database.addTag(userId, videoId, 'sqlite');
    await database.rateVideo(userId, videoId, 1);
    await database.setWatchTime(userId, videoId, 15, 90);

    const bootstrap = await database.getPlayerBootstrapData(userId, videoId, true);
    assert.equal(bootstrap.display?.title, 'Worker video');
    assert.deepEqual(bootstrap.tags, ['sqlite']);
    assert.equal(bootstrap.rating, 1);
    assert.deepEqual(bootstrap.watchTime, { last_position: 15, duration: 90 });
  });
});
