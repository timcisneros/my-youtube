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
import { firstUsable } from '../lib/extraction-strategy.ts';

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
