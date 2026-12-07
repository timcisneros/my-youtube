import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../public/sw-media-policy.js', import.meta.url), 'utf8');
const scope = { URL };
scope.self = scope;
vm.runInNewContext(source, scope, { filename: 'sw-media-policy.js' });
const { classify } = scope.ServiceWorkerMediaPolicy;

describe('service worker media policy', () => {
  it('classifies every media data-plane route with extracted identity', () => {
    const cases = [
      ['/api/stream/VIDEO1234567/dash.mpd?token=x', 'dash-manifest', 'VIDEO1234567', ''],
      ['/api/stream/VIDEO1234567/hls.m3u8', 'hls-playlist', 'VIDEO1234567', ''],
      ['/api/stream/VIDEO1234567/hls/audio.m3u8', 'hls-playlist', 'VIDEO1234567', ''],
      ['/api/stream/VIDEO1234567/hls-proxy?kind=segment', 'hls-proxy', 'VIDEO1234567', ''],
      ['/api/stream/VIDEO1234567/proxy/137', 'segment-proxy', 'VIDEO1234567', '137'],
      ['/api/stream/VIDEO1234567/fmt/140', 'format', 'VIDEO1234567', '140'],
      ['/api/stream/VIDEO1234567/poster', 'media-image', 'VIDEO1234567', ''],
    ];
    for (const [path, kind, videoId, formatId] of cases) {
      const policy = classify(`https://example.test${path}`);
      assert.equal(policy.kind, kind);
      assert.equal(policy.params.videoId, videoId);
      assert.equal(policy.params.formatId || '', formatId);
    }
  });

  it('keeps unrelated API and document requests outside media cache policy', () => {
    assert.equal(classify('https://example.test/api/comments').kind, 'api');
    assert.equal(classify('https://example.test/watch?v=VIDEO1234567').kind, 'other');
  });

  it('finds the same offline watch document for a video opened from Explore or Today', () => {
    const worker = {
      URL,
      self: { location: { origin: 'https://example.test' }, addEventListener() {} },
      importScripts() {},
    };
    const workerSource = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    vm.runInNewContext(workerSource, worker, { filename: 'sw.js' });
    assert.equal(
      worker.navigationCacheUrl('/watch?v=VIDEO123456&exploreSession=session-1&_offline=1'),
      'https://example.test/watch?v=VIDEO123456',
    );
    assert.equal(
      worker.navigationCacheUrl('/watch?v=VIDEO123456&todayCursor=feed-page&_offline=1'),
      'https://example.test/watch?v=VIDEO123456',
    );
  });
});
