import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForReady(port, child) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`cluster exited before readiness (${child.exitCode})`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/ready`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('cluster readiness timed out');
}

test('cluster drains every web worker without respawning during SIGTERM', { timeout: 30_000 }, async () => {
  const port = await availablePort();
  const appRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'my-youtube-cluster-'));
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'cluster.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      APP_ROOT: appRoot,
      PORT: String(port),
      BIND_ADDRESS: '127.0.0.1',
      WORKER_COUNT: '2',
      PLAYER_FIXTURES: '1',
      SESSION_SECRET: 'cluster-lifecycle-test-secret',
      SHUTDOWN_GRACE_MS: '5000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });

  try {
    await waitForReady(port, child);
    const exit = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cluster shutdown timed out')), 10_000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    child.kill('SIGTERM');
    const result = await exit;
    assert.deepStrictEqual(result, { code: 0, signal: null }, output);
    const drainingAt = output.indexOf('draining workers');
    assert.ok(drainingAt >= 0, output);
    assert.doesNotMatch(output.slice(drainingAt), /restarting/);
    assert.match(output, /shutdown complete/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await fs.promises.rm(appRoot, { recursive: true, force: true });
  }
});
