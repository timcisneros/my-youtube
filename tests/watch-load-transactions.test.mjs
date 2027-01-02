import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { it } from 'node:test';
import { createWatchLifecycle } from '../player/watch-page/lifecycle.js';
import { createWatchLoadTransactions } from '../player/watch-page/load-transactions.js';
import { manifestPlaybackError } from '../player/manifest-retry.js';

it('a superseded load settles immediately and cannot unload the replacement on timeout', async () => {
  let unloads = 0;
  const timers = new Set();
  const loads = createWatchLoadTransactions({
    engine:{}, player:{ unload() { unloads++; } }, video:{ isConnected:true }, container:{ contains:() => true },
    addPlayerCleanup() {}, setPlayerTimeout(fn) { timers.add(fn); return fn; }, clearPlayerTimeout(fn) { timers.delete(fn); },
  });
  const old = loads.beginPlayerLoadTransaction();
  const pending = loads.boundPlayerLoadTransaction(new Promise(() => {}), old);
  const current = loads.beginPlayerLoadTransaction();
  await assert.rejects(pending, { name:'AbortError' });
  assert.equal(timers.size, 0);
  assert.equal(current.signal.aborted, false);
  assert.equal(unloads, 0);
});

it('leaves long extraction backoffs and all verification retries to the viewer', () => {
  const data = { error: 'Temporarily unavailable' };
  assert.equal(manifestPlaybackError(data, 2000).extractionRetryMs, 2000);
  const long = manifestPlaybackError(data, 15000);
  assert.equal(long.manualRetrySeconds, 15);
  assert.equal(long.extractionRetryMs, undefined);
  const challenge = manifestPlaybackError({ ...data, verificationRetrySeconds: 2 }, 2000);
  assert.equal(challenge.manualRetrySeconds, 2);
  assert.equal(challenge.extractionRetryMs, undefined);
});

it('resumes only an explicitly scheduled VOD within its bounded retry window', () => {
  const scheduled = { error: 'Media pending', mediaReadySeconds: 18 };
  assert.equal(manifestPlaybackError(scheduled, 18000).mediaRetryMs, 18000);
  for (const [body, ms] of [[scheduled, 17000], [scheduled, null],
    [{ ...scheduled, verificationRetrySeconds: 18 }, 18000],
    [{ ...scheduled, mediaReadySeconds: 40 }, 40000]]) {
    assert.equal(manifestPlaybackError(body, ms).mediaRetryMs, undefined);
  }
});

it('keeps only the current load bound to the playback session and releases it on disposal', () => {
  const previousWindow = globalThis.window;
  globalThis.window = {};
  const lifetime = createWatchLifecycle();
  const playbackSession = { controller: new AbortController() };
  const sessionSignal = playbackSession.controller.signal;
  try {
    const loads = createWatchLoadTransactions({ ...lifetime, playbackSession });
    const first = loads.beginPlayerLoadTransaction();
    const second = loads.beginPlayerLoadTransaction();
    assert.equal(first.signal.aborted, true);
    assert.equal(second.signal.aborted, false);
    assert.equal(getEventListeners(sessionSignal, 'abort').length, 1);

    lifetime.dispose();
    assert.equal(second.signal.aborted, true);
    assert.equal(getEventListeners(sessionSignal, 'abort').length, 0);

    const replacementLifetime = createWatchLifecycle();
    const replacementLoads = createWatchLoadTransactions({ ...replacementLifetime, playbackSession });
    const replacement = replacementLoads.beginPlayerLoadTransaction();
    playbackSession.controller.abort();
    assert.equal(replacement.signal.aborted, true);
    assert.equal(replacementLoads.beginPlayerLoadTransaction().signal.aborted, true);
    replacementLifetime.dispose();
  } finally {
    lifetime.dispose();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
