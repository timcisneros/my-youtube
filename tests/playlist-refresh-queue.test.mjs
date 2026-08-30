import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { playlistRefreshTaskState } from '../lib/playlist-refresh-queue.js';

describe('durable playlist refresh task state', () => {
  it('does not acknowledge partially failed batches as ready', () => {
    assert.deepEqual(playlistRefreshTaskState(3, 1, 0), {
      status: 'pending', total: 3, completed: 1, failed: 0,
    });
    assert.deepEqual(playlistRefreshTaskState(3, 2, 1), {
      status: 'failed', total: 3, completed: 2, failed: 1,
    });
    assert.deepEqual(playlistRefreshTaskState(3, 3, 0), {
      status: 'complete', total: 3, completed: 3, failed: 0,
    });
  });
});
