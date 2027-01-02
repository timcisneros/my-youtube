import { safePlayerCall } from './lifecycle.js';
import { activePlaybackSourceType } from './recovery.js';

export function createWatchLoadTransactions({
  engine, player, video, container, playbackSession, onExtractionDone, sourceLoadTimeoutMs = 75_000,
  addPlayerCleanup, setPlayerTimeout, clearPlayerTimeout
}) {
  var playerLoadTransactionGeneration = 0;
  var activePlayerLoadTransaction = null;
  var sessionSignal = playbackSession?.controller?.signal;

  function playerLoadAbortError() {
    var err = new Error('player-load-aborted');
    err.name = 'AbortError';
    return err;
  }

  function isCurrentPlayerLoadTransaction(transaction) {
    return !!(
      transaction
      && activePlayerLoadTransaction === transaction
      && !transaction.signal.aborted
      && !engine.destroyed
      && video.isConnected
      && container.contains(video)
    );
  }

  function requireCurrentPlayerLoadTransaction(transaction) {
    if (!isCurrentPlayerLoadTransaction(transaction)) throw playerLoadAbortError();
    return transaction;
  }

  function beginPlayerLoadTransaction() {
    if (activePlayerLoadTransaction && !activePlayerLoadTransaction.signal.aborted) {
      activePlayerLoadTransaction.controller.abort();
    }
    var controller = new AbortController();
    activePlayerLoadTransaction = {
      generation: ++playerLoadTransactionGeneration,
      controller: controller,
      signal: controller.signal
    };
    if (sessionSignal?.aborted) controller.abort();
    return activePlayerLoadTransaction;
  }

  function boundPlayerLoadTransaction(promise, transaction) {
    var timer = 0;
    var cancel;
    var deadline = new Promise(function (_resolve, reject) {
      cancel = function () {
        reject(transaction.timeoutError || playbackSession?.error || playerLoadAbortError());
      };
      if (transaction.signal.aborted) return cancel();
      transaction.signal.addEventListener('abort', cancel, { once: true });
      timer = setPlayerTimeout(function () {
        // A superseded attempt may still be waiting on a provider. Its
        // timeout must never unload the replacement started by Retry.
        if (!isCurrentPlayerLoadTransaction(transaction)) return reject(playerLoadAbortError());
        var err = new Error('startup-load-timeout');
        err.name = 'TimeoutError';
        err.exhaustedSource = activePlaybackSourceType(player) || 'dash';
        transaction.timeoutError = err;
        reject(err);
        transaction.controller.abort();
        safePlayerCall(function () {
          if (player.unload) player.unload();
        });
        // unload() advances the engine generation synchronously. Tag the
        // terminal error with that generation so the UI accepts it while
        // stale work from the cancelled attempts is ignored.
        err.loadGeneration = engine._loadGeneration;
      }, sourceLoadTimeoutMs);
    });
    var transactionPromise = Promise.race([promise, deadline]).finally(function () {
      transaction.signal.removeEventListener('abort', cancel);
      if (timer) clearPlayerTimeout(timer);
    });
    // The transaction budget detects a source that has stopped making
    // startup progress and permits bounded source recovery. The session
    // budget wraps that work without restarting, so repeated fallbacks can
    // never extend the user-visible startup deadline indefinitely.
    return playbackSession
      ? playbackSession.bound(transactionPromise, 'source-load')
      : transactionPromise;
  }

  function isPlayerLoadAbort(err, transaction) {
    return !!(err && err.name === 'AbortError') || !isCurrentPlayerLoadTransaction(transaction);
  }

  sessionSignal?.addEventListener('abort', abortCurrentLoad, { once: true });
  addPlayerCleanup(function () {
    sessionSignal?.removeEventListener('abort', abortCurrentLoad);
    abortCurrentLoad();
    activePlayerLoadTransaction = null;
  });

  function isIncompletePlayerManifestBody(error, url) {
    if (!error || !/Unexpected end of JSON input|unexpected end of data|unterminated/i.test(error.message || '')) return false;
    try {
      var parsed = new URL(url, window.location.href);
      return parsed.origin === window.location.origin && /^\/api\/stream(?:\/|$)/.test(parsed.pathname);
    } catch (e) {
      return /^\/api\/stream(?:\/|$)/.test(String(url || ''));
    }
  }

  function fetchWithPlayerTimeout(url, timeoutMs, externalSignal, bodyRecoveryAttempt) {
    bodyRecoveryAttempt = bodyRecoveryAttempt || 0;
    var controller = new AbortController();
    var timedOut = false;
    var cleanedUp = false;
    function abortFromTransaction() { controller.abort(); }
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', abortFromTransaction, { once: true });
    }
    var timer = setPlayerTimeout(function () {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    function cleanupAttempt() {
      if (cleanedUp) return;
      cleanedUp = true;
      clearPlayerTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', abortFromTransaction);
    }
    return fetch(url, { signal: controller.signal }).then(function (resp) {
      var contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('json')) {
        // This request only probes the alternate JSON response. Release a
        // duplicate DASH body immediately instead of leaving it streaming.
        if (resp.body && resp.body.cancel) resp.body.cancel().catch(function () {});
        return { response: resp, data: null };
      }
      // Keep the deadline armed through body consumption. fetch() itself
      // resolves at headers and a stalled JSON body must not hold startup.
      return resp.text().then(function (body) {
        var data = JSON.parse(body);
        return { response: resp, data: data };
      });
    }).catch(function (err) {
      if (timedOut) {
        var timeoutErr = new Error('Manifest request timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      if (
        bodyRecoveryAttempt < 2
        && isIncompletePlayerManifestBody(err, url)
        && engine
        && engine._enterServerDown
        && engine._waitForServerRecovery
      ) {
        cleanupAttempt();
        engine._enterServerDown('manifest-body-incomplete');
        return engine._waitForServerRecovery().then(function () {
          if (externalSignal && externalSignal.aborted) throw playerLoadAbortError();
          return fetchWithPlayerTimeout(url, timeoutMs, externalSignal, bodyRecoveryAttempt + 1);
        });
      }
      throw err;
    }).finally(function () {
      cleanupAttempt();
    });
  }

  function waitForPlayerLoadDelay(delayMs, transaction) {
    return new Promise(function (resolve, reject) {
      try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { reject(err); return; }
      var settled = false;
      var timer = setPlayerTimeout(function () { finish(); }, delayMs);
      function cleanup() {
        clearPlayerTimeout(timer);
        transaction.signal.removeEventListener('abort', abort);
      }
      function finish(err) {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      }
      function abort() { finish(playerLoadAbortError()); }
      transaction.signal.addEventListener('abort', abort, { once: true });
    });
  }

  function waitForExtractionCompletion(transaction) {
    return new Promise(function (resolve, reject) {
      try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { reject(err); return; }
      var settled = false;
      var removeExtractionListener = null;
      var timer = setPlayerTimeout(function () { finish(); }, 30000);
      function cleanup() {
        clearPlayerTimeout(timer);
        if (removeExtractionListener) removeExtractionListener();
        transaction.signal.removeEventListener('abort', abort);
      }
      function finish(err) {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      }
      function abort() { finish(playerLoadAbortError()); }
      transaction.signal.addEventListener('abort', abort, { once: true });
      removeExtractionListener = onExtractionDone(function () { finish(); });
    });
  }

  function abortCurrentLoad() {
    if (activePlayerLoadTransaction && !activePlayerLoadTransaction.signal.aborted) {
      activePlayerLoadTransaction.controller.abort();
    }
  }

  return {
    beginPlayerLoadTransaction, requireCurrentPlayerLoadTransaction, boundPlayerLoadTransaction,
    isPlayerLoadAbort, playerLoadAbortError, abortCurrentLoad, waitForPlayerLoadDelay,
    fetchWithPlayerTimeout, waitForExtractionCompletion
  };
}
