/**
 * Shared subscription-feed refresh coordination for every derived view.
 */
import { randomUUID } from 'node:crypto';
import db from '../db.js';
import { acquireLock, releaseLock, renewLock } from '../lib/cache.js';
import { enqueueRssRefreshBatch } from '../lib/rss-refresh-queue.js';
import { publishTaskEvent } from '../lib/task-events.js';
import type { RSSRefreshCandidate } from '../types.js';
import { cache, LRUMap, RSS_TTL, TODAY_TTL } from './shared.js';
import { fetchChannelRSS } from './rss.js';
import { reconcileChannelSubscriptionActivity } from './channel-activity.js';

const FEED_REFRESH_LEASE_MS = 60_000;
const FEED_REFRESH_CHANNELS_PER_BATCH = Math.max(1,
  Number(process.env.FEED_REFRESH_CHANNELS_PER_BATCH)
  || Number(process.env.TODAY_REFRESH_CHANNELS_PER_RUN)
  || 40);
const FEED_REFRESH_NOTIFY_CHANNELS = Math.max(FEED_REFRESH_CHANNELS_PER_BATCH,
  Number(process.env.FEED_REFRESH_NOTIFY_CHANNELS)
  || 160);
const FEED_REFRESH_CHANNELS_PER_SWEEP = Math.min(10_000, Math.max(
  FEED_REFRESH_CHANNELS_PER_BATCH,
  Number(process.env.FEED_REFRESH_CHANNELS_PER_SWEEP)
  || Number(process.env.TODAY_REFRESH_CHANNELS_PER_SWEEP)
  || 2_000,
));
const FEED_REFRESH_COMPLETION_BUDGET_MS = Math.max(1_000,
  Number(process.env.FEED_REFRESH_COMPLETION_BUDGET_MS)
  || Number(process.env.TODAY_REFRESH_COMPLETION_BUDGET_MS)
  || 20_000);
const FEED_REFRESH_FRESH_TTL_MS = Math.min(TODAY_TTL, Math.max(60_000,
  Number(process.env.FEED_REFRESH_FRESH_TTL_MS)
  || Number(process.env.TODAY_INCREMENTAL_TTL_MS)
  || 5 * 60_000));
const FEED_REFRESH_PENDING_TTL_MS = Math.max(FEED_REFRESH_FRESH_TTL_MS, 10 * 60_000);
const FEED_REFRESH_LOCAL_CONCURRENCY = Math.max(1,
  Number(process.env.FEED_REFRESH_LOCAL_CONCURRENCY)
  || Number(process.env.TODAY_LOCAL_REFRESH_CONCURRENCY)
  || 8);
const FEED_VERSION_TTL_MS = Math.max(TODAY_TTL, 24 * 60 * 60_000);
const ACTIVITY_RECONCILIATION_TTL_MS = Math.max(60 * 60_000,
  Number(process.env.ACTIVITY_RECONCILIATION_TTL_MS) || 6 * 60 * 60_000);
const ACTIVITY_RECONCILIATION_CHANNELS_PER_SWEEP = Math.min(100, Math.max(1,
  Number(process.env.ACTIVITY_RECONCILIATION_CHANNELS_PER_SWEEP) || 8));
const ACTIVITY_RECONCILIATION_CONCURRENCY = Math.min(8, Math.max(1,
  Number(process.env.ACTIVITY_RECONCILIATION_CONCURRENCY) || 2));

type FeedRefreshStatus = 'idle' | 'pending' | 'refreshed';
type FeedRefreshStart = {
  status: 'idle' | 'pending';
  completion: Promise<unknown> | null;
};

function subscriptionFeedRefreshTopic(userId: string) {
  return `subscription-feed:${userId}`;
}

async function getSubscriptionFeedVersion(userId: string) {
  const cached = await cache.feedVersions.getAsync(userId);
  return cached?.version || 'base';
}

async function bumpSubscriptionFeedVersion(userId: string) {
  await Promise.all([
    cache.feedVersions.setAsync(userId, {
      version: randomUUID(),
      expires: Date.now() + FEED_VERSION_TTL_MS,
    }),
    cache.exploreVideos.deleteAsync(userId),
  ]);
}

async function invalidateSubscriptionFeed(userId: string) {
  await Promise.all([
    bumpSubscriptionFeedVersion(userId),
    cache.feedRefreshState.deleteAsync(userId),
  ]);
}

function fetchedAtMs(value: RSSRefreshCandidate['fetchedAt']) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string' || !value) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

async function refreshFeedLocally(refreshCandidates: RSSRefreshCandidate[]) {
  let nextIndex = 0;
  const workers = Array.from({
    length: Math.min(FEED_REFRESH_LOCAL_CONCURRENCY, refreshCandidates.length),
  }, async () => {
    while (nextIndex < refreshCandidates.length) {
      const { channelId } = refreshCandidates[nextIndex++];
      try {
        await fetchChannelRSS(channelId, { waitForRefresh: true, priority: 'background' });
      } catch (error) {
        console.warn(`[RSS] failed for ${channelId}:`, (error as Error).message);
      }
    }
  });
  await Promise.all(workers);
}

async function reconcilePublicChannelActivities(refreshCandidates: RSSRefreshCandidate[]) {
  let nextIndex = 0;
  let changed = 0;
  const workers = Array.from({
    length: Math.min(ACTIVITY_RECONCILIATION_CONCURRENCY, refreshCandidates.length),
  }, async () => {
    while (nextIndex < refreshCandidates.length) {
      const { channelId } = refreshCandidates[nextIndex++];
      try {
        const result = await reconcileChannelSubscriptionActivity(channelId);
        changed += result.changed;
      } catch (error) {
        // Leave the sync marker stale so a later active-feed reconciliation can
        // retry. Public activity failure must not make video uploads unavailable.
        console.warn(`[activity] failed for ${channelId}:`, (error as Error).message);
      }
    }
  });
  await Promise.all(workers);
  return changed;
}

const refreshInflight = new LRUMap<string, Promise<unknown>>(50);

async function refreshSubscriptionFeed(userId: string) {
  const existing = refreshInflight.get(userId);
  if (existing !== undefined) return existing;
  const promise = refreshSubscriptionFeedOwned(userId);
  refreshInflight.set(userId, promise);
  const cleanup = () => refreshInflight.delete(userId);
  void promise.then(cleanup, cleanup);
  return promise;
}

async function refreshSubscriptionFeedOwned(userId: string) {
  const lockKey = `subscription-feed-refresh:${userId}`;
  const token = await acquireLock(lockKey, FEED_REFRESH_LEASE_MS);
  if (!token) return { owned: false, refreshed: false, pending: true };
  const renewTimer = setInterval(() => {
    void renewLock(lockKey, token, FEED_REFRESH_LEASE_MS);
  }, Math.floor(FEED_REFRESH_LEASE_MS / 3));
  renewTimer.unref?.();
  try {
    const result = await refreshSubscriptionFeedInner(userId);
    if (!result.pending) {
      await cache.feedRefreshState.setAsync(userId, {
        refreshing: false,
        expires: Date.now() + FEED_REFRESH_FRESH_TTL_MS,
      });
      await publishTaskEvent(subscriptionFeedRefreshTopic(userId), 'complete');
    }
    return { owned: true, ...result };
  } catch (error) {
    await cache.feedRefreshState.deleteAsync(userId);
    await publishTaskEvent(subscriptionFeedRefreshTopic(userId), 'failed');
    throw error;
  } finally {
    clearInterval(renewTimer);
    await releaseLock(lockKey, token);
  }
}

async function refreshSubscriptionFeedInner(userId: string) {
  const staleBefore = new Date(Date.now() - RSS_TTL).toISOString();
  const activityStaleBefore = new Date(Date.now() - ACTIVITY_RECONCILIATION_TTL_MS).toISOString();
  const [refreshCandidates, activityCandidates] = await Promise.all([
    db.getStaleRssRefreshCandidatesForUser(
      userId,
      staleBefore,
      FEED_REFRESH_CHANNELS_PER_SWEEP,
    ),
    db.getStaleSubscriptionActivityCandidatesForUser(
      userId,
      activityStaleBefore,
      ACTIVITY_RECONCILIATION_CHANNELS_PER_SWEEP,
    ),
  ]);
  if (refreshCandidates.length === 0 && activityCandidates.length === 0) {
    return { refreshed: false, pending: false };
  }

  const completion = (async () => {
    let lastPublishedCount = 0;
    for (let offset = 0; offset < refreshCandidates.length; offset += FEED_REFRESH_CHANNELS_PER_BATCH) {
      const batch = refreshCandidates.slice(offset, offset + FEED_REFRESH_CHANNELS_PER_BATCH);
      const queueResult = await enqueueRssRefreshBatch(batch.map(candidate => {
        const fetchedAt = fetchedAtMs(candidate.fetchedAt);
        return {
          channelId: candidate.channelId,
          freshnessAt: fetchedAt > 0 ? fetchedAt + RSS_TTL : Date.now(),
        };
      }), { priority: 'background', waitForRefresh: true });
      if (queueResult === 'queued') {
        throw new Error('RSS refresh queue did not complete within its bounded deadline');
      }
      if (queueResult !== 'completed') await refreshFeedLocally(batch);

      const completedCount = Math.min(offset + batch.length, refreshCandidates.length);
      const shouldPublishProgress = completedCount < refreshCandidates.length
        && (lastPublishedCount === 0
          || completedCount - lastPublishedCount >= FEED_REFRESH_NOTIFY_CHANNELS);
      if (shouldPublishProgress) {
        await bumpSubscriptionFeedVersion(userId);
        await publishTaskEvent(subscriptionFeedRefreshTopic(userId), 'changed', {
          completed: completedCount,
          total: refreshCandidates.length,
        });
        lastPublishedCount = completedCount;
      }
    }
    const activityChanges = await reconcilePublicChannelActivities(activityCandidates);
    // The terminal event causes one final page swap. Always bump here so it
    // sees every batch, including the tail that was intentionally coalesced.
    await bumpSubscriptionFeedVersion(userId);
    return refreshCandidates.length > 0 || activityCandidates.length > 0 || activityChanges > 0;
  })();

  const completedWithinBudget = await Promise.race([
    completion,
    new Promise<false>(resolve => {
      const timer = setTimeout(() => resolve(false), FEED_REFRESH_COMPLETION_BUDGET_MS);
      timer.unref?.();
    }),
  ]);

  if (!completedWithinBudget) {
    await cache.feedRefreshState.setAsync(userId, {
      refreshing: true,
      expires: Date.now() + FEED_REFRESH_PENDING_TTL_MS,
    });
    void completion.then(async () => {
      await cache.feedRefreshState.setAsync(userId, {
        refreshing: false,
        expires: Date.now() + FEED_REFRESH_FRESH_TTL_MS,
      });
      await publishTaskEvent(subscriptionFeedRefreshTopic(userId), 'complete');
    }).catch(async () => {
      await cache.feedRefreshState.deleteAsync(userId);
      await publishTaskEvent(subscriptionFeedRefreshTopic(userId), 'failed');
    });
  }
  return { refreshed: true, pending: !completedWithinBudget };
}

async function startSubscriptionFeedRefreshIfDue(userId: string): Promise<FeedRefreshStart> {
  const fresh = await cache.feedRefreshState.getAsync(userId);
  if (fresh) {
    const isRefreshing = fresh.refreshing === true;
    return {
      status: isRefreshing ? 'pending' : 'idle',
      // A process restart can leave a shared pending marker without a local
      // promise. Re-entering is safe because the distributed lease elects one
      // owner and prevents duplicate upstream work.
      completion: isRefreshing
        ? refreshInflight.get(userId) ?? refreshSubscriptionFeed(userId)
        : null,
    };
  }
  await cache.feedRefreshState.setAsync(userId, {
    refreshing: true,
    expires: Date.now() + FEED_REFRESH_PENDING_TTL_MS,
  });
  return { status: 'pending', completion: refreshSubscriptionFeed(userId) };
}

async function getSubscriptionFeedRefreshStatus(userId: string): Promise<'idle' | 'pending'> {
  const state = await cache.feedRefreshState.getAsync(userId);
  return state?.refreshing === true ? 'pending' : 'idle';
}

async function resolveSubscriptionFeedRefreshCompletion(completion: Promise<unknown>): Promise<FeedRefreshStatus> {
  const result = await completion as { owned?: boolean; pending?: boolean; refreshed?: boolean } | undefined;
  if (!result?.owned || result.pending) return 'pending';
  return result.refreshed === true ? 'refreshed' : 'idle';
}

export {
  getSubscriptionFeedRefreshStatus,
  getSubscriptionFeedVersion,
  invalidateSubscriptionFeed,
  resolveSubscriptionFeedRefreshCompletion,
  startSubscriptionFeedRefreshIfDue,
  subscriptionFeedRefreshTopic,
};
