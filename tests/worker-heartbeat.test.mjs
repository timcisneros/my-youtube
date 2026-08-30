import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  observeWorkerAvailability,
  startWorkerHeartbeat,
  waitForWorkerLoss,
} from '../lib/worker-heartbeat.js';

class FakeHeartbeatRedis {
  members = new Map();

  async zadd(key, score, member) {
    if (!this.members.has(key)) this.members.set(key, new Map());
    this.members.get(key).set(member, Number(score));
    return 1;
  }

  async zrem(key, member) {
    return this.members.get(key)?.delete(member) ? 1 : 0;
  }

  async zremrangebyscore(key, minimum, maximum) {
    const entries = this.members.get(key);
    if (!entries) return 0;
    const upper = Number(maximum);
    let removed = 0;
    for (const [member, score] of entries) {
      if ((minimum === '-inf' || score >= Number(minimum)) && score <= upper) {
        entries.delete(member);
        removed++;
      }
    }
    return removed;
  }

  async zcount(key, minimum, maximum) {
    const lower = Number(minimum);
    const upper = maximum === '+inf' ? Infinity : Number(maximum);
    return [...(this.members.get(key)?.values() || [])]
      .filter(score => score >= lower && score <= upper).length;
  }

  async zrangebyscore(key, minimum, maximum) {
    const lower = Number(minimum);
    const upper = maximum === '+inf' ? Infinity : Number(maximum);
    return [...(this.members.get(key)?.entries() || [])]
      .filter(([, score]) => score >= lower && score <= upper)
      .map(([member]) => member);
  }
}

describe('worker heartbeat lease', () => {
  it('registers a unique worker and removes it during graceful shutdown', async () => {
    const redis = new FakeHeartbeatRedis();
    const stop = startWorkerHeartbeat(redis, 'extraction');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(await redis.zcount('worker-heartbeats:extraction', 0, '+inf'), 1);
    await stop();
    assert.strictEqual(await redis.zcount('worker-heartbeats:extraction', 0, '+inf'), 0);
    await stop();
  });

  it('exposes active consumers and their shared-resource identity to admission', async () => {
    const redis = new FakeHeartbeatRedis();
    const stop = startWorkerHeartbeat(redis, 'downloads', { identity: 'storage-a' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(await observeWorkerAvailability(redis, 'downloads', 0), {
      reachable: true,
      workers: 1,
      identities: ['storage-a'],
    });
    await stop();
    assert.strictEqual((await observeWorkerAvailability(redis, 'downloads', 0)).workers, 0);
  });

  it('detects a consumer lease disappearing while a producer is waiting', async () => {
    const redis = new FakeHeartbeatRedis();
    const stop = startWorkerHeartbeat(redis, 'extraction');
    await new Promise(resolve => setImmediate(resolve));
    const lost = waitForWorkerLoss(redis, 'extraction', { pollMs: 5 });
    await stop();
    assert.strictEqual(await lost, true);
  });

  it('cancels a request-scoped observer without leaving a polling timer', async () => {
    const redis = new FakeHeartbeatRedis();
    const stop = startWorkerHeartbeat(redis, 'extraction');
    await new Promise(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const observation = waitForWorkerLoss(redis, 'extraction', {
      pollMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();
    assert.strictEqual(await observation, false);
    await stop();
  });
});
