// Canonical constructor and lifetime owner for every PlayerEngine surface.
(function () {
  'use strict';

  var DEFAULT_DEADLINES = Object.freeze({
    'watch-player': 95000,
    'embed-player': 60000,
    'offline-watch-player': 45000
  });

  function deadlineFor(owner) {
    return DEFAULT_DEADLINES[owner] || 60000;
  }

  function create(options) {
    options = options || {};
    var registry = window.PlayerRuntimeRegistry;
    var Session = window.PlaybackSession;
    var Engine = window.PlayerEngine;
    var video = options.video;
    if (!registry || !Session || !Engine || !video) return null;

    var owner = options.owner || 'player';
    var scope = options.scope || registry.begin(owner);
    var session = options.session || new Session({
      attemptId: options.attemptId || '',
      videoId: options.videoId || '',
      deadlineMs: Math.max(1000, Number(options.deadlineMs) || deadlineFor(owner))
    });
    var engine = options.engine || new Engine(video, {
      videoId: options.videoId || '',
      streamToken: options.streamToken || '',
      tokenRefreshUrl: options.tokenRefreshUrl,
      playbackSession: session
    });
    // A queue handoff may adopt an engine whose MediaSource is already loaded.
    // Give that engine the new page session without reconstructing its buffers.
    if (options.engine) engine._playbackSession = session;
    var player = engine.getPlayer();
    var disposed = false;

    scope.provide('playbackSession', session);
    scope.provide('engine', engine);
    scope.provide('player', player);
    // Cached pages and external diagnostics may still read these names. The
    // registry implements them as accessors over this scope; they are not a
    // second mutable state store.
    scope.setGlobal('_playbackSession', session);
    scope.setGlobal('_playerEngine', engine);
    scope.setGlobal('_player', player);
    scope.addCleanup(function (reason) {
      if (disposed) return;
      disposed = true;
      try { session.dispose(reason || 'runtime-dispose'); } catch (error) {}
      try { if (!engine.destroyed) engine.destroy(); } catch (error) {}
    });

    function beginSource(sourceKind) {
      if (session && typeof session.beginSource === 'function') {
        session.beginSource(sourceKind || 'manifest');
      }
    }

    function bound(promise, label) {
      return session && typeof session.bound === 'function'
        ? session.bound(promise, label || 'player-load')
        : promise;
    }

    function markReady(metadata) {
      if (session && typeof session.markReady === 'function') session.markReady(metadata || {});
    }

    function fail(error) {
      if (session && !session.terminal && typeof session.fail === 'function') session.fail(error);
    }

    function dispose(reason) {
      if (scope.isCurrent()) return scope.dispose(reason || 'runtime-dispose');
      return false;
    }

    var runtime = Object.freeze({
      scope: scope,
      session: session,
      engine: engine,
      player: player,
      video: video,
      beginSource: beginSource,
      bound: bound,
      markReady: markReady,
      fail: fail,
      dispose: dispose,
      isCurrent: scope.isCurrent
    });
    scope.provide('runtime', runtime);
    return runtime;
  }

  window.PlayerRuntime = Object.freeze({
    create: create,
    deadlineFor: deadlineFor,
    current: function () {
      return window.PlayerRuntimeRegistry
        ? window.PlayerRuntimeRegistry.resolve('runtime') || null
        : null;
    }
  });
})();
