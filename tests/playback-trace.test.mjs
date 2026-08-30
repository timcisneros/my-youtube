import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  currentPlaybackAttemptId,
  runWithPlaybackTrace,
  sanitizePlaybackAttemptId,
} from '../lib/playback-trace.ts';

describe('playback trace context', () => {
  it('survives asynchronous work and stays isolated between attempts', async () => {
    const [first, second] = await Promise.all([
      runWithPlaybackTrace('attempt-one', async () => {
        await Promise.resolve();
        return currentPlaybackAttemptId();
      }),
      runWithPlaybackTrace('attempt-two', async () => {
        await new Promise(resolve => setImmediate(resolve));
        return currentPlaybackAttemptId();
      }),
    ]);
    assert.deepEqual([first, second], ['attempt-one', 'attempt-two']);
    assert.equal(currentPlaybackAttemptId(), '');
  });

  it('rejects unbounded or unsafe attempt identifiers', () => {
    assert.equal(sanitizePlaybackAttemptId('safe_123-abc'), 'safe_123-abc');
    assert.equal(sanitizePlaybackAttemptId('unsafe/value'), '');
    assert.equal(sanitizePlaybackAttemptId('x'.repeat(65)), '');
  });
});
