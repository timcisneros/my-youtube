import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stopChild } from '../helpers/child-process.mjs';

test('a cold publisher watch page plays across a live update with epoch-based segment numbers', async ({ browser }) => {
  test.setTimeout(45_000);
  const root = await mkdtemp(path.join(tmpdir(), 'publisher-live-'));
  const videoId = 'LocalLive01';
  const firstSequence = 1_797_105_279;
  const feeds = path.join(root, 'data/publisher-live');
  const media = path.join(feeds, videoId);
  const origin = 'http://127.0.0.1:13596';
  const context = await browser.newContext();
  let server;
  try {
    await mkdir(media, { recursive: true });
    await writeFile(path.join(feeds, 'feeds.json'), JSON.stringify({
      [videoId]: { title: 'Local live test', channelTitle: 'Local publisher' },
    }));
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '36', '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline',
      '-g', '48', '-sc_threshold', '0', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2',
      '-hls_list_size', '0', 'source.m3u8',
    ], { cwd: media });
    await writeFile(path.join(media, 'index.m3u8'), [
      '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=320x180,CODECS="avc1.42c01f,mp4a.40.2"',
      'live.m3u8', '',
    ].join('\n'));
    async function publish(offset) {
      const temporary = path.join(media, 'live.tmp');
      await writeFile(temporary, [
        '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:8', '#EXT-X-MEDIA-SEQUENCE:' + (firstSequence + offset),
        ...Array.from({ length: 12 }, (_, i) => '#EXTINF:2,\nsource' + (i + offset) + '.ts'), '',
      ].join('\n'));
      await rename(temporary, path.join(media, 'live.m3u8'));
    }
    const offline = path.join(root, 'offline.mjs');
    await writeFile(offline, `
      import net from 'node:net';
      net.Socket.prototype.connect = function () {
        console.error('Unexpected outbound connection');
        throw new Error('Offline playback test');
      };
    `);
    let errors = '';
    server = spawn(process.execPath, ['--import', offline, 'dist/server.js'], {
      env: {
        ...process.env, NODE_ENV: 'test', SESSION_SECRET: 'publisher-test-secret',
        APP_ROOT: root, PORT: new URL(origin).port, BIND_ADDRESS: '127.0.0.1',
        PLAYER_FIXTURES: '0', DATABASE_URL: '', SKIP_DATABASE_MIGRATIONS: '0',
        REDIS_URL: '', CACHE_REDIS_URL: '', QUEUE_REDIS_URL: '', YTDLP_BIN: path.join(root, 'no-yt-dlp'),
      },
    });
    server.stderr.on('data', data => { errors += data; });
    await new Promise((resolve, reject) => {
      server.stdout.on('data', chunk => { if (chunk.includes('my-youtube running')) resolve(); });
      server.on('exit', () => reject(new Error(errors)));
      server.on('error', reject);
    });
    const page = await context.newPage();
    const unexpected = [];
    await context.route(url => url.origin !== origin, route => {
      unexpected.push(new URL(route.request().url()).origin);
      return route.abort();
    });
    const login = await context.request.post(origin + '/auth/free', { maxRedirects: 0 });
    expect([302, 303]).toContain(login.status());
    await publish(0);
    await page.goto(origin + '/watch?v=' + videoId);
    await expect(page.locator('.player-title')).toHaveText('Local live test');
    const video = page.locator('video#player');
    await video.evaluate(v => { v.muted = false; v.volume = 0.3; return v.play().catch(() => {}); });
    const sample = () => video.evaluate(v => {
      const frames = v.getVideoPlaybackQuality();
      const player = window._playerEngine?.getPlayer();
      return {
        live: player?.isLive(), end: player?.getStats().liveWindowEnd || 0,
        sequence: player?.getStats().playlistMediaSequence || 0,
        time: v.currentTime, playing: !v.paused && !v.muted && v.volume > 0,
        frames: frames.totalVideoFrames - frames.droppedVideoFrames,
        audio: v.webkitAudioDecodedByteCount,
      };
    });
    await expect.poll(async () => (await sample()).sequence).toBe(firstSequence);
    expect((await sample()).end).toBeLessThan(60);
    await expect.poll(sample, { timeout: 12_000 }).toMatchObject({ live: true, playing: true });
    const start = await sample();
    expect(start.end).toBeGreaterThan(0);
    await publish(3);
    await expect.poll(async () => (await sample()).end, { timeout: 12_000 }).toBeGreaterThan(start.end);
    const advance = await sample();
    expect(advance.sequence).toBe(firstSequence + 3);
    await expect.poll(async () => (await sample()).time).toBeGreaterThan(advance.time + 2);
    const end = await sample();
    expect(end.playing).toBe(true);
    expect(end.audio).toBeGreaterThan(advance.audio);
    expect(end.frames).toBeGreaterThan(advance.frames);
    expect(unexpected).toEqual([]);
    expect(errors).not.toContain('Unexpected outbound connection');
  } finally {
    await context.close();
    await stopChild(server);
    await rm(root, { recursive: true, force: true });
  }
});
