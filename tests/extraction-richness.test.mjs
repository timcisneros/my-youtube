import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  BASIC_EXTRACTION,
  RICH_EXTRACTION,
  extractionRichness,
  hasAdaptiveMedia,
  hasCaptionTracks,
  mediaExtractionRichness,
} from '../lib/extraction-richness.ts';
import { PlaybackWorker } from '../lib/playback-worker.ts';
import { WarmupRecovery } from '../lib/playback-warmup.ts';
import { verificationDeadline } from '../lib/playback-availability.ts';
import { captureStartupBytes, startupSegmentEnd, startupRange, PREFIX_BYTES } from '../routes/stream/startup-bytes.ts';
import { firstUsable, PlaybackModeHistory } from '../lib/extraction-strategy.ts';

function format(overrides = {}) {
  return {
    format_id: '135',
    url: 'https://rr3.example/videoplayback?id=x',
    protocol: 'https',
    ext: 'mp4',
    vcodec: 'avc1.4d401f',
    acodec: 'none',
    height: 480,
    ...overrides,
  };
}

describe('extraction richness tiers', () => {
  test('one validated rescue changes one lookup and distinct rescues extend the preference', t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const history = new PlaybackModeHistory();
    history.record('one', 'standard', false);
    assert.equal(history.preferStandard(), false);
    history.record('one', 'standard', true);
    assert.equal(history.preferStandard(), true);
    history.record('one', 'standard', true);
    history.record('second', 'standard', false);
    assert.equal(history.preferStandard(), false);
    history.record('second', 'standard', true);
    for (let i = 0; i < 4; i++) assert.equal(history.preferStandard(), true);
    assert.equal(history.preferStandard(), false);
    history.record('a', 'standard', true);
    now += 60001;
    assert.equal(history.preferStandard(), false);
    now += 300001;
    history.record('b', 'standard', true);
    assert.equal(history.preferStandard(), true);
    assert.equal(history.preferStandard(), false);
    history.record('c', 'standard', true);
    now += 300001;
    assert.equal(history.preferStandard(), false);
    history.record('d', 'standard', true);
    history.record('e', 'standard', true);
    history.record('f', 'quick', false);
    assert.equal(history.preferStandard(), false);
  });

  test('accepts one bounded track hint for the requested video even across split or combined frames', async () => {
    const worker = new PlaybackWorker(process.execPath, ['-e', `
      require('node:readline').createInterface({input: process.stdin}).on('line', input => {
        const [id, , mode, opt] = JSON.parse(input);
        const url = id === 'badOrigin' ? 'https://media.googlevideo.com.fake.test/movie' : 'https://a.googlevideo.com/v';
        const video = id === 'wrong' ? 'other' : id;
        const hint = JSON.stringify(['tracks', video, [{url, format_id:'137', ext:'mp4', vcodec:'avc1', acodec:'none'}]]) + '\\n';
        const result = JSON.stringify({id, mode, opt}) + '\\n';
        process.stdout.write(JSON.stringify(['origins', video, ['https://media.googlevideo.com.fake.test']]) + '\\n');
        if (id === 'split') {
          process.stdout.write(hint.slice(0,10));
          setTimeout(() => process.stdout.write(hint.slice(10) + result), 10);
        } else if (id === 'duplicate') process.stdout.write(hint + hint + result);
        else process.stdout.write(hint + result);
      });
    `]);
    try {
      for (const id of ['combined', 'split', 'duplicate', 'wrong', 'badOrigin']) {
        const calls = [];
        const response = await worker.extract(id, '', 3000, undefined, true, tracks => calls.push(tracks));
        if (id === 'duplicate') assert.equal(response, null);
        else assert.deepEqual(JSON.parse(response), { id, mode: 'renew', opt: 'tracks' });
        if (id === 'wrong' || id === 'badOrigin') assert.equal(calls.length, 0);
        else {
          assert.equal(calls.length, 1);
          assert.equal(calls[0][0].format_id, '137');
        }
      }
    } finally { worker.stop(); }
  });

  test('only unambiguous on-demand frames can request publication before metadata', async () => {
    const worker = new PlaybackWorker(process.execPath, ['-e', `
      require('node:readline').createInterface({ input: process.stdin }).on('line', input => {
        const [id] = JSON.parse(input);
        const base = { protocol:'https', tbr:128, init_range:'0-1', index_range:'2-3' };
        const tracks = [
          { ...base, url:'https://a.googlevideo.com/a', format_id:'140', ext:'m4a', acodec:'mp4a', vcodec:'none' },
          { ...base, url:'https://a.googlevideo.com/v', format_id:'137', ext:'mp4', acodec:'none', vcodec:'avc1', height:1080 },
        ];
        if (id === 'duplicate') tracks[1].format_id = '140';
        if (id === 'invalid') tracks[0].format_id = '../123';
        if (id === 'drm') tracks[1].has_drm = true;
        if (id === 'deferred') tracks[1].available_at = Date.now() / 1000 + 60;
        if (id === 'onlyLater') tracks[1].available_at = Date.now() / 1000 + 5;
        if (id === 'optional') tracks.push({ ...tracks[1], format_id: '136', height:720,
          url:'https://a.googlevideo.com/720', available_at: Date.now() / 1000 + 5 });
        if (id === 'dimensions') tracks[1].width = 'invalid';
        const media = { live_status: id === 'live' ? 'is_live' : 'not_live', duration: id === 'zero' ? 0 : 30 };
        const line = JSON.stringify(['tracks', id, tracks, media]);
        process.stdout.write(line.slice(0, 40));
        setImmediate(() => process.stdout.write(line.slice(40) + '\\n' + JSON.stringify({id}) + '\\n'));
      });
    `]);
    try {
      for (const id of ['valid', 'duplicate', 'invalid', 'drm', 'deferred', 'onlyLater', 'optional', 'dimensions', 'live', 'zero']) {
        const frames = [];
        const data = await worker.extract(id, '', 3000, undefined, true, (_, media) => frames.push(media));
        assert.deepEqual(JSON.parse(data), { id });
        // Ineligible tracks must not trigger even a provisional media request.
        if (id === 'drm' || id === 'deferred' || id === 'onlyLater') assert.deepEqual(frames, []);
        else assert.deepEqual(frames, [id === 'valid' || id === 'optional' ? { duration: 30, live_status: 'not_live' } : undefined]);
      }
    } finally { worker.stop(); }
  });

  test('unusable results score zero', () => {
    assert.equal(extractionRichness(null), 0);
    assert.equal(extractionRichness(undefined), 0);
    assert.equal(extractionRichness({ formats: [] }), 0);
    // Non-permanent unavailability is not a usable answer and must never win
    // an extraction race just because it carries a tier-like marker.
    assert.equal(extractionRichness({ formats: [], _unavailable: 'pending' }), 0);
  });

  test('a single combined progressive rendition with no captions is basic', () => {
    const info = {
      formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2', height: 360 })],
    };
    assert.equal(extractionRichness(info), BASIC_EXTRACTION);
  });

  test('HLS manifests without separate direct media or captions are basic', () => {
    const info = {
      formats: [format({
        format_id: '93',
        protocol: 'm3u8_native',
        manifest_url: 'https://manifest.example/hls.m3u8',
      })],
    };
    assert.equal(extractionRichness(info), BASIC_EXTRACTION);
  });

  test('separate video and audio renditions are rich', () => {
    const info = {
      formats: [
        format(),
        format({ format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' }),
      ],
    };
    assert.equal(extractionRichness(info), RICH_EXTRACTION);
  });

  test('caption tracks alone make an otherwise-basic result rich', () => {
    const info = {
      formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2' })],
      automatic_captions: {
        en: [{ ext: 'vtt', url: 'https://www.youtube.com/api/timedtext?v=x' }],
      },
    };
    assert.equal(extractionRichness(info), RICH_EXTRACTION);
    assert.equal(hasAdaptiveMedia(info), false);
    assert.equal(mediaExtractionRichness(info), BASIC_EXTRACTION);
    assert.equal(extractionRichness({
      formats: [format()],
      subtitles: { en: [{ ext: 'vtt', url: 'https://www.youtube.com/api/timedtext?v=x' }] },
    }), RICH_EXTRACTION);
  });

  test('caption capability requires an actual track rather than an empty language key', () => {
    assert.equal(hasCaptionTracks({ subtitles: { en: [] } }), false);
    assert.equal(hasCaptionTracks({ automatic_captions: { en: [{ ext: 'vtt', url: 'signed' }] } }), true);
  });

  test('live chat metadata is not a usable caption capability', () => {
    const info = {
      formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2' })],
      subtitles: { live_chat: [{ ext: 'json', protocol: 'youtube_live_chat_replay' }] },
    };
    assert.equal(hasCaptionTracks(info), false);
    assert.equal(extractionRichness(info), BASIC_EXTRACTION);
  });

  test('non-direct sources do not count as separate DASH media', () => {
    const info = {
      formats: [
        format({ protocol: 'm3u8_native', vcodec: 'avc1.4d401f', acodec: 'none' }),
        format({ protocol: 'm3u8_native', format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2' }),
      ],
    };
    assert.equal(extractionRichness(info), BASIC_EXTRACTION);
  });

  test('permanent unavailable answers are terminal and authoritative', () => {
    assert.equal(extractionRichness({
      formats: [],
      _permanent: true,
      _unavailable: 'This video is not available',
    }), RICH_EXTRACTION);
  });
});

describe('interactive extraction quality grace', () => {
  test('uses a playable result from the preferred attempt without starting delayed backends', async () => {
    const basic = { formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2' })] };
    let fallbackStarted = false;
    const result = await firstUsable([
      { delayMs: 0, preferUsableResult: true, run: async () => basic },
      { delayMs: 100, run: async () => {
        fallbackStarted = true;
        return null;
      } },
    ], new AbortController().signal);
    assert.strictEqual(result, basic);
    assert.equal(fallbackStarted, false);
  });

  test('allows a prompt rich result to replace an earlier basic result', async () => {
    const basic = { formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2' })] };
    const rich = {
      formats: [
        format(),
        format({ format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' }),
      ],
    };
    const result = await firstUsable([
      { delayMs: 0, run: async () => basic },
      { delayMs: 0, run: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return rich;
      } },
    ], new AbortController().signal, 100);
    assert.strictEqual(result, rich);
  });

  test('does not let captions on HLS terminate the adaptive-media race', async () => {
    const captionedHls = {
      formats: [format({ protocol: 'm3u8_native', manifest_url: 'https://manifest.example/live.m3u8' })],
      automatic_captions: { en: [{ ext: 'vtt', url: 'https://example.test/captions.vtt' }] },
    };
    const adaptive = {
      formats: [
        format(),
        format({ format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' }),
      ],
    };
    const result = await firstUsable([
      { delayMs: 0, run: async () => captionedHls },
      { delayMs: 0, run: async () => adaptive },
    ], new AbortController().signal, 100);
    assert.strictEqual(result, adaptive);
  });

  test('returns a playable basic result without waiting for a hung rich backend', async () => {
    const basic = { formats: [format({ vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2' })] };
    let hungAttemptAborted = false;
    const startedAt = Date.now();
    const result = await firstUsable([
      { delayMs: 0, run: async () => basic },
      { delayMs: 0, run: signal => new Promise(resolve => {
        signal.addEventListener('abort', () => {
          hungAttemptAborted = true;
          resolve(null);
        }, { once: true });
      }) },
    ], new AbortController().signal, 20);
    assert.strictEqual(result, basic);
    assert.ok(Date.now() - startedAt < 500);
    assert.equal(hungAttemptAborted, true);
  });
});

describe('interactive playback helper', () => {
  test('a browse can restore the helper once while idle, with no per-video work', async t => {
    const worker = new PlaybackWorker(process.execPath, ['-e', 'process.stdin.resume()']);
    t.after(() => worker.stop());
    const start = t.mock.method(worker, 'start');
    const capacity = t.mock.fn(async () => 12000);
    await worker.warmForBrowsing(false, capacity);
    assert.equal(capacity.mock.callCount(), 0);
    await Promise.all([worker.warmForBrowsing(true, capacity), worker.warmForBrowsing(true, capacity)]);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(capacity.mock.callCount(), 1);
    assert.equal(worker.retireIfIdle(), true);
    await worker.warmForBrowsing(true, capacity);
    assert.equal(start.mock.callCount(), 1);
    const busy = new PlaybackWorker('unused', []);
    const blocked = t.mock.method(busy, 'start', () => assert.fail('warmed under pressure'));
    await busy.warmForBrowsing(true, async () => 30000);
    assert.equal(blocked.mock.callCount(), 0);
  });
  test('warmup recovery waits for idle, yields to playback and stops after success', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const task = new WarmupRecovery();
    let idle = false;
    const requests = [];
    const tick = async ms => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    task.schedule(async () => idle, async signal => {
      requests.push(signal);
      if (requests.length === 1) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once:true }));
        return false;
      }
      return true;
    });
    await tick(45_000);
    assert.equal(requests.length, 0);
    idle = true;
    await tick(15_000);
    assert.equal(requests.length, 1);
    task.interrupt();
    await tick(0);
    assert.ok(requests[0].aborted);
    await tick(60_000);
    await tick(60_000);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].aborted, false);
    task.stop();
  });

  test('warmup retries are bounded and a stopped standby never retries', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const failed = new WarmupRecovery();
    const stopped = new WarmupRecovery();
    const attempt = t.mock.fn(async () => false);
    failed.schedule(async () => true, attempt);
    stopped.schedule(async () => true, attempt);
    stopped.stop();
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(60_000);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(attempt.mock.callCount(), 2);
  });

  test('prepares only the configured probe with a temporary cookie snapshot', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'playback-warmup-'));
    try {
      const original = join(tmp, 'operator.txt');
      await writeFile(original, '# test jar');
      const worker = new PlaybackWorker('unused', []);
      let request;
      worker.extract = async (id, path, timeout) => {
        request = { id, path, timeout };
        assert.notEqual(path, original);
        assert.equal(await readFile(path, 'utf8'), '# test jar');
        return Buffer.from('{}');
      };
      const args = ['--cookies', original];
      assert.equal(await worker.prepare('', args), false);
      assert.equal(await worker.prepare('PLAYERTEST1', []), false);
      assert.equal(await worker.prepare('bad/id', args), false);
      assert.equal(request, undefined);
      assert.equal(await worker.prepare('PLAYERTEST1', args), true);
      assert.equal(await worker.prepare('PLAYERTEST1', args, async () => false), false);
      assert.equal(await worker.prepare('PLAYERTEST1', args, async () => true), true);
      assert.equal(request.id, 'PLAYERTEST1');
      assert.equal(request.timeout, 25_000);
      await assert.rejects(readFile(request.path), { code: 'ENOENT' });
      assert.equal(await readFile(original, 'utf8'), '# test jar');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('isolates requests, returns immediately when busy and restarts after cancellation or crash', {
    skip: process.platform === 'win32',
  }, async () => {
    const child = new PlaybackWorker(process.execPath, ['-e', `
      require('node:readline').createInterface({input: process.stdin}).on('line', input => {
        const [id, snapshot] = JSON.parse(input);
        if (id === 'hang') return;
        if (id === 'exit') process.exit(1);
        if (id === 'unsupported') return console.log('null');
        if (id === 'challenge') return console.log(JSON.stringify('verification'));
        process.stdout.write('{');
        setImmediate(() => console.log(JSON.stringify({id, snapshot}).slice(1)));
      });
    `]);
    try {
      const call = (id, signal) => child.extract(id, 'snapshot-' + id, 5000, signal);
      const first = call('first');
      assert.equal(child.retireIfIdle(), false);
      assert.equal(await call('busy'), null);
      assert.deepEqual(JSON.parse(await first), { id: 'first', snapshot: 'snapshot-first' });
      assert.equal(child.retireIfIdle(), true);
      assert.equal(child.retireIfIdle(), false);
      assert.equal(await call('unsupported'), null);
      assert.deepEqual(JSON.parse(await call('second')), { id: 'second', snapshot: 'snapshot-second' });
      const controller = new AbortController();
      const aborted = call('hang', controller.signal);
      controller.abort();
      assert.equal(await aborted, null);
      assert.equal(await call('exit'), null);
      assert.equal(await child.extract('hang', '', 30), null);
      assert.equal(JSON.parse(await call('last')).id, 'last');
      assert.equal(await call('challenge'), null);
      assert.ok(verificationDeadline('configured') > Date.now());
      assert.equal(verificationDeadline('guest'), 0);
    } finally {
      child.stop();
    }
  });

  test('offers a bounded combined request only for complete direct SIDX references', async () => {
    for (const version of [0, 1]) {
      const base = 8;
      const size = version ? 52 : 44;
      const index = base + size - 1;
      const range = base + '-' + index;
      const bytes = Buffer.alloc(index + 21);
      bytes.writeUInt32BE(size, base);
      bytes.write('sidx', base + 4);
      bytes[base + 8] = version;
      bytes.writeUInt32BE(2, base + (version ? 32 : 24));
      bytes.writeUInt16BE(1, index - 13);
      bytes.writeUInt32BE(18, index - 11);
      const url = 'https://example.test/first-' + version;
      const hint = async () => {
        captureStartupBytes(url, new Response(bytes, { status: 206, headers: {
          'content-type': 'video/mp4', 'content-range': 'bytes 0-' + (bytes.length - 1) + '/400',
        } }));
        await startupRange(url, 'bytes=0-1');
        return startupSegmentEnd(url, range);
      };
      let controller;
      const part = new ReadableStream({ start(c) { controller = c; } });
      captureStartupBytes(url, new Response(part, { status: 206, headers: {
        'content-type': 'audio/mp4', 'content-range': 'bytes 0-' + (bytes.length - 1) + '/400',
      } }));
      controller.enqueue(bytes.subarray(0, index + 1));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(startupSegmentEnd(url, range), index + 20);
      controller.close();
      assert.equal(await startupRange(url, 'bytes=0-1'), null);
      assert.equal(await hint(), index + 20);
      assert.equal(await startupSegmentEnd(url, '0-12'), null);
      assert.equal(await startupSegmentEnd(url, '8-99999'), null);
      assert.equal(await startupSegmentEnd(url + '-new', range), null);
      for (const invalidSize of [19, 0, 0x80000001]) {
        bytes.writeUInt32BE(invalidSize, index - 11);
        assert.equal(await hint(), null);
      }
      bytes.writeUInt32BE(18, index - 11);
      bytes[base + 8] = 2;
      assert.equal(await hint(), null);
    }
  });

  test('serves each complete requested range while the rest is in flight and isolates cancelled readers', { timeout: 2500 }, async () => {
    const url = 'https://example.test/slow-prefix';
    let body;
    captureStartupBytes(url, new Response(new ReadableStream({ start(c) { body = c; } }), {
      status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-15/80' },
    }));
    const abort = new AbortController();
    const cancelled = startupRange(url, 'bytes=4-9', abort.signal);
    const init = startupRange(url, 'bytes=0-3');
    let delivered = false;
    const index = startupRange(url, 'bytes=4-9').then(r => { delivered = true; return r; });
    body.enqueue(Buffer.from('abcdef'));
    assert.equal(await (await init).text(), 'abcd');
    abort.abort();
    assert.equal(await cancelled, null);
    assert.equal(delivered, false);
    body.enqueue(Buffer.from('ghij'));
    assert.equal(await (await index).text(), 'efghij');
    assert.equal(await (await startupRange(url, 'bytes=0-9')).text(), 'abcdefghij');
    const tail = startupRange(url, 'bytes=10-15');
    body.error(new Error('upstream closed'));
    assert.equal(await tail, null);
    assert.equal(await startupRange(url, 'bytes=0-1'), null);
  });

  test('shares only complete, bounded byte ranges from the same signed MP4 generation', async () => {
    const make = (range, body = 'abcdefgh', type = 'audio/mp4') => new Response(body, {
      status: 206, headers: { 'content-type': type, 'content-range': range },
    });
    const source = 'https://example.test/track?generation=1';
    captureStartupBytes(source, make('bytes 0-7/100'));
    for (const range of ['bytes=-2', 'bytes=0-', 'bytes=3-1', 'bytes=3-8', 'bytes=0-1,3-5']) {
      assert.equal(await startupRange(source, range), null);
    }
    assert.equal(await startupRange(source + '2', 'bytes=0-1'), null);
    const part = await startupRange(source, 'bytes=2-5');
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/100');
    assert.equal(part.headers.get('content-length'), '4');
    assert.equal(await part.text(), 'cdef');
    assert.equal(await (await startupRange(source, 'bytes=0-7')).text(), 'abcdefgh');
    for (const response of [make('bytes 2-9/100'), make('bytes 0-8/100'), make('bytes 0-7/6'),
      make('bytes 0-7/100', 'abcdefgh', 'text/plain'), make(`bytes 0-${PREFIX_BYTES}/999999`), new Response('error')]) {
      captureStartupBytes('invalid', response);
      assert.equal(await startupRange('invalid', 'bytes=0-1'), null);
    }
  });
});
