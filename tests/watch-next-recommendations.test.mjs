import assert from 'node:assert/strict';
import { it } from 'node:test';
import { decodeWatchNextRecommendations } from '../lib/watch-next-recommendations.ts';
import { getWatchNextSnapshot } from '../youtube/watch-next.ts';

it('replaces cached Watch Next suggestions only when the response resolves recommendations', async t => {
  const slate = results => ({ contents: { twoColumnWatchNextResults: { secondaryResults: { secondaryResults: { results } } } } });
  const replies = [slate([modern()]), {}, slate([]), {}];
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const videoId = 'WATCHNEXT01';
  const refresh = () => getWatchNextSnapshot(videoId, { forceRefresh: true });
  assert.equal((await getWatchNextSnapshot(videoId)).relatedVideos.length, 1);
  assert.equal((await refresh()).relatedVideos.length, 1);
  assert.deepEqual((await refresh()).relatedVideos, []);
  assert.deepEqual((await refresh()).relatedVideos, []);
  assert.equal(upstream.mock.callCount(), 4);
});

const endpoint = id => ({ browseEndpoint: { browseId: id } });
function modern(id = 'AAAAAAAAAAA', extra = {}) {
  return { lockupViewModel: {
    contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
    metadata: { lockupMetadataViewModel: {
      title: { content: 'Example title' },
      image: { decoratedAvatarViewModel: { rendererContext: { commandContext: { onTap: { innertubeCommand: endpoint('UC_FIRST') } } } } },
      metadata: { contentMetadataViewModel: { metadataRows: [
        { metadataParts: [{ text: { content: 'Example channel' } }] },
        { metadataParts: [{ text: { content: '2K views' } }, { text: { content: '2 days ago' } }] },
      ] } },
    } },
    ...extra,
  } };
}
function legacy(id, extra = {}) {
  return { compactVideoRenderer: { videoId: id, title: { simpleText: 'Legacy title' },
    longBylineText: { runs: [{ text: 'Legacy channel', navigationEndpoint: endpoint('UC_LEGACY') }] },
    ...extra,
  } };
}
const badge = (text, badgeStyle = '') => ({ contentImage: { thumbnailViewModel: { overlays: [{
  thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text, badgeStyle } }] },
}] } } });

it('decodes the observed modern card fields', () => {
  assert.deepEqual(decodeWatchNextRecommendations([modern()]).videos, [{
    videoId: 'AAAAAAAAAAA', title: 'Example title', channelTitle: 'Example channel',
    channelId: 'UC_FIRST', publishedText: '2 days ago', liveStatus: 'not_live',
  }]);
});

it('preserves nested display order, duplicates and more than 20 videos', () => {
  const items = [{ itemSectionRenderer: { contents: [legacy('BBBBBBBBBBB'),
    { richItemRenderer: { content: modern() } }, ...Array.from({ length: 23 }, () => modern('CCCCCCCCCCC'))] } }];
  const before = JSON.stringify(items);
  const result = decodeWatchNextRecommendations(items);
  assert.deepEqual(result.videos.map(v => v.videoId), ['BBBBBBBBBBB', 'AAAAAAAAAAA', ...Array(23).fill('CCCCCCCCCCC')]);
  assert.equal(result.items, items);
  assert.equal(JSON.stringify(items), before);
});

it('retains unknown cards and action payloads in raw items without treating them as videos', () => {
  const items = [{ unknownRenderer: { menu: modern() } }, { advertisement: modern() }, modern()];
  const result = decodeWatchNextRecommendations(items);
  assert.equal(result.videos.length, 1);
  assert.deepEqual(result.items, items);
});

it('keeps recommendation continuation order and does not read unrelated menu tokens', () => {
  const continuation = token => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
  const items = [{ itemSectionRenderer: { contents: [continuation('one'), continuation(''), continuation('one')] } },
    { menu: continuation('unrelated') }];
  assert.deepEqual(decodeWatchNextRecommendations(items).continuationTokens, ['one', '', 'one']);
});

it('uses structured modern live/upcoming signals, not words in the title', () => {
  const titleOnly = modern();
  titleOnly.lockupViewModel.metadata.lockupMetadataViewModel.title.content = 'LIVE interview about an upcoming show';
  const scheduled = modern();
  scheduled.lockupViewModel.metadata.lockupMetadataViewModel.metadata.contentMetadataViewModel.metadataRows[1].metadataParts[1].text.content = 'Scheduled for tomorrow';
  const rows = [titleOnly, modern('BBBBBBBBBBB', badge('LIVE', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE')),
    modern('CCCCCCCCCCC', badge('UPCOMING')), scheduled];
  assert.deepEqual(decodeWatchNextRecommendations(rows).videos.map(v => v.liveStatus), ['not_live', 'is_live', 'is_upcoming', 'is_upcoming']);
});

it('preserves legacy live and upcoming classification', () => {
  const rows = [legacy('AAAAAAAAAAA'), legacy('BBBBBBBBBBB', { thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'LIVE' } }] }),
    legacy('CCCCCCCCCCC', { upcomingEventData: { startTime: '1' } })];
  assert.deepEqual(decodeWatchNextRecommendations(rows).videos.map(v => v.liveStatus), ['not_live', 'is_live', 'is_upcoming']);
});

it('handles collaboration avatar stacks in source order and retains all source endpoints', () => {
  const row = modern();
  row.lockupViewModel.metadata.lockupMetadataViewModel.image = { avatarStackViewModel: {
    rendererContext: { commandContext: { onTap: { innertubeCommand: { showDialogCommand: {
      panelLoadingStrategy: { inlineContent: { dialogViewModel: { customContent: { listViewModel: { listItems: [
        { listItemViewModel: { rendererContext: { commandContext: { onTap: { innertubeCommand: endpoint('UC_COLLAB_FIRST') } } } } },
        { listItemViewModel: { rendererContext: { commandContext: { onTap: { innertubeCommand: endpoint('UC_COLLAB_SECOND') } } } } },
      ] } } } } },
    } } } } },
  } };
  const result = decodeWatchNextRecommendations([row]);
  assert.equal(result.videos[0].channelId, 'UC_COLLAB_FIRST');
  assert.match(JSON.stringify(result.items), /UC_COLLAB_SECOND/);
});

it('can obtain channel identity from metadata commands when the avatar is absent', () => {
  const row = modern();
  const metadata = row.lockupViewModel.metadata.lockupMetadataViewModel;
  delete metadata.image;
  metadata.metadata.contentMetadataViewModel.metadataRows[0].metadataParts[0].text.commandRuns = [{ onTap: { innertubeCommand: endpoint('UC_TEXT') } }];
  assert.equal(decodeWatchNextRecommendations([row]).videos[0].channelId, 'UC_TEXT');
});

it('does not turn playlists, malformed IDs or missing channels into autoplay candidates', () => {
  const noChannel = modern();
  delete noChannel.lockupViewModel.metadata.lockupMetadataViewModel.image;
  assert.deepEqual(decodeWatchNextRecommendations([modern('invalid'), modern('BBBBBBBBBBB', { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' }), noChannel]).videos, []);
});

it('tolerates absent or malformed presentation fields', () => {
  for (const value of [null, undefined, {}, 1, 'bad']) assert.deepEqual(decodeWatchNextRecommendations(value).videos, []);
  const row = modern();
  row.lockupViewModel.metadata.lockupMetadataViewModel.metadata = { contentMetadataViewModel: { metadataRows: 'bad' } };
  row.lockupViewModel.contentImage = { thumbnailViewModel: { overlays: {} } };
  assert.equal(decodeWatchNextRecommendations([row]).videos.length, 1);
});

it('rejects cyclic or overlarge layout traversals instead of silently truncating', () => {
  const row = { itemSectionRenderer: { contents: [] } };
  row.itemSectionRenderer.contents.push(row);
  assert.throws(() => decodeWatchNextRecommendations([row]), /traversal limit/);
  assert.throws(() => decodeWatchNextRecommendations(Array(5_001).fill({})), /traversal limit/);
});

it('rejects cyclic channel metadata without executing arbitrary code', () => {
  const row = modern();
  const image = {};
  image.self = image;
  row.lockupViewModel.metadata.lockupMetadataViewModel.image = image;
  assert.throws(() => decodeWatchNextRecommendations([row]), /channel metadata exceeds/);
});
