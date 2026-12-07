import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSubscriptionList, rankBrowserSpecsForRequest } from '../routes/subscriptions-api.ts';
import { importedLocalPlaylistId, parseFlatPlaylist, parsePlaylistLibrary, shouldRefreshImportedPlaylist } from '../lib/youtube-account-import.ts';
import { resolveYtdlpBin } from '../ytdlp.ts';

describe('subscription page parsing', () => {
  it('keeps uncommon import methods collapsed and exposes one combined cookies upload', () => {
    const source = readFileSync(new URL('../views/subscriptions.ejs', import.meta.url), 'utf8');
    assert.match(source, /<details class="advanced-import">\s*<summary>Other import methods<\/summary>/);
    assert.equal((source.match(/id="account-cookies-file"/g) || []).length, 1);
    assert.doesNotMatch(source, /id="(?:cookies-file|cookie-upload-file)"/);
    assert.match(source, /This saves them for playback and imports the full account/);
    assert.match(source, /Subscriptions only: import a CSV or OPML export/);
  });

  it('extracts subscriptions from nested channel renderers', () => {
    const subs = parseSubscriptionList({
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{
                    itemSectionRenderer: {
                      contents: [{
                        shelfRenderer: {
                          content: {
                            expandedShelfContentsRenderer: {
                              items: [{
                                channelRenderer: {
                                  channelId: 'UC1234567890123456789012',
                                  title: { simpleText: 'Main Channel' },
                                  thumbnail: { thumbnails: [{ url: 'small.jpg' }, { url: 'large.jpg' }] },
                                  descriptionSnippet: { runs: [{ text: 'A channel' }] },
                                },
                              }],
                            },
                          },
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
    });

    assert.deepEqual(subs, [{
      channelId: 'UC1234567890123456789012',
      title: 'Main Channel',
      thumbnail: 'large.jpg',
      description: 'A channel',
    }]);
  });

  it('deduplicates channels found in newer grid renderers', () => {
    const subs = parseSubscriptionList({
      rows: [{
        gridChannelRenderer: {
          channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
          title: { runs: [{ text: 'Grid Channel' }] },
        },
      }, {
        compactChannelRenderer: {
          channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
          title: { simpleText: 'Grid Channel Duplicate' },
        },
      }],
    });

    assert.equal(subs.length, 1);
    assert.equal(subs[0].title, 'Grid Channel');
  });

  it('ranks the active Chromium-compatible profile ahead of the generic profile', () => {
    const req = {
      headers: {
        'user-agent': 'Mozilla/5.0 AppleWebKit/537.36 Chrome/126 Safari/537.36',
        'sec-ch-ua': '"Chromium";v="126"',
      },
    };
    const ranked = rankBrowserSpecsForRequest(req, [
      'firefox',
      'chromium',
      'chromium:/home/timcis/.config/net.imput.helium/Profile 1',
    ]);

    assert.equal(ranked[0], 'chromium:/home/timcis/.config/net.imput.helium/Profile 1');
  });
});

describe('cookie-backed playlist import parsing', () => {
  it('terminates the cookie exporter and its child before removing temporary credentials', {
    skip: process.platform !== 'linux',
  }, () => {
    const directory = mkdtempSync(join(tmpdir(), 'my-youtube-cookie-timeout-'));
    try {
      const binary = join(directory, 'yt-dlp');
      const pidFile = join(directory, 'child.pid');
      mkdirSync(join(directory, 'data'));
      writeFileSync(binary, `#!/bin/sh
if [ "$1" = --version ]; then echo 2026.12.06; exit 0; fi
trap '' TERM
sleep 60 &
printf '%s\\n' "$!" > "$EXPORT_PID_FILE"
wait
`, { mode: 0o700 });
      const scenario = join(directory, 'check-export.mjs');
      writeFileSync(scenario, `
        import assert from 'node:assert/strict';
        import { readFileSync, readdirSync } from 'node:fs';
        import { join } from 'node:path';
        import { setTimeout as delay } from 'node:timers/promises';
        const { exportCookies } = await import(process.env.EXPORT_ROUTE_URL);
        await assert.rejects(exportCookies('chromium', 1000), /Cookie export timed out/);
        const pid = Number(readFileSync(process.env.EXPORT_PID_FILE, 'utf8'));
        assert.ok(pid > 1);
        function running() {
          try {
            return !/^State:\\s+Z/m.test(readFileSync('/proc/' + pid + '/status', 'utf8'));
          } catch (error) {
            if (error.code === 'ENOENT') return false;
            throw error;
          }
        }
        try {
          for (let attempt = 0; running() && attempt < 40; attempt++) await delay(50);
          assert.equal(running(), false, 'cookie exporter left a running subprocess');
          assert.ok(readdirSync(join(process.env.APP_ROOT, 'data')).every(name => !name.startsWith('cookies-')));
        } finally {
          if (running()) process.kill(pid, 'SIGKILL');
        }
      `);
      const result = spawnSync(process.execPath, ['--import', 'tsx', scenario], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, APP_ROOT: directory, YTDLP_BIN: binary, EXPORT_PID_FILE: pidFile,
          EXPORT_ROUTE_URL: new URL('../routes/subscriptions-api.ts', import.meta.url).href,
          DATABASE_URL: '', REDIS_URL: '', CACHE_REDIS_URL: '' },
        encoding: 'utf8', timeout: 12_000,
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resolves an installed packaged yt-dlp binary', () => {
    assert.match(resolveYtdlpBin(), /(?:^|\/)yt-dlp$/);
  });
  it('discovers legacy and current playlist cards without a Google API', () => {
    const playlists = parsePlaylistLibrary({ contents: [
      { gridPlaylistRenderer: { playlistId: 'PLlegacy', title: { simpleText: 'Legacy' } } },
      { lockupViewModel: { contentId: 'PLmodern', metadata: { lockupMetadataViewModel: {
        title: { content: 'Modern' },
      } } } },
    ] });
    assert.deepEqual(playlists, [
      { playlistId: 'PLmodern', title: 'Modern' },
      { playlistId: 'PLlegacy', title: 'Legacy' },
    ]);
  });

  it('collapses YouTube system-playlist aliases into one Watch Later card', () => {
    const playlists = parsePlaylistLibrary({ contents: [
      { gridPlaylistRenderer: { playlistId: 'VLWL', title: { simpleText: 'Watch later' } } },
      { gridPlaylistRenderer: { playlistId: 'WL', title: { simpleText: 'Watch Later' } } },
      { gridPlaylistRenderer: { playlistId: 'VLLL', title: { simpleText: 'Liked videos' } } },
    ] });
    assert.deepEqual(playlists, [
      { playlistId: 'LL', title: 'Liked videos' },
      { playlistId: 'WL', title: 'Watch later' },
    ]);
  });

  it('normalizes and deduplicates flat playlist videos', () => {
    const snapshot = parseFlatPlaylist({ title: 'Watch later', entries: [
      { id: 'dQw4w9WgXcQ', title: 'One', channel: 'Creator', channel_id: 'UCcreator' },
      { id: 'dQw4w9WgXcQ', title: 'Duplicate' },
      { id: 'invalid', title: 'Invalid' },
    ] }, { playlistId: 'WL', title: 'Watch later' });
    assert.equal(snapshot.videos.length, 1);
    assert.equal(snapshot.videos[0].title, 'One');
    assert.match(importedLocalPlaylistId('PLprivate'), /^local_import_PLprivate$/);
  });

  it('reuses a recent imported snapshot but refreshes stale or missing playlists', () => {
    const now = Date.parse('2026-08-11T03:00:00Z');
    assert.equal(shouldRefreshImportedPlaylist({
      playlist_type: 'imported', updated_at: '2026-08-11T02:55:00Z',
    }, now), false);
    assert.equal(shouldRefreshImportedPlaylist({
      playlist_type: 'imported', updated_at: '2026-08-11T02:00:00Z',
    }, now), false);
    assert.equal(shouldRefreshImportedPlaylist({
      playlist_type: 'imported', updated_at: '2026-08-10T19:00:00Z',
    }, now), true);
    assert.equal(shouldRefreshImportedPlaylist({
      playlist_type: 'local', updated_at: '2026-08-11T02:50:00Z',
    }, now, 5 * 60_000), true);
    assert.equal(shouldRefreshImportedPlaylist(undefined, now), true);
  });
});
