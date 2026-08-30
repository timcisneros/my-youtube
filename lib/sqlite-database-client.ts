import { Worker } from 'node:worker_threads';
import type { DatabaseAPI } from '../types.js';
import { runtimeConfig } from './runtime-config.js';

type RpcRequest = { id: number; method: keyof DatabaseAPI; args: unknown[] };
type RpcResponse = { id: number; result?: unknown; error?: { message: string; name: string; stack?: string } };
type PendingCall = {
  method: keyof DatabaseAPI;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function createSqliteDatabaseClient(): DatabaseAPI {
  const workerUrl = import.meta.url.endsWith('.ts')
    ? new URL('./sqlite-database-worker.ts', import.meta.url)
    : new URL('./sqlite-database-worker.js', import.meta.url);
  const worker = new Worker(workerUrl, {
    workerData: { sqliteDatabaseOwner: true },
    env: { ...process.env, SQLITE_EXPLORE_WORKER: '0' },
  });
  const pending = new Map<number, PendingCall>();
  const maximumPending = runtimeConfig.database.sqliteWorkerMaximumPending;
  const callTimeoutMs = runtimeConfig.database.sqliteWorkerCallTimeoutMs;
  let sequence = 0;
  let readyResolve: () => void;
  let readyReject: (error: Error) => void;
  let available = true;
  let closed = false;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  function updateReference() {
    if (pending.size > 0 || !closed && sequence === 0) worker.ref();
    else worker.unref();
  }

  function failAll(error: Error) {
    if (!available) return;
    available = false;
    readyReject(error);
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    pending.clear();
    worker.unref();
  }

  worker.on('message', (message: RpcResponse | { ready: true }) => {
    if ('ready' in message) {
      readyResolve();
      worker.unref();
      return;
    }
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) {
      const error = new Error(message.error.message);
      error.name = message.error.name;
      if (message.error.stack) error.stack = message.error.stack;
      call.reject(error);
    } else {
      call.resolve(message.result);
    }
    updateReference();
  });
  worker.on('error', error => failAll(error));
  worker.on('exit', code => {
    if (!closed) failAll(new Error(`SQLite database worker exited unexpectedly with code ${code}`));
  });
  // Worker startup fulfills the public _ready promise, so it must remain a
  // referenced dependency until the ready message arrives. The ready handler
  // releases it, and each later RPC refs it only for that call's lifetime.
  updateReference();

  function call(method: keyof DatabaseAPI, args: unknown[]) {
    if (!available || closed) return Promise.reject(new Error('SQLite database worker is unavailable'));
    if (pending.size >= maximumPending) {
      return Promise.reject(new Error('SQLite database worker queue is full'));
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = pending.get(id);
        if (!active) return;
        pending.delete(id);
        active.reject(new Error(`SQLite ${String(method)} call timed out`));
        updateReference();
      }, callTimeoutMs);
      timer.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      worker.ref();
      const request: RpcRequest = { id, method, args };
      worker.postMessage(request);
    });
  }

  const target: Record<string, unknown> = { _ready: ready };
  return new Proxy(target, {
    get(object, property) {
      if (property === '_ready') return ready;
      if (property === 'close') {
        return async () => {
          if (closed) return;
          await ready.catch(() => {});
          await call('close', []).catch(() => {});
          closed = true;
          available = false;
          await worker.terminate();
          failAll(new Error('SQLite database worker closed'));
        };
      }
      if (typeof property !== 'string') return Reflect.get(object, property);
      return (...args: unknown[]) => ready.then(() => call(property as keyof DatabaseAPI, args));
    },
  }) as unknown as DatabaseAPI;
}

export { createSqliteDatabaseClient };
