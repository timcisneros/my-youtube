export const SVG_NS = 'http://www.w3.org/2000/svg';

export function safePlayerCall(fn) {
  try { return fn(); } catch {}
}

export function createWatchLifecycle() {
  const controller = new AbortController();
  const { signal } = controller;
  const cleanups = [];
  const timers = new Set();

  function addPlayerCleanup(cleanup) {
    if (signal.aborted) cleanup();
    else cleanups.push(cleanup);
  }

  function listen(target, name, handler, options) {
    if (signal.aborted) return;
    target.addEventListener(name, handler, options);
    addPlayerCleanup(() => target.removeEventListener?.(name, handler, options));
  }

  function clearPlayerTimeout(timer) {
    clearTimeout(timer);
    timers.delete(timer);
  }

  function setPlayerTimeout(fn, delay) {
    if (signal.aborted) return 0;
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, delay);
    timers.add(timer);
    return timer;
  }

  async function withPlayerRequestDeadline(run, timeoutMs, message) {
    if (signal.aborted) throw signal.reason;
    const request = new AbortController();
    const timeoutError = new Error(message || 'Request timed out');
    timeoutError.name = 'TimeoutError';
    let rejectRequest;
    const cancellation = new Promise((_resolve, reject) => { rejectRequest = reject; });
    const abortRequest = reason => {
      rejectRequest(reason);
      request.abort(reason);
    };
    const abortOnCleanup = () => abortRequest(signal.reason);
    signal.addEventListener('abort', abortOnCleanup, { once: true });
    const timer = setPlayerTimeout(() => abortRequest(timeoutError), Math.max(250, Number(timeoutMs) || 15000));
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (request.signal.aborted) throw request.signal.reason;
          return run(request.signal);
        }),
        cancellation,
      ]);
    } finally {
      clearPlayerTimeout(timer);
      signal.removeEventListener('abort', abortOnCleanup);
    }
  }

  function dispose() {
    if (signal.aborted) return;
    controller.abort();
    while (cleanups.length) {
      try { cleanups.pop()(); } catch (error) { console.warn('[watch-page] cleanup failed', error); }
    }
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }

  return { signal, addPlayerCleanup, listen, setPlayerTimeout, clearPlayerTimeout, withPlayerRequestDeadline, dispose };
}
