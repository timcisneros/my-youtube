import { runtimeConfig } from './runtime-config.js';

function queueProducerConnection(url: string) {
  return {
    url,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
    connectTimeout: runtimeConfig.redis.connectTimeoutMs,
    retryStrategy(times: number) {
      return times <= 2 ? Math.min(times * 200, 500) : null;
    },
  };
}

function requireReadyQueueConnection(client: { status: string }) {
  // BullMQ can resolve waitUntilReady after a clean disconnect during startup.
  if (client.status !== 'ready') throw new Error('Redis queue connection closed before becoming ready');
}

export { queueProducerConnection, requireReadyQueueConnection };
