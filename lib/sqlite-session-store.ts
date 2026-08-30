import { Worker } from 'node:worker_threads';
import session from 'express-session';
import type { SessionData } from 'express-session';
import { runtimeConfig } from './runtime-config.js';

type SessionCallback<T = void> = (error?: unknown, result?: T) => void;

class SQLiteWorkerSessionStore extends session.Store {
  private worker: Worker;
  private pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private sequence = 0;
  private closed = false;
  private pruneTimer: ReturnType<typeof setInterval>;
  readonly ready: Promise<void>;

  constructor(databasePath: string) {
    super();
    const workerUrl = import.meta.url.endsWith('.ts')
      ? new URL('./sqlite-session-worker.ts', import.meta.url)
      : new URL('./sqlite-session-worker.js', import.meta.url);
    this.worker = new Worker(workerUrl, { workerData: { databasePath } });
    this.ready = new Promise((resolve, reject) => {
      const onReady = (message: { ready?: boolean }) => {
        if (!message?.ready) return;
        this.worker.off('message', onReady);
        resolve();
        // Startup owns the worker until this public readiness contract is
        // fulfilled. Ordinary RPC calls take over reference ownership when
        // readiness continuations issue them.
        this.worker.unref();
      };
      this.worker.on('message', onReady);
      this.worker.once('error', reject);
    });
    this.worker.on('message', message => this.receive(message));
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', code => {
      if (!this.closed) this.fail(new Error(`SQLite session worker exited unexpectedly with code ${code}`));
    });
    this.pruneTimer = setInterval(() => void this.call('prune', []).catch(() => {}), 60 * 60_000);
    this.pruneTimer.unref?.();
    this.ready.catch(() => clearInterval(this.pruneTimer));
  }

  private receive(message: { id?: number; result?: unknown; error?: { message: string; name: string } }) {
    if (message.id === undefined) return;
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) {
      const error = new Error(message.error.message);
      error.name = message.error.name;
      call.reject(error);
    } else {
      call.resolve(message.result);
    }
    if (this.pending.size === 0) this.worker.unref();
  }

  private fail(error: Error) {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }

  private call(method: string, args: unknown[]) {
    if (this.closed) return Promise.reject(new Error('SQLite session worker is closed'));
    if (this.pending.size >= runtimeConfig.database.sqliteWorkerMaximumPending) {
      return Promise.reject(new Error('SQLite session worker queue is full'));
    }
    return this.ready.then(() => new Promise<unknown>((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`SQLite session ${method} timed out`));
      }, runtimeConfig.database.sqliteWorkerCallTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.worker.ref();
      this.worker.postMessage({ id, method, args });
    }));
  }

  private callback<T>(promise: Promise<T>, callback?: SessionCallback<T>) {
    promise.then(
      value => callback?.(undefined, value),
      error => callback?.(error),
    );
  }

  get(sid: string, callback: (error: unknown, session?: SessionData | null) => void) {
    this.callback(this.call('get', [sid]) as Promise<SessionData | null>, callback);
  }

  set(sid: string, value: SessionData, callback?: SessionCallback) {
    this.callback(this.call('set', [sid, value]).then(() => undefined), callback);
  }

  touch(sid: string, value: SessionData, callback?: SessionCallback) {
    this.callback(this.call('touch', [sid, value]).then(() => undefined), callback);
  }

  destroy(sid: string, callback?: SessionCallback) {
    this.callback(this.call('destroy', [sid]).then(() => undefined), callback);
  }

  clear(callback?: SessionCallback) {
    this.callback(this.call('clear', []).then(() => undefined), callback);
  }

  length(callback: (error: unknown, length?: number) => void) {
    this.callback(this.call('length', []) as Promise<number>, callback);
  }

  all(callback: (error: unknown, sessions?: SessionData[] | null) => void) {
    this.callback(this.call('all', []) as Promise<SessionData[]>, callback);
  }

  async close() {
    if (this.closed) return;
    clearInterval(this.pruneTimer);
    await this.call('close', []).catch(() => {});
    this.closed = true;
    await this.worker.terminate();
    this.fail(new Error('SQLite session worker closed'));
  }
}

export { SQLiteWorkerSessionStore };
