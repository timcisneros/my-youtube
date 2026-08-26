import fs from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  fetchWithConnTimeout,
  sanitizeHeaders,
  isClientGone,
  formatCache,
  mpdCache,
  urlLookup,
  extractionInflight,
  CACHE_TTL,
  PROACTIVE_REFRESH_AGE,
  streamRequestSignal,
} from './shared.js';
import { extractFormats } from './extraction.js';
import { bgDownloads } from './downloads.js';
import { getDownloadedFormat } from '../../lib/download-files.js';

// Check worker-local memory first, then the shared cache on a cold worker.
async function resolveFormat(videoId, itag) {
  const lookup = await urlLookup.getAsync(`${videoId}:${itag}`);
  if (lookup) return { url: lookup.url, cdnHeaders: lookup.headers || {} };
  return null;
}

// Evict all caches for a videoId so the next extractFormats call fetches fresh data
async function evictVideoCache(videoId, itag) {
  const deletions = [
    formatCache.deleteAsync(videoId),
    mpdCache.deleteAsync(videoId),
  ];
  if (itag) deletions.push(urlLookup.deleteAsync(`${videoId}:${itag}`));
  // Remove only ephemeral upstream URL lookups. Durable downloads are
  // independent of signed CDN URL expiry and must never be deleted here.
  for (const [key] of urlLookup) {
    if (key.startsWith(videoId + ':')) urlLookup.delete(key);
  }
  await Promise.all(deletions);
}

// Parse "bytes=START-END" from Range header
function parseRange(rangeHeader) {
  const m = rangeHeader && rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
  if (!m) return null;
  return { start: parseInt(m[1], 10), end: m[2] ? parseInt(m[2], 10) : -1 };
}

function isDirectFormat(format) {
  return Boolean(format.url && (!format.protocol || format.protocol === 'https' || format.protocol === 'http'));
}

function isMuxedFormat(format) {
  return Boolean(
    format.vcodec && format.vcodec !== 'none'
    && format.acodec && format.acodec !== 'none',
  );
}

function isMp4Format(format) {
  return format.ext === 'mp4' || String(format.container || '').startsWith('mp4');
}

function isDiscordCompatibleFormat(format) {
  return isDirectFormat(format)
    && isMuxedFormat(format)
    && isMp4Format(format)
    && /^(?:avc|h264)/i.test(String(format.vcodec))
    && /^(?:mp4a|aac)/i.test(String(format.acodec));
}

function compareProgressiveFormats(a, b) {
  return (b.height || 0) - (a.height || 0)
    || (b.width || 0) - (a.width || 0)
    || (b.tbr || 0) - (a.tbr || 0);
}

function selectProgressiveFormat(formats, { strictCompatibility = false } = {}) {
  const muxed = formats.filter(format => isDirectFormat(format) && isMuxedFormat(format));
  const compatible = muxed.filter(isDiscordCompatibleFormat).sort(compareProgressiveFormats);
  if (strictCompatibility) {
    // YouTube's muxed MP4s top out at a modest resolution in normal cases. Cap
    // at 720p where possible so link unfurlers do not fetch an unnecessarily
    // large file, while retaining a lower-resolution fallback.
    return compatible.find(format => (format.height || 0) <= 720) || compatible.at(-1) || null;
  }
  const mp4 = muxed.filter(isMp4Format).sort(compareProgressiveFormats);
  return compatible[0] || mp4[0] || muxed.sort(compareProgressiveFormats)[0] || null;
}

async function serveProgressiveVideo(req, res, options: {
  strictCompatibility?: boolean;
  publicShare?: boolean;
} = {}) {
  const { videoId } = req.params;
  const resolveSelectedFormat = async (forceRefresh = false) => {
    const info = await extractFormats(videoId, { priority: 'playback', forceRefresh });
    return selectProgressiveFormat(info.formats || [], options);
  };

  let fmt = await resolveSelectedFormat();
  if (!fmt || !fmt.url) {
    const message = options.strictCompatibility
      ? 'No H.264/AAC progressive MP4 is available for this video'
      : 'No progressive format';
    return res.status(404).json({ error: message });
  }

  const requestSignal = streamRequestSignal(req, res);
  const requestUpstream = format => {
    const headers = { ...sanitizeHeaders(format.http_headers) };
    if (req.headers.range) headers['Range'] = req.headers.range;
    return fetchWithConnTimeout(format.url, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      signal: requestSignal,
    });
  };

  let upstream = await requestUpstream(fmt);
  if (upstream.status === 403 || upstream.status === 410) {
    await upstream.body?.cancel().catch(() => {});
    await evictVideoCache(videoId, String(fmt.format_id || ''));
    fmt = await resolveSelectedFormat(true);
    if (!fmt || !fmt.url) return res.status(404).json({ error: 'Progressive format unavailable after refresh' });
    upstream = await requestUpstream(fmt);
  }

  if (upstream.status === 416) {
    res.status(416);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.set('Content-Range', contentRange);
    await upstream.body?.cancel().catch(() => {});
    return res.end();
  }
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return res.status(502).end('Upstream media unavailable');
  }

  res.status(upstream.status);
  const forwardedHeaders = ['content-length', 'content-range', 'accept-ranges'];
  if (!options.strictCompatibility) forwardedHeaders.push('content-type');
  for (const header of forwardedHeaders) {
    const value = upstream.headers.get(header);
    if (value) res.set(header, value);
  }
  res.set('Accept-Ranges', 'bytes');
  res.set('Vary', 'Range');
  if (options.strictCompatibility) res.type('video/mp4');
  if (options.publicShare) {
    res.set('Cache-Control', 'public, max-age=3600, stale-if-error=86400');
    res.set('Content-Disposition', `inline; filename="${videoId}.mp4"`);
  }

  if (req.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    return res.end();
  }
  const nodeStream = Readable.fromWeb(upstream.body);
  await pipeline(nodeStream, res);
}

function mountProxyRoutes(router) {
  // GET /api/stream/:videoId/progressive — serve best muxed MP4 for native playback fallback
  router.get('/:videoId/progressive', async (req, res) => {
    try {
      await serveProgressiveVideo(req, res);
    } catch (err) {
      if (isClientGone(err)) return;
      console.error('[progressive] error:', err.message);
      if (!res.headersSent) res.status(502).end();
    }
  });

  // GET /api/stream/:videoId/proxy/:itag
  router.get('/:videoId/proxy/:itag', async (req, res) => {
    try {
      const { videoId, itag } = req.params;
      const requestSignal = streamRequestSignal(req, res);

      // Resolve format URL + CDN headers (cached or fresh)
      let fmtUrl, cdnHeaders = {};
      const resolved = await resolveFormat(videoId, itag);
      if (resolved) {
        fmtUrl = resolved.url;
        cdnHeaders = resolved.cdnHeaders;

        // Proactive refresh: if cache entry is old, trigger background re-extraction
        const cacheEntry = formatCache.get(videoId);
        if (cacheEntry) {
          const age = (cacheEntry.expires - Date.now());
          // age is time remaining; if less than (TTL - PROACTIVE_REFRESH_AGE) remains, it's old
          if (age < CACHE_TTL - PROACTIVE_REFRESH_AGE && !extractionInflight.has(videoId)) {
            formatCache.delete(videoId);
            extractFormats(videoId).catch(err => console.warn(`[proactive-refresh ${videoId}]`, err.message));
          }
        }
      } else {
        const info = await extractFormats(videoId);
        const fmt = (info.formats || []).find(f => String(f.format_id) === String(itag));
        if (!fmt || !fmt.url) return res.status(404).json({ error: 'Format not found' });
        fmtUrl = fmt.url;
        cdnHeaders = sanitizeHeaders(fmt.http_headers);
      }

      // Check if requested bytes are available from background download cache
      const range = parseRange(req.headers.range);
      const bg = bgDownloads.get(`${videoId}:${itag}`);
      const downloaded = bg && bg.done
        ? { filePath: bg.filePath, size: bg.bytesDownloaded }
        : await getDownloadedFormat(videoId, itag);
      if (downloaded && range && range.start >= 0) {
        const effectiveEnd = range.end >= 0 ? range.end : downloaded.size - 1;
        if (effectiveEnd < downloaded.size && range.start <= effectiveEnd) {
          const slice = effectiveEnd - range.start + 1;
          res.status(206);
          res.set('Content-Type', 'application/octet-stream');
          res.set('Content-Length', String(slice));
          res.set('Content-Range', `bytes ${range.start}-${effectiveEnd}/${downloaded.size}`);
          res.set('Accept-Ranges', 'bytes');
          res.set('Cache-Control', 'private, max-age=3600');
          res.set('Vary', 'Range');
          const stream = fs.createReadStream(downloaded.filePath, { start: range.start, end: effectiveEnd });
          return pipeline(stream, res);
        }
      }

      const headers = { ...cdnHeaders };
      if (req.headers.range) {
        headers['Range'] = req.headers.range;
      }

      let upstream = await fetchWithConnTimeout(fmtUrl, { headers, signal: requestSignal });

      // If YouTube CDN rejected the URL (expired/throttled), evict caches and retry once
      // Circuit breaker: deduplicate re-extraction when many users hit the same expired URL
      if (upstream.status === 403 || upstream.status === 410) {
        await upstream.body?.cancel().catch(() => {});
        await evictVideoCache(videoId, String(itag));
        const info = await extractFormats(videoId, {
          priority: 'playback',
          forceRefresh: true,
        });
        const fmt = (info.formats || []).find(f => String(f.format_id) === String(itag));
        if (!fmt || !fmt.url) return res.status(404).json({ error: 'Format not found after refresh' });
        fmtUrl = fmt.url;
        cdnHeaders = sanitizeHeaders(fmt.http_headers);
        await urlLookup.setAsync(`${videoId}:${itag}`, { url: fmtUrl, headers: cdnHeaders, expires: Date.now() + CACHE_TTL });
        upstream = await fetchWithConnTimeout(fmtUrl, {
          headers: { ...cdnHeaders, ...(req.headers.range ? { Range: req.headers.range } : {}) },
          signal: requestSignal,
        });
      }

      res.status(upstream.status);
      const fwd = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
      for (const h of fwd) {
        const val = upstream.headers.get(h);
        if (val) res.set(h, val);
      }
      res.set('Accept-Ranges', 'bytes');
      res.set('Cache-Control', 'private, max-age=3600');
      res.set('Vary', 'Range');

      const nodeStream = Readable.fromWeb(upstream.body);
      await pipeline(nodeStream, res);
    } catch (err) {
      if (isClientGone(err)) return;
      console.error('Proxy error:', err.message);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Proxy failed' });
      }
    }
  });
}

export { mountProxyRoutes, selectProgressiveFormat, serveProgressiveVideo };
