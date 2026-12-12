import type { RequestHandler } from 'express';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { publisherBroadcast, publisherRoot } from '../../lib/publisher-live.js';

// Only the operator's local HLS output belongs here. No user-supplied paths,
// external origins, key servers, redirects, or upstream credentials.
const fileName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,180}\.(?:m3u8|ts|m4s|mp4)$/;
const maxPlaylistBytes = 1024 * 1024;

function localPlaylist(body: string, modified: number, prefix: string, token: string) {
  const lines = body.split(/\r?\n/).map(line => line.trim());
  if (lines[0] !== '#EXTM3U' || lines.includes('#EXT-X-ENDLIST')) throw new Error('Not live');
  const master = lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'));
  if (!master) {
    const duration = Number(body.match(/^#EXT-X-TARGETDURATION:(\d+)\s*$/m)?.[1]);
    if (!Number.isSafeInteger(duration) || duration <= 0 || Date.now() - modified > duration * 3_000) throw new Error('Stale playlist');
  }
  function localUrl(name: string) {
    if (!fileName.test(name)) throw new Error('Invalid feed reference');
    return prefix + name + '?token=' + encodeURIComponent(token);
  }
  let entries = 0;
  const playlist = lines.map(line => {
    if (!line) return '';
    if (!line.startsWith('#')) {
      entries++;
      if (line.endsWith('.m3u8') !== master) throw new Error('Unexpected feed reference');
      return localUrl(line);
    }
    if (/^#EXT-X-(MEDIA|MAP):/.test(line)) {
      if (/BYTERANGE\s*=/i.test(line)) throw new Error('Unsupported byte range');
      const references = line.match(/URI\s*=/gi) || [];
      const attribute = line.match(/[:,]URI="([^"]+)"(?:,|$)/);
      if (!references.length && line.startsWith('#EXT-X-MEDIA:')) return line;
      if (references.length !== 1 || !attribute) throw new Error('Invalid feed attribute');
      return line.replace(`URI="${attribute[1]}"`, `URI="${localUrl(attribute[1])}"`);
    }
    if (/^#EXT-X-(?:KEY|SESSION-KEY|DEFINE|CONTENT-STEERING|BYTERANGE):|URI\s*=/i.test(line)) {
      throw new Error('Unsupported feed directive');
    }
    return line;
  });
  if (!entries) throw new Error('Empty playlist');
  return playlist.join('\n');
}

// Mounted after the common video ID and stream token checks. A catalog entry
// owns its whole media namespace, including prefetch and recovery requests.
export const servePublisherLive: RequestHandler = async (req, res, next) => {
  const videoId = String(req.params.videoId);
  if (!publisherBroadcast(videoId)) return next();
  res.set('Cache-Control', 'private, no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
  if (req.path === '/prefetch') return res.status(204).end();
  const prefix = `/api/stream/${videoId}/publisher/`;
  if (req.path === '/dash.mpd') {
    const url = prefix + 'index.m3u8';
    res.set('X-Stream-Via', 'publisher/hls');
    return res.json({
      source: { type: 'hls', url, mimeType: 'application/x-mpegurl', via: 'publisher' },
      hls: url, via: 'publisher',
    });
  }
  const name = req.path.slice('/publisher/'.length);
  if (!req.path.startsWith('/publisher/') || !fileName.test(name)) return res.status(404).end();
  const directory = path.join(publisherRoot, videoId);
  const playlist = name.endsWith('.m3u8');
  try {
    if (!(await lstat(directory)).isDirectory()) return res.status(404).end();
    const file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size) throw new Error('Unavailable feed resource');
      if (playlist) {
        if (stat.size > maxPlaylistBytes) throw new Error('Oversized playlist');
        const body = await file.readFile('utf8');
        const manifest = localPlaylist(body, stat.mtimeMs, prefix, String(req.query.token));
        return res.type('application/vnd.apple.mpegurl').send(manifest);
      }
      res.type(name.endsWith('.ts') ? 'video/mp2t' : 'video/mp4');
      res.set('Content-Length', String(stat.size));
      if (req.method === 'HEAD') return res.end();
      await pipeline(file.createReadStream(), res);
    } finally {
      await file.close();
    }
  } catch {
    if (res.headersSent || res.destroyed) return;
    if (playlist) return res.status(503).json({ error: 'Publisher feed unavailable' });
    return res.status(404).end();
  }
};
