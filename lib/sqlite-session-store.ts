import { Worker } from 'node:worker_threads';
import session from 'express-session';
import type { SessionData } from 'express-session';
import { runtimeConfig } from './runtime-config.js';

type SessionCallback<T = void> = (error?: unknown, result?: T) => void;
type SessionWorker = { worker: Worker; ready: Promise<void> };

class SQLiteWorkerSessionStore extends session.Store {
  private active: SessionWorker | null = null;
  private pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private sequence = 0;
  private closing: Promise<void> | null = null;
  private pruneTimer: ReturnType<typeof setInterval>;
  readonly ready: Promise<void>;

  constructor(private readonly databasePath: string) {
    super();
    this.ready = this.startWorker().ready;
    this.pruneTimer = setInterval(() => void this.call('prune', []).catch(() => {}), 60 * 60_000);
    this.pruneTimer.unref?.();
    this.ready.catch(() => clearInterval(this.pruneTimer));
  }

  private startWorker(): SessionWorker {
    const workerUrl = import.meta.url.endsWith('.ts')
      ? new URL('./sqlite-session-worker.ts', import.meta.url)
      : new URL('./sqlite-session-worker.js', import.meta.url);
    const worker = new Worker(workerUrl, { workerData: { databasePath: this.databasePath } });
    const ready = new Promise<void>((resolve, reject) => {
      const handleFailure = (error: Error) => {
        if (this.active?.worker !== worker) return;
        this.active = null;
        reject(error);
        this.failPending(error);
      };
      worker.on('message', message => {
        if (this.active?.worker !== worker) return;
        if (message.ready) {
          worker.unref();
          resolve();
          return;
        }
        this.receive(worker, message);
      });
      worker.once('error', error => {
        handleFailure(error instanceof Error ? error : new Error('SQLite session worker failed', { cause: error }));
      });
      worker.once('exit', code => {
        handleFailure(new Error(`SQLite session worker exited with code ${code}`));
      });
    });
    this.active = { worker, ready };
    return this.active;
  }

  private receive(worker: Worker, message: { id?: number; result?: unknown; error?: { message: string; name: string } }) {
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
    if (this.pending.size === 0) worker.unref();
  }

  private failPending(error: Error) {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }

  private async call(method: string, args: unknown[]) {
    if (this.closing !== null) throw new Error('SQLite session worker is closed');
    const active = this.active ?? this.startWorker();
    await active.ready;
    if (this.closing !== null) throw new Error('SQLite session worker is closed');
    if (this.active !== active) throw new Error('SQLite session worker exited');
    return this.request(active.worker, method, args);
  }

  private request(worker: Worker, method: string, args: unknown[]) {
    if (this.pending.size >= runtimeConfig.database.sqliteWorkerMaximumPending) {
      return Promise.reject(new Error('SQLite session worker queue is full'));
    }
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.pending.size === 0) worker.unref();
        reject(new Error(`SQLite session ${method} timed out`));
      }, runtimeConfig.database.sqliteWorkerCallTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      worker.ref();
      try {
        worker.postMessage({ id, method, args });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (this.pending.size === 0) worker.unref();
        reject(error);
      }
    });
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

  readSerializedSession(sid: string) {
    return this.call('readSerializedSession', [sid]) as Promise<string | null>;
  }

  compareAndSetSession(sid: string, expected: string, replacement: string) {
    return this.call('compareAndSetSession', [sid, expected, replacement]) as Promise<boolean>;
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

  close() {
    clearInterval(this.pruneTimer);
    this.closing ??= this.closeWorker(this.active);
    return this.closing;
  }

  private async closeWorker(active: SessionWorker | null) {
    if (!active) return;
    try {
      await active.ready;
      if (this.active === active) await this.request(active.worker, 'close', []);
    } catch {
      // Termination also releases the database when the close RPC fails.
    } finally {
      await active.worker.terminate();
    }
  }
}

export { SQLiteWorkerSessionStore };
