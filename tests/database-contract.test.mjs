import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import db from '../lib/database-provider.js';

const suffix = `${process.pid}-${Date.now()}`;
const userId = `database-contract-${suffix}`;
const videoId = `contract${String(Date.now()).slice(-6)}`;
const channelId = `UCcontract${String(Date.now()).padStart(18, '0').slice(-18)}`;
const playlistId = `contract-playlist-${suffix}`;

describe(`DatabaseAPI behavioral contract (${process.env.DATABASE_URL ? 'postgres' : 'sqlite'})`, () => {
  before(async () => {
    if (db._ready) await db._ready;
  });

  after(async () => {
    await db.removeTag(userId, videoId, 'architecture');
    await db.deleteSubscription(userId, channelId);
    await db.unrateVideo(userId, videoId);
    await db.undismissVideo(userId, videoId);
    await db.unboostChannel(userId, channelId);
    await db.unmuteChannel(userId, channelId);
    await db.removeTopicFilter(userId, 'architecture');
    await db.deleteDownload(videoId);
    await db.unsavePlaylist(userId, playlistId);
  });

  it('normalizes tags and preserves duplicate-write idempotence', async () => {
    assert.deepEqual(await db.addTag(userId, videoId, 'Architecture'), {
      ok: true,
      tag: 'architecture',
    });
    await db.addTag(userId, videoId, 'architecture');
    assert.deepEqual(await db.getTags(userId, videoId), ['architecture']);
  });

  it('normalizes subscription thumbnails and updates an existing identity', async () => {
    await db.upsertSubscriptions(userId, [{
      channelId,
      title: 'Contract channel',
      thumbnail: '//example.com/avatar.jpg',
      description: 'first',
    }]);
    await db.upsertSubscriptions(userId, [{
      channelId,
      title: 'Updated contract channel',
      thumbnail: 'https://example.com/avatar-2.jpg',
      description: 'second',
    }]);
    const stored = (await db.getSubscriptions(userId)).find(item => item.channelId === channelId);
    assert.equal(stored?.title, 'Updated contract channel');
    assert.equal(stored?.thumbnail, 'https://example.com/avatar-2.jpg');
  });

  it('uses the same watch-time and rating defaults on both backends', async () => {
    assert.equal(await db.getWatchTime(userId, videoId), null);
    assert.equal(await db.getVideoRating(userId, videoId), 0);
    await db.setWatchTime(userId, videoId, 12.5, 90);
    await db.rateVideo(userId, videoId, -1);
    assert.deepEqual(await db.getWatchTime(userId, videoId), {
      last_position: 12.5,
      duration: 90,
    });
    assert.equal(await db.getVideoRating(userId, videoId), -1);
  });

  it('rejects a stale watch-time write after a newer browser revision commits', async () => {
    const newerRevision = Number.MAX_SAFE_INTEGER - 10;
    await db.setWatchTime(userId, videoId, 64, 90, newerRevision);
    await db.setWatchTime(userId, videoId, 8, 90, newerRevision - 1);
    assert.deepEqual(await db.getWatchTime(userId, videoId), {
      last_position: 64,
      duration: 90,
    });
  });

  it('preserves local playlist order and summary semantics', async () => {
    await db.savePlaylist(userId, playlistId, 'Contract playlist', '', '', '', '0 videos', 'local');
    await db.addLocalPlaylistItem(userId, playlistId, `${videoId}a`, 'First', '', '');
    await db.addLocalPlaylistItem(userId, playlistId, `${videoId}b`, 'Second', '', '');
    const items = await db.getLocalPlaylistItems(userId, playlistId);
    assert.deepEqual(items.map(item => item.video_id), [`${videoId}a`, `${videoId}b`]);
    assert.deepEqual(await db.getLocalPlaylistSummary(userId, playlistId), {
      totalResults: 2,
      thumbnailVideoId: `${videoId}a`,
    });
  });

  it('keeps download lifecycle and storage accounting semantics aligned', async () => {
    const before = await db.getDownloadStorageUsage();
    await db.upsertDownload(videoId, 'Contract video', 'Contract channel', '/poster');
    await db.updateDownloadProgress(videoId, 25, 100);
    let download = await db.getDownload(videoId);
    assert.equal(download?.status, 'downloading');
    assert.equal(Number(download?.downloaded_bytes), 25);
    assert.equal(Number(download?.total_bytes), 100);
    await db.completeDownload(videoId);
    download = await db.getDownload(videoId);
    assert.equal(download?.status, 'complete');
    const adjusted = await db.adjustDownloadStorageBytes(25);
    assert.equal(adjusted, before.storedBytes + 25);
    assert.equal(await db.reconcileDownloadStorageBytes(before.storedBytes, before.version), false);
    await db.adjustDownloadStorageBytes(-25);
  });

  it('merges shared video metadata without erasing independently owned fields', async () => {
    await db.setVideoMetadata(videoId, 90, 'not_live', 1234, '2026-01-02T00:00:00.000Z', {
      title: 'Contract video',
      channelTitle: 'Contract channel',
      channelId,
    });
    await db.setDuration(videoId, 91, 'was_live');
    const metadata = await db.getThumbnailMetadata([videoId]);
    assert.equal(metadata.durations[videoId], 91);
    assert.equal(metadata.liveStatuses[videoId], 'was_live');
    assert.equal(metadata.viewCounts[videoId], 1234);
    const bootstrap = await db.getPlayerBootstrapData(userId, videoId, false);
    assert.deepEqual(bootstrap.display, {
      title: 'Contract video',
      channelTitle: 'Contract channel',
      channelId,
      channelHandle: '',
    });
  });

  it('keeps recommendation preference writes idempotent and user-scoped', async () => {
    await db.dismissVideo(userId, videoId, channelId);
    await db.dismissVideo(userId, videoId, channelId);
    await db.boostChannel(userId, channelId);
    await db.muteChannel(userId, channelId);
    await db.setTopicFilter(userId, 'architecture', 'less');
    assert.deepEqual(await db.getDismissedVideoIds(userId), [videoId]);
    assert.ok((await db.getBoostedChannelIds(userId)).includes(channelId));
    assert.ok((await db.getMutedChannelIds(userId)).includes(channelId));
    assert.deepEqual(await db.getTopicFilters(userId), [{ topic: 'architecture', filter: 'less' }]);
  });

  it('uses equivalent bounded pagination envelopes', async () => {
    const subscriptions = await db.searchSubscriptions(userId, 'updated contract', 10, 0);
    assert.equal(subscriptions.totalResults, 1);
    assert.equal(subscriptions.items[0]?.channelId, channelId);
    const playlistPage = await db.getLocalPlaylistItemsPage(userId, playlistId, 1, 0);
    assert.equal(playlistPage.totalResults, 2);
    assert.equal(playlistPage.items.length, 1);
    assert.equal(playlistPage.items[0]?.video_id, `${videoId}a`);
  });
});
