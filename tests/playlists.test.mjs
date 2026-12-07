import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { readWatchPageSource } from './helpers/watch-page-source.mjs';
import { parseChannelBrowseMetadata } from '../youtube/channel-metadata.js';
import {
  directExternalUrl,
  extractChannelAboutTokens,
  parseChannelAboutMetadata,
} from '../youtube/channel-about.js';
import { extractPlaylistId, getPlaylistDetailsAtItem, parsePlaylistContinuationData, parsePlaylistInitialData, parsePlaylistPanelData, playlistContinuationCacheKey, sanitizePlaylistId } from '../youtube/playlists.js';
import { cache } from '../youtube/shared.js';
import { buildPlaylistContext, buildPlaylistWatchUrl } from '../lib/playlist-context.js';

const playlistRouteSource = readFileSync(new URL('../routes/playlists.ts', import.meta.url), 'utf8');
const playlistViewSource = readFileSync(new URL('../views/playlist.ejs', import.meta.url), 'utf8');
const playlistLibraryViewSource = readFileSync(new URL('../views/playlists.ejs', import.meta.url), 'utf8');
const channelViewSource = readFileSync(new URL('../views/channel.ejs', import.meta.url), 'utf8');
const channelRouteSource = readFileSync(new URL('../routes/channel.ts', import.meta.url), 'utf8');
const playerRouteSource = readFileSync(new URL('../routes/player.ts', import.meta.url), 'utf8');
const playerViewSource = readWatchPageSource();
const playerVideoContainerSource = readFileSync(new URL('../views/player/video-container.ejs', import.meta.url), 'utf8');
const playerLinkifySource = playerViewSource;
const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

describe('playlist parsing', () => {
  it('renders imported playlists as read-only rows without an empty controls column', () => {
    assert.match(playlistRouteSource, /isEditable: localPlaylist\?\.playlistType === 'local'/);
    assert.match(playlistViewSource, /isEditable \? ' playlist-row-local'/);
    assert.doesNotMatch(playlistViewSource, /isLocal \? ' playlist-row-local'/);
  });

  it('uses stacked library cards and pins Watch later only on the first page', () => {
    assert.match(playlistLibraryViewSource, /if \(watchLater && !prevCursor\)/);
    assert.ok((playlistLibraryViewSource.match(/channel-playlist-stack/g) || []).length >= 2);
    assert.match(playlistLibraryViewSource, /<%= pl\.playlist_type %>/);
  });

  it('extracts header metadata and playlist videos from YouTube initial data', () => {
    const initialData = {
      metadata: {
        playlistMetadataRenderer: { title: 'Offline Playback Queue' },
      },
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{
            tabRenderer: {
              selected: true,
              content: {
                sectionListRenderer: {
                  contents: [{
                    itemSectionRenderer: {
                      contents: [{
                        playlistVideoListRenderer: {
                          contents: [
                            {
                              playlistVideoRenderer: {
                                videoId: 'dQw4w9WgXcQ',
                                title: { runs: [{ text: 'First video' }] },
                                shortBylineText: {
                                  runs: [{
                                    text: 'Test Channel',
                                    navigationEndpoint: { browseEndpoint: { browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw' } },
                                  }],
                                },
                                lengthText: { simpleText: '3:33' },
                              },
                            },
                            {
                              playlistVideoRenderer: {
                                videoId: '9bZkp7q19f0',
                                title: { simpleText: 'Second video' },
                                shortBylineText: { runs: [{ text: 'Another Channel' }] },
                                lengthText: { simpleText: '4:12' },
                              },
                            },
                            {
                              playlistVideoRenderer: {
                                title: { simpleText: '[Deleted video]' },
                                unplayableText: { simpleText: 'Deleted video' },
                              },
                            },
                            {
                              continuationItemRenderer: {
                                continuationEndpoint: {
                                  continuationCommand: { token: 'CONTINUE_TOKEN' },
                                },
                              },
                            },
                          ],
                        },
                      }],
                    },
                  }],
                },
              },
            },
          }],
        },
      },
      sidebar: {
        playlistSidebarRenderer: {
          items: [{
            playlistSidebarPrimaryInfoRenderer: {
              title: { runs: [{ text: 'Fallback Title' }] },
              numVideosText: { runs: [{ text: '2 videos' }] },
              ownerText: {
                runs: [{
                  text: 'Owner Channel',
                  navigationEndpoint: { browseEndpoint: {
                    browseId: 'UCuAXFkgsw1L7xaCfnd5JJOw',
                    canonicalBaseUrl: '/@OwnerChannel',
                  } },
                }],
              },
            },
          }],
        },
      },
    };

    const playlist = parsePlaylistInitialData(initialData, 'PL123');

    assert.strictEqual(playlist.playlistId, 'PL123');
    assert.strictEqual(playlist.title, 'Offline Playback Queue');
    assert.strictEqual(playlist.channelTitle, 'Owner Channel');
    assert.strictEqual(playlist.channelId, 'UCuAXFkgsw1L7xaCfnd5JJOw');
    assert.strictEqual(playlist.channelHandle, '@OwnerChannel');
    assert.strictEqual(playlist.itemCountText, '2 videos');
    assert.strictEqual(playlist.thumbnailVideoId, 'dQw4w9WgXcQ');
    assert.strictEqual(playlist.nextPageToken, 'CONTINUE_TOKEN');
    assert.strictEqual(playlist.items.length, 3);
    assert.deepStrictEqual(playlist.items[0], {
      videoId: 'dQw4w9WgXcQ',
      title: 'First video',
      channelTitle: 'Test Channel',
      channelId: 'UCuAXFkgsw1L7xaCfnd5JJOw',
      lengthText: '3:33',
      index: 1,
      available: true,
      unavailableReason: '',
    });
    assert.strictEqual(playlist.items[1].index, 2);
    assert.strictEqual(playlist.items[2].available, false);
    assert.strictEqual(playlist.items[2].unavailableReason, 'Deleted video');
  });

  it('deduplicates malformed repeated playlist entries', () => {
    const initialData = {
      contents: [
        { playlistVideoRenderer: { videoId: 'dQw4w9WgXcQ', title: { simpleText: 'One' } } },
        { playlistVideoRenderer: { videoId: 'dQw4w9WgXcQ', title: { simpleText: 'Duplicate' } } },
        { playlistVideoRenderer: { videoId: 'invalid', title: { simpleText: 'Bad' } } },
      ],
    };

    const playlist = parsePlaylistInitialData(initialData, 'PLdedupe');

    assert.strictEqual(playlist.items.length, 2);
    assert.strictEqual(playlist.items[0].title, 'One');
    assert.strictEqual(playlist.items[1].available, false);
  });

  it('parses current playlist video lockups in source order', () => {
    const lockup = (videoId, title, duration) => ({
      lockupViewModel: {
        contentId: videoId,
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentImage: { thumbnailViewModel: { overlays: [{
          thumbnailBottomOverlayViewModel: { badges: [{
            thumbnailBadgeViewModel: { text: duration },
          }] },
        }] } },
        metadata: { lockupMetadataViewModel: {
          title: { content: title },
          metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{
            text: {
              content: 'Modern Channel',
              commandRuns: [{ onTap: { innertubeCommand: {
                browseEndpoint: { browseId: 'UCmodernPlaylistChannel' },
              } } }],
            },
          }] }] } },
        } },
      },
    });
    const playlist = parsePlaylistInitialData({
      metadata: { playlistMetadataRenderer: { title: 'Modern playlist' } },
      contents: [
        lockup('modernvid01', 'Modern first', '12:34'),
        lockup('modernvid02', 'Modern second', '1:02:03'),
      ],
    }, 'PLmodern');

    assert.strictEqual(playlist.items.length, 2);
    assert.deepStrictEqual(playlist.items.map(item => [
      item.videoId, item.title, item.channelTitle, item.channelId, item.lengthText, item.index,
    ]), [
      ['modernvid01', 'Modern first', 'Modern Channel', 'UCmodernPlaylistChannel', '12:34', 1],
      ['modernvid02', 'Modern second', 'Modern Channel', 'UCmodernPlaylistChannel', '1:02:03', 2],
    ]);
    assert.strictEqual(playlist.thumbnailVideoId, 'modernvid01');
  });

  it('uses YouTube playlist positions instead of renumbering parsed items', () => {
    const playlist = parsePlaylistInitialData({
      contents: [
        { playlistVideoRenderer: {
          videoId: 'legacyvid01',
          title: { simpleText: 'Legacy item' },
          index: { simpleText: '7' },
        } },
        { lockupViewModel: {
          contentId: 'modernvid01',
          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
          metadata: {
            lockupMetadataViewModel: { title: { content: 'Modern item' } },
          },
          onTap: { innertubeCommand: {
            watchEndpoint: { videoId: 'modernvid01', playlistId: 'PLpositions', index: 10 },
          } },
        } },
      ],
    }, 'PLpositions');

    assert.deepStrictEqual(playlist.items.map(item => item.index), [7, 11]);
  });

  it('parses a position-addressed watch playlist window for deep links', () => {
    const panelItem = (videoId, title, zeroBasedIndex, indexText) => ({
      playlistPanelVideoRenderer: {
        videoId,
        title: { simpleText: title },
        indexText: { simpleText: indexText },
        navigationEndpoint: {
          watchEndpoint: { videoId, playlistId: 'PLdeep', index: zeroBasedIndex },
        },
      },
    });
    const playlist = parsePlaylistPanelData({
      playlistPanelRenderer: {
        title: { simpleText: 'Deep playlist' },
        totalVideos: 500,
        contents: [
          panelItem('deepvideo99', 'Previous', 198, '199'),
          panelItem('deepvideo00', 'Selected', 199, '▶'),
          panelItem('deepvideo01', 'Next', 200, '201'),
        ],
      },
    }, 'PLdeep', 200);

    assert.strictEqual(playlist.title, 'Deep playlist');
    assert.strictEqual(playlist.itemCountText, '500 videos');
    assert.deepStrictEqual(playlist.items.map(item => [item.videoId, item.index]), [
      ['deepvideo99', 199],
      ['deepvideo00', 200],
      ['deepvideo01', 201],
    ]);
  });

  it('keeps playlist identity and resolves stale URL indices by video ID', () => {
    const playlist = {
      playlistId: 'PLcontext',
      title: 'Context playlist',
      itemCountText: '12 videos',
      items: [
        { videoId: 'position003', index: 3, available: true, title: 'Three' },
        { videoId: '-rQnZ3AY2BM', index: 4, available: true, title: 'Four' },
        { videoId: 'position005', index: 5, available: true, title: 'Five' },
      ],
    };
    const context = buildPlaylistContext(playlist, '-rQnZ3AY2BM', 5);

    assert.ok(context);
    assert.strictEqual(context.currentIndex, 4);
    assert.strictEqual(context.totalItems, 12);
    assert.strictEqual(context.prevUrl, '/watch?v=position003&list=PLcontext&index=3');
    assert.strictEqual(context.nextUrl, '/watch?v=position005&list=PLcontext&index=5');
    assert.strictEqual(
      context.items[1].watchUrl,
      '/watch?v=-rQnZ3AY2BM&list=PLcontext&index=4',
    );
    assert.strictEqual(
      buildPlaylistWatchUrl('PLcontext', playlist.items[2]),
      '/watch?v=position005&list=PLcontext&index=5',
    );
  });

  it('follows YouTube continuation pages past the loaded position of a reordered queue', async (t) => {
    const playlistId = 'PLreorderedContinuation';
    const items = Array.from({ length: 9 }, (_, index) => ({
      videoId: `P${String(index + 1).padStart(10, '0')}`, index: index + 1, available: true,
    }));
    const page = (start, end, nextPageToken) => ({
      playlistId, title: 'Reordered playlist', items: items.slice(start, end), nextPageToken,
    });
    const expires = Date.now() + 60_000;
    const second = playlistContinuationCacheKey(playlistId, 'second', 4);
    const third = playlistContinuationCacheKey(playlistId, 'third', 7);
    t.after(() => Promise.all([
      cache.playlists.deleteAsync(playlistId),
      cache.playlistContinuations.deleteAsync(second),
      cache.playlistContinuations.deleteAsync(third),
    ]));
    await cache.playlists.setAsync(playlistId, { data: page(0, 3, 'second'), expires });
    await cache.playlistContinuations.setAsync(second, { data: page(3, 6, 'third'), expires });
    await cache.playlistContinuations.setAsync(third, { data: page(6, 9, null), expires });

    const context = await getPlaylistDetailsAtItem(playlistId, items[1].videoId, 2, { afterIndex: 6 });
    assert.deepStrictEqual(context.items.map(item => item.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.strictEqual(context.nextPageToken, null);
  });

  it('preserves playlist context across watch entry points and navigation', () => {
    assert.match(playerRouteSource, /getPlaylistDetailsAtItem\(/);
    assert.match(playerRouteSource, /params\.set\('list', playlistId\)/);
    assert.match(playerRouteSource, /params\.set\('index', String\(playlistIndex\)\)/);
    assert.match(playerViewSource, /if \(requestedPlaylistId\) setPlayerTimeout\(loadPlaylistContext, 0\)/);
    assert.doesNotMatch(playerViewSource, /\['feed', 'feedSession', 'feedStart', 'list', 'index'\]/);
    assert.match(playerViewSource, /resolvedPlaylistUrl\.searchParams\.set\('index', String\(data\.currentIndex\)\)/);
    assert.match(playerViewSource, /playlistQueueContext = \{/);
    assert.match(playerViewSource, /playlistWatchUrls\[item\.videoId\] = item\.watchUrl/);
    assert.match(playerViewSource, /playbackQueueItemUrl\(items\[0\]\)/);
    assert.match(playerViewSource, /playableItems\.slice\(start, start \+ 100\)/);
    assert.match(playerViewSource, /item\.index > through/);
    assert.match(playerVideoContainerSource, /id="player-queue-context"/);
    assert.match(playerVideoContainerSource, /id="player-queue-source"/);
    assert.doesNotMatch(playerVideoContainerSource, /player-playlist-panel/);
    assert.match(playlistViewSource, /&list=<%= playlist\.playlistId %>&index=<%= v\.index %>/);
    assert.match(appSource, /window\.youtubeUrlToLocal = youtubeUrlToLocal/);
    assert.match(appSource, /\['list', 'index', 't'\]/);
    assert.match(appSource, /u\.pathname === '\/playlist'/);
    assert.match(playerLinkifySource, /window\.youtubeUrlToLocal\(url\)/);
    assert.doesNotMatch(playerLinkifySource, /function youtubeUrlToLocal/);
  });

  it('validates playlist IDs without accepting URL-like values', () => {
    assert.strictEqual(sanitizePlaylistId('PLabc_123-xyz'), 'PLabc_123-xyz');
    assert.strictEqual(sanitizePlaylistId('https://youtube.com/playlist?list=PLabc'), '');
    assert.strictEqual(sanitizePlaylistId('../PLabc'), '');
  });

  it('extracts playlist IDs from YouTube URLs', () => {
    assert.strictEqual(extractPlaylistId('https://www.youtube.com/playlist?list=PLabc_123'), 'PLabc_123');
    assert.strictEqual(extractPlaylistId('https://youtube.com/watch?v=dQw4w9WgXcQ&list=RDMM'), 'RDMM');
    assert.strictEqual(extractPlaylistId('PLplain'), 'PLplain');
    assert.strictEqual(extractPlaylistId('https://example.com/playlist?list=PLabc'), 'PLabc');
  });

  it('parses continuation response items with the requested start index', () => {
    const continuationData = {
      onResponseReceivedActions: [{
        appendContinuationItemsAction: {
          continuationItems: [
            {
              playlistVideoRenderer: {
                videoId: '3JZ_D3ELwOQ',
                title: { simpleText: 'Third video' },
              },
            },
            {
              continuationItemRenderer: {
                continuationEndpoint: {
                  continuationCommand: { token: 'NEXT_TOKEN' },
                },
              },
            },
          ],
        },
      }],
    };

    const playlist = parsePlaylistContinuationData(continuationData, 'PL123', 101);

    assert.strictEqual(playlist.items.length, 1);
    assert.strictEqual(playlist.items[0].index, 101);
    assert.strictEqual(playlist.nextPageToken, 'NEXT_TOKEN');
  });

  it('extracts current continuation item view-model tokens', () => {
    const initialData = {
      contents: [
        { lockupViewModel: {
          contentId: 'modernvid03',
          contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
          metadata: { lockupMetadataViewModel: { title: { content: 'Modern video' } } },
        } },
        { continuationItemViewModel: { continuationCommand: { innertubeCommand: {
          continuationCommand: { token: 'MODERN_CONTINUATION' },
        } } } },
      ],
    };
    const playlist = parsePlaylistInitialData(initialData, 'PLmodern');
    assert.strictEqual(playlist.items.length, 1);
    assert.strictEqual(playlist.nextPageToken, 'MODERN_CONTINUATION');
  });

  it('uses bounded opaque cache keys for continuation pages', () => {
    const token = 'sensitive-continuation-token'.repeat(40);
    const first = playlistContinuationCacheKey('PL123', token, 101);
    assert.strictEqual(first, playlistContinuationCacheKey('PL123', token, 101));
    assert.notStrictEqual(first, playlistContinuationCacheKey('PL123', token, 201));
    assert.notStrictEqual(first, playlistContinuationCacheKey('PL123', `${token}x`, 101));
    assert.ok(first.length < 180);
    assert.ok(!first.includes(token));
  });

  it('loads remote playlist continuations progressively with a bounded client cap', () => {
    assert.match(playlistRouteSource, /router\.get\('\/continuation'/);
    assert.match(playlistRouteSource, /getPlaylistContinuation\(playlistId, pageToken, startIndex\)/);
    assert.doesNotMatch(playlistRouteSource, /getExpandedPlaylistDetails/);
    assert.match(playlistViewSource, /class="import-btn playlist-load-more"/);
    assert.match(playlistViewSource, /data-max-items="500"/);
    assert.match(playlistViewSource, /fetchJsonWithDeadline\('\/playlist\/continuation\?'/);
    assert.match(playlistViewSource, /createDocumentFragment\(\)/);
    assert.match(playlistRouteSource, /cardMetadata/);
    assert.match(playlistViewSource, /data\.cardMetadata/);
    assert.match(playlistViewSource, /metadata\.publishedAt/);
    assert.match(playlistViewSource, /video-title-name/);
    assert.match(playlistViewSource, /video-channel-name/);
    assert.match(playlistViewSource, /DOMContentLoaded/);
    assert.doesNotMatch(playlistViewSource, /all=1/);
  });

  it('selects refresh candidates with a bounded database query', () => {
    assert.match(playlistRouteSource, /getSavedYoutubePlaylistIds\(req\.session\.userId, 20\)/);
    assert.doesNotMatch(playlistRouteSource, /getSavedPlaylists\(req\.session\.userId\)/);
  });
});

describe('channel browse metadata', () => {
  it('keeps channel banner artwork behind the server proxy', () => {
    assert.match(channelViewSource, /src="\/channel\/<%= channelInfo\.channelId %>\/banner"/);
    assert.doesNotMatch(channelViewSource, /googleusercontent|ggpht/);
    assert.match(channelRouteSource, /router\.get\('\/:channelId\/banner'/);
    assert.match(channelRouteSource, /isYouTubeCdnUrl\(info\.banner\)/);
  });

  it('extracts complete channel info from the same browse payload as the video list', () => {
    const info = parseChannelBrowseMetadata({
      metadata: {
        channelMetadataRenderer: {
          title: 'Performance Channel',
          vanityChannelUrl: 'https://www.youtube.com/@PerformanceChannel',
          channelUrl: 'https://www.youtube.com/channel/UCperformance',
          rssUrl: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCperformance',
          keywords: 'performance testing',
          isFamilySafe: true,
          availableCountryCodes: ['US', 'GB'],
          ownerUrls: ['https://www.youtube.com/@PerformanceChannel'],
          avatar: {
            thumbnails: [
              { url: 'https://yt3.googleusercontent.com/small' },
              { url: 'https://yt3.googleusercontent.com/large' },
            ],
          },
        },
      },
    }, 'UCperformance');

    assert.deepStrictEqual(info, {
      channelId: 'UCperformance',
      channelHandle: '@PerformanceChannel',
      title: 'Performance Channel',
      thumbnail: 'https://yt3.googleusercontent.com/large',
      keywords: 'performance testing',
    });
  });

  it('supports YouTube page-header metadata when the legacy block is absent', () => {
    const info = parseChannelBrowseMetadata({
      header: {
        pageHeaderRenderer: {
          content: {
            pageHeaderViewModel: {
              title: { dynamicTextViewModel: {
                text: { content: 'Modern Channel' },
                rendererContext: { accessibilityContext: { label: 'Modern Channel, Verified' } },
              } },
              image: {
                decoratedAvatarViewModel: {
                  avatar: {
                    avatarViewModel: {
                      image: { sources: [{ url: 'https://yt3.googleusercontent.com/modern' }] },
                    },
                  },
                },
              },
              metadata: { contentMetadataViewModel: { metadataRows: [
                { metadataParts: [{ text: { content: '@ModernChannel' } }] },
                { metadataParts: [
                  { text: { content: '1.2M subscribers' } },
                  { text: { content: '456 videos' } },
                ] },
              ] } },
              banner: { imageBannerViewModel: { image: { sources: [
                { url: 'https://yt3.googleusercontent.com/banner-small' },
                { url: 'https://yt3.googleusercontent.com/banner-large' },
              ] } } },
            },
          },
        },
      },
    }, 'UCmodern');

    assert.strictEqual(info?.title, 'Modern Channel');
    assert.strictEqual(info?.thumbnail, 'https://yt3.googleusercontent.com/modern');
    assert.strictEqual(info?.channelHandle, '@ModernChannel');
    assert.strictEqual(info?.subscriberCountText, '1.2M subscribers');
    assert.strictEqual(info?.videoCountText, '456 videos');
    assert.strictEqual(info?.banner, 'https://yt3.googleusercontent.com/banner-large');
    assert.strictEqual(info?.verified, true);
  });

  it('extracts About facts and resolves creator links without YouTube redirects', () => {
    const destination = 'https://example.com/creator?from=channel';
    const redirect = `https://www.youtube.com/redirect?event=channel_description&q=${encodeURIComponent(destination)}`;
    const info = parseChannelAboutMetadata({
      onResponseReceivedEndpoints: [{ appendContinuationItemsAction: { continuationItems: [{
        aboutChannelRenderer: { metadata: { aboutChannelViewModel: {
          country: 'United States',
          description: 'Complete channel description',
          subscriberCountText: '2.67M subscribers',
          videoCountText: '6,081 videos',
          joinedDateText: { content: 'Joined Aug 22, 2007' },
          viewCountText: { content: '357,062,955 views' },
          canonicalChannelUrl: 'http://www.youtube.com/@Creator',
          displayCanonicalChannelUrl: 'www.youtube.com/@Creator',
          signInForBusinessEmail: 'Sign in to see email address',
          links: [{ channelExternalLinkViewModel: {
            title: { content: 'Website' },
            link: { commandRuns: [{ onTap: { innertubeCommand: {
              commandMetadata: { webCommandMetadata: { url: redirect } },
            } } }] },
          } }],
        } } },
      }] } }],
    });

    assert.deepStrictEqual(info, {
      description: 'Complete channel description',
      country: 'United States',
      joinedDateText: 'Joined Aug 22, 2007',
      viewCountText: '357,062,955 views',
      subscriberCountText: '2.67M subscribers',
      videoCountText: '6,081 videos',
      links: [{ title: 'Website', url: destination }],
    });
    assert.strictEqual(directExternalUrl('javascript:alert(1)'), '');
    assert.strictEqual(directExternalUrl('https://www.youtube.com/redirect?event=x'), '');
    assert.strictEqual(directExternalUrl('https://youtu.be/example'), '');
    assert.strictEqual(directExternalUrl(
      `https://www.youtube.com/redirect?q=${encodeURIComponent('https://youtube.com/@Creator')}`,
    ), '');
    assert.doesNotMatch(channelViewSource, /Business email|Availability|Family safe|Canonical URL|Channel URL|RSS feed/);
  });

  it('only considers bounded, deduplicated About continuations in the channel header', () => {
    const tokens = extractChannelAboutTokens({
      header: { commands: [
        { continuationCommand: { token: 'ABOUT_ONE' } },
        { continuationCommand: { token: 'ABOUT_ONE' } },
        { continuationCommand: { token: 'ABOUT_TWO' } },
        { continuationCommand: { token: 'IGNORED_THREE' } },
      ] },
      contents: { continuationCommand: { token: 'VIDEO_PAGE' } },
    });
    assert.deepStrictEqual(tokens, ['ABOUT_ONE', 'ABOUT_TWO']);
  });
});
