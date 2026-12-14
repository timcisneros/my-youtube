import { operationalEnvironment } from '../../lib/runtime-config.js';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { Response as ExpressResponse } from 'express';
import { isYouTubeCdnUrl } from '../../extractors.js';
import { isTransientUpstreamError } from '../../lib/bounded-fetch.js';
import {
  appendHlsReloadParams,
  rewriteHlsManifest,
  trimLiveHlsManifest,
} from '../../lib/hls-manifest.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import { fetchExpiringHttpResource, isExpiredResourceStatus } from '../../lib/expiring-resource.js';
import {
  fetchWithConnTimeout,
  sanitizeHeaders,
  isClientGone,
  formatCache,
  mpdCache,
  hlsCache,
  CACHE_TTL,
  selectBestHlsFormat,
  streamRequestSignal,
} from './shared.js';
import { extractFormats } from './extraction.js';
import {
  buildFixtureHlsMaster,
  buildFixtureHlsMedia,
  isPlayerFixtureVideo,
  serveFixtureEncryptedHlsSegment,
  serveFixtureHlsKey,
  serveFixtureTsSegment,
} from './player-fixture.js';

const MAX_HLS_MANIFEST_BYTES = Math.max(64 * 1024, Number(operationalEnvironment.MAX_HLS_MANIFEST_BYTES) || 8 * 1024 * 1024);
// HLS is the fast compatibility fallback while the sequence-addressed DASH
// source owns full-history DVR. Older HLS fragments embed per-segment metadata
// that cannot safely be synthesized for the entire broadcast, so bound this
// fallback to the recent range whose signed template remains valid.
const LIVE_HLS_MAX_DVR_SEGMENTS = Math.max(12, Math.min(
  360,
  Number(operationalEnvironment.LIVE_HLS_MAX_DVR_SEGMENTS) || 360,
));

type HlsEntry = { url: string; headers: Record<string, string>; expires: number };

async function refreshHlsEntryWithOptions(videoId, forceRefresh) {
  const info = await extractFormats(videoId, { priority: 'playback', forceRefresh });
  const hlsFmt = selectBestHlsFormat(info.formats || [], info.language);
  if (!hlsFmt) return null;
  const entry = { url: hlsFmt.manifest_url || hlsFmt.url, headers: sanitizeHeaders(hlsFmt.http_headers), expires: Date.now() + CACHE_TTL };
  await hlsCache.setAsync(videoId, entry);
  return entry;
}

async function refreshHlsEntry(videoId) {
  return refreshHlsEntryWithOptions(videoId, false);
}

async function forceRefreshHlsEntry(videoId) {
  return refreshHlsEntryWithOptions(videoId, true);
}

async function readBoundedHlsManifest(response: Response) {
  const declaredBytes = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_HLS_MANIFEST_BYTES) {
    await response.body?.cancel('hls-manifest-too-large').catch(() => {});
    throw new Error('hls-manifest-too-large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_HLS_MANIFEST_BYTES) {
      await reader.cancel('hls-manifest-too-large').catch(() => {});
      throw new Error('hls-manifest-too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
}

function sendHlsError(res: ExpressResponse, status: number, upstream: boolean) {
  if (upstream && status >= 500) {
    res.set('X-Stream-Upstream-Error', '1');
    res.set('Retry-After', '2');
  }
  return res.status(status).end();
}

function mountHlsRoutes(router) {
  // HLS manifest proxy — rewrites segment URLs to go through our proxy
  router.get('/:videoId/hls.m3u8', async (req, res) => {
    try {
      const { videoId } = req.params;
      const requestSignal = streamRequestSignal(req, res);
      if (isPlayerFixtureVideo(videoId)) {
        res.set('Content-Type', 'application/vnd.apple.mpegurl');
        res.set('Cache-Control', 'no-store');
        return res.send(buildFixtureHlsMaster(videoId, req.query));
      }
      const resolved = await fetchExpiringHttpResource<HlsEntry>({
        resolve: async ({ forceRefresh }) => {
          if (forceRefresh) return forceRefreshHlsEntry(videoId);
          const cached = await hlsCache.getAsync(videoId) as HlsEntry | undefined;
          return cached && Date.now() < cached.expires ? cached : refreshHlsEntry(videoId);
        },
        use: entry => fetchWithConnTimeout(entry.url, {
          headers: entry.headers,
          outboundPriority: 'interactive',
          signal: requestSignal,
        }),
        invalidate: async () => {
          await Promise.all([
            hlsCache.deleteAsync(videoId),
            formatCache.deleteAsync(videoId),
            mpdCache.deleteAsync(videoId),
          ]);
        },
      });
      const entry = resolved.resource;
      const upstream = resolved.value;
      if (!entry || !upstream) return res.status(404).json({ error: 'HLS not available' });

      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return sendHlsError(res, upstream.status, true);
      }
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      let body = await readBoundedHlsManifest(upstream);
      body = rewriteHlsManifest(body, videoId, entry.url, token);
      incrementMetric('hls_manifests_total', { kind: 'master', live: body.includes('#EXT-X-ENDLIST') ? 'false' : 'unknown' });
      res.set('Content-Type', 'application/vnd.apple.mpegurl');
      res.set('Cache-Control', 'no-cache');
      res.send(body);
    } catch (err) {
      if (!res.headersSent) sendHlsError(res, 502, isTransientUpstreamError(err));
    }
  });

  router.get('/:videoId/hls/:formatId.m3u8', (req, res) => {
    const { videoId, formatId } = req.params;
    if (!isPlayerFixtureVideo(videoId)) {
      return res.status(404).json({ error: 'HLS fixture not found' });
    }
    const body = buildFixtureHlsMedia(videoId, formatId, req.query);
    if (!body) return res.status(404).json({ error: 'HLS fixture format not found' });
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');
    res.send(body);
  });

  router.get('/:videoId/hls-ts/:formatId.ts', (req, res) => {
    const { videoId, formatId } = req.params;
    if (!serveFixtureTsSegment(videoId, formatId, req, res)) {
      return res.status(404).json({ error: 'HLS fixture TS not found' });
    }
  });

  router.get('/:videoId/hls-ts-raw/:formatId', (req, res) => {
    const { videoId, formatId } = req.params;
    if (!serveFixtureTsSegment(videoId, formatId, req, res)) {
      return res.status(404).json({ error: 'HLS fixture TS not found' });
    }
  });

  router.get('/:videoId/hls-key/:keyId.key', (req, res) => {
    const { videoId, keyId } = req.params;
    if (!serveFixtureHlsKey(videoId, keyId, req, res)) {
      return res.status(404).json({ error: 'HLS fixture key not found' });
    }
  });

  router.get('/:videoId/hls-aes/:formatId/:segmentId.bin', (req, res) => {
    const { videoId, formatId, segmentId } = req.params;
    if (!serveFixtureEncryptedHlsSegment(videoId, formatId, segmentId, req, res)) {
      return res.status(404).json({ error: 'HLS encrypted fixture segment not found' });
    }
  });

  router.get('/:videoId/hls-aes/:formatId/:segmentId.ts', (req, res) => {
    const { videoId, formatId, segmentId } = req.params;
    if (!serveFixtureEncryptedHlsSegment(videoId, formatId, segmentId, req, res)) {
      return res.status(404).json({ error: 'HLS encrypted fixture segment not found' });
    }
  });

  // HLS segment/sub-manifest proxy — use query param since encoded URLs are too long for path params
  router.get('/:videoId/hls-proxy', async (req, res) => {
    try {
      const { videoId } = req.params;
      const requestSignal = streamRequestSignal(req, res);
      const url = req.query.u;
      if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) return res.status(400).end();
      // SSRF protection: only allow YouTube/Google video CDN domains
      if (!isYouTubeCdnUrl(url)) {
        return res.status(403).end('Forbidden: domain not allowed');
      }
      const entry = await hlsCache.getAsync(videoId);
      const headers = entry ? { ...entry.headers } : {};
      if (req.headers.range) headers.Range = req.headers.range;
      const upstreamUrl = appendHlsReloadParams(url, req.query);
      let upstream = await fetchWithConnTimeout(upstreamUrl, { headers, signal: requestSignal });

      // If the segment URL expired, invalidate caches so the next manifest
      // request (from Shaka's HLS parser) triggers a fresh extraction via
      // the /hls.m3u8 route.  Return 410 to signal Shaka that this URL is
      // permanently gone — it will re-fetch the manifest and get new segment URLs.
      if (isExpiredResourceStatus(upstream.status)) {
        await upstream.body?.cancel().catch(() => {});
        await Promise.all([
          hlsCache.deleteAsync(videoId),
          formatCache.deleteAsync(videoId),
          mpdCache.deleteAsync(videoId),
        ]);
        // Pre-warm: trigger extraction so next manifest fetch is instant
        extractFormats(videoId, { priority: 'playback', forceRefresh: true })
          .catch(err => console.warn(`[pre-warm ${videoId}]`, err.message));
        return res.status(410).end();
      }

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        return sendHlsError(res, upstream.status, true);
      }
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type');
      if (ct) res.set('Content-Type', ct);
      for (const h of ['content-length', 'content-range', 'accept-ranges']) {
        if (upstream.headers.get(h)) res.set(h, upstream.headers.get(h));
      }
      // If it's a sub-manifest, rewrite URLs too (check content-type only, not URL path)
      if (ct && ct.includes('mpegurl')) {
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        let body = await readBoundedHlsManifest(upstream);
        const live = !body.includes('#EXT-X-ENDLIST');
        if (live) {
          // HLS is a compatibility source. Only publish segment URLs actually
          // signed by the upstream playlist; full DVR belongs to the probed
          // sequence-addressed DASH source.
          body = trimLiveHlsManifest(body, LIVE_HLS_MAX_DVR_SEGMENTS);
        }
        body = rewriteHlsManifest(body, req.params.videoId, url, token);
        incrementMetric('hls_manifests_total', { kind: 'media', live: String(live) });
        res.set('Content-Type', 'application/vnd.apple.mpegurl');
        res.set('Cache-Control', 'private, no-cache');
        res.set('X-HLS-Playlist', live ? 'live' : 'vod');
        res.send(body);
      } else {
        const nodeStream = Readable.fromWeb(upstream.body);
        await pipeline(nodeStream, res);
      }
    } catch (err) {
      if (isClientGone(err)) return;
      console.error('[hls-proxy] error:', err.message);
      if (!res.headersSent) sendHlsError(res, 502, isTransientUpstreamError(err));
    }
  });
}

export { mountHlsRoutes, readBoundedHlsManifest };
