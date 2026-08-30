import { operationalEnvironment } from './runtime-config.js';
import type { Request, Response } from 'express';
import { acquireStatusConnection } from './status-connection-limiter.js';
import { incrementMetric } from './performance-metrics.js';

type EventStream = {
  readonly closed: boolean;
  addCleanup: (cleanup: () => void) => void;
  close: () => void;
  send: (event: string, data?: unknown) => boolean;
};

const SSE_EVENT_MAX_BYTES = Math.max(64 * 1024,
  Number(operationalEnvironment.SSE_EVENT_MAX_BYTES) || 4 * 1024 * 1024);
const SSE_PENDING_MAX_BYTES = Math.max(SSE_EVENT_MAX_BYTES,
  Number(operationalEnvironment.SSE_PENDING_MAX_BYTES) || 8 * 1024 * 1024);
const SSE_PENDING_MAX_EVENTS = Math.max(1,
  Number(operationalEnvironment.SSE_PENDING_MAX_EVENTS) || 16);
const SSE_BACKPRESSURE_TIMEOUT_MS = Math.max(1_000,
  Number(operationalEnvironment.SSE_BACKPRESSURE_TIMEOUT_MS) || 10_000);

function openEventStream(req: Request, res: Response, maxAgeMs: number): EventStream | null {
  const releaseConnection = acquireStatusConnection(req.ip, 'task_sse');
  if (!releaseConnection) {
    res.set('Retry-After', '5');
    res.status(429).end();
    return null;
  }
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  let closed = false;
  let finished = false;
  let backpressured = false;
  const pendingFrames: Array<{ frame: string; bytes: number }> = [];
  let pendingBytes = 0;
  let backpressureTimer: ReturnType<typeof setTimeout> | null = null;
  const cleanups = new Set<() => void>();
  const clearBackpressure = () => {
    if (backpressureTimer) clearTimeout(backpressureTimer);
    backpressureTimer = null;
    backpressured = false;
    res.removeListener('drain', flushPending);
  };
  const cleanupStream = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    for (const cleanup of cleanups) {
      try { cleanup(); } catch {}
    }
    cleanups.clear();
  };
  const finish = () => {
    cleanupStream();
    if (finished) return;
    finished = true;
    clearBackpressure();
    pendingFrames.length = 0;
    pendingBytes = 0;
    releaseConnection();
    if (!res.writableEnded) res.end();
  };
  const close = () => {
    cleanupStream();
    // A terminal event may be queued behind an older update while the socket
    // is backpressured. Preserve ordering and give the bounded queue a chance
    // to drain before ending the response.
    if (!backpressured || pendingFrames.length === 0) finish();
  };
  function armBackpressureTimeout() {
    if (backpressureTimer) return;
    backpressureTimer = setTimeout(() => {
      incrementMetric('sse_backpressure_total', { result: 'timeout' });
      finish();
    }, SSE_BACKPRESSURE_TIMEOUT_MS);
    backpressureTimer.unref?.();
  }
  function writeFrame(frame: string) {
    const writable = res.write(frame);
    if (typeof res.flush === 'function') res.flush();
    if (!writable) {
      backpressured = true;
      res.once('drain', flushPending);
      armBackpressureTimeout();
      incrementMetric('sse_backpressure_total', { result: 'blocked' });
    }
    return writable;
  }
  function flushPending() {
    clearBackpressure();
    while (pendingFrames.length && !backpressured) {
      const pending = pendingFrames.shift()!;
      pendingBytes = Math.max(0, pendingBytes - pending.bytes);
      writeFrame(pending.frame);
    }
    if (closed && !backpressured && pendingFrames.length === 0) finish();
  }
  const send = (event: string, data: unknown = {}) => {
    if (closed || res.writableEnded) return false;
    try {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      if (Buffer.byteLength(frame) > SSE_EVENT_MAX_BYTES) {
        incrementMetric('sse_backpressure_total', { result: 'oversized' });
        return false;
      }
      if (backpressured) {
        const bytes = Buffer.byteLength(frame);
        if (pendingFrames.length >= SSE_PENDING_MAX_EVENTS || pendingBytes + bytes > SSE_PENDING_MAX_BYTES) {
          incrementMetric('sse_backpressure_total', { result: 'overflow' });
          close();
          finish();
          return false;
        }
        // Live-chat pages are incremental, so preserve their ordering instead
        // of replacing an older page with the latest one.
        pendingFrames.push({ frame, bytes });
        pendingBytes += bytes;
        incrementMetric('sse_backpressure_total', { result: 'queued' });
        return false;
      }
      return writeFrame(frame);
    } catch {
      close();
      return false;
    }
  };
  const timeout = setTimeout(() => {
    send('expired');
    close();
  }, maxAgeMs);
  timeout.unref?.();
  req.once('aborted', close);
  res.once('close', finish);
  res.once('finish', finish);

  return {
    get closed() { return closed; },
    addCleanup(cleanup) {
      if (closed) cleanup();
      else cleanups.add(cleanup);
    },
    close,
    send,
  };
}

export { openEventStream };
