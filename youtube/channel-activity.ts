/**
 * Public channel activity reconciliation.
 *
 * YouTube does not publish posts, playlists, or channel-profile changes in
 * its Atom video feed. This adapter reads the public browse surfaces only
 * when an active subscription feed is being reconciled; it stores no Google
 * credentials and has no autonomous polling loop.
 */
import { feedDatabase as db } from '../lib/database-repositories.js';
import { getClientVersion } from '../extractors.js';
import { fetchWithBodyTimeout, readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import type {
  ChannelPlaylistContent,
  ChannelPostContent,
  SubscriptionActivityInput,
} from '../types.js';
import { parseChannelContentItems } from './channel-content.js';
import { parseChannelBrowseMetadata } from './channel-metadata.js';
import { withYtSlot } from './shared.js';

const CHANNEL_ACTIVITY_PARAMS = {
  community: 'Egljb21tdW5pdHnyBgQKAkoA',
  playlists: 'EglwbGF5bGlzdHPyBgQKAkIA',
} as const;
const channelActivityInflight = new Map<string, Promise<{ changed: number; items: number }>>();
const channelActivitySingleFlight = { name: 'channel_activity', maxEntries: 500 } as const;

function parseCommunityActivities(
  data: unknown,
  channelId: string,
  now = Date.now(),
): SubscriptionActivityInput[] {
  return (parseChannelContentItems([data], 'posts', now) as ChannelPostContent[])
    .slice(0, 30)
    .map(post => ({
      activityId: `post:${post.postId}`,
      channelId,
      kind: 'post',
      status: 'published',
      postId: post.postId,
      title: post.title,
      description: post.description,
      thumbnail: '',
      canonicalPath: `/activity?focus=${encodeURIComponent(`post:${post.postId}`)}`,
      occurredAt: post.publishedAt,
      source: 'public_browse',
      metadata: {
        publishedText: post.publishedText,
        voteCount: post.voteCount,
        ...(post.attachmentVideoId ? { attachmentVideoId: post.attachmentVideoId } : {}),
      },
    }));
}

function parsePlaylistActivities(data: unknown, channelId: string): SubscriptionActivityInput[] {
  return (parseChannelContentItems([data], 'playlists') as ChannelPlaylistContent[])
    .slice(0, 100)
    .map(playlist => ({
      activityId: `playlist:${playlist.playlistId}`,
      channelId,
      kind: 'playlist',
      status: 'available',
      playlistId: playlist.playlistId,
      title: playlist.title,
      thumbnail: '',
      canonicalPath: playlist.canonicalPath,
      source: 'public_browse',
    }));
}

async function fetchChannelActivityTab(channelId: string, params: string): Promise<unknown> {
  return withYtSlot(async () => {
    const response = await fetchWithBodyTimeout('https://www.youtube.com/youtubei/v1/browse', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Accept-Language': '*',
        Referer: '',
        Cookie: '',
      },
      body: JSON.stringify({
        browseId: channelId,
        params,
        context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
      }),
    }, { headerTimeoutMs: 8_000, bodyIdleMs: 8_000 });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Channel activity browse returned ${response.status}`);
    }
    return readJsonBounded(response, 6 * 1024 * 1024, 'channel-activity-response-too-large');
  }, 'background');
}

async function reconcileChannelSubscriptionActivityOwned(channelId: string) {
  const [community, playlists] = await Promise.all([
    fetchChannelActivityTab(channelId, CHANNEL_ACTIVITY_PARAMS.community),
    fetchChannelActivityTab(channelId, CHANNEL_ACTIVITY_PARAMS.playlists),
  ]);
  const channelInfo = parseChannelBrowseMetadata(community, channelId)
    || parseChannelBrowseMetadata(playlists, channelId);
  const activities = [
    ...parseCommunityActivities(community, channelId),
    ...parsePlaylistActivities(playlists, channelId),
  ];
  if (channelInfo) {
    await db.upsertChannel(
      channelId,
      channelInfo.title,
      channelInfo.thumbnail,
      channelInfo.channelHandle || '',
      channelInfo.description || '',
    );
    activities.push({
      activityId: `channel:${channelId}`,
      channelId,
      kind: 'channel',
      status: 'available',
      title: channelInfo.title || 'Channel information',
      description: channelInfo.description || '',
      thumbnail: channelInfo.thumbnail || '',
      canonicalPath: channelInfo.channelHandle
        ? `/${channelInfo.channelHandle}`
        : `/channel/${encodeURIComponent(channelId)}`,
      source: 'public_browse',
      metadata: { channelHandle: channelInfo.channelHandle || '' },
    });
  }
  const result = await db.upsertSubscriptionActivities(activities);
  await db.touchSubscriptionActivitySync(channelId);
  return { changed: result.changed, items: activities.length };
}

function reconcileChannelSubscriptionActivity(channelId: string) {
  return runBoundedSingleFlight(
    channelActivityInflight,
    channelId,
    () => reconcileChannelSubscriptionActivityOwned(channelId),
    channelActivitySingleFlight,
  );
}

export {
  parseCommunityActivities,
  parsePlaylistActivities,
  reconcileChannelSubscriptionActivity,
};
