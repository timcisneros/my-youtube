import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { randomUUID } from 'node:crypto';
import { YTDLP_BIN, withYtdlpCookieSnapshot, ytdlpArgs } from '../../ytdlp.js';
import { isYouTubeCdnUrl } from '../../extractors.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import {
  withYtdlpSlot,
  fetchWithConnTimeout,
  PROXY_HEADERS,
  isClientGone,
  vttCache,
  VTT_CACHE_TTL,
  dedup,
} from './shared.js';
import { getCachedCaptions, extractFormats, waitForPlaybackDetails } from './extraction.js';
import { hasCaptionTracks } from '../../lib/extraction-richness.js';
import { runtimeConfig } from '../../lib/runtime-config.js';
import { useExpiringResource } from '../../lib/expiring-resource.js';
import type { ExtractionInfo } from '../../lib/ytdlp-extract.js';

const execFileAsync = promisify(execFile);
const MAX_VTT_BYTES = runtimeConfig.streaming.captionMaximumBytes;
const vttInflight = new Map<string, Promise<string | null>>();

function selectVttTrack(info, lang, isAuto) {
  const source = isAuto ? info.automatic_captions : info.subtitles;
  const tracks = source?.[lang];
  if (!Array.isArray(tracks)) return null;
  return tracks.find(track => track.ext === 'vtt' && typeof track.url === 'string') || null;
}

async function readBoundedVtt(response: Response) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_VTT_BYTES) {
    await response.body?.cancel('subtitle-too-large').catch(() => {});
    throw new Error('subtitle-too-large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_VTT_BYTES) {
      await reader.cancel('subtitle-too-large').catch(() => {});
      throw new Error('subtitle-too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), bytes).toString('utf8');
}

async function fetchVttDirect(info, lang, isAuto) {
  const track = selectVttTrack(info, lang, isAuto);
  if (!track?.url || !isYouTubeCdnUrl(track.url)) return null;
  const response = await fetchWithConnTimeout(track.url, {
    headers: PROXY_HEADERS,
    bodyIdleMs: 10_000,
    outboundPriority: 'interactive',
  }, 10_000);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const vtt = await readBoundedVtt(response);
  return vtt.startsWith('WEBVTT') ? vtt : null;
}

// yt-dlp fallback for unavailable or expired direct caption URLs.
async function fetchVttViaDlp(videoId, lang, isAuto) {
  const tmpBase = path.join(os.tmpdir(), `sub-${videoId}-${lang}-${randomUUID()}`);
  const subArgs = ['--skip-download', '--sub-format', 'vtt', '-o', tmpBase];
  if (isAuto) {
    subArgs.push('--write-auto-subs', '--sub-langs', lang);
  } else {
    subArgs.push('--write-subs', '--sub-langs', lang);
  }
  subArgs.push('--', videoId);

  try {
    return await withYtdlpSlot(async () => {
      await withYtdlpCookieSnapshot(ytdlpArgs(), args => execFileAsync(
        YTDLP_BIN, [...args, ...subArgs], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      ));
      const vttPath = `${tmpBase}.${lang}.vtt`;
      try {
        const stat = await fs.stat(vttPath);
        if (stat.size > MAX_VTT_BYTES) throw new Error('subtitle-too-large');
        const contents = await fs.readFile(vttPath);
        if (contents.byteLength > MAX_VTT_BYTES) throw new Error('subtitle-too-large');
        return contents.toString('utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      } finally {
        await fs.rm(vttPath, { force: true }).catch(() => {});
      }
    }, { priority: 'interactive' });
  } catch (e) {
    console.error(`[subtitles] yt-dlp failed for ${videoId}/${lang}:`, e.message);
    return null;
  }
}

async function fetchVtt(
  videoId,
  lang,
  isAuto,
  info,
  refreshInfo,
) {
  let currentInfo = info;
  let currentIsAuto = isAuto;
  let isLive = currentInfo.live_status === 'is_live' || currentInfo.is_live === true;
  const cacheKeyFor = (auto: boolean) => `v2:${videoId}:${auto ? 'auto' : 'manual'}:${lang}`;
  const cacheKey = cacheKeyFor(currentIsAuto);
  if (!isLive) {
    const cached = await vttCache.getAsync(cacheKey);
    if (cached) return cached.vtt;
  }

  return dedup(vttInflight, cacheKey, async () => {
    // Caption metadata and its signed VTT URL are one expiring generation.
    // Validate the parsed VTT result through the shared lifecycle so an empty,
    // rejected, or expired source forces exactly one metadata generation.
    const direct = await useExpiringResource<{ info: ExtractionInfo; isAuto: boolean }, string | null>({
      resolve: async ({ forceRefresh }) => {
        if (forceRefresh) {
          if (!refreshInfo) return null;
          currentInfo = await refreshInfo();
        }
        currentIsAuto = !currentInfo?.subtitles?.[lang];
        isLive = currentInfo.live_status === 'is_live' || currentInfo.is_live === true;
        return selectVttTrack(currentInfo, lang, currentIsAuto)
          ? { info: currentInfo, isAuto: currentIsAuto }
          : null;
      },
      use: async (resource, context) => {
        try {
          const value = await fetchVttDirect(resource.info, lang, resource.isAuto);
          incrementMetric('subtitle_fetches_total', {
            backend: context.refreshed ? 'direct_refresh' : 'direct',
            result: value ? 'success' : 'error',
          });
          return value;
        } catch (error) {
          incrementMetric('subtitle_fetches_total', {
            backend: context.refreshed ? 'direct_refresh' : 'direct',
            result: 'error',
          });
          throw error;
        }
      },
      shouldRefresh: value => !value,
      shouldRefreshError: () => true,
    }).catch(() => ({ value: null, resource: null }));
    let vtt = direct.value || null;
    if (direct.resource) currentIsAuto = direct.resource.isAuto;
    if (!vtt) {
      vtt = await fetchVttViaDlp(videoId, lang, currentIsAuto);
      incrementMetric('subtitle_fetches_total', { backend: 'yt_dlp', result: vtt ? 'success' : 'error' });
    }
    // Live VTT is a rolling window. Caching it as a completed transcript makes
    // captions stop at the point where the first request was made.
    if (vtt && !isLive) await vttCache.setAsync(cacheKeyFor(currentIsAuto), { vtt, expires: Date.now() + VTT_CACHE_TTL });
    return vtt;
  }, { name: 'stream_subtitles', maxEntries: 64 });
}

function listAvailableSubtitleTracks(info) {
  const subs = info.subtitles || {};
  const auto = info.automatic_captions || {};
  const displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
  const langs = [];
  const manualLangs = new Set();
  for (const lang of Object.keys(subs)) {
    if (lang === 'live_chat' || !subs[lang].some(t => t.ext === 'vtt')) continue;
    let name;
    try { name = displayNames.of(lang); } catch { name = lang; }
    langs.push({ lang, name, auto: false });
    manualLangs.add(lang);
  }
  // Compact results can retain both "<lang>-orig" and "<lang>" automatic
  // tracks. They are the same spoken-language captions to viewers, so expose
  // one entry per language — preferring the exact key over its -orig twin.
  const autoBaseLanguages = new Set();
  const autoKeys = Object.keys(auto).sort((a, b) => {
    const aOrig = /-orig$/i.test(a) ? 1 : 0;
    const bOrig = /-orig$/i.test(b) ? 1 : 0;
    return aOrig - bOrig;
  });
  for (const lang of autoKeys) {
    const baseLanguage = lang.replace(/-orig$/i, '');
    if (manualLangs.has(lang) || manualLangs.has(baseLanguage)) continue;
    if (autoBaseLanguages.has(baseLanguage)) continue;
    if (!Array.isArray(auto[lang]) || !auto[lang].some(t => t.ext === 'vtt')) continue;
    autoBaseLanguages.add(baseLanguage);
    let name;
    try { name = displayNames.of(baseLanguage); } catch { name = baseLanguage; }
    langs.push({ lang, name: `${name || baseLanguage} (auto)`, auto: true });
  }
  return langs;
}

function mountSubtitleRoutes(router) {
  // Subtitle VTT proxy — serves cached content or fetches the selected track.
  router.get('/:videoId/subtitles/:lang.vtt', async (req, res) => {
    try {
      const { videoId, lang } = req.params;
      if (!/^[a-zA-Z0-9_-]{1,20}$/.test(videoId) || !/^[a-zA-Z0-9_-]{1,20}$/.test(lang)) {
        return res.status(400).json({ error: 'Invalid parameters' });
      }

      // Check the completed-content cache first.
      // Prefer the compact extraction result's direct VTT URL; use yt-dlp only
      // when that URL is missing, invalid, or expired.
      await waitForPlaybackDetails(videoId);
      const info = getCachedCaptions(videoId) || await extractFormats(videoId, {
        priority: 'playback',
        preferCaptions: true,
      });
      const subs = info.subtitles || {};
      const isAuto = !subs[lang];
      const vtt = await fetchVtt(
        videoId,
        lang,
        isAuto,
        info,
        () => extractFormats(videoId, {
          priority: 'playback',
          forceRefresh: true,
          preferCaptions: true,
        }),
      );
      if (!vtt) return res.status(404).json({ error: 'Caption not available' });

      res.set('Content-Type', 'text/vtt; charset=utf-8');
      const isLive = info.live_status === 'is_live' || info.is_live === true;
      res.set('Cache-Control', isLive ? 'private, no-store' : 'private, max-age=3600');
      res.send(vtt);
    } catch (err) {
      if (isClientGone(err)) return;
      console.error('[subtitles] error:', err.message);
      if (!res.headersSent) res.status(502).end();
    }
  });

  // Subtitle listing — returns bounded manual and original-language automatic
  // tracks retained by the compact extraction result.
  router.get('/:videoId/subtitles', async (req, res) => {
    try {
      const { videoId } = req.params;
      if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
        return res.status(400).json({ error: 'Invalid video ID' });
      }
      const forceRefresh = req.query.refresh === '1';
      await waitForPlaybackDetails(videoId);
      const cachedInfo = getCachedCaptions(videoId);
      // The watch page refreshes this list after media extraction completes.
      // A passive lookup can reuse tracks without competing with playback for
      // an extraction slot.
      if (!forceRefresh && !hasCaptionTracks(cachedInfo)
        && (req.query.cacheOnly === '1' || ytdlpArgs().includes('--cookies'))) {
        res.set('Cache-Control', 'private, no-store');
        return res.json([]);
      }
      const info = forceRefresh || !hasCaptionTracks(cachedInfo)
        ? await extractFormats(videoId, {
          priority: 'playback',
          forceRefresh,
          preferCaptions: true,
        })
        : cachedInfo;
      res.json(listAvailableSubtitleTracks(info));
    } catch (err) {
      if (!res.headersSent) res.status(502).json({ error: 'Failed to list subtitles' });
    }
  });
}

export { listAvailableSubtitleTracks, mountSubtitleRoutes };
