import { parentPort } from 'node:worker_threads';
import type { DatabaseAPI } from '../types.js';

if (!parentPort) throw new Error('SQLite database worker requires a parent port');

const database = (await import('../db.js')).default;
if (database._ready !== undefined) await database._ready;
parentPort.postMessage({ ready: true });

type WorkerRequest = {
  id: number;
  method: keyof DatabaseAPI;
  args: unknown[];
};

async function execute(request: WorkerRequest) {
  try {
    const value = database[request.method];
    if (typeof value !== 'function') throw new Error(`Unknown database operation: ${String(request.method)}`);
    const result = await (value as (...args: unknown[]) => unknown).apply(database, request.args);
    parentPort!.postMessage({ id: request.id, result });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    parentPort!.postMessage({
      id: request.id,
      error: { message: failure.message, name: failure.name, stack: failure.stack },
    });
  }
}

// better-sqlite3 is deliberately single-owner. Keep the RPC stream ordered even
// when a database method happens to return a promise so transactions and writes
// cannot interleave inside the worker.
let operationChain = Promise.resolve();
parentPort.on('message', (request: WorkerRequest) => {
  operationChain = operationChain.then(
    () => execute(request),
    () => execute(request),
  );
});
