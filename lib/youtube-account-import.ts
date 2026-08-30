import { operationalEnvironment } from './runtime-config.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parseEmbeddedJsonBuffer, parseJsonBuffer } from './upstream-parser.js';
import { resolveYtdlpBin, ytdlpBaseArgs } from '../ytdlp.js';
import type { DatabaseAPI } from '../types.js';

const execFileAsync = promisify(execFile);
const MAX_IMPORTED_PLAYLISTS = 200;
const MAX_IMPORTED_PLAYLIST_ITEMS = 5_000;
const PLAYLIST_IMPORT_CONCURRENCY = Math.min(4, Math.max(1,
  Number(operationalEnvironment.PLAYLIST_IMPORT_CONCURRENCY) || 3));
const PLAYLIST_IMPORT_FRESH_MS = Math.max(60_000,
  Number(operationalEnvironment.PLAYLIST_IMPORT_FRESH_MS) || 6 * 60 * 60_000);
const SYSTEM_PLAYLIST_IMPORT_FRESH_MS = Math.max(60_000,
  Number(operationalEnvironment.SYSTEM_PLAYLIST_IMPORT_FRESH_MS) || 5 * 60_000);
const WATCH_LATER_SOURCE_ID = 'WL';
const LIKED_SOURCE_ID = 'LL';
const IMPORTED_LIKED_PLAYLIST_ID = 'local_liked_videos';

type PlaylistReference = { playlistId: string; title: string };
type ImportedVideo = { videoId: string; title: string; channelTitle: string; channelId: string };
type PlaylistSnapshot = PlaylistReference & { videos: ImportedVideo[] };

function localIdForSourcePlaylist(playlistId: string) {
  return playlistId === WATCH_LATER_SOURCE_ID
    ? 'local_watch_later'
    : playlistId === LIKED_SOURCE_ID
      ? IMPORTED_LIKED_PLAYLIST_ID
      : playlistId;
}

function shouldRefreshImportedPlaylist(
  saved: { playlist_type?: string; updated_at?: string } | undefined,
  now = Date.now(),
  maxAgeMs = PLAYLIST_IMPORT_FRESH_MS,
) {
  if (!saved || (saved.playlist_type !== 'local' && saved.playlist_type !== 'imported')) return true;
  const updatedAt = Date.parse(saved.updated_at || '');
  return !Number.isFinite(updatedAt) || now - updatedAt >= maxAgeMs;
}

function canonicalPlaylistReference(playlistId: string, title: string): PlaylistReference {
  const normalizedTitle = title.trim().toLowerCase();
  if (playlistId === 'VLWL' || normalizedTitle === 'watch later') {
    return { playlistId: WATCH_LATER_SOURCE_ID, title: 'Watch later' };
  }
  if (playlistId === 'VLLL' || normalizedTitle === 'liked videos') {
    return { playlistId: LIKED_SOURCE_ID, title: 'Liked videos' };
  }
  return { playlistId, title: title || 'Playlist' };
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const obj = value as Record<string, unknown>;
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (typeof obj.content === 'string') return obj.content;
  return Array.isArray(obj.runs) ? obj.runs.map(run => (
    run && typeof run === 'object' && typeof (run as Record<string, unknown>).text === 'string'
      ? String((run as Record<string, unknown>).text) : ''
  )).join('') : '';
}

function parsePlaylistLibrary(data: unknown): PlaylistReference[] {
  const found = new Map<string, PlaylistReference>();
  const pending = [data];
  while (pending.length > 0 && found.size < MAX_IMPORTED_PLAYLISTS) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const value of node) pending.push(value);
      continue;
    }
    const obj = node as Record<string, unknown>;
    for (const key of ['playlistRenderer', 'gridPlaylistRenderer']) {
      const value = obj[key];
      if (!value || typeof value !== 'object') continue;
      const renderer = value as Record<string, unknown>;
      const playlistId = typeof renderer.playlistId === 'string' ? renderer.playlistId : '';
      if (/^[A-Za-z0-9_-]{2,128}$/.test(playlistId) && !found.has(playlistId)) {
        const reference = canonicalPlaylistReference(playlistId, textValue(renderer.title));
        if (!found.has(reference.playlistId)) found.set(reference.playlistId, reference);
      }
    }
    const lockup = obj.lockupViewModel;
    if (lockup && typeof lockup === 'object') {
      const renderer = lockup as Record<string, unknown>;
      const playlistId = typeof renderer.contentId === 'string' ? renderer.contentId : '';
      const contentType = String(renderer.contentType || '');
      const metadata = renderer.metadata && typeof renderer.metadata === 'object'
        ? (renderer.metadata as Record<string, unknown>).lockupMetadataViewModel : null;
      const title = metadata && typeof metadata === 'object'
        ? textValue((metadata as Record<string, unknown>).title) : '';
      if (!/VIDEO/.test(contentType) && /^[A-Za-z0-9_-]{2,128}$/.test(playlistId) && !found.has(playlistId)) {
        const reference = canonicalPlaylistReference(playlistId, title);
        if (!found.has(reference.playlistId)) found.set(reference.playlistId, reference);
      }
    }
    for (const value of Object.values(obj)) pending.push(value);
  }
  return [...found.values()];
}

function parseFlatPlaylist(data: unknown, fallback: PlaylistReference): PlaylistSnapshot {
  const root = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  const entries = Array.isArray(root.entries) ? root.entries : [];
  const videos: ImportedVideo[] = [];
  const seen = new Set<string>();
  for (const raw of entries.slice(0, MAX_IMPORTED_PLAYLIST_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const videoId = String(item.id || item.url || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || seen.has(videoId)) continue;
    seen.add(videoId);
    videos.push({
      videoId,
      title: String(item.title || videoId).slice(0, 500),
      channelTitle: String(item.channel || item.uploader || '').slice(0, 300),
      channelId: String(item.channel_id || item.uploader_id || '').slice(0, 128),
    });
  }
  return {
    playlistId: fallback.playlistId,
    title: String(root.title || fallback.title || 'Playlist').slice(0, 300),
    videos,
  };
}

function importedLocalPlaylistId(sourcePlaylistId: string) {
  const direct = `local_import_${sourcePlaylistId}`;
  if (/^local_[A-Za-z0-9_-]{8,64}$/.test(direct)) return direct;
  return `local_import_${createHash('sha256').update(sourcePlaylistId).digest('base64url').slice(0, 32)}`;
}

async function fetchPlaylistReferences(cookiePath: string) {
  const { stdout } = await execFileAsync('curl', [
    '-sS', '-L', '--compressed', '-b', cookiePath,
    '-H', 'User-Agent: Mozilla/5.0', '-H', 'Accept-Language: *',
    '--max-time', '20', 'https://www.youtube.com/feed/playlists',
  ], { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024 });
  const data = await parseEmbeddedJsonBuffer(stdout, 'ytInitialData');
  return parsePlaylistLibrary(data);
}

async function fetchPlaylistSnapshot(cookiePath: string, reference: PlaylistReference) {
  const { stdout } = await execFileAsync(resolveYtdlpBin(), [
    ...ytdlpBaseArgs(), '--cookies', cookiePath, '--flat-playlist', '--dump-single-json',
    '--playlist-end', String(MAX_IMPORTED_PLAYLIST_ITEMS), '--skip-download', '--',
    `https://www.youtube.com/playlist?list=${encodeURIComponent(reference.playlistId)}`,
  ], { encoding: 'buffer', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  return parseFlatPlaylist(await parseJsonBuffer(stdout), reference);
}

type AccountImportDatabase = Pick<DatabaseAPI,
  | 'getSavedPlaylists'
  | 'replaceLocalPlaylistItems'
  | 'savePlaylist'
  | 'unsavePlaylist'
>;

async function importYouTubePlaylists(
  database: AccountImportDatabase,
  userId: string,
  cookiePath: string,
) {
  const discovered = await fetchPlaylistReferences(cookiePath);
  const references = [...new Map([
    { playlistId: WATCH_LATER_SOURCE_ID, title: 'Watch later' },
    { playlistId: LIKED_SOURCE_ID, title: 'Liked videos' },
    ...discovered,
  ].map(item => [item.playlistId, item])).values()].slice(0, MAX_IMPORTED_PLAYLISTS);
  const existing = await database.getSavedPlaylists(userId);
  const existingById = new Map(existing.map(playlist => [playlist.playlist_id, playlist]));
  const refreshReferences = references.filter(reference => {
    const isSystem = reference.playlistId === WATCH_LATER_SOURCE_ID
      || reference.playlistId === LIKED_SOURCE_ID;
    return shouldRefreshImportedPlaylist(
      existingById.get(localIdForSourcePlaylist(reference.playlistId)),
      Date.now(),
      isSystem ? SYSTEM_PLAYLIST_IMPORT_FRESH_MS : PLAYLIST_IMPORT_FRESH_MS,
    );
  });
  const snapshots: PlaylistSnapshot[] = [];
  const failures: string[] = [];
  let nextReference = 0;
  await Promise.all(Array.from({
    length: Math.min(PLAYLIST_IMPORT_CONCURRENCY, refreshReferences.length),
  }, async () => {
    while (nextReference < refreshReferences.length) {
      const reference = refreshReferences[nextReference++];
      try { snapshots.push(await fetchPlaylistSnapshot(cookiePath, reference)); }
      catch { failures.push(reference.title); }
    }
  }));

  // Discovery is authoritative for membership; extraction is not. Preserve a
  // prior snapshot when one playlist has a transient extraction failure.
  for (const playlist of existing) {
    // Retire the synthetic IDs used by the first importer revision. Canonical
    // YouTube IDs below now reconcile with manually saved cards instead of
    // creating a second local card for the same playlist.
    if (playlist.playlist_id.startsWith('local_import_')) {
      await database.unsavePlaylist(userId, playlist.playlist_id);
    }
  }

  let importedVideos = 0;
  for (const snapshot of snapshots) {
    const localId = localIdForSourcePlaylist(snapshot.playlistId);
    await database.replaceLocalPlaylistItems(userId, localId, snapshot.videos);
    await database.savePlaylist(
      userId, localId, snapshot.title, '', '', snapshot.videos[0]?.videoId || '',
      `${snapshot.videos.length} ${snapshot.videos.length === 1 ? 'video' : 'videos'}`,
      snapshot.playlistId === WATCH_LATER_SOURCE_ID || snapshot.playlistId === LIKED_SOURCE_ID
        ? 'local' : 'imported',
    );
    importedVideos += snapshot.videos.length;
  }
  return {
    importedPlaylists: snapshots.length,
    reusedPlaylists: references.length - refreshReferences.length,
    importedVideos,
    playlistFailures: failures,
  };
}

export {
  importYouTubePlaylists,
  importedLocalPlaylistId,
  parseFlatPlaylist,
  parsePlaylistLibrary,
  shouldRefreshImportedPlaylist,
};
