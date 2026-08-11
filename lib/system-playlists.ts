import type { DatabaseAPI } from '../types.js';

const WATCH_LATER_PLAYLIST_ID = 'local_watch_later';
const WATCH_LATER_PLAYLIST_TITLE = 'Watch later';
const LIKED_VIDEOS_PLAYLIST_ID = 'local_liked_videos';

type SystemPlaylistDatabase = Pick<DatabaseAPI,
  | 'addLocalPlaylistItem'
  | 'getLocalPlaylistItems'
  | 'getLocalPlaylistSummary'
  | 'getSavedPlaylist'
  | 'removeLocalPlaylistItem'
  | 'savePlaylist'
>;

function isSystemPlaylistId(playlistId: string) {
  return playlistId === WATCH_LATER_PLAYLIST_ID || playlistId === LIKED_VIDEOS_PLAYLIST_ID;
}

async function writeWatchLaterSummary(database: SystemPlaylistDatabase, userId: string) {
  const summary = await database.getLocalPlaylistSummary(userId, WATCH_LATER_PLAYLIST_ID);
  await database.savePlaylist(
    userId,
    WATCH_LATER_PLAYLIST_ID,
    WATCH_LATER_PLAYLIST_TITLE,
    '',
    '',
    summary.thumbnailVideoId,
    `${summary.totalResults} ${summary.totalResults === 1 ? 'video' : 'videos'}`,
    'local',
  );
  return summary;
}

async function ensureWatchLaterPlaylist(database: SystemPlaylistDatabase, userId: string) {
  const saved = await database.getSavedPlaylist(userId, WATCH_LATER_PLAYLIST_ID);
  if (saved?.playlist_type === 'local' && saved.title === WATCH_LATER_PLAYLIST_TITLE) return saved;
  await writeWatchLaterSummary(database, userId);
  return await database.getSavedPlaylist(userId, WATCH_LATER_PLAYLIST_ID);
}

async function addToWatchLater(
  database: SystemPlaylistDatabase,
  userId: string,
  video: { videoId: string; title: string; channelTitle: string; channelId: string },
) {
  await ensureWatchLaterPlaylist(database, userId);
  await database.addLocalPlaylistItem(
    userId,
    WATCH_LATER_PLAYLIST_ID,
    video.videoId,
    video.title,
    video.channelTitle,
    video.channelId,
  );
  return writeWatchLaterSummary(database, userId);
}

async function removeFromWatchLater(database: SystemPlaylistDatabase, userId: string, videoId: string) {
  await ensureWatchLaterPlaylist(database, userId);
  await database.removeLocalPlaylistItem(userId, WATCH_LATER_PLAYLIST_ID, videoId);
  return writeWatchLaterSummary(database, userId);
}

async function getWatchLaterVideoIds(database: SystemPlaylistDatabase, userId: string) {
  const items = await database.getLocalPlaylistItems(userId, WATCH_LATER_PLAYLIST_ID);
  return items.map(item => item.video_id);
}

export {
  WATCH_LATER_PLAYLIST_ID,
  WATCH_LATER_PLAYLIST_TITLE,
  LIKED_VIDEOS_PLAYLIST_ID,
  addToWatchLater,
  ensureWatchLaterPlaylist,
  getWatchLaterVideoIds,
  isSystemPlaylistId,
  removeFromWatchLater,
  writeWatchLaterSummary,
};
