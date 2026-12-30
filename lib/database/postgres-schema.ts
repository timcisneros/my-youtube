import { accountSchema } from './accounts.js';
import type { Pool, PoolClient } from 'pg';
import { assertSchemaMigrationName, schemaMigrationAllowed, schemaMigrationIds } from '../database-schema-plan.js';
import { calculateRssChannelStats, rankedRssItems } from '../explore-rss-snapshot.js';
import { runtimeConfig } from '../runtime-config.js';
import { WATCH_LATER_PLAYLIST_ID, WATCH_LATER_PLAYLIST_TITLE } from '../system-playlists.js';
import { watchCompletionSql } from '../watch-progress.js';

const initSQL = `
  CREATE TABLE IF NOT EXISTS tags (
    id SERIAL PRIMARY KEY,
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, video_id, tag)
  );
  CREATE INDEX IF NOT EXISTS idx_tags_user_video ON tags(user_id, video_id);
  CREATE INDEX IF NOT EXISTS idx_tags_user_tag ON tags(user_id, tag);

  CREATE TABLE IF NOT EXISTS subscriptions (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, channel_id)
  );
  CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_subs_channel ON subscriptions(channel_id);
  CREATE INDEX IF NOT EXISTS idx_subs_user_title ON subscriptions(user_id, title COLLATE "C");

  CREATE TABLE IF NOT EXISTS downloads (
    video_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'downloading',
    total_bytes BIGINT NOT NULL DEFAULT 0,
    downloaded_bytes BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_downloads_created_video ON downloads(created_at DESC, video_id);

  CREATE TABLE IF NOT EXISTS download_storage_usage (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    stored_bytes BIGINT NOT NULL DEFAULT 0,
    mutation_version BIGINT NOT NULL DEFAULT 0
  );
  INSERT INTO download_storage_usage (singleton, stored_bytes, mutation_version)
    VALUES (1, 0, 0) ON CONFLICT (singleton) DO NOTHING;

  CREATE TABLE IF NOT EXISTS channels (
    channel_id TEXT PRIMARY KEY,
    handle TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS rss_cache (
    channel_id TEXT PRIMARY KEY,
    data TEXT NOT NULL DEFAULT '{}',
    etag TEXT NOT NULL DEFAULT '',
    last_modified TEXT NOT NULL DEFAULT '',
    fetched_at TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS rss_videos (
    channel_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    content_kind TEXT NOT NULL DEFAULT 'video',
    source_url TEXT NOT NULL DEFAULT '',
    channel_rank INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(channel_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_rss_videos_channel_published
    ON rss_videos(channel_id, published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_rss_videos_published
    ON rss_videos(published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_rss_videos_published_video
    ON rss_videos(published_at DESC, video_id ASC);
  CREATE INDEX IF NOT EXISTS idx_rss_videos_video ON rss_videos(video_id);
  CREATE TABLE IF NOT EXISTS rss_channel_stats (
    channel_id TEXT PRIMARY KEY,
    video_count INTEGER NOT NULL DEFAULT 0,
    newest_published_at TEXT NOT NULL DEFAULT '',
    median_interval_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS subscription_activities (
    channel_id TEXT NOT NULL,
    activity_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    video_id TEXT NOT NULL DEFAULT '',
    playlist_id TEXT NOT NULL DEFAULT '',
    post_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    canonical_path TEXT NOT NULL DEFAULT '',
    occurred_at TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    source_updated_at TEXT NOT NULL DEFAULT '',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    content_hash TEXT NOT NULL,
    discovered_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(channel_id, activity_id)
  );
  CREATE INDEX IF NOT EXISTS idx_subscription_activities_channel_time
    ON subscription_activities(channel_id, occurred_at DESC, activity_id);
  CREATE INDEX IF NOT EXISTS idx_subscription_activities_video
    ON subscription_activities(video_id) WHERE video_id != '';
  CREATE TABLE IF NOT EXISTS subscription_activity_sync (
    channel_id TEXT PRIMARY KEY,
    fetched_at TIMESTAMPTZ DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS video_durations (
    video_id TEXT PRIMARY KEY,
    duration DOUBLE PRECISION NOT NULL,
    live_status TEXT NOT NULL DEFAULT 'not_live',
    view_count BIGINT,
    view_count_updated_at TIMESTAMPTZ,
    published_at TEXT NOT NULL DEFAULT '',
    published_at_checked_at TIMESTAMPTZ,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    identity_checked_at TIMESTAMPTZ,
    category_id TEXT NOT NULL DEFAULT '',
    category_title TEXT NOT NULL DEFAULT '',
    category_checked_at TIMESTAMPTZ,
    tags TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS video_topics (
    video_id TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    model_version TEXT NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(video_id, topic_key, source)
  );
  CREATE INDEX IF NOT EXISTS idx_video_topics_topic_confidence
    ON video_topics(topic_key, confidence DESC, video_id);

  CREATE TABLE IF NOT EXISTS recommendation_impressions (
    user_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    surface TEXT NOT NULL,
    shelf TEXT NOT NULL,
    topic_key TEXT NOT NULL DEFAULT '',
    video_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    visible_ms INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, request_id, surface, shelf, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_user_surface_time
    ON recommendation_impressions(user_id, surface, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_video_time
    ON recommendation_impressions(video_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS watch_time (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    last_position DOUBLE PRECISION NOT NULL DEFAULT 0,
    duration DOUBLE PRECISION NOT NULL DEFAULT 0,
    write_revision BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, video_id)
  );

  CREATE TABLE IF NOT EXISTS related_videos (
    source_video_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    published_text TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(source_video_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_related_source ON related_videos(source_video_id);
  CREATE INDEX IF NOT EXISTS idx_related_videos_updated ON related_videos(updated_at);

  CREATE TABLE IF NOT EXISTS dismissals (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(user_id, video_id)
  );
  ALTER TABLE dismissals ADD COLUMN IF NOT EXISTS channel_id TEXT NOT NULL DEFAULT '';

  CREATE TABLE IF NOT EXISTS channel_boosts (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, channel_id)
  );

  CREATE INDEX IF NOT EXISTS idx_watch_time_video ON watch_time(video_id);
  CREATE INDEX IF NOT EXISTS idx_watch_time_video_updated ON watch_time(video_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_watch_time_user_updated ON watch_time(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_dismissals_user_channel ON dismissals(user_id, channel_id);

  CREATE TABLE IF NOT EXISTS saved_playlists (
    user_id TEXT NOT NULL,
    playlist_id TEXT NOT NULL,
    playlist_type TEXT NOT NULL DEFAULT 'youtube',
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    thumbnail_video_id TEXT NOT NULL DEFAULT '',
    item_count_text TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, playlist_id)
  );
  CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_saved_playlists_user ON saved_playlists(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_saved_playlists_user_updated_id ON saved_playlists(user_id, updated_at DESC, playlist_id);

  CREATE TABLE IF NOT EXISTS local_playlist_items (
    user_id TEXT NOT NULL,
    playlist_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, playlist_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_local_playlist_items ON local_playlist_items(user_id, playlist_id, position);
  CREATE INDEX IF NOT EXISTS idx_local_playlist_items_page
    ON local_playlist_items(user_id, playlist_id, position, created_at, video_id);

  CREATE TABLE IF NOT EXISTS channel_mutes (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, channel_id)
  );

  CREATE TABLE IF NOT EXISTS video_ratings (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_video_ratings_video_user ON video_ratings(video_id, user_id);

  CREATE TABLE IF NOT EXISTS explore_events (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    impression_count INTEGER NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    bounce_seconds INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, video_id, event_type)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_events_user_type_created
    ON explore_events(user_id, event_type, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_explore_events_user_created
    ON explore_events(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_explore_events_channel_type
    ON explore_events(channel_id, event_type);
  CREATE INDEX IF NOT EXISTS idx_explore_events_created ON explore_events(created_at);

  CREATE TABLE IF NOT EXISTS maintenance_leases (
    name TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
  );

  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS topic_filters (
    user_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    filter TEXT NOT NULL,
    PRIMARY KEY(user_id, topic)
  );

  CREATE TABLE IF NOT EXISTS explore_video_rollups (
    video_id TEXT PRIMARY KEY,
    engaged_users INTEGER NOT NULL DEFAULT 0,
    rating_up INTEGER NOT NULL DEFAULT 0,
    rating_down INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS explore_channel_rollups (
    channel_id TEXT PRIMARY KEY,
    subscriber_users INTEGER NOT NULL DEFAULT 0,
    total_impressions BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS explore_user_channel_rollups (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    impressions BIGINT NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    bounces INTEGER NOT NULL DEFAULT 0,
    returns INTEGER NOT NULL DEFAULT 0,
    last_return_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY(user_id, channel_id)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_user_channel_rollups_updated
    ON explore_user_channel_rollups(user_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS explore_cowatch_edges (
    user_id TEXT NOT NULL,
    source_video_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY(user_id, source_video_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_cowatch_source_updated
    ON explore_cowatch_edges(source_video_id, updated_at DESC, video_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_explore_cowatch_updated
    ON explore_cowatch_edges(updated_at);
`;

const exploreCowatchMaxAgeDays = runtimeConfig.database.exploreCowatchMaximumAgeDays;
const exploreCowatchPerUserLimit = runtimeConfig.database.exploreCowatchPerUserLimit;
const exploreCowatchRefreshIntervalMinutes = runtimeConfig.database.exploreCowatchRefreshIntervalMinutes;
const exploreRollupTriggerSQL = `
  CREATE OR REPLACE FUNCTION maintain_explore_watch_rollups() RETURNS TRIGGER AS $$
  DECLARE
    old_qualified BOOLEAN := FALSE;
    new_qualified BOOLEAN := FALSE;
  BEGIN
    IF TG_OP != 'INSERT' THEN
      old_qualified := OLD.duration > 0 AND ${watchCompletionSql('OLD')} > 0.3;
    END IF;
    IF TG_OP != 'DELETE' THEN
      new_qualified := NEW.duration > 0 AND ${watchCompletionSql('NEW')} > 0.3;
    END IF;

    IF old_qualified AND NOT new_qualified THEN
      UPDATE explore_video_rollups SET engaged_users = GREATEST(0, engaged_users - 1), updated_at = NOW()
        WHERE video_id = OLD.video_id;
      DELETE FROM explore_cowatch_edges
        WHERE user_id = OLD.user_id AND (source_video_id = OLD.video_id OR video_id = OLD.video_id);
    END IF;

    IF new_qualified AND NOT old_qualified THEN
      INSERT INTO explore_video_rollups(video_id, engaged_users, updated_at)
      VALUES (NEW.video_id, 1, NOW())
      ON CONFLICT(video_id) DO UPDATE SET
        engaged_users = explore_video_rollups.engaged_users + 1, updated_at = NOW();
    END IF;

    IF new_qualified AND (
      NOT old_qualified OR TG_OP = 'INSERT'
      OR (TG_OP = 'UPDATE' AND OLD.updated_at < NOW() - INTERVAL '1 minute' * ${exploreCowatchRefreshIntervalMinutes})
    ) THEN
      INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
      SELECT NEW.user_id, NEW.video_id, recent.video_id, LEAST(NEW.updated_at, recent.updated_at)
      FROM (
        SELECT video_id, updated_at FROM watch_time
        WHERE user_id = NEW.user_id AND video_id != NEW.video_id
          AND updated_at > NOW() - INTERVAL '1 day' * ${exploreCowatchMaxAgeDays}
          AND duration > 0 AND ${watchCompletionSql('')} > 0.3
        ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
      ) recent
      ON CONFLICT(user_id, source_video_id, video_id) DO UPDATE SET
        updated_at = GREATEST(explore_cowatch_edges.updated_at, EXCLUDED.updated_at);
      INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
      SELECT NEW.user_id, recent.video_id, NEW.video_id, LEAST(NEW.updated_at, recent.updated_at)
      FROM (
        SELECT video_id, updated_at FROM watch_time
        WHERE user_id = NEW.user_id AND video_id != NEW.video_id
          AND updated_at > NOW() - INTERVAL '1 day' * ${exploreCowatchMaxAgeDays}
          AND duration > 0 AND ${watchCompletionSql('')} > 0.3
        ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
      ) recent
      ON CONFLICT(user_id, source_video_id, video_id) DO UPDATE SET
        updated_at = GREATEST(explore_cowatch_edges.updated_at, EXCLUDED.updated_at);
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS trg_explore_watch_rollups ON watch_time;
  CREATE TRIGGER trg_explore_watch_rollups AFTER INSERT OR UPDATE OR DELETE ON watch_time
    FOR EACH ROW EXECUTE FUNCTION maintain_explore_watch_rollups();

  CREATE OR REPLACE FUNCTION maintain_explore_rating_rollups() RETURNS TRIGGER AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO explore_video_rollups(video_id, rating_up, rating_down, updated_at)
      VALUES (NEW.video_id, CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END, NOW())
      ON CONFLICT(video_id) DO UPDATE SET
        rating_up = explore_video_rollups.rating_up + CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END,
        rating_down = explore_video_rollups.rating_down + CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END,
        updated_at = NOW();
    ELSIF TG_OP = 'UPDATE' THEN
      UPDATE explore_video_rollups SET
        rating_up = GREATEST(0, rating_up + CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END - CASE WHEN OLD.rating = 1 THEN 1 ELSE 0 END),
        rating_down = GREATEST(0, rating_down + CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END - CASE WHEN OLD.rating = -1 THEN 1 ELSE 0 END),
        updated_at = NOW() WHERE video_id = NEW.video_id;
    ELSE
      UPDATE explore_video_rollups SET
        rating_up = GREATEST(0, rating_up - CASE WHEN OLD.rating = 1 THEN 1 ELSE 0 END),
        rating_down = GREATEST(0, rating_down - CASE WHEN OLD.rating = -1 THEN 1 ELSE 0 END),
        updated_at = NOW() WHERE video_id = OLD.video_id;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS trg_explore_rating_rollups ON video_ratings;
  CREATE TRIGGER trg_explore_rating_rollups AFTER INSERT OR UPDATE OR DELETE ON video_ratings
    FOR EACH ROW EXECUTE FUNCTION maintain_explore_rating_rollups();

  CREATE OR REPLACE FUNCTION maintain_explore_subscription_rollups() RETURNS TRIGGER AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO explore_channel_rollups(channel_id, subscriber_users, updated_at)
      VALUES (NEW.channel_id, 1, NOW())
      ON CONFLICT(channel_id) DO UPDATE SET
        subscriber_users = explore_channel_rollups.subscriber_users + 1, updated_at = NOW();
    ELSIF TG_OP = 'DELETE' THEN
      UPDATE explore_channel_rollups SET subscriber_users = GREATEST(0, subscriber_users - 1), updated_at = NOW()
        WHERE channel_id = OLD.channel_id;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS trg_explore_subscription_rollups ON subscriptions;
  CREATE TRIGGER trg_explore_subscription_rollups AFTER INSERT OR DELETE ON subscriptions
    FOR EACH ROW EXECUTE FUNCTION maintain_explore_subscription_rollups();

  CREATE OR REPLACE FUNCTION maintain_explore_event_rollups() RETURNS TRIGGER AS $$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      IF OLD.event_type = 'impression' THEN
        UPDATE explore_channel_rollups SET
          total_impressions = GREATEST(0, total_impressions - OLD.impression_count), updated_at = NOW()
          WHERE channel_id = OLD.channel_id;
      END IF;
      UPDATE explore_user_channel_rollups SET
        impressions = GREATEST(0, impressions - CASE WHEN OLD.event_type = 'impression' THEN OLD.impression_count ELSE 0 END),
        clicks = GREATEST(0, clicks - CASE WHEN OLD.event_type = 'click' THEN 1 ELSE 0 END),
        bounces = GREATEST(0, bounces - CASE WHEN OLD.event_type = 'bounce' THEN 1 ELSE 0 END),
        returns = GREATEST(0, returns - CASE WHEN OLD.event_type = 'return' THEN OLD.impression_count ELSE 0 END),
        updated_at = NOW()
      WHERE user_id = OLD.user_id AND channel_id = OLD.channel_id;
      RETURN OLD;
    END IF;

    -- Impression inserts/updates are aggregated once per channel by
    -- logExploreImpressions; do not turn a bulk request into row-lock churn.
    IF NEW.event_type = 'impression' THEN RETURN NEW; END IF;

    IF TG_OP = 'INSERT' THEN
      INSERT INTO explore_user_channel_rollups(
        user_id, channel_id, clicks, bounces, returns, last_return_at, updated_at
      ) VALUES (
        NEW.user_id, NEW.channel_id,
        CASE WHEN NEW.event_type = 'click' THEN 1 ELSE 0 END,
        CASE WHEN NEW.event_type = 'bounce' THEN 1 ELSE 0 END,
        CASE WHEN NEW.event_type = 'return' THEN NEW.impression_count ELSE 0 END,
        CASE WHEN NEW.event_type = 'return' THEN NEW.created_at ELSE NULL END,
        NOW()
      ) ON CONFLICT(user_id, channel_id) DO UPDATE SET
        clicks = explore_user_channel_rollups.clicks + CASE WHEN NEW.event_type = 'click' THEN 1 ELSE 0 END,
        bounces = explore_user_channel_rollups.bounces + CASE WHEN NEW.event_type = 'bounce' THEN 1 ELSE 0 END,
        returns = explore_user_channel_rollups.returns + CASE WHEN NEW.event_type = 'return' THEN NEW.impression_count ELSE 0 END,
        last_return_at = CASE WHEN NEW.event_type = 'return' THEN NEW.created_at ELSE explore_user_channel_rollups.last_return_at END,
        updated_at = NOW();
    ELSIF NEW.event_type = 'return' THEN
      UPDATE explore_user_channel_rollups SET
        returns = GREATEST(0, returns + NEW.impression_count - OLD.impression_count),
        last_return_at = NEW.created_at,
        updated_at = NOW()
      WHERE user_id = NEW.user_id AND channel_id = NEW.channel_id;
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS trg_explore_impression_rollups ON explore_events;
  DROP TRIGGER IF EXISTS trg_explore_event_rollups ON explore_events;
  CREATE TRIGGER trg_explore_event_rollups AFTER INSERT OR UPDATE OR DELETE ON explore_events
    FOR EACH ROW EXECUTE FUNCTION maintain_explore_event_rollups();
`;

async function runPostgresSchemaMigration(
  pool: Pool,
  name: string,
  operation: (client: PoolClient) => Promise<void>,
) {
  assertSchemaMigrationName(name);
  if (!schemaMigrationAllowed(name, runtimeConfig.database.migrationPhase)) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`my-youtube-schema:${name}`]);
    const { rowCount } = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
    if (rowCount) {
      await client.query('COMMIT');
      return false;
    }
    await operation(client);
    await client.query(
      'INSERT INTO schema_migrations(name, applied_at) VALUES ($1, NOW()) ON CONFLICT (name) DO NOTHING',
      [name],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function initializePostgresSchema(pool: Pool) {
  // Clustered entrypoints run this phase once before forking. Single-process and
  // standalone worker entrypoints retain the safe auto-migration default.
  if (runtimeConfig.environment.production
    && !runtimeConfig.database.skipMigrations
    && !runtimeConfig.database.migrationProcess) {
    throw new Error('Production schema changes must run through the dedicated migration process');
  }
  if (runtimeConfig.database.skipMigrations) return Promise.resolve();

  return pool.query(initSQL).then(async () => {
    await runPostgresSchemaMigration(pool, schemaMigrationIds['watch-played-coverage-v1'], async client => {
      await client.query(`ALTER TABLE watch_time ADD COLUMN IF NOT EXISTS played_ranges TEXT,
      ADD COLUMN IF NOT EXISTS watch_completion DOUBLE PRECISION`);
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['watch-history-reset-v1'], async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS watch_history_resets (
      user_id TEXT PRIMARY KEY,
      reset_revision BIGINT NOT NULL
    )`);
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['individual-accounts-v1'], async client => {
      await client.query(accountSchema);
    });
    await pool.query(exploreRollupTriggerSQL);
    await pool.query("ALTER TABLE rss_cache ADD COLUMN IF NOT EXISTS etag TEXT NOT NULL DEFAULT ''");
    await pool.query("ALTER TABLE channels ADD COLUMN IF NOT EXISTS handle TEXT NOT NULL DEFAULT ''");
    await pool.query("ALTER TABLE channels ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''");
    await pool.query("ALTER TABLE rss_cache ADD COLUMN IF NOT EXISTS last_modified TEXT NOT NULL DEFAULT ''");
    await pool.query('ALTER TABLE rss_videos ADD COLUMN IF NOT EXISTS channel_rank INTEGER NOT NULL DEFAULT 0');
    await pool.query("ALTER TABLE rss_videos ADD COLUMN IF NOT EXISTS content_kind TEXT NOT NULL DEFAULT 'video'");
    await pool.query("ALTER TABLE rss_videos ADD COLUMN IF NOT EXISTS source_url TEXT NOT NULL DEFAULT ''");
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_rss_videos_channel_rank
    ON rss_videos(channel_id, channel_rank, published_at DESC)`);
    // Migrate: add position column to explore_events if missing
    await pool.query('ALTER TABLE explore_events ADD COLUMN IF NOT EXISTS position INTEGER NOT NULL DEFAULT 0');
    await pool.query("ALTER TABLE saved_playlists ADD COLUMN IF NOT EXISTS playlist_type TEXT NOT NULL DEFAULT 'youtube'");
    await pool.query('ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS view_count BIGINT');
    await pool.query('ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS view_count_updated_at TIMESTAMPTZ');
    await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS published_at TEXT NOT NULL DEFAULT ''");
    await pool.query('ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS published_at_checked_at TIMESTAMPTZ');
    await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT ''");
    await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS channel_title TEXT NOT NULL DEFAULT ''");
    await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS channel_id TEXT NOT NULL DEFAULT ''");
    await pool.query('ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS identity_checked_at TIMESTAMPTZ');
    if (schemaMigrationAllowed(
      schemaMigrationIds['video-category-metadata-v1'],
      runtimeConfig.database.migrationPhase,
    )) {
      await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS category_id TEXT NOT NULL DEFAULT ''");
      await pool.query("ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS category_title TEXT NOT NULL DEFAULT ''");
      await pool.query('ALTER TABLE video_durations ADD COLUMN IF NOT EXISTS category_checked_at TIMESTAMPTZ');
      await pool.query("CREATE INDEX IF NOT EXISTS idx_video_durations_category ON video_durations(category_id) WHERE category_id != ''");
    }
    await runPostgresSchemaMigration(pool, schemaMigrationIds['video-category-metadata-v1'], async () => {});

    await runPostgresSchemaMigration(pool, schemaMigrationIds['video-topic-taxonomy-v1'], async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS video_topics (
      video_id TEXT NOT NULL,
      topic_key TEXT NOT NULL,
      title TEXT NOT NULL,
      confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      model_version TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY(video_id, topic_key, source)
    )`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_video_topics_topic_confidence
      ON video_topics(topic_key, confidence DESC, video_id)`);
    });

    await runPostgresSchemaMigration(pool, schemaMigrationIds['recommendation-exposure-v1'], async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS recommendation_impressions (
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      surface TEXT NOT NULL,
      shelf TEXT NOT NULL,
      topic_key TEXT NOT NULL DEFAULT '',
      video_id TEXT NOT NULL,
      channel_id TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      visible_ms INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY(user_id, request_id, surface, shelf, video_id)
    )`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_user_surface_time
      ON recommendation_impressions(user_id, surface, created_at DESC)`);
      await client.query(`CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_video_time
      ON recommendation_impressions(video_id, created_at DESC)`);
    });
    await pool.query("CREATE INDEX IF NOT EXISTS idx_saved_playlists_youtube_refresh ON saved_playlists(user_id, updated_at DESC) WHERE playlist_type = 'youtube'");
    await runPostgresSchemaMigration(pool, schemaMigrationIds['watch-queue-to-watch-later-v1'], async client => {
      const { rows } = await client.query("SELECT to_regclass('public.watch_queue') AS relation");
      if (!rows[0]?.relation) return;
      await client.query(
        `INSERT INTO saved_playlists (
         user_id, playlist_id, playlist_type, title, channel_title, channel_id,
         thumbnail_video_id, item_count_text, updated_at
       )
       SELECT DISTINCT user_id, $1, 'local', $2, '', '', '', '0 videos', NOW()
       FROM watch_queue
       ON CONFLICT (user_id, playlist_id) DO UPDATE SET
         playlist_type = 'local', title = EXCLUDED.title`,
        [WATCH_LATER_PLAYLIST_ID, WATCH_LATER_PLAYLIST_TITLE],
      );
      await client.query(
        `WITH ranked AS (
         SELECT queue.user_id, queue.video_id, queue.title, queue.channel_title,
           queue.channel_id, queue.created_at,
           COALESCE(existing.max_position, 0)
             + (ROW_NUMBER() OVER (
               PARTITION BY queue.user_id ORDER BY queue.created_at ASC, queue.video_id ASC
             ))::integer AS position
         FROM watch_queue queue
         LEFT JOIN (
           SELECT user_id, MAX(position) AS max_position
           FROM local_playlist_items WHERE playlist_id = $1 GROUP BY user_id
         ) existing ON existing.user_id = queue.user_id
       )
       INSERT INTO local_playlist_items (
         user_id, playlist_id, video_id, title, channel_title, channel_id, position, created_at
       )
       SELECT user_id, $1, video_id, title, channel_title, channel_id, position, created_at
       FROM ranked
       ON CONFLICT (user_id, playlist_id, video_id) DO NOTHING`,
        [WATCH_LATER_PLAYLIST_ID],
      );
      await client.query(
        `UPDATE saved_playlists playlists SET
         thumbnail_video_id = COALESCE(summary.thumbnail_video_id, ''),
         item_count_text = summary.total::text || CASE WHEN summary.total = 1 THEN ' video' ELSE ' videos' END,
         updated_at = NOW()
       FROM (
         SELECT owner.user_id, COUNT(items.video_id)::int AS total,
           (ARRAY_AGG(items.video_id ORDER BY items.position, items.created_at, items.video_id)
             FILTER (WHERE items.video_id IS NOT NULL))[1] AS thumbnail_video_id
         FROM (SELECT DISTINCT user_id FROM saved_playlists WHERE playlist_id = $1) owner
         LEFT JOIN local_playlist_items items
           ON items.user_id = owner.user_id AND items.playlist_id = $1
         GROUP BY owner.user_id
       ) summary
       WHERE playlists.user_id = summary.user_id AND playlists.playlist_id = $1`,
        [WATCH_LATER_PLAYLIST_ID],
      );
      await client.query('DROP TABLE watch_queue');
    });
    // Create explore_sessions table
    await pool.query(`
    CREATE TABLE IF NOT EXISTS explore_sessions (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      clicks INTEGER DEFAULT 0,
      total_watch_seconds DOUBLE PRECISION DEFAULT 0,
      best_completion DOUBLE PRECISION DEFAULT 0,
      PRIMARY KEY(user_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_explore_sessions_user_started
      ON explore_sessions(user_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_explore_sessions_started ON explore_sessions(started_at);
  `);
    await runPostgresSchemaMigration(pool, schemaMigrationIds['explore-session-attribution-v1'], async client => {
      await client.query(`
      ALTER TABLE explore_sessions ADD COLUMN IF NOT EXISTS tracks_attribution BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS explore_session_videos (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        clicked BOOLEAN NOT NULL DEFAULT FALSE,
        best_completion DOUBLE PRECISION NOT NULL DEFAULT 0,
        PRIMARY KEY(user_id, session_id, video_id),
        FOREIGN KEY(user_id, session_id) REFERENCES explore_sessions(user_id, session_id) ON DELETE CASCADE
      );
    `);
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['explore-played-progress-v1'], async client => {
      await client.query(`
      ALTER TABLE explore_session_videos
        ADD COLUMN IF NOT EXISTS played_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS played_completion DOUBLE PRECISION NOT NULL DEFAULT 0
    `);
    });
    // Migrate: add channel_id column to dismissals if missing
    await pool.query("ALTER TABLE dismissals ADD COLUMN IF NOT EXISTS channel_id TEXT NOT NULL DEFAULT ''");
    // Migrate: add bounce_seconds column to explore_events if missing
    await pool.query("ALTER TABLE explore_events ADD COLUMN IF NOT EXISTS bounce_seconds INTEGER NOT NULL DEFAULT 0");
    // Backfill only user/channel pairs that predate the incremental behavior
    // rollup. Existing pairs are maintained transactionally by event writes.
    await runPostgresSchemaMigration(pool, schemaMigrationIds['explore-user-channel-rollup-backfill-v1'], async client => {
      await client.query(`INSERT INTO explore_user_channel_rollups(
        user_id, channel_id, impressions, clicks, bounces, returns, last_return_at, updated_at
      )
      SELECT events.user_id, events.channel_id,
        SUM(CASE WHEN events.event_type = 'impression' THEN events.impression_count ELSE 0 END)::bigint,
        SUM(CASE WHEN events.event_type = 'click' THEN 1 ELSE 0 END)::int,
        SUM(CASE WHEN events.event_type = 'bounce' THEN 1 ELSE 0 END)::int,
        SUM(CASE WHEN events.event_type = 'return' THEN events.impression_count ELSE 0 END)::int,
        MAX(CASE WHEN events.event_type = 'return' THEN events.created_at ELSE NULL END),
        NOW()
      FROM explore_events events
      LEFT JOIN explore_user_channel_rollups rollups
        ON rollups.user_id = events.user_id AND rollups.channel_id = events.channel_id
      WHERE rollups.user_id IS NULL
      GROUP BY events.user_id, events.channel_id
      ON CONFLICT(user_id, channel_id) DO NOTHING`);
    });
    // pg_trgm makes case-insensitive contains search scale with the subscription
    // library. Some managed roles cannot create extensions, so keep this
    // optimization optional rather than making application startup fail.
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
      .then(() => pool.query(`CREATE INDEX IF NOT EXISTS idx_subscriptions_title_trgm
      ON subscriptions USING GIN (lower(title) gin_trgm_ops)`))
      .catch(error => console.warn('[db-pg] pg_trgm subscription index unavailable:', error.message));
    // Backfill normalized RSS rows once. This keeps upgrades warm without
    // reparsing every user's JSON feed on each Today/Explore request.
    await runPostgresSchemaMigration(pool, schemaMigrationIds['normalized-rss-from-cache-v1'], async client => {
      const { rows: rssRows } = await client.query('SELECT EXISTS(SELECT 1 FROM rss_videos) AS exists');
      if (rssRows[0]?.exists) return;
      const { rows: cachedFeeds } = await client.query('SELECT channel_id, data FROM rss_cache');
      const channelIds: string[] = [];
      const videoIds: string[] = [];
      const titles: string[] = [];
      const publishedAt: string[] = [];
      const channelRanks: number[] = [];
      for (const row of cachedFeeds) {
        try {
          const parsed = JSON.parse(row.data);
          for (const [index, item] of rankedRssItems(parsed).entries()) {
            channelIds.push(row.channel_id);
            videoIds.push(item.videoId);
            titles.push(item.title || '');
            publishedAt.push(item.publishedAt || '');
            channelRanks.push(index + 1);
          }
        } catch { /* skip malformed legacy rows */ }
      }
      if (videoIds.length > 0) {
        await client.query(
          `INSERT INTO rss_videos (channel_id, video_id, title, published_at, channel_rank)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::integer[])
         ON CONFLICT (channel_id, video_id) DO UPDATE SET
           title = EXCLUDED.title, published_at = EXCLUDED.published_at,
           channel_rank = EXCLUDED.channel_rank, updated_at = NOW()`,
          [channelIds, videoIds, titles, publishedAt, channelRanks],
        );
      }
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['rss-video-channel-rank-v1'], async client => {
      await client.query(`
      WITH ranked AS (
        SELECT channel_id, video_id,
          (ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC, video_id))::integer AS next_rank
        FROM rss_videos WHERE channel_rank = 0
      )
      UPDATE rss_videos rv SET channel_rank = ranked.next_rank
      FROM ranked
      WHERE rv.channel_id = ranked.channel_id AND rv.video_id = ranked.video_id
    `);
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['subscription-activities-from-rss-v1'], async client => {
      await client.query(`INSERT INTO subscription_activities (
        channel_id, activity_id, kind, status, video_id, title, thumbnail,
        canonical_path, occurred_at, source, content_hash, discovered_at, updated_at
      )
      SELECT channel_id, 'video:' || video_id,
        CASE WHEN content_kind IN ('video', 'short', 'stream', 'premiere')
          THEN content_kind ELSE 'video' END,
        'published', video_id, title, '/api/stream/' || video_id || '/thumb',
        '/watch?v=' || video_id, published_at, 'rss',
        md5(channel_id || ':' || video_id || ':' || published_at),
        COALESCE(updated_at, NOW()), COALESCE(updated_at, NOW())
      FROM rss_videos
      ON CONFLICT(channel_id, activity_id) DO NOTHING`);
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['rss-channel-stats-from-cache-v1'], async client => {
      const { rows: statRows } = await client.query('SELECT EXISTS(SELECT 1 FROM rss_channel_stats) AS exists');
      if (statRows[0]?.exists) return;
      const { rows: cachedFeeds } = await client.query('SELECT channel_id, data FROM rss_cache');
      const stats = cachedFeeds.flatMap(row => {
        try { return [calculateRssChannelStats(row.channel_id, JSON.parse(row.data))]; } catch { return []; }
      });
      if (stats.length > 0) {
        await client.query(
          `INSERT INTO rss_channel_stats
           (channel_id, video_count, newest_published_at, median_interval_ms, updated_at)
         SELECT *, NOW() FROM UNNEST($1::text[], $2::integer[], $3::text[], $4::double precision[])
         ON CONFLICT (channel_id) DO UPDATE SET video_count = EXCLUDED.video_count,
           newest_published_at = EXCLUDED.newest_published_at,
           median_interval_ms = EXCLUDED.median_interval_ms, updated_at = NOW()`,
          [
            stats.map(stat => stat.channel_id),
            stats.map(stat => stat.video_count),
            stats.map(stat => stat.newest_published_at),
            stats.map(stat => stat.median_interval_ms),
          ],
        );
      }
    });
    await runPostgresSchemaMigration(pool, schemaMigrationIds['double-protocol-thumbnails-v1'], async client => {
      const r1 = await client.query(
        `UPDATE subscriptions SET thumbnail = SUBSTRING(thumbnail FROM 7) WHERE thumbnail LIKE 'https:https:%'`,
      );
      const r2 = await client.query(
        `UPDATE channels SET thumbnail = SUBSTRING(thumbnail FROM 7) WHERE thumbnail LIKE 'https:https:%'`,
      );
      if (r1.rowCount || r2.rowCount) {
        console.log(`[db-pg] fixed double-protocol thumbnails: ${r1.rowCount} subscriptions, ${r2.rowCount} channels`);
      }
    });
    // Reconcile the structural invariant before consulting the marker. This
    // repairs databases where a legacy generation marker was recorded ahead of
    // its DDL and makes the expansion safe to resume after interruption.
    if (schemaMigrationAllowed(
      schemaMigrationIds['watch-time-write-revision-v1'],
      runtimeConfig.database.migrationPhase,
    )) {
      await pool.query('ALTER TABLE watch_time ADD COLUMN IF NOT EXISTS write_revision BIGINT NOT NULL DEFAULT 0');
    }
    await runPostgresSchemaMigration(pool, schemaMigrationIds['watch-time-write-revision-v1'], async () => {});
  });
}

export { initializePostgresSchema };
