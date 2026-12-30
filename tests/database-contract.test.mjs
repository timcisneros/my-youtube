import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import db from '../lib/database-provider.js';
import { projectPath } from '../lib/project-paths.js';
import { buildExploreHoldout } from '../scripts/explore-holdout.js';
import { DEFAULT_EXPLORE_CONFIG } from '../youtube/explore/config.js';
import { cache } from '../youtube/shared.js';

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

  it('keeps account credentials, libraries and download ownership separate', async () => {
    const id = 'account-' + suffix;
    const account = { user_id: id, username: id, password_hash: 'test', recovery_hash: 'test' };
    assert.equal(await db.createAccount(account), true);
    assert.equal(await db.createAccount({ ...account, user_id: id + '-other' }), false);
    const saved = await db.getAccount(id);
    assert.deepEqual(await db.getAccountSession(id), { username: id, version: 1 });
    assert.equal(await db.updateAccount({ ...saved, username: id + '-new' }), true);
    assert.equal(await db.updateAccount(saved), false);
    await db.upsertSubscriptions(id, [{ channelId, title: 'My channel' }]);
    await db.upsertDownload(videoId, 'Library video', '', '');
    await db.saveDownloadOwner(id, videoId);
    assert.equal(await db.getOwnedDownload(userId, videoId), null);
    assert.equal((await db.getPlayerBootstrapData(userId, videoId, true)).download, null);
    assert.equal((await db.getDownloadsCursorPage(2, null, 'next', userId)).items.length, 0);
    assert.equal(await db.removeDownloadOwner(userId, videoId), 'missing');
    await db.saveDownloadOwner(userId, videoId);
    assert.equal(await db.removeDownloadOwner(userId, videoId), 'shared');
    assert.equal((await db.getOwnedDownload(id, videoId)).title, 'Library video');
    assert.equal(await db.deleteAccount(id, 1), false);
    assert.equal(await db.deleteAccount(id, 2), true);
    assert.equal(await db.getAccountSession(id), null);
    assert.deepEqual(await db.getSubscriptions(id), []);
    assert.equal(await db.getOwnedDownload(id, videoId), null);
    await db.deleteDownload(videoId);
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
    const newerRevision = Date.now() * 1024;
    assert.equal(await db.setWatchTime(userId, videoId, 64, 90, newerRevision), true);
    assert.equal(await db.setWatchTime(userId, videoId, 8, 90, newerRevision - 1), false);
    assert.deepEqual(await db.getWatchTime(userId, videoId), {
      last_position: 64,
      duration: 90,
    });
  });

  it('repairs a saved watch-time revision from a device with a fast clock', async () => {
    const now = Date.now() * 1024;
    await db.setWatchTime(userId, videoId, 20, 90, now + 3_600_000 * 1024);
    assert.equal(await db.setWatchTime(userId, videoId, 40, 90, now), true);
    assert.deepEqual(await db.getWatchTime(userId, videoId), { last_position: 40, duration: 90 });
  });

  it('keeps cleared watch history from being restored by a previous player', async () => {
    const viewer = `${userId}-reset-checkpoints`;
    const oldRevision = (Date.now() - 10_000) * 1024;
    const previousProgress = [[0, 75]];
    try {
      assert.equal(await db.setWatchTime(viewer, videoId, 75, 100, oldRevision, undefined, previousProgress), true);
      await db.resetRecommendations(viewer);

      const newRevision = (Date.now() + 1_000) * 1024;
      assert.equal(await db.setWatchTime(viewer, videoId, 75, 100, oldRevision, undefined, previousProgress), false);
      assert.equal(await db.setWatchTime(
        viewer, videoId, 75, 100, newRevision, undefined, previousProgress, oldRevision,
      ), false);
      assert.equal(await db.getWatchTime(viewer, videoId), null);
      assert.deepEqual(await db.getExploreWatchTimes(viewer, 1, 1), []);
      const bootstrap = await db.getPlayerBootstrapData(viewer, videoId, true);
      assert.equal(bootstrap.watchTime, null);
      assert.ok(bootstrap.watchHistoryResetRevision > oldRevision);

      assert.equal(await db.setWatchTime(viewer, videoId, 10, 100, newRevision, undefined, [[0, 10]], newRevision), true);
      assert.deepEqual(await db.getWatchTime(viewer, videoId), { last_position: 10, duration: 100 });
      assert.equal((await db.getExploreWatchTimes(viewer, 1, 1))[0]?.completion, 0.1);
    } finally {
      await db.resetRecommendations(viewer);
    }
  });

  it('uses measured history for engagement and preserves coverage across visits and delayed checkpoints', async () => {
    const viewer = `${userId}-coverage`;
    const otherVideo = `${videoId}-coverage`;
    const otherChannel = `${channelId}-coverage`;
    const revision = Date.now() * 1024;
    const coverage = async () => (await db.getExploreWatchTimes(viewer, 1, 1))[0]?.completion;
    const eligible = async () => (await db.getExploreRssSnapshotForUser(viewer, 6, 20, 365, '2000-01-01'))
      .videos.some(video => video.video_id === otherVideo);
    try {
      await db.upsertSubscriptions(viewer, [{ channelId: otherChannel, title: 'Coverage fixture' }]);
      await db.setRssCache(otherChannel, { channelTitle: 'Coverage fixture', items: [{
        videoId: otherVideo, channelId: otherChannel, title: 'Coverage fixture', publishedAt: new Date().toISOString(),
      }] });
      await db.setWatchTime(viewer, otherVideo, 0, 100, revision);
      assert.equal(await coverage(), 1);
      assert.equal(await eligible(), false);

      await db.setWatchTime(viewer, otherVideo, 95, 100, revision + 1, undefined, [[0, 4]]);
      assert.deepEqual(await db.getWatchTime(viewer, otherVideo), { last_position: 95, duration: 100 });
      assert.equal(await coverage(), 0.04);
      assert.deepEqual(await db.getVideoPopularity([otherVideo]), {});
      assert.equal(await eligible(), true);
      const signals = await db.getExploreCandidateSignals([], [], [otherVideo], [], 'different-viewer', 24);
      assert.equal(signals.videoPopularity[otherVideo] || 0, 0);

      await db.setWatchTime(viewer, otherVideo, 65, 100, revision + 3, undefined, [[35, 65]]);
      assert.equal(await db.setWatchTime(viewer, otherVideo, 35, 100, revision + 2, undefined, [[2, 35]]), false);
      assert.equal(await coverage(), 0.65);
      assert.deepEqual(await db.getWatchTime(viewer, otherVideo), { last_position: 65, duration: 100 });
      assert.deepEqual(await db.getVideoPopularity([otherVideo]), { [otherVideo]: 1 });

      await db.setWatchTime(viewer, otherVideo, 95, 100, revision + 4, undefined, [[65, 95]]);
      assert.equal(await coverage(), 0.95);
      assert.deepEqual(await db.getWatchTime(viewer, otherVideo), { last_position: 0, duration: 100 });
      assert.equal(await eligible(), false);
    } finally {
      await db.resetRecommendations(viewer);
      await db.deleteSubscription(viewer, otherChannel);
      await db.setRssCache(otherChannel, { channelTitle: '', items: [] });
    }
  });

  it('preserves played ranges when a shorter duration is reported and then restored', async () => {
    const viewer = `${userId}-duration`;
    const revision = Date.now() * 1024;
    const completion = async () => (await db.getExploreWatchTimes(viewer, 1, 1))[0]?.completion;
    try {
      await db.setWatchTime(viewer, videoId, 100, 100, revision, undefined, [[10, 100]]);
      assert.equal(await completion(), 0.9);
      await db.setWatchTime(viewer, videoId, 0, 98, revision + 1, undefined, []);
      assert.equal(await completion(), 88 / 98);
      await db.setWatchTime(viewer, videoId, 0, 100, revision + 2, undefined, []);
      assert.equal(await completion(), 0.9);
    } finally {
      await db.resetRecommendations(viewer);
    }
  });

  it('clears a completed resume position when a delayed checkpoint supplies the remaining coverage', async () => {
    const viewer = `${userId}-delayed-completion`;
    const ordered = `${videoId}-ordered`;
    const reversed = `${videoId}-reversed`;
    const revision = Date.now() * 1024;
    const write = (id, position, offset, ranges) => db.setWatchTime(
      viewer, id, position, 100, revision + offset, undefined, ranges,
    );
    try {
      await write(ordered, 80, 0, [[0, 80]]);
      await write(ordered, 96, 1, [[80, 96]]);
      await write(reversed, 96, 1, [[80, 96]]);
      assert.equal((await db.getWatchTime(viewer, reversed)).last_position, 96);
      assert.equal(await write(reversed, 80, 0, [[0, 80]]), false);

      const completed = { last_position: 0, duration: 100 };
      assert.deepEqual(await db.getWatchTimes(viewer, [ordered, reversed]), {
        [ordered]: completed, [reversed]: completed,
      });
      assert.deepEqual((await db.getPlayerBootstrapData(viewer, reversed, true)).watchTime, completed);
      for (const checkpoint of await db.getAllWatchTimesForUser(viewer)) {
        assert.equal(checkpoint.completion, 0.96);
      }

      await write(reversed, 35, 3, [[0, 35]]);
      assert.equal(await write(reversed, 98, 2, [[96, 98]]), false);
      assert.deepEqual(await db.getWatchTime(viewer, reversed), { last_position: 35, duration: 100 });
    } finally {
      await db.resetRecommendations(viewer);
    }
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
      categoryId: '28',
      categoryTitle: 'Science & Technology',
    });
    await db.setDuration(videoId, 91, 'was_live');
    const metadata = await db.getThumbnailMetadata([videoId]);
    assert.equal(metadata.durations[videoId], 91);
    assert.equal(metadata.liveStatuses[videoId], 'was_live');
    assert.equal(metadata.viewCounts[videoId], 1234);
    assert.equal(metadata.categoryIds[videoId], '28');
    assert.equal(metadata.categoryTitles[videoId], 'Science & Technology');
    const bootstrap = await db.getPlayerBootstrapData(userId, videoId, false);
    assert.deepEqual(bootstrap.display, {
      title: 'Contract video',
      channelTitle: 'Contract channel',
      channelId,
      channelHandle: '',
    });
    assert.equal(bootstrap.categoryId, '28');
    assert.equal(bootstrap.categoryTitle, 'Science & Technology');
    await db.setVideoTopics(videoId, [
      { topicKey: 'software', title: 'Software', confidence: 0.92 },
      { topicKey: 'technology', title: 'Technology', confidence: 0.81 },
    ], 'youtube', 'contract-v1');
    await db.setVideoTopics(videoId, [
      { topicKey: 'programming', title: 'Programming', confidence: 0.74 },
    ], 'derived', 'contract-v1');
    const topics = await db.getVideoTopics([videoId]);
    assert.deepEqual(topics[videoId].map(topic => ({
      key: topic.topicKey, source: topic.source, version: topic.modelVersion,
    })), [
      { key: 'software', source: 'youtube', version: 'contract-v1' },
      { key: 'technology', source: 'youtube', version: 'contract-v1' },
      { key: 'programming', source: 'derived', version: 'contract-v1' },
    ]);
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

  it('evaluates held-out watches without changing stored history or the serving cache', async () => {
    const holdoutUser = `${userId}-holdout`;
    const holdoutChannel = `${channelId}-holdout`;
    const heldOut = `${videoId}-held`;
    const retained = `${videoId}-retained`;
    const channelTitle = 'Holdout contract channel';
    const cachedFeed = { data: { videos: [] }, expires: Date.now() + 60_000 };
    try {
      await db.upsertSubscriptions(holdoutUser, [{ channelId: holdoutChannel, title: channelTitle, thumbnail: '', description: '' }]);
      await db.setRssCache(holdoutChannel, {
        channelTitle,
        items: [heldOut, retained].map(id => ({
          videoId: id, title: id, channelId: holdoutChannel, publishedAt: new Date().toISOString(),
        })),
      });
      await db.setWatchTime(holdoutUser, heldOut, 0, 300);
      await db.setWatchTime(holdoutUser, retained, 0, 300);
      const originalHistory = await db.getAllWatchTimesForUser(holdoutUser);
      cache.exploreVideos.set(holdoutUser, cachedFeed);

      const servingSnapshot = await db.getExploreRssSnapshotForUser(holdoutUser, 6, 10, 365, '');
      assert.deepEqual(servingSnapshot.videos, []);
      const holdoutHistory = await db.getExploreWatchTimes(holdoutUser, 365, 1, [heldOut]);
      assert.deepEqual(holdoutHistory.map(watch => watch.video_id), [retained]);
      const result = await buildExploreHoldout(holdoutUser, [heldOut], DEFAULT_EXPLORE_CONFIG);
      assert.deepEqual(result.videos.map(video => video.videoId), [heldOut]);
      assert.deepEqual(await db.getAllWatchTimesForUser(holdoutUser), originalHistory);
      assert.equal(cache.exploreVideos.get(holdoutUser), cachedFeed);
    } finally {
      cache.exploreVideos.deleteLocal(holdoutUser);
      await db.resetRecommendations(holdoutUser);
      await db.deleteSubscription(holdoutUser, holdoutChannel);
      await db.setRssCache(holdoutChannel, { channelTitle, items: [] });
    }
  });

  it('counts concurrent Explore clicks and credits playback only to its matching session and video', async () => {
    const viewer = `${userId}-session-viewer`;
    const older = 'older-tab';
    const newer = 'newer-tab';
    const another = `${videoId}-another`;
    const revision = Date.now() * 1024;
    const sessions = async () => new Map((await db.getRecentExploreSessions(viewer, 10))
      .map(row => [row.session_id, {
        clicks: row.clicks, playedSeconds: row.total_watch_seconds, completion: row.best_completion,
      }]));
    try {
      await db.startExploreSession(viewer, older);
      await db.startExploreSession(viewer, newer);
      await db.setWatchTime(viewer, videoId, 0, 300, revision, { sessionId: older, playedSeconds: 300, completion: 1 });
      assert.deepEqual((await sessions()).get(older), { clicks: 0, playedSeconds: 0, completion: 0 });

      await Promise.all([
        db.logExploreClick(viewer, videoId, channelId, older),
        db.logExploreClick(viewer, another, channelId, older),
        db.logExploreClick(viewer, videoId, channelId, newer),
      ]);
      await db.setWatchTime(viewer, videoId, 0, 300, revision + 1);
      await db.setWatchTime(viewer, another, 0, 300, revision + 2, { sessionId: newer, playedSeconds: 300, completion: 1 });
      await db.setWatchTime(viewer, another, 0, 300, revision + 3, { sessionId: older, playedSeconds: 180, completion: 0.6 });
      const afterClicks = await sessions();
      assert.deepEqual(afterClicks.get(older), { clicks: 2, playedSeconds: 480, completion: 1 });
      assert.deepEqual(afterClicks.get(newer), { clicks: 1, playedSeconds: 0, completion: 0 });

      const progress = { sessionId: newer, playedSeconds: 120, completion: 0.4 };
      await db.setWatchTime(viewer, videoId, 120, 300, revision + 4, progress);
      await db.setWatchTime(viewer, videoId, 120, 300, revision + 4, progress);
      await db.setWatchTime(viewer, videoId, 30, 300, revision + 3, { sessionId: newer, playedSeconds: 30, completion: 0.1 });
      assert.deepEqual((await sessions()).get(newer), { clicks: 1, playedSeconds: 120, completion: 0.4 });
      assert.deepEqual(await db.getWatchTime(viewer, videoId), { last_position: 120, duration: 300 });
    } finally {
      await db.resetRecommendations(viewer);
    }
    assert.equal((await sessions()).size, 0);
  });

  it('rolls back the entire recommendation reset when a later delete fails', async () => {
    const viewer = `${userId}-reset`;
    const sessionId = 'reset-session';
    const verifyRollback = async () => {
      await assert.rejects(async () => db.resetRecommendations(viewer), /fixture rating delete failure/);
      assert.deepEqual(await db.getWatchTime(viewer, videoId), { last_position: 120, duration: 300 });
      assert.equal(await db.getVideoRating(viewer, videoId), 1);
      const [session] = await db.getRecentExploreSessions(viewer, 1);
      assert.equal(session?.session_id, sessionId);
      assert.equal(session.total_watch_seconds, 120);
    };

    const trigger = `contract_reset_${process.pid}`;
    try {
      await db.startExploreSession(viewer, sessionId);
      await db.logExploreClick(viewer, videoId, channelId, sessionId);
      await db.setWatchTime(viewer, videoId, 120, 300, undefined, { sessionId, playedSeconds: 120, completion: 0.4 });
      await db.rateVideo(viewer, videoId, 1);
      if (process.env.DATABASE_URL) {
        const { default: pg } = await import('pg');
        const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        try {
          await client.query(`CREATE FUNCTION ${trigger}() RETURNS TRIGGER LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'fixture rating delete failure'; END;
          $$`);
          await client.query(`CREATE TRIGGER ${trigger} BEFORE DELETE ON video_ratings FOR EACH ROW
            WHEN (OLD.user_id = '${viewer}') EXECUTE FUNCTION ${trigger}()`);
          await verifyRollback();
        } finally {
          await client.query(`DROP TRIGGER IF EXISTS ${trigger} ON video_ratings`);
          await client.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
          await client.end();
        }
      } else {
        const { default: Database } = await import('better-sqlite3');
        const connection = new Database(projectPath('data', 'tags.db'));
        try {
          connection.exec(`CREATE TRIGGER ${trigger} BEFORE DELETE ON video_ratings WHEN OLD.user_id = '${viewer}'
            BEGIN SELECT RAISE(ABORT, 'fixture rating delete failure'); END`);
          await verifyRollback();
        } finally {
          connection.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
          connection.close();
        }
      }
    } finally {
      await db.resetRecommendations(viewer);
    }
    assert.equal(await db.getWatchTime(viewer, videoId), null);
    assert.equal(await db.getVideoRating(viewer, videoId), 0);
    assert.deepEqual(await db.getRecentExploreSessions(viewer, 1), []);
  });

  it('aggregates distinct exposures of the same video in one batch and ignores retries', async () => {
    const exposureUser = `${userId}-impressions`;
    const exposureChannel = `${channelId}-impressions`;
    const nextVideo = `${videoId}-next`;
    const first = { videoId, channelId: exposureChannel, position: 7, requestId: 'view-z' };
    const batch = [
      first,
      { ...first, position: 99 },
      { ...first, position: 2, requestId: 'view-a' },
      { ...first, position: 3, videoId: nextVideo },
    ];
    try {
      await db.logExploreImpressions(exposureUser, batch);
      await db.logExploreImpressions(exposureUser, batch);
      const events = await db.getExploreEventsForUser(exposureUser, 1);
      const byVideo = new Map(events.map(event => [event.video_id, [event.impression_count, event.position]]));
      assert.deepEqual(byVideo, new Map([[videoId, [2, 2]], [nextVideo, [1, 3]]]));
      const signals = await db.getExploreUserSignals(exposureUser, [videoId, nextVideo], [exposureChannel], 1);
      assert.equal(signals.channelBehaviors[exposureChannel].impressions, 3);
    } finally {
      await db.resetRecommendations(exposureUser);
    }
  });
});
