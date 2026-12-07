import { operationalEnvironment } from './runtime-config.js';
import { randomUUID } from 'node:crypto';
import { acquireLock, getRedisClient, releaseLock, renewLock, type LockHandle } from './cache.js';
import { incrementMetric, setMetricGauge } from './performance-metrics.js';
import { getLatestTaskEvent, publishTaskEvent, subscribeTaskEvents } from './task-events.js';
import { getLiveChatPage, LiveChatContinuationRejectedError } from '../youtube/live-chat.js';
import type { LiveChatPage } from '../youtube/live-chat.js';

type SharedLiveChatPage = LiveChatPage & { sequence: number };
type LiveChatListener = (page: SharedLiveChatPage) => void;
type ProducerEntry = {
  videoId: string;
  watchers: number;
  continuation: string;
  timer: ReturnType<typeof setTimeout> | null;
  demandTimer: ReturnType<typeof setInterval> | null;
  renewTimer: ReturnType<typeof setInterval> | null;
  running: boolean;
  leadershipPending: boolean;
  lockToken: LockHandle | null;
  failures: number;
  lastSequence: number;
};

const LIVE_CHAT_LEASE_MS = Math.max(15_000, Number(operationalEnvironment.LIVE_CHAT_LEASE_MS) || 30_000);
const LIVE_CHAT_DEMAND_TTL_MS = Math.max(15_000, Number(operationalEnvironment.LIVE_CHAT_DEMAND_TTL_MS) || 30_000);
const LIVE_CHAT_MAX_PRODUCERS = Math.max(10, Number(operationalEnvironment.LIVE_CHAT_MAX_PRODUCERS) || 200);
const LIVE_CHAT_RETAINED_MAX_AGE_MS = Math.max(10_000,
  Number(operationalEnvironment.LIVE_CHAT_RETAINED_MAX_AGE_MS) || 30_000);
const sourceId = `${process.pid}:${randomUUID()}`;
const entries = new Map<string, ProducerEntry>();
let pageLoader = getLiveChatPage;

function liveChatTopic(videoId: string) {
  return `live-chat:${videoId}`;
}

function demandKey(videoId: string) {
  return `live-chat-demand:${videoId}`;
}

function lockKey(videoId: string) {
  return `live-chat-producer:${videoId}`;
}

function updateMetrics() {
  let leaders = 0;
  let watchers = 0;
  for (const entry of entries.values()) {
    watchers += entry.watchers;
    if (entry.lockToken) leaders++;
  }
  setMetricGauge('live_chat_brokers_active', entries.size);
  setMetricGauge('live_chat_producers_active', leaders);
  setMetricGauge('live_chat_subscribers_active', watchers);
}

async function markDemand(entry: ProducerEntry) {
  const redis = getRedisClient();
  if (!redis) return;
  const key = demandKey(entry.videoId);
  if (entry.watchers > 0) {
    await redis.zadd(key, String(Date.now() + LIVE_CHAT_DEMAND_TTL_MS), sourceId).catch(() => {});
    await redis.pexpire(key, LIVE_CHAT_DEMAND_TTL_MS * 2).catch(() => {});
  } else {
    await redis.zrem(key, sourceId).catch(() => {});
  }
}

async function hasDemand(entry: ProducerEntry) {
  const redis = getRedisClient();
  if (!redis) return entry.watchers > 0;
  const key = demandKey(entry.videoId);
  try {
    await redis.zremrangebyscore(key, '-inf', String(Date.now()));
    return Number(await redis.zcard(key)) > 0;
  } catch {
    return entry.watchers > 0;
  }
}

function schedule(entry: ProducerEntry, delayMs: number) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void ensureProducer(entry);
  }, Math.max(0, delayMs));
  entry.timer.unref?.();
}

async function relinquishProducer(entry: ProducerEntry) {
  if (entry.renewTimer) clearInterval(entry.renewTimer);
  entry.renewTimer = null;
  const token = entry.lockToken;
  entry.lockToken = null;
  if (token) await releaseLock(lockKey(entry.videoId), token);
  updateMetrics();
}

function removeIdleEntry(entry: ProducerEntry) {
  if (entry.watchers > 0 || entry.running || entry.leadershipPending || entry.lockToken) return;
  if (entry.timer) clearTimeout(entry.timer);
  if (entry.demandTimer) clearInterval(entry.demandTimer);
  entry.timer = null;
  entry.demandTimer = null;
  entries.delete(entry.videoId);
  updateMetrics();
}

async function publishPage(entry: ProducerEntry, page: LiveChatPage) {
  const sequence = Math.max(Date.now(), entry.lastSequence + 1);
  entry.lastSequence = sequence;
  // The producer owns the continuation. Keeping it off the fan-out payload
  // reduces every viewer response and prevents clients from accidentally
  // starting a duplicate poll chain.
  const sharedPage: SharedLiveChatPage = { ...page, continuation: null, sequence };
  await publishTaskEvent(liveChatTopic(entry.videoId), 'page', {
    videoId: entry.videoId,
    page: sharedPage as unknown as Record<string, unknown>,
  });
  incrementMetric('live_chat_broker_pages_total', { status: page.status });
}

async function poll(entry: ProducerEntry) {
  if (!entry.lockToken || entry.running) return;
  if (!await hasDemand(entry)) {
    await relinquishProducer(entry);
    removeIdleEntry(entry);
    return;
  }
  entry.running = true;
  try {
    const page = await pageLoader({
      videoId: entry.videoId,
      continuation: entry.continuation,
      mode: 'live',
    });
    entry.failures = 0;
    entry.continuation = page.continuation || '';
    await publishPage(entry, page);
    incrementMetric('live_chat_producer_polls_total', { result: 'success' });
    if (page.status === 'ended' || !page.continuation) {
      await relinquishProducer(entry);
      removeIdleEntry(entry);
      return;
    }
    schedule(entry, Math.max(1_000, Math.min(10_000, Number(page.timeoutMs) || 2_000)));
  } catch (error) {
    if (error instanceof LiveChatContinuationRejectedError) entry.continuation = '';
    entry.failures++;
    incrementMetric('live_chat_producer_polls_total', { result: 'error' });
    schedule(entry, Math.min(10_000, 1_000 * Math.pow(2, Math.min(3, entry.failures))));
  } finally {
    entry.running = false;
    removeIdleEntry(entry);
  }
}

async function ensureProducer(entry: ProducerEntry) {
  if (entry.leadershipPending) return;
  if (entry.running || entry.lockToken) {
    if (entry.lockToken && !entry.timer) await poll(entry);
    return;
  }
  entry.leadershipPending = true;
  try {
    if (!await hasDemand(entry)) {
      removeIdleEntry(entry);
      return;
    }
    const token = await acquireLock(lockKey(entry.videoId), LIVE_CHAT_LEASE_MS, 'best-effort');
    if (!token) {
      schedule(entry, 2_000);
      return;
    }
    entry.lockToken = token;
    entry.renewTimer = setInterval(() => {
      if (!entry.lockToken) return;
      void renewLock(lockKey(entry.videoId), entry.lockToken, LIVE_CHAT_LEASE_MS).then(renewed => {
        if (renewed) return;
        void relinquishProducer(entry).then(() => {
          if (entry.watchers > 0) schedule(entry, 1_000);
          else removeIdleEntry(entry);
        });
      });
    }, Math.floor(LIVE_CHAT_LEASE_MS / 3));
    entry.renewTimer.unref?.();
    updateMetrics();
    await poll(entry);
  } finally {
    entry.leadershipPending = false;
    removeIdleEntry(entry);
  }
}

function getOrCreateEntry(videoId: string) {
  let entry = entries.get(videoId);
  if (entry) return entry;
  if (entries.size >= LIVE_CHAT_MAX_PRODUCERS) throw new Error('live-chat-producer-capacity-exceeded');
  entry = {
    videoId,
    watchers: 0,
    continuation: '',
    timer: null,
    demandTimer: null,
    renewTimer: null,
    running: false,
    leadershipPending: false,
    lockToken: null,
    failures: 0,
    lastSequence: 0,
  };
  entries.set(videoId, entry);
  updateMetrics();
  return entry;
}

async function subscribeLiveChat(videoId: string, listener: LiveChatListener) {
  const entry = getOrCreateEntry(videoId);
  entry.watchers++;
  updateMetrics();
  let latestSequence = 0;
  const deliver = (page: SharedLiveChatPage) => {
    if (!page || page.mode !== 'live' || page.sequence <= latestSequence) return;
    latestSequence = page.sequence;
    listener(page);
  };
  const unsubscribeEvents = await subscribeTaskEvents(liveChatTopic(videoId), event => {
    const page = event.data?.page as SharedLiveChatPage | undefined;
    if (event.status === 'page' && event.data?.videoId === videoId && page) deliver(page);
  });
  await markDemand(entry);
  if (!entry.demandTimer) {
    entry.demandTimer = setInterval(() => { void markDemand(entry); }, Math.floor(LIVE_CHAT_DEMAND_TTL_MS / 3));
    entry.demandTimer.unref?.();
  }
  void ensureProducer(entry);

  // Subscription precedes the retained read; the sequence check makes the
  // race safe if a fresh page arrives between those two operations.
  const latest = await getLatestTaskEvent(liveChatTopic(videoId));
  if (latest && Date.now() - latest.occurredAt <= LIVE_CHAT_RETAINED_MAX_AGE_MS) {
    const page = latest.data?.page as SharedLiveChatPage | undefined;
    if (latest.data?.videoId === videoId && page) deliver(page);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    unsubscribeEvents();
    entry.watchers = Math.max(0, entry.watchers - 1);
    if (entry.watchers === 0) {
      if (entry.demandTimer) clearInterval(entry.demandTimer);
      entry.demandTimer = null;
      void markDemand(entry);
    }
    updateMetrics();
    removeIdleEntry(entry);
  };
}

async function closeLiveChatBrokers() {
  for (const entry of entries.values()) {
    entry.watchers = 0;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.demandTimer) clearInterval(entry.demandTimer);
    await markDemand(entry);
    await relinquishProducer(entry);
  }
  entries.clear();
  updateMetrics();
}

function setLiveChatPageLoaderForTest(loader: typeof getLiveChatPage | null) {
  pageLoader = loader || getLiveChatPage;
}

export {
  closeLiveChatBrokers,
  setLiveChatPageLoaderForTest,
  subscribeLiveChat,
};
