// Owns one watch attempt from bootstrap through the first playable frame.
(function () {
  'use strict';

  function now() {
    return window.performance && typeof window.performance.now === 'function'
      ? window.performance.now()
      : Date.now();
  }

  function createAttemptId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'playback-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function sessionError(message, code) {
    var error = new Error(message);
    error.code = code;
    return error;
  }

  function armDeadline(session, deadlineMs) {
    clearTimeout(session.deadlineTimer);
    session.deadlineMs = Math.max(1000, Number(deadlineMs) || session.deadlineMs || 95000);
    session.deadlineAt = now() + session.deadlineMs;
    session.deadlineTimer = setTimeout(function () {
      session.fail(sessionError('The video took too long to start.', 'startup-load-timeout'));
    }, session.deadlineMs);
  }

  function PlaybackSession(options) {
    options = options || {};
    this.attemptId = String(options.attemptId || createAttemptId());
    this.videoId = String(options.videoId || '');
    this.startedAt = now();
    this.deadlineMs = Math.max(1000, Number(options.deadlineMs) || 95000);
    this.deadlineAt = this.startedAt + this.deadlineMs;
    this.phase = 'bootstrap';
    this.source = '';
    this.sourceGeneration = 0;
    this.failedSources = Object.create(null);
    this.ready = false;
    this.terminal = false;
    this.error = null;
    this.transitions = [];
    this.listeners = [];
    this.controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.deadlineTimer = 0;
    this.cancelPlayRetry = null;
    armDeadline(this, this.deadlineMs);
    this.transition('bootstrap', { deadlineMs: this.deadlineMs });
  }

  PlaybackSession.prototype.transition = function (phase, detail) {
    if (this.terminal && phase !== 'disposed' && phase !== 'failed') return this.snapshot();
    this.phase = String(phase || this.phase);
    var record = {
      attemptId: this.attemptId,
      phase: this.phase,
      source: this.source,
      sourceGeneration: this.sourceGeneration,
      elapsedMs: Math.max(0, Math.round(now() - this.startedAt)),
      detail: detail || null
    };
    this.transitions.push(record);
    if (this.transitions.length > 30) this.transitions.shift();
    this.listeners.slice().forEach(function (listener) {
      try { listener(record); } catch (error) {}
    });
    try {
      window.dispatchEvent(new CustomEvent('playback-session-transition', { detail: record }));
    } catch (error) {}
    return record;
  };

  PlaybackSession.prototype.onTransition = function (listener) {
    if (typeof listener !== 'function') return function () {};
    this.listeners.push(listener);
    var self = this;
    return function () {
      var index = self.listeners.indexOf(listener);
      if (index >= 0) self.listeners.splice(index, 1);
    };
  };

  PlaybackSession.prototype.remainingMs = function () {
    if (this.ready) return Infinity;
    return Math.max(0, this.deadlineAt - now());
  };

  PlaybackSession.prototype.beginSource = function (source, detail) {
    if (this.terminal) return this.snapshot();
    this.clearPlayRetry();
    this.source = String(source || 'unknown');
    this.sourceGeneration += 1;
    return this.transition('source-loading', detail);
  };

  PlaybackSession.prototype.pauseDeadline = function (phase, detail) {
    if (this.terminal || this.ready) return false;
    this.clearPlayRetry();
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = 0;
    this.deadlineAt = Infinity;
    this.transition(phase || 'waiting', detail);
    return true;
  };

  PlaybackSession.prototype.resumeDeadline = function (deadlineMs, phase, detail) {
    if (this.terminal || this.ready) return false;
    armDeadline(this, deadlineMs);
    this.transition(phase || 'resumed', detail);
    return true;
  };

  PlaybackSession.prototype.markSourceFailed = function (source, reason) {
    if (this.terminal) return this.snapshot();
    this.clearPlayRetry();
    var name = String(source || this.source || 'unknown');
    this.failedSources[name] = String(reason || 'failed');
    return this.transition('source-failed', { source: name, reason: this.failedSources[name] });
  };

  PlaybackSession.prototype.clearPlayRetry = function () {
    if (this.cancelPlayRetry) this.cancelPlayRetry();
  };

  // A readiness event and its fallback timer compete for one retry. Always
  // disarm both before returning control to a provider or starting a new one.
  PlaybackSession.prototype.schedulePlayRetry = function (video, request) {
    if (this.terminal || this.cancelPlayRetry) return;
    var session = this;
    var events = ['loadedmetadata', 'canplay', 'loadeddata', 'playing'];
    function clear() {
      clearTimeout(timer);
      events.forEach(function (event) { video.removeEventListener(event, retry); });
      session.cancelPlayRetry = null;
    }
    function retry() {
      if (session.cancelPlayRetry !== clear) return;
      clear();
      if (!session.terminal && video.paused) request();
    }
    this.cancelPlayRetry = clear;
    events.forEach(function (event) { video.addEventListener(event, retry, { once: true }); });
    var timer = setTimeout(retry, 250);
  };

  PlaybackSession.prototype.bound = function (promise, phase) {
    if (phase) this.transition(phase);
    if (this.terminal && !this.ready) return Promise.reject(this.error || sessionError('Playback stopped.', 'playback-session-ended'));
    if (!this.controller) return Promise.resolve(promise);
    var self = this;
    return new Promise(function (resolve, reject) {
      var signal = self.controller.signal;
      function onAbort() {
        reject(self.error || sessionError('Playback stopped.', 'playback-session-ended'));
      }
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(function (value) {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      }, function (error) {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
    });
  };

  PlaybackSession.prototype.markReady = function (detail) {
    if (this.terminal) return false;
    this.ready = true;
    clearTimeout(this.deadlineTimer);
    this.transition('ready', detail);
    return true;
  };

  PlaybackSession.prototype.fail = function (error) {
    if (this.terminal) return false;
    this.error = error instanceof Error ? error : sessionError(String(error || 'Playback failed.'), 'playback-failed');
    this.terminal = true;
    this.clearPlayRetry();
    clearTimeout(this.deadlineTimer);
    this.transition('failed', { code: this.error.code || '', message: this.error.message || String(this.error) });
    if (this.controller && !this.controller.signal.aborted) this.controller.abort(this.error);
    return true;
  };

  PlaybackSession.prototype.dispose = function (reason) {
    if (this.terminal) return false;
    this.terminal = true;
    this.clearPlayRetry();
    clearTimeout(this.deadlineTimer);
    this.transition('disposed', { reason: String(reason || 'dispose') });
    if (this.controller && !this.controller.signal.aborted) this.controller.abort();
    this.listeners.length = 0;
    return true;
  };

  PlaybackSession.prototype.snapshot = function () {
    return {
      attemptId: this.attemptId,
      videoId: this.videoId,
      phase: this.phase,
      source: this.source,
      sourceGeneration: this.sourceGeneration,
      failedSources: Object.assign({}, this.failedSources),
      elapsedMs: Math.max(0, Math.round(now() - this.startedAt)),
      remainingMs: this.remainingMs(),
      ready: this.ready,
      terminal: this.terminal,
      errorCode: this.error && this.error.code || ''
    };
  };

  window.PlaybackSession = PlaybackSession;
})();
