import { operationalEnvironment } from './runtime-config.js';
/**
 * Shared task-event bus.
 *
 * Events are delivered locally and through Redis pub/sub. The most recent
 * event is also retained briefly so correctness never depends on observing a
 * transient pub/sub message at exactly the right moment.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { getRedisClient } from './cache.js';
import LRUMap from './lru-map.js';

type TaskEventData = Record<string, unknown>;
type TaskEvent = {
  status: string;
  occurredAt: number;
  data?: TaskEventData;
};
type PublishedTaskEvent = TaskEvent & {
  sourceId: string;
  topic: string;
};
type TaskEventListener = (event: TaskEvent) => void;

const TASK_EVENTS_CHANNEL = 'my-youtube:task-events:v1';
const RETAIN_AND_PUBLISH_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
  local ok, decoded = pcall(cjson.decode, current)
  if ok and tonumber(decoded.occurredAt or 0) > tonumber(ARGV[2]) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('PUBLISH', KEYS[2], ARGV[1])
return 1
`;
const DEFAULT_TASK_EVENT_MAX_BYTES = 32 * 1024;
const LIVE_CHAT_TASK_EVENT_MAX_BYTES = Math.max(256 * 1024,
  Number(operationalEnvironment.LIVE_CHAT_EVENT_MAX_BYTES) || 2 * 1024 * 1024);
const TASK_EVENT_STATE_TTL_MS = Math.max(60_000, Number(operationalEnvironment.TASK_EVENT_STATE_TTL_MS) || 2 * 60 * 60_000);
const sourceId = `${process.pid}:${randomUUID()}`;
const listeners = new Map<string, Set<TaskEventListener>>();
const latestEvents = new LRUMap<string, { event: TaskEvent; expiresAt: number }>(5_000);
let subscriber: Redis | null = null;
let subscriberInit: Promise<boolean> | null = null;

function validTopic(topic: string) {
  return typeof topic === 'string' && topic.length > 0 && topic.length <= 512;
}

function taskStateKey(topic: string) {
  return `task-event-state:${createHash('sha256').update(topic).digest('base64url')}`;
}

function taskEventMaxBytes(topic: string) {
  return topic.startsWith('live-chat:')
    ? LIVE_CHAT_TASK_EVENT_MAX_BYTES
    : DEFAULT_TASK_EVENT_MAX_BYTES;
}

function dispatchTaskEvent(topic: string, event: TaskEvent) {
  const previous = latestEvents.get(topic);
  if (previous && previous.expiresAt > Date.now()
    && previous.event.occurredAt > event.occurredAt) return;
  latestEvents.set(topic, { event, expiresAt: Date.now() + TASK_EVENT_STATE_TTL_MS });
  const current = listeners.get(topic);
  if (!current) return;
  for (const listener of [...current]) {
    try { listener(event); } catch {}
  }
}

function parsePublishedEvent(raw: string): PublishedTaskEvent | null {
  if (!raw || Buffer.byteLength(raw) > LIVE_CHAT_TASK_EVENT_MAX_BYTES) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PublishedTaskEvent>;
    if (typeof parsed.sourceId !== 'string' || !validTopic(String(parsed.topic || ''))) return null;
    if (typeof parsed.status !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(parsed.status)) return null;
    if (!Number.isFinite(parsed.occurredAt)) return null;
    if (parsed.data !== undefined && (parsed.data === null || typeof parsed.data !== 'object' || Array.isArray(parsed.data))) return null;
    if (Buffer.byteLength(raw) > taskEventMaxBytes(String(parsed.topic))) return null;
    return parsed as PublishedTaskEvent;
  } catch {
    return null;
  }
}

async function ensureTaskEventSubscriber() {
  if (subscriber?.status === 'ready') return true;
  if (subscriberInit !== null) return subscriberInit;
  subscriberInit = (async () => {
    const coordination = getRedisClient();
    if (!coordination) return false;
    const candidate = coordination.duplicate({
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    candidate.on('error', () => {});
    candidate.on('message', (channel, raw) => {
      if (channel !== TASK_EVENTS_CHANNEL) return;
      const published = parsePublishedEvent(raw);
      if (!published || published.sourceId === sourceId) return;
      dispatchTaskEvent(published.topic, {
        status: published.status,
        occurredAt: published.occurredAt,
        data: published.data,
      });
    });
    try {
      if (candidate.status === 'wait') await candidate.connect();
      await candidate.subscribe(TASK_EVENTS_CHANNEL);
      subscriber = candidate;
      return true;
    } catch {
      candidate.disconnect(false);
      return false;
    }
  })().finally(() => {
    subscriberInit = null;
  });
  return subscriberInit;
}

async function subscribeTaskEvents(topic: string, listener: TaskEventListener) {
  if (!validTopic(topic)) throw new Error('Invalid task event topic');
  let current = listeners.get(topic);
  if (!current) {
    current = new Set();
    listeners.set(topic, current);
  }
  current.add(listener);
  await ensureTaskEventSubscriber();
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    const active = listeners.get(topic);
    active?.delete(listener);
    if (active?.size === 0) listeners.delete(topic);
  };
}

async function publishTaskEvent(
  topic: string,
  status: string,
  data?: TaskEventData,
  publisher: Redis | null = getRedisClient(),
) {
  if (!validTopic(topic) || !/^[a-z][a-z0-9_-]{0,31}$/.test(status)) {
    throw new Error('Invalid task event');
  }
  const event: TaskEvent = { status, occurredAt: Date.now(), ...(data ? { data } : {}) };
  const published: PublishedTaskEvent = { ...event, sourceId, topic };
  const serialized = JSON.stringify(published);
  if (Buffer.byteLength(serialized) > taskEventMaxBytes(topic)) throw new Error('Task event is too large');

  dispatchTaskEvent(topic, event);
  if (!publisher) return;
  await publisher.eval(
    RETAIN_AND_PUBLISH_SCRIPT,
    2,
    taskStateKey(topic),
    TASK_EVENTS_CHANNEL,
    serialized,
    event.occurredAt,
    TASK_EVENT_STATE_TTL_MS,
  ).catch(() => {});
}

async function getLatestTaskEvent(topic: string): Promise<TaskEvent | null> {
  if (!validTopic(topic)) return null;
  const local = latestEvents.get(topic);
  if (local && local.expiresAt > Date.now()) return local.event;
  const coordination = getRedisClient();
  if (!coordination) return null;
  const raw = await coordination.get(taskStateKey(topic)).catch(() => null);
  const published = raw ? parsePublishedEvent(raw) : null;
  if (!published || published.topic !== topic) return null;
  const event: TaskEvent = {
    status: published.status,
    occurredAt: published.occurredAt,
    data: published.data,
  };
  latestEvents.set(topic, { event, expiresAt: Date.now() + TASK_EVENT_STATE_TTL_MS });
  return event;
}

function closeTaskEvents() {
  listeners.clear();
  latestEvents.clear();
  subscriber?.disconnect(false);
  subscriber = null;
  subscriberInit = null;
}

export {
  closeTaskEvents,
  getLatestTaskEvent,
  publishTaskEvent,
  subscribeTaskEvents,
};
export type { TaskEvent, TaskEventData };
