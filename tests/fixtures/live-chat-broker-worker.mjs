import { initRedis, getCacheRedisClient, getRedisClient } from '../../lib/cache.js';
import {
  closeLiveChatBrokers,
  setLiveChatPageLoaderForTest,
  subscribeLiveChat,
} from '../../lib/live-chat-broker.js';
import { closeTaskEvents } from '../../lib/task-events.js';

const videoId = process.env.LIVE_CHAT_TEST_VIDEO_ID;
let loads = 0;
let unsubscribe = null;
let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  unsubscribe?.();
  await closeLiveChatBrokers();
  closeTaskEvents();
  const coordination = getRedisClient();
  const cache = getCacheRedisClient();
  if (cache && cache !== coordination) await cache.quit();
  if (coordination) await coordination.quit();
  process.exit(0);
}

process.on('message', message => {
  if (message?.type === 'shutdown') void shutdown();
});
process.on('SIGTERM', () => { void shutdown(); });

if (!videoId || !await initRedis()) throw new Error('Redis is required for live chat broker worker');
setLiveChatPageLoaderForTest(async () => {
  loads++;
  return {
    mode: 'live',
    status: 'active',
    continuation: 'NEXT_REDIS_PAGE',
    timeoutMs: 10_000,
    removedIds: [],
    messages: [{ id: 'redis-shared-page', message: 'One Redis producer' }],
  };
});
unsubscribe = await subscribeLiveChat(videoId, page => {
  process.send?.({
    type: 'page',
    loads,
    messageId: page.messages[0]?.id || '',
  });
});
