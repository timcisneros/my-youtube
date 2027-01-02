import fs from 'fs';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import {
  fetchWithConnTimeout,
  isClientGone,
  formatCache,
  mpdCache,
  urlLookup,
  sanitizeHeaders,
  CACHE_TTL,
  streamRequestSignal,
} from './shared.js';
import { startupRange } from './startup-bytes.js';
import { buildMPD, completedQualities, hasCachedPlayback } from './mpd.js';
import { extractFormats } from './extraction.js';
import { extractionRichness, RICH_EXTRACTION } from '../../lib/extraction-richness.js';
import * as segmentCache from '../../lib/segment-cache.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import { recordMediaRejection } from '../../lib/playback-availability.js';
import { getDownloadedFormat, listDownloadedFormats } from '../../lib/download-files.js';
import { buildFixtureMPD, isPlayerFixtureVideo, serveFixtureFormat, serveFixtureProgressive, serveFixtureTemplatePart } from './player-fixture.js';
import { fetchExpiringHttpResource, isExpiredResourceStatus } from '../../lib/expiring-resource.js';

type DashResource = { url: string; headers: Record<string, string>; expires: number };

function mountDashRoutes(router) {
  const sourceGenerationUnavailable = (res, message) => {
    // The proxy already performed the one authoritative re-extraction. Tell
    // the player this representation generation cannot be repaired so it can
    // migrate providers immediately instead of retrying every range and
    // rendition against a healthy server.
    res.set('X-Stream-Source-Exhausted', 'dash-generation');
    res.set('Cache-Control', 'no-store');
    return res.status(410).json({ error: message });
  };

  // The player probes connectivity with HEAD while a request is stalled.
  // The stream router already checked the token. Never run the GET handler
  // for a probe: even a cancelled probe could evict or rebuild the manifest.
  router.head('/:videoId/dash.mpd', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.status(204).end();
  });

  // Read-only companion to a partial VOD manifest. Never start extraction
  // or invalidate a newer generation on a stale quality request.
  router.get('/:videoId/qualities.mpd', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const generation = String(req.query.generation || '');
    if (!/^[a-f0-9]{24}$/.test(generation)) return res.status(400).end();
    const known = Number(req.query.known || 0);
    if (!Number.isSafeInteger(known) || known < 0 || known > 32) return res.status(400).end();
    const data = await completedQualities(req.params.videoId, generation, known);
    if (!data) return res.status(204).end();
    res.set('Content-Type', 'application/dash+xml');
    return res.send(data);
  });

  // GET /api/stream/:videoId/dash.mpd
  router.get('/:videoId/dash.mpd', async (req, res) => {
    try {
      const { videoId } = req.params;
      if (isPlayerFixtureVideo(videoId)) {
        res.set('X-Stream-Via', 'fixture/dash');
        res.set('Content-Type', 'application/dash+xml');
        res.set('Cache-Control', 'no-store');
        return res.send(buildFixtureMPD(videoId, req.query));
      }
      // Only charge extraction admission after both worker-local and shared
      // caches miss. Otherwise a cluster handoff can reject cached playback.
      if (!await hasCachedPlayback(videoId) && req.app.extractionRateCheck && !await req.app.extractionRateCheck(req.ip, videoId)) {
        res.set('Retry-After', '60');
        return res.status(429).end('Extraction rate limit exceeded');
      }
      // Runtime recovery sends the cumulative set of exhausted source types.
      // Keep the older `fallback=non-hls` spelling for cached clients, while
      // making source selection explicit and extensible for every provider.
      const avoidedSources = new Set(String(req.query.avoid || '')
        .split(',')
        .map(value => value.trim().toLowerCase())
        .filter(value => value === 'hls' || value === 'dash' || value === 'progressive'));
      if (req.query.fallback === 'non-hls') avoidedSources.add('hls');
      const avoidHls = avoidedSources.has('hls');
      const avoidDash = avoidedSources.has('dash');
      const avoidProgressive = avoidedSources.has('progressive');
      const forceRefresh = Boolean(req.query.refresh) || avoidedSources.size > 0;
      if (forceRefresh && !(await formatCache.getAsync(videoId))?.data?._verificationRequired) {
        // Evict the generated result and extraction data. Existing URL entries
        // remain available to in-flight segments until the rebuilt manifest
        // publishes replacements or their short TTL expires.
        await Promise.all([
          mpdCache.deleteAsync(videoId),
          formatCache.deleteAsync(videoId),
        ]);
      }
      const result = await buildMPD(videoId, {
        forceRefresh,
        avoidHls,
        avoidDash,
        avoidProgressive,
      });
      if (!result) return res.status(404).json({ error: 'No suitable formats found' });

      if (typeof result === 'object' && result.unavailable) {
        if (result.retryAfterSeconds) {
          res.set('Retry-After', String(result.retryAfterSeconds));
          res.set('X-Stream-Extraction-Retry', '1');
          res.set('Cache-Control', 'no-store');
          return res.status(503).json({
            error: result.unavailable,
            ...(result.mediaPending ? { mediaReadySeconds: result.retryAfterSeconds } : {}),
            ...(result.verificationRequired ? { verificationRetrySeconds: result.retryAfterSeconds } : {}),
          });
        }
        return res.status(404).json({ error: result.unavailable, scheduledStart: result.scheduledStart });
      }

      // Include stream chain metadata in a response header for the player UI
      const cached = mpdCache.get(videoId);
      if (cached && cached.meta) {
        res.set('X-Stream-Via', cached.meta.via + '/' + cached.meta.playback);
      }
      const cachedFormats = formatCache.get(videoId) || await formatCache.getAsync(videoId);
      res.set(
        'X-Stream-Quality-Tier',
        cachedFormats && extractionRichness(cachedFormats.data) < RICH_EXTRACTION ? 'basic' : 'rich',
      );

      // HLS or progressive fallback
      if (typeof result === 'object' && (result.hls || result.progressive)) {
        return res.json(result);
      }

      // Tell the player the downloaded video height so it can pin ABR
      const itagHeight: Record<string, number> = {
        '160': 144, '133': 240, '134': 360, '135': 480, '136': 720,
        '137': 1080, '298': 720, '299': 1080, '264': 1440, '271': 1440,
        '313': 2160, '304': 720, '303': 1080, '308': 1440, '315': 2160,
        '330': 144, '331': 240, '332': 360, '333': 480, '334': 720,
        '335': 1080, '336': 1440, '337': 2160,
        '394': 144, '395': 240, '396': 360, '397': 480, '398': 720,
        '399': 1080, '400': 1440, '401': 2160, '571': 4320,
      };
      let dlHeight = 0;
      for (const entry of await listDownloadedFormats(videoId)) {
        const h = itagHeight[entry.formatId] || 0;
        if (h > dlHeight) dlHeight = h;
      }
      if (dlHeight > 0) {
        res.set('X-Downloaded-Height', String(dlHeight));
      }

      res.set('Content-Type', 'application/dash+xml');
      res.set('Cache-Control', result.includes('urn:my-youtube:pending-qualities') ? 'no-store' : 'private, max-age=300');
      res.send(result);
    } catch (err) {
      console.error('MPD generation failed:', err.message);
      res.status(502).json({ error: 'Failed to extract stream info' });
    }
  });

  router.get('/:videoId/progressive.mp4', (req, res) => {
    if (serveFixtureProgressive(req.params.videoId, req, res)) return;
    res.status(404).json({ error: 'Progressive fixture not found' });
  });

  const serveTemplateFixture = (req, res) => {
    const part = req.params.part || 'init';
    if (part && serveFixtureTemplatePart(req.params.videoId, req.params.formatId, part, req, res)) return;
    res.status(404).json({ error: 'Template fixture part not found' });
  };
  router.get('/:videoId/tmpl/:formatId/init', serveTemplateFixture);
  router.get('/:videoId/tmpl/:formatId/:kind/:part', serveTemplateFixture);

  // DASH format proxy — streams individual adaptive format by format_id
  router.get('/:videoId/fmt/:formatId', async (req, res) => {
    let segmentFlight: import('../../lib/segment-cache.js').SegmentFlight | null = null;
    try {
      const { videoId, formatId } = req.params;
      const sequence = typeof req.query.sq === 'string' ? req.query.sq : '';
      if (req.query.sq !== undefined && !/^\d{1,9}$/.test(sequence)) {
        return res.status(400).json({ error: 'Invalid live segment sequence' });
      }
      const segmentCacheFormatId = sequence ? `${formatId}@sq=${sequence}` : formatId;
      const requestSignal = streamRequestSignal(req, res);
      if (serveFixtureFormat(videoId, formatId, req, res)) return;

      // Serve from local download if available (instant, no YouTube round-trip)
      const downloaded = sequence ? null : await getDownloadedFormat(videoId, formatId);
      if (downloaded) {
        const audioItags = ['140', '141', '249', '250', '251'];
        const contentType = audioItags.includes(formatId) ? 'audio/mp4' : 'video/mp4';
        const rangeMatch = req.headers.range && (req.headers.range as string).match(/^bytes=(\d+)-(\d*)$/);
        if (rangeMatch) {
          const start = parseInt(rangeMatch[1], 10);
          const end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : downloaded.size - 1;
          if (start >= 0 && end >= start && end < downloaded.size) {
            res.status(206);
            res.set('Content-Type', contentType);
            res.set('Content-Length', String(end - start + 1));
            res.set('Content-Range', `bytes ${start}-${end}/${downloaded.size}`);
            res.set('Accept-Ranges', 'bytes');
            res.set('X-Segment-Cache', 'local');
            const stream = fs.createReadStream(downloaded.filePath, { start, end });
            return pipeline(stream, res).catch(() => {});
          }
        } else {
          res.status(200);
          res.set('Content-Type', contentType);
          res.set('Content-Length', String(downloaded.size));
          res.set('Accept-Ranges', 'bytes');
          res.set('X-Segment-Cache', 'local');
          const stream = fs.createReadStream(downloaded.filePath);
          return pipeline(stream, res).catch(() => {});
        }
      }

      // Only consult shared Redis after local storage and after this worker has
      // observed the same range before. This removes a remote command from the
      // common one-viewer segment path.
      if (segmentCache.shouldCheckSegment(videoId, segmentCacheFormatId, req.headers.range)) {
        const cached = await segmentCache.getSegment(videoId, segmentCacheFormatId, req.headers.range);
        if (cached) {
          res.status(cached.status);
          if (cached.contentType) res.set('Content-Type', cached.contentType);
          if (cached.contentRange) res.set('Content-Range', cached.contentRange);
          res.set('Content-Length', String(cached.contentLength));
          res.set('X-Segment-Cache', 'hit');
          return res.end(cached.data);
        }
      }

      const joinedFlight = segmentCache.joinSegmentFlight(videoId, segmentCacheFormatId, req.headers.range);
      if (joinedFlight?.leader) {
        segmentFlight = joinedFlight;
      } else if (joinedFlight) {
        const shared = await joinedFlight.promise;
        if (shared) {
          res.status(shared.status);
          if (shared.contentType) res.set('Content-Type', shared.contentType);
          if (shared.contentRange) res.set('Content-Range', shared.contentRange);
          res.set('Content-Length', String(shared.contentLength));
          res.set('Accept-Ranges', 'bytes');
          res.set('Access-Control-Allow-Origin', '*');
          res.set('X-Segment-Cache', 'collapsed');
          incrementMetric('segment_singleflight_responses_total', { result: 'shared' });
          return res.end(shared.data);
        }
        incrementMetric('segment_singleflight_responses_total', { result: 'fallback' });
      }

      const lookupKey = `${videoId}:${formatId}`;
      const resolveDashResource = async (forceRefresh: boolean) => {
        if (!forceRefresh) {
          const cached = await urlLookup.getAsync(lookupKey) as DashResource | undefined;
          if (cached && Date.now() < cached.expires) return cached;
          if (cached) await urlLookup.deleteAsync(lookupKey);
        }
        // A segment can land on a different worker than the manifest request.
        // Rehydrate the rich adaptive generation; a basic live extraction can
        // contain HLS only and cannot repair this DASH format ID.
        const info = await extractFormats(videoId, {
          priority: 'playback',
          forceRefresh: true,
          preferRich: true,
        });
        const fmt = (info.formats || []).find((f: { format_id }) => String(f.format_id) === String(formatId));
        if (!fmt?.url) return null;
        const resource: DashResource = {
          url: fmt.url,
          headers: sanitizeHeaders(fmt.http_headers),
          expires: Date.now() + CACHE_TTL,
        };
        await urlLookup.setAsync(lookupKey, resource);
        return resource;
      };
      let usedPrefix = false;
      const resolvedUpstream = await fetchExpiringHttpResource<DashResource>({
        resolve: ({ forceRefresh }) => resolveDashResource(forceRefresh),
        use: async resource => {
          if (!sequence && req.headers.range) {
            const prefix = await startupRange(resource.url, req.headers.range, requestSignal);
            if (prefix) {
              usedPrefix = true;
              return prefix;
            }
          }
          const headers: Record<string, string> = { ...resource.headers };
          if (req.headers.range) headers.Range = req.headers.range as string;
          const upstreamUrl = new URL(resource.url);
          if (sequence) upstreamUrl.searchParams.set('sq', sequence);
          return fetchWithConnTimeout(upstreamUrl.href, { headers, signal: requestSignal });
        },
        shouldRefreshResponse: response => {
          // A sequence-addressed live 404/416 means that the fragment is not
          // published (or has rolled out), not that its signed base expired.
          const expired = isExpiredResourceStatus(response.status, {
            includeNotFound: !sequence,
            includeRangeNotSatisfiable: !sequence,
          });
          if (expired) recordMediaRejection(response.status);
          return expired;
        },
        invalidate: async () => {
          await Promise.all([
            formatCache.deleteAsync(videoId),
            mpdCache.deleteAsync(videoId),
            urlLookup.deleteAsync(lookupKey),
          ]);
          for (const [key] of urlLookup) {
            if (key.startsWith(videoId + ':')) urlLookup.delete(key);
          }
        },
      });
      const upstream = resolvedUpstream.value;
      if (!upstream) {
        return sourceGenerationUnavailable(
          res,
          resolvedUpstream.refreshed
            ? 'Format generation is no longer available after refresh'
            : 'Format generation is no longer available',
        );
      }

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        if (sequence && (upstream.status === 404 || upstream.status === 416)) res.set('Retry-After', '1');
        else if (upstream.status >= 500) res.set('Retry-After', '2');
        return res.status(upstream.status).end();
      }

      res.status(upstream.status);
      if (upstream.headers.get('content-type')) res.set('Content-Type', upstream.headers.get('content-type'));
      if (upstream.headers.get('content-length')) res.set('Content-Length', upstream.headers.get('content-length'));
      if (upstream.headers.get('content-range')) res.set('Content-Range', upstream.headers.get('content-range'));
      if (upstream.headers.get('accept-ranges')) res.set('Accept-Ranges', upstream.headers.get('accept-ranges'));
      // Forward CDN cache headers so browsers can cache segments
      for (const h of ['cache-control', 'etag', 'last-modified', 'expires']) {
        if (upstream.headers.get(h)) res.set(h, upstream.headers.get(h));
      }
      res.set('Access-Control-Allow-Origin', '*');
      res.set('X-Segment-Cache', usedPrefix ? 'startup' : 'miss');

      const nodeStream = Readable.fromWeb(upstream.body, { highWaterMark: 256 * 1024 });
      const cl = parseInt(upstream.headers.get('content-length') || '0', 10);
      const isSmallSegment = cl > 0 && cl <= 2 * 1024 * 1024;
      const shouldCache = isSmallSegment && (joinedFlight
        ? segmentCache.isObservedSegmentHot(videoId, segmentCacheFormatId, req.headers.range)
        : segmentCache.shouldStoreSegment(videoId, segmentCacheFormatId, req.headers.range));
      const shouldCollect = isSmallSegment && (Boolean(segmentFlight) || shouldCache);
      const releaseCollection = shouldCollect ? segmentCache.reserveSegmentCollection(cl) : null;
      if (segmentFlight && !releaseCollection) segmentFlight.complete?.(null);

      if (releaseCollection) {
        const cacheBuffer = Buffer.allocUnsafe(cl);
        let cacheOffset = 0;
        let cacheValid = true;
        let collectionHandedOff = false;
        const collector = new Transform({
          transform(chunk, _enc, cb) {
            if (cacheValid && cacheOffset + chunk.length <= cacheBuffer.length) {
              chunk.copy(cacheBuffer, cacheOffset);
              cacheOffset += chunk.length;
            } else {
              cacheValid = false;
            }
            this.push(chunk);
            cb();
          },
          flush(cb) {
            if (cacheValid && cacheOffset === cacheBuffer.length) {
              const payload = {
                data: cacheBuffer,
                contentType: upstream.headers.get('content-type'),
                contentLength: cacheBuffer.length,
                contentRange: upstream.headers.get('content-range'),
                status: upstream.status,
              };
              segmentFlight?.complete?.(payload);
              if (shouldCache) {
                collectionHandedOff = true;
                void segmentCache.storeSegment(videoId, segmentCacheFormatId, req.headers.range, cacheBuffer, payload)
                  .catch(() => {})
                  .finally(releaseCollection);
              } else {
                releaseCollection();
              }
            }
            cb();
          }
        });
        try {
          await pipeline(nodeStream, collector, res);
        } finally {
          if (!collectionHandedOff) releaseCollection();
        }
      } else {
        await pipeline(nodeStream, res);
      }
    } catch (err) {
      if (err.name !== 'AbortError' && !isClientGone(err)) {
        console.error(`[fmt proxy] ${req.params.videoId}/${req.params.formatId}:`, err.message);
      }
      if (!res.headersSent) res.status(502).json({ error: 'Stream proxy failed' });
    } finally {
      segmentFlight?.complete?.(null);
    }
  });
}

export { mountDashRoutes };
