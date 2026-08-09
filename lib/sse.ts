import type { Request, Response } from 'express';
import { acquireStatusConnection } from './status-connection-limiter.js';

type EventStream = {
  readonly closed: boolean;
  addCleanup: (cleanup: () => void) => void;
  close: () => void;
  send: (event: string, data?: unknown) => boolean;
};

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
  const cleanups = new Set<() => void>();
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    for (const cleanup of cleanups) {
      try { cleanup(); } catch {}
    }
    cleanups.clear();
    releaseConnection();
    if (!res.writableEnded) res.end();
  };
  const send = (event: string, data: unknown = {}) => {
    if (closed || res.writableEnded) return false;
    try {
      const writable = res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (typeof res.flush === 'function') res.flush();
      if (!writable) close();
      return writable;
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
  res.once('close', close);
  res.once('finish', close);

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
export type { EventStream };
