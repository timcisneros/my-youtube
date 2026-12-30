// Both adapters use the same additive schema. Existing private data is
// unclaimed until a server operator provisions a recovery code out of band.
export const accountSchema = `
  CREATE TABLE IF NOT EXISTS accounts (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    recovery_hash TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS download_owners (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL REFERENCES downloads(video_id) ON DELETE CASCADE,
    PRIMARY KEY(user_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS download_owners_video ON download_owners(video_id);
  INSERT INTO download_owners(user_id, video_id)
    SELECT 'local', video_id FROM downloads WHERE true ON CONFLICT DO NOTHING;
`;

// Names are fixed server-side. Delete source rows before their derived rollups.
export const personalTables = [
  'download_owners', 'tags', 'subscriptions', 'watch_time', 'watch_history_resets',
  'saved_playlists', 'local_playlist_items', 'dismissals', 'video_ratings',
  'channel_mutes', 'channel_boosts', 'topic_filters', 'recommendation_impressions',
  'explore_events', 'explore_session_videos', 'explore_sessions', 'explore_cowatch_edges',
  'explore_user_channel_rollups',
];
