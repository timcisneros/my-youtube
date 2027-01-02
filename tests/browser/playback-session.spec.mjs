import { test, expect } from './fixtures.mjs';

test('readiness, retry timers and cancellation share a single playback attempt', async ({ page }) => {
  await page.clock.install();
  await page.addScriptTag({ path:'public/playback-session.js' });
  await page.evaluate(() => {
    window.retries = [];
    const events = ['loadedmetadata', 'canplay', 'loadeddata', 'playing'];
    for (const reason of [...events,'timer','source','failed','disposed','paused']) {
      const session = new window.PlaybackSession();
      const video = document.createElement('video');
      session.schedulePlayRetry(video, () => window.retries.push(reason));
      session.schedulePlayRetry(video, () => window.retries.push('duplicate'));
      if (reason === 'source') session.beginSource('hls');
      if (reason === 'failed') session.fail(new Error('terminal'));
      if (reason === 'disposed') session.dispose();
      if (reason === 'paused') session.pauseDeadline();
      if (reason !== 'timer') video.dispatchEvent(new Event(events.includes(reason) ? reason : 'canplay'));
    }
  });
  await page.clock.runFor(600);
  expect(await page.evaluate(() => window.retries)).toEqual(['loadedmetadata','canplay','loadeddata','playing','timer']);
});

test('one playback deadline spans source fallback instead of restarting', async ({ page }) => {
  await page.goto('/auth/login');
  await page.addScriptTag({ path: 'public/playback-session.js' });
  const result = await page.evaluate(async () => {
    const session = new window.PlaybackSession({
      attemptId: 'attempt-deadline-test',
      videoId: 'PLAYERTEST1',
      deadlineMs: 1000,
    });
    session.beginSource('dash');
    const firstDeadline = session.deadlineAt;
    await new Promise(resolve => setTimeout(resolve, 300));
    session.markSourceFailed('dash', 'provider-timeout');
    session.beginSource('hls');
    const secondDeadline = session.deadlineAt;
    let errorCode = '';
    try {
      await session.bound(new Promise(() => {}), 'engine-load');
    } catch (error) {
      errorCode = error.code;
    }
    return {
      firstDeadline,
      secondDeadline,
      errorCode,
      sourceGeneration: session.sourceGeneration,
      transitionPhases: session.transitions.map(item => item.phase),
    };
  });

  expect(result.secondDeadline).toBe(result.firstDeadline);
  expect(result.errorCode).toBe('startup-load-timeout');
  expect(result.sourceGeneration).toBe(2);
  expect(result.transitionPhases).toContain('source-failed');
});

test('runtime context owns dependencies and clears them atomically on navigation', async ({ page }) => {
  await page.goto('/auth/login');
  await page.addScriptTag({ path: 'public/player-runtime-registry.js' });
  const result = await page.evaluate(() => {
    const scope = window.PlayerRuntimeRegistry.begin('context-test');
    const engine = { destroyCalls: 0, destroy() { this.destroyCalls += 1; } };
    scope.provide('engine', engine);
    scope.addCleanup(() => engine.destroy());
    const before = {
      resolved: window.PlayerRuntimeRegistry.resolve('engine') === engine,
      contextCount: window.PlayerRuntimeRegistry.snapshot().contextCount,
    };
    const disposed = window.PlayerRuntimeRegistry.dispose('navigation');
    return {
      before,
      disposed,
      destroyCalls: engine.destroyCalls,
      resolvedAfter: window.PlayerRuntimeRegistry.resolve('engine'),
      snapshotAfter: window.PlayerRuntimeRegistry.snapshot(),
    };
  });

  expect(result.before).toEqual({ resolved: true, contextCount: 1 });
  expect(result.disposed).toBe(true);
  expect(result.destroyCalls).toBe(1);
  expect(result.resolvedAfter).toBeUndefined();
  expect(result.snapshotAfter).toBeNull();
});

test('canonical runtime supersedes and disposes one complete player generation', async ({ page }) => {
  await page.goto('/auth/login');
  await page.setContent('<video id="first"></video><video id="second"></video>');
  await page.addScriptTag({ path: 'public/player-runtime-registry.js' });
  await page.addScriptTag({ path: 'public/playback-session.js' });
  await page.addScriptTag({ content: `
    window.PlayerEngine = function PlayerEngine(video) {
      this.video = video;
      this.destroyed = false;
      this.destroyCalls = 0;
      this.player = { video: video };
    };
    window.PlayerEngine.prototype.getPlayer = function () { return this.player; };
    window.PlayerEngine.prototype.destroy = function () {
      this.destroyed = true;
      this.destroyCalls += 1;
    };
  ` });
  await page.addScriptTag({ path: 'public/player-runtime.js' });

  const result = await page.evaluate(() => {
    const first = window.PlayerRuntime.create({
      owner: 'watch-player',
      video: document.getElementById('first'),
      videoId: 'PLAYERTEST1',
    });
    const firstEngine = first.engine;
    const firstSession = first.session;
    const second = window.PlayerRuntime.create({
      owner: 'embed-player',
      video: document.getElementById('second'),
      videoId: 'PLAYERTEST2',
    });
    const staleDispose = first.dispose('stale-callback');
    const beforeFinalDispose = {
      firstEngineDestroyCalls: firstEngine.destroyCalls,
      firstSessionTerminal: firstSession.terminal,
      activeRuntimeIsSecond: window.PlayerRuntime.current() === second,
      legacyEngineIsSecond: window._playerEngine === second.engine,
      secondDestroyed: second.engine.destroyed,
      staleDispose,
    };
    const finalDispose = second.dispose('navigation');
    return {
      beforeFinalDispose,
      finalDispose,
      secondEngineDestroyCalls: second.engine.destroyCalls,
      secondSessionTerminal: second.session.terminal,
      currentRuntime: window.PlayerRuntime.current(),
      legacyEngine: window._playerEngine,
      deadlines: {
        watch: window.PlayerRuntime.deadlineFor('watch-player'),
        embed: window.PlayerRuntime.deadlineFor('embed-player'),
        offline: window.PlayerRuntime.deadlineFor('offline-watch-player'),
      },
    };
  });

  expect(result.beforeFinalDispose).toEqual({
    firstEngineDestroyCalls: 1,
    firstSessionTerminal: true,
    activeRuntimeIsSecond: true,
    legacyEngineIsSecond: true,
    secondDestroyed: false,
    staleDispose: false,
  });
  expect(result.finalDispose).toBe(true);
  expect(result.secondEngineDestroyCalls).toBe(1);
  expect(result.secondSessionTerminal).toBe(true);
  expect(result.currentRuntime).toBeNull();
  expect(result.legacyEngine).toBeNull();
  expect(result.deadlines).toEqual({ watch: 95000, embed: 60000, offline: 45000 });
});

test('terminal playback deadline aborts the engine request owned by that attempt', async ({ page }) => {
  await page.goto('/auth/login');
  await page.setContent('<video id="player"></video>');
  await page.addScriptTag({ path: 'public/playback-session.js' });
  await page.addScriptTag({ path: 'public/player-telemetry.js' });
  await page.addScriptTag({ path: 'public/player-abr-controller.js' });
  await page.addScriptTag({ path: 'public/native-player-engine.js' });
  const result = await page.evaluate(async () => {
    window.__disablePlayerTelemetry = true;
    let requestAborted = false;
    window.fetch = function (_url, options) {
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          requestAborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    };
    const session = new window.PlaybackSession({
      attemptId: 'attempt-abort-test',
      videoId: 'PLAYERTEST1',
      deadlineMs: 1000,
    });
    const engine = new window.PlayerEngine(document.getElementById('player'), {
      videoId: 'PLAYERTEST1',
      streamToken: 'fixture-token',
      playbackSession: session,
    });
    await engine.init();
    let errorCode = '';
    try {
      await engine.load();
    } catch (error) {
      errorCode = error.code || error.message;
    }
    engine.destroy();
    return { requestAborted, errorCode };
  });

  expect(result).toEqual({ requestAborted: true, errorCode: 'startup-load-timeout' });
});

test('one recovery coordinator carries failed sources from startup into runtime', async ({ page }) => {
  await page.goto('/auth/login');
  await page.setContent('<video id="player"></video>');
  await page.addScriptTag({ content: 'window.__disablePlayerTelemetry = true;' });
  await page.addScriptTag({ path: 'public/player-recovery-coordinator.js' });
  await page.addScriptTag({ path: 'public/player-abr-controller.js' });
  await page.addScriptTag({ path: 'public/native-player-engine.js' });
  const result = await page.evaluate(() => {
    const engine = new window.PlayerEngine(document.getElementById('player'), {
      videoId: 'PLAYERTEST1',
      streamToken: '',
      recovery: { maxSourceFailoverAttempts: 3 },
    });
    engine._loadGeneration = 4;
    const startup = engine.requestSourceRecovery({
      phase: 'load',
      provider: 'native-dash',
      reason: 'startup-buffer-timeout',
      error: new Error('startup-buffer-timeout'),
      loadGeneration: 4,
    });
    engine.selectSourceRecovery(startup, 'hls');
    engine.completeSourceRecovery(startup, true);
    const runtime = engine.requestSourceRecovery({
      phase: 'runtime',
      provider: 'native-hls',
      reason: 'hls-video-append-exhausted',
      error: new Error('hls-video-append-exhausted'),
      loadGeneration: 4,
    });
    return {
      usesSharedCoordinator: engine._recoveryCoordinator instanceof window.PlayerRecoveryCoordinator,
      startupAvoided: startup.avoidSources,
      runtimeAvoided: runtime.avoidSources,
      attempts: runtime.attempt,
    };
  });

  expect(result).toEqual({
    usesSharedCoordinator: true,
    startupAvoided: ['dash'],
    runtimeAvoided: ['dash', 'hls'],
    attempts: 2,
  });
});
