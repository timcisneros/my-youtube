import { accountSchema } from './accounts.js';
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { assertSchemaMigrationName, schemaMigrationAllowed, schemaMigrationIds } from '../database-schema-plan.js';
import { runtimeConfig } from '../runtime-config.js';
import { WATCH_LATER_PLAYLIST_ID, WATCH_LATER_PLAYLIST_TITLE } from '../system-playlists.js';
import { watchCompletionSql } from '../watch-progress.js';
import { normalizeThumbnail } from './normalize-fields.js';

function initializeSqliteSchema(db: Database.Database) {
  const shouldRunDatabaseMigrations = !runtimeConfig.database.skipMigrations;
  if (runtimeConfig.environment.production
    && shouldRunDatabaseMigrations
    && !runtimeConfig.database.migrationProcess) {
    throw new Error('Production schema changes must run through the dedicated migration process');
  }
  if (!shouldRunDatabaseMigrations) return;

  db.exec(`
  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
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
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, channel_id)
  );
  CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_subs_channel ON subscriptions(channel_id);
  CREATE INDEX IF NOT EXISTS idx_subs_user_title ON subscriptions(user_id, title COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS downloads (
    video_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'downloading',
    total_bytes INTEGER NOT NULL DEFAULT 0,
    downloaded_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_downloads_created_video ON downloads(created_at DESC, video_id);

  CREATE TABLE IF NOT EXISTS download_storage_usage (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    stored_bytes INTEGER NOT NULL DEFAULT 0,
    mutation_version INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO download_storage_usage (singleton, stored_bytes, mutation_version)
    VALUES (1, 0, 0);

  CREATE TABLE IF NOT EXISTS channels (
    channel_id TEXT PRIMARY KEY,
    handle TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rss_cache (
    channel_id TEXT PRIMARY KEY,
    data TEXT NOT NULL DEFAULT '{}',
    etag TEXT NOT NULL DEFAULT '',
    last_modified TEXT NOT NULL DEFAULT '',
    fetched_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rss_videos (
    channel_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    content_kind TEXT NOT NULL DEFAULT 'video',
    source_url TEXT NOT NULL DEFAULT '',
    channel_rank INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now')),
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
    median_interval_ms REAL NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now'))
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
    metadata TEXT NOT NULL DEFAULT '{}',
    content_hash TEXT NOT NULL,
    discovered_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(channel_id, activity_id)
  );
  CREATE INDEX IF NOT EXISTS idx_subscription_activities_channel_time
    ON subscription_activities(channel_id, occurred_at DESC, activity_id);
  CREATE INDEX IF NOT EXISTS idx_subscription_activities_video
    ON subscription_activities(video_id) WHERE video_id != '';
  CREATE TABLE IF NOT EXISTS subscription_activity_sync (
    channel_id TEXT PRIMARY KEY,
    fetched_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS video_durations (
    video_id TEXT PRIMARY KEY,
    duration REAL NOT NULL,
    live_status TEXT NOT NULL DEFAULT 'not_live',
    view_count INTEGER,
    view_count_updated_at TEXT,
    published_at TEXT NOT NULL DEFAULT '',
    published_at_checked_at TEXT,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    identity_checked_at TEXT,
    category_id TEXT NOT NULL DEFAULT '',
    category_title TEXT NOT NULL DEFAULT '',
    category_checked_at TEXT,
    tags TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS video_topics (
    video_id TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    model_version TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now')),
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
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, request_id, surface, shelf, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_user_surface_time
    ON recommendation_impressions(user_id, surface, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_video_time
    ON recommendation_impressions(video_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS watch_time (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    last_position REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    write_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, video_id)
  );

  CREATE TABLE IF NOT EXISTS related_videos (
    source_video_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    published_text TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(source_video_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_related_source ON related_videos(source_video_id);

  CREATE TABLE IF NOT EXISTS dismissals (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(user_id, video_id)
  );

  CREATE TABLE IF NOT EXISTS channel_boosts (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, channel_id)
  );

  CREATE INDEX IF NOT EXISTS idx_watch_time_video ON watch_time(video_id);
  CREATE INDEX IF NOT EXISTS idx_watch_time_video_updated ON watch_time(video_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_watch_time_user_updated ON watch_time(user_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS saved_playlists (
    user_id TEXT NOT NULL,
    playlist_id TEXT NOT NULL,
    playlist_type TEXT NOT NULL DEFAULT 'youtube',
    title TEXT NOT NULL DEFAULT '',
    channel_title TEXT NOT NULL DEFAULT '',
    channel_id TEXT NOT NULL DEFAULT '',
    thumbnail_video_id TEXT NOT NULL DEFAULT '',
    item_count_text TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now')),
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
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, playlist_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_local_playlist_items ON local_playlist_items(user_id, playlist_id, position);
  CREATE INDEX IF NOT EXISTS idx_local_playlist_items_page
    ON local_playlist_items(user_id, playlist_id, position, created_at, video_id);

  CREATE TABLE IF NOT EXISTS channel_mutes (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, channel_id)
  );

  CREATE TABLE IF NOT EXISTS video_ratings (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_video_ratings_video_user ON video_ratings(video_id, user_id);

  CREATE TABLE IF NOT EXISTS explore_events (
    user_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    impression_count INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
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
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

  const channelColumns = db.pragma('table_info(channels)') as Array<{ name: string }>;
  if (!channelColumns.some(column => column.name === 'handle')) {
    db.exec("ALTER TABLE channels ADD COLUMN handle TEXT NOT NULL DEFAULT ''");
  }

  const hasSchemaMigrationStatement = db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?');
  const recordSchemaMigrationStatement = db.prepare(
    "INSERT OR IGNORE INTO schema_migrations(name, applied_at) VALUES (?, datetime('now'))",
  );

  function runSqliteSchemaMigration(name: string, operation: () => void) {
    assertSchemaMigrationName(name);
    if (!schemaMigrationAllowed(name, runtimeConfig.database.migrationPhase)) return false;
    if (hasSchemaMigrationStatement.get(name)) return false;
    const run = db.transaction(() => {
      if (hasSchemaMigrationStatement.get(name)) return false;
      operation();
      recordSchemaMigrationStatement.run(name);
      return true;
    });
    return run();
  }

  function ensureSqliteColumn(table: string, column: string, definition: string) {
    if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(column)) {
      throw new Error('Invalid SQLite schema identifier');
    }
    const columns = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
    if (!columns.some(existing => existing.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  // FTS keeps subscription search independent of library size. The user-facing
  // search is token-prefix based; the primary subscriptions table remains the
  // source of truth and these triggers maintain the index transactionally.
  db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS subscription_search USING fts5(
    user_id UNINDEXED,
    channel_id UNINDEXED,
    title,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS trg_subscription_search_insert AFTER INSERT ON subscriptions BEGIN
    INSERT INTO subscription_search(user_id, channel_id, title)
    VALUES (NEW.user_id, NEW.channel_id, NEW.title);
  END;
  CREATE TRIGGER IF NOT EXISTS trg_subscription_search_update AFTER UPDATE OF title ON subscriptions BEGIN
    DELETE FROM subscription_search WHERE user_id = OLD.user_id AND channel_id = OLD.channel_id;
    INSERT INTO subscription_search(user_id, channel_id, title)
    VALUES (NEW.user_id, NEW.channel_id, NEW.title);
  END;
  CREATE TRIGGER IF NOT EXISTS trg_subscription_search_delete AFTER DELETE ON subscriptions BEGIN
    DELETE FROM subscription_search WHERE user_id = OLD.user_id AND channel_id = OLD.channel_id;
  END;
`);
  runSqliteSchemaMigration(schemaMigrationIds['subscription-search-backfill-v1'], () => {
    db.exec(`INSERT INTO subscription_search(user_id, channel_id, title)
    SELECT subscriptions.user_id, subscriptions.channel_id, subscriptions.title
    FROM subscriptions
    LEFT JOIN subscription_search search_index
      ON search_index.user_id = subscriptions.user_id AND search_index.channel_id = subscriptions.channel_id
    WHERE search_index.channel_id IS NULL`);
  });

  // Conditional RSS validators were added after the original cache schema.
  ensureSqliteColumn('rss_cache', 'etag', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('rss_cache', 'last_modified', "TEXT NOT NULL DEFAULT ''");

  // Migrate normalized RSS rows created before channel rank was materialized.
  ensureSqliteColumn('rss_videos', 'channel_rank', 'INTEGER NOT NULL DEFAULT 0');
  ensureSqliteColumn('rss_videos', 'content_kind', "TEXT NOT NULL DEFAULT 'video'");
  ensureSqliteColumn('rss_videos', 'source_url', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('channels', 'description', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
  CREATE INDEX IF NOT EXISTS idx_rss_videos_channel_rank
    ON rss_videos(channel_id, channel_rank, published_at DESC);
`);
  runSqliteSchemaMigration(schemaMigrationIds['rss-video-channel-rank-v1'], () => {
    db.exec(`WITH ranked AS (
    SELECT rowid AS target_rowid,
      ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC, video_id) AS next_rank
    FROM rss_videos WHERE channel_rank = 0
  )
  UPDATE rss_videos
  SET channel_rank = (SELECT next_rank FROM ranked WHERE target_rowid = rss_videos.rowid)
  WHERE channel_rank = 0`);
  });
  runSqliteSchemaMigration(schemaMigrationIds['subscription-activities-from-rss-v1'], () => {
    db.exec(`INSERT OR IGNORE INTO subscription_activities (
      channel_id, activity_id, kind, status, video_id, title, thumbnail,
      canonical_path, occurred_at, source, content_hash, discovered_at, updated_at
    )
    SELECT channel_id, 'video:' || video_id,
      CASE WHEN content_kind IN ('video', 'short', 'stream', 'premiere')
        THEN content_kind ELSE 'video' END,
      'published', video_id, title, '/api/stream/' || video_id || '/thumb',
      '/watch?v=' || video_id, published_at, 'rss',
      'legacy:' || channel_id || ':' || video_id || ':' || published_at,
      COALESCE(updated_at, datetime('now')), COALESCE(updated_at, datetime('now'))
    FROM rss_videos`);
  });
  db.exec('CREATE INDEX IF NOT EXISTS idx_related_videos_updated ON related_videos(updated_at)');

  ensureSqliteColumn('video_durations', 'live_status', "TEXT NOT NULL DEFAULT 'not_live'");
  ensureSqliteColumn('video_durations', 'tags', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('video_durations', 'description', "TEXT NOT NULL DEFAULT ''");

  // View counts are cosmetic metadata with an explicit freshness marker. The
  // marker records successful metadata lookups even when YouTube hides a count,
  // preventing repeated upstream work for the same visible thumbnail.
  ensureSqliteColumn('video_durations', 'view_count', 'INTEGER');
  ensureSqliteColumn('video_durations', 'view_count_updated_at', 'TEXT');

  // Publication time is part of the same thumbnail metadata snapshot, but its
  // negative freshness is independent from the frequently changing view count.
  ensureSqliteColumn('video_durations', 'published_at', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('video_durations', 'published_at_checked_at', 'TEXT');

  // Display identity belongs to the same card metadata envelope. It is used as
  // a fill-only repair source when a feed, playlist, or offline snapshot omitted
  // a title or channel; authoritative non-empty source text still wins.
  ensureSqliteColumn('video_durations', 'title', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('video_durations', 'channel_title', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('video_durations', 'channel_id', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('video_durations', 'identity_checked_at', 'TEXT');

  // Video categories are YouTube resource identities, not locally inferred
  // topics. Store both the durable ID and the upstream regional display title.
  if (schemaMigrationAllowed(
    schemaMigrationIds['video-category-metadata-v1'],
    runtimeConfig.database.migrationPhase,
  )) {
    ensureSqliteColumn('video_durations', 'category_id', "TEXT NOT NULL DEFAULT ''");
    ensureSqliteColumn('video_durations', 'category_title', "TEXT NOT NULL DEFAULT ''");
    ensureSqliteColumn('video_durations', 'category_checked_at', 'TEXT');
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_video_durations_category ON video_durations(category_id) WHERE category_id != ''",
    );
  }
  runSqliteSchemaMigration(schemaMigrationIds['video-category-metadata-v1'], () => {});

  runSqliteSchemaMigration(schemaMigrationIds['video-topic-taxonomy-v1'], () => {
    db.exec(`CREATE TABLE IF NOT EXISTS video_topics (
    video_id TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    model_version TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(video_id, topic_key, source)
  )`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_video_topics_topic_confidence
    ON video_topics(topic_key, confidence DESC, video_id)`);
  });

  runSqliteSchemaMigration(schemaMigrationIds['recommendation-exposure-v1'], () => {
    db.exec(`CREATE TABLE IF NOT EXISTS recommendation_impressions (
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
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, request_id, surface, shelf, video_id)
  )`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_user_surface_time
    ON recommendation_impressions(user_id, surface, created_at DESC)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_recommendation_impressions_video_time
    ON recommendation_impressions(video_id, created_at DESC)`);
  });

  // Migrate: add playlist_type column if missing (existing DBs)
  ensureSqliteColumn('saved_playlists', 'playlist_type', "TEXT NOT NULL DEFAULT 'youtube'");
  db.exec("CREATE INDEX IF NOT EXISTS idx_saved_playlists_youtube_refresh ON saved_playlists(user_id, updated_at DESC) WHERE playlist_type = 'youtube'");

  // Queue was historically a second persistent save-for-later collection. Move
  // it into the canonical ordered local playlist, then remove the duplicate
  // table. Oldest queued items become the first Watch later items.
  runSqliteSchemaMigration(schemaMigrationIds['watch-queue-to-watch-later-v1'], () => {
    const legacyQueue = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watch_queue'",
    ).get();
    if (!legacyQueue) return;
    db.exec(`
    INSERT OR IGNORE INTO saved_playlists (
      user_id, playlist_id, playlist_type, title, channel_title, channel_id,
      thumbnail_video_id, item_count_text, updated_at
    )
    SELECT DISTINCT user_id, '${WATCH_LATER_PLAYLIST_ID}', 'local',
      '${WATCH_LATER_PLAYLIST_TITLE}', '', '', '', '0 videos', datetime('now')
    FROM watch_queue;

    UPDATE saved_playlists SET playlist_type = 'local',
      title = '${WATCH_LATER_PLAYLIST_TITLE}'
    WHERE playlist_id = '${WATCH_LATER_PLAYLIST_ID}';

    INSERT OR IGNORE INTO local_playlist_items (
      user_id, playlist_id, video_id, title, channel_title, channel_id, position, created_at
    )
    SELECT queue.user_id, '${WATCH_LATER_PLAYLIST_ID}', queue.video_id,
      queue.title, queue.channel_title, queue.channel_id,
      COALESCE((
        SELECT MAX(existing.position) FROM local_playlist_items existing
        WHERE existing.user_id = queue.user_id
          AND existing.playlist_id = '${WATCH_LATER_PLAYLIST_ID}'
      ), 0) + ROW_NUMBER() OVER (
        PARTITION BY queue.user_id ORDER BY queue.created_at ASC, queue.video_id ASC
      ),
      queue.created_at
    FROM watch_queue queue;

    UPDATE saved_playlists SET
      thumbnail_video_id = COALESCE((
        SELECT items.video_id FROM local_playlist_items items
        WHERE items.user_id = saved_playlists.user_id
          AND items.playlist_id = '${WATCH_LATER_PLAYLIST_ID}'
        ORDER BY items.position ASC, items.created_at ASC, items.video_id ASC LIMIT 1
      ), ''),
      item_count_text = (
        SELECT COUNT(*) || CASE WHEN COUNT(*) = 1 THEN ' video' ELSE ' videos' END
        FROM local_playlist_items items
        WHERE items.user_id = saved_playlists.user_id
          AND items.playlist_id = '${WATCH_LATER_PLAYLIST_ID}'
      ),
      updated_at = datetime('now')
    WHERE playlist_id = '${WATCH_LATER_PLAYLIST_ID}';

    DROP TABLE watch_queue;
  `);
  });

  // Migrate: add position column to explore_events if missing
  ensureSqliteColumn('explore_events', 'position', 'INTEGER NOT NULL DEFAULT 0');

  // Migrate: add bounce_seconds column to explore_events if missing
  ensureSqliteColumn('explore_events', 'bounce_seconds', 'INTEGER NOT NULL DEFAULT 0');

  // Create explore_sessions table
  db.exec(`
  CREATE TABLE IF NOT EXISTS explore_sessions (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    started_at TEXT DEFAULT (datetime('now')),
    clicks INTEGER DEFAULT 0,
    total_watch_seconds REAL DEFAULT 0,
    best_completion REAL DEFAULT 0,
    PRIMARY KEY(user_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_sessions_user_started
    ON explore_sessions(user_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_explore_sessions_started ON explore_sessions(started_at);
`);
  runSqliteSchemaMigration(schemaMigrationIds['explore-session-attribution-v1'], () => {
    ensureSqliteColumn('explore_sessions', 'tracks_attribution', 'INTEGER NOT NULL DEFAULT 0');
    db.exec(`
    CREATE TABLE IF NOT EXISTS explore_session_videos (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      video_id TEXT NOT NULL,
      clicked INTEGER NOT NULL DEFAULT 0,
      best_completion REAL NOT NULL DEFAULT 0,
      PRIMARY KEY(user_id, session_id, video_id),
      FOREIGN KEY(user_id, session_id) REFERENCES explore_sessions(user_id, session_id) ON DELETE CASCADE
    );
  `);
  });
  runSqliteSchemaMigration(schemaMigrationIds['explore-played-progress-v1'], () => {
    ensureSqliteColumn('explore_session_videos', 'played_seconds', 'REAL NOT NULL DEFAULT 0');
    ensureSqliteColumn('explore_session_videos', 'played_completion', 'REAL NOT NULL DEFAULT 0');
  });

  // Migrate: add channel_id column to dismissals if missing
  ensureSqliteColumn('dismissals', 'channel_id', "TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_dismissals_user_channel ON dismissals(user_id, channel_id)');

  // Create topic_filters table
  db.exec(`
  CREATE TABLE IF NOT EXISTS topic_filters (
    user_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    filter TEXT NOT NULL,
    PRIMARY KEY(user_id, topic)
  );
`);

  // Incremental Explore aggregates keep cold builds proportional to the
  // candidate set rather than total multi-user history. Per-user co-watch edges
  // materialize the expensive self-join while retaining exact DISTINCT-user
  // semantics at read time.
  const exploreCowatchMaxAgeDays = runtimeConfig.database.exploreCowatchMaximumAgeDays;
  const exploreCowatchPerUserLimit = runtimeConfig.database.exploreCowatchPerUserLimit;
  const exploreCowatchRefreshIntervalMinutes = runtimeConfig.database.exploreCowatchRefreshIntervalMinutes;
  runSqliteSchemaMigration(schemaMigrationIds['watch-played-coverage-v1'], () => {
    ensureSqliteColumn('watch_time', 'played_ranges', 'TEXT');
    ensureSqliteColumn('watch_time', 'watch_completion', 'REAL');
  });
  runSqliteSchemaMigration(schemaMigrationIds['watch-history-reset-v1'], () => {
    db.exec(`CREATE TABLE IF NOT EXISTS watch_history_resets (
    user_id TEXT PRIMARY KEY,
    reset_revision INTEGER NOT NULL
  )`);
  });
  runSqliteSchemaMigration(schemaMigrationIds['individual-accounts-v1'], () => db.exec(accountSchema));
  db.exec(`
    DROP TRIGGER IF EXISTS trg_explore_watch_insert;
    DROP TRIGGER IF EXISTS trg_explore_watch_qualified;
    DROP TRIGGER IF EXISTS trg_explore_watch_unqualified;
    DROP TRIGGER IF EXISTS trg_explore_watch_refresh;
    DROP TRIGGER IF EXISTS trg_explore_watch_delete;
    DROP TRIGGER IF EXISTS trg_explore_impression_insert;
    DROP TRIGGER IF EXISTS trg_explore_impression_update;
    DROP TRIGGER IF EXISTS trg_explore_user_event_insert;
    DROP TRIGGER IF EXISTS trg_explore_user_event_update;
    DROP TRIGGER IF EXISTS trg_explore_user_event_delete;
  `);
  db.exec(`
  CREATE TABLE IF NOT EXISTS explore_video_rollups (
    video_id TEXT PRIMARY KEY,
    engaged_users INTEGER NOT NULL DEFAULT 0,
    rating_up INTEGER NOT NULL DEFAULT 0,
    rating_down INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS explore_channel_rollups (
    channel_id TEXT PRIMARY KEY,
    subscriber_users INTEGER NOT NULL DEFAULT 0,
    total_impressions INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS explore_user_channel_rollups (
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    bounces INTEGER NOT NULL DEFAULT 0,
    returns INTEGER NOT NULL DEFAULT 0,
    last_return_at TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, channel_id)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_user_channel_rollups_updated
    ON explore_user_channel_rollups(user_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS explore_cowatch_edges (
    user_id TEXT NOT NULL,
    source_video_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(user_id, source_video_id, video_id)
  );
  CREATE INDEX IF NOT EXISTS idx_explore_cowatch_source_updated
    ON explore_cowatch_edges(source_video_id, updated_at DESC, video_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_explore_cowatch_updated
    ON explore_cowatch_edges(updated_at);

  CREATE TRIGGER IF NOT EXISTS trg_explore_watch_insert
  AFTER INSERT ON watch_time
  WHEN NEW.duration > 0 AND ${watchCompletionSql('NEW')} > 0.3
  BEGIN
    INSERT INTO explore_video_rollups(video_id, engaged_users, updated_at)
    VALUES (NEW.video_id, 1, datetime('now'))
    ON CONFLICT(video_id) DO UPDATE SET
      engaged_users = engaged_users + 1, updated_at = datetime('now');
    INSERT OR IGNORE INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, NEW.video_id, recent.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent;
    INSERT OR IGNORE INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, recent.video_id, NEW.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_watch_qualified
  AFTER UPDATE OF last_position, duration, watch_completion ON watch_time
  WHEN NOT (OLD.duration > 0 AND ${watchCompletionSql('OLD')} > 0.3)
    AND NEW.duration > 0 AND ${watchCompletionSql('NEW')} > 0.3
  BEGIN
    INSERT INTO explore_video_rollups(video_id, engaged_users, updated_at)
    VALUES (NEW.video_id, 1, datetime('now'))
    ON CONFLICT(video_id) DO UPDATE SET
      engaged_users = engaged_users + 1, updated_at = datetime('now');
    INSERT OR IGNORE INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, NEW.video_id, recent.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent;
    INSERT OR IGNORE INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, recent.video_id, NEW.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_watch_unqualified
  AFTER UPDATE OF last_position, duration, watch_completion ON watch_time
  WHEN OLD.duration > 0 AND ${watchCompletionSql('OLD')} > 0.3
    AND NOT (NEW.duration > 0 AND ${watchCompletionSql('NEW')} > 0.3)
  BEGIN
    UPDATE explore_video_rollups SET engaged_users = MAX(0, engaged_users - 1), updated_at = datetime('now')
      WHERE video_id = OLD.video_id;
    DELETE FROM explore_cowatch_edges
      WHERE user_id = OLD.user_id AND (source_video_id = OLD.video_id OR video_id = OLD.video_id);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_watch_refresh
  AFTER UPDATE ON watch_time
  WHEN OLD.duration > 0 AND ${watchCompletionSql('OLD')} > 0.3
    AND NEW.duration > 0 AND ${watchCompletionSql('NEW')} > 0.3
    AND OLD.updated_at < datetime('now', '-${exploreCowatchRefreshIntervalMinutes} minutes')
  BEGIN
    INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, NEW.video_id, recent.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent
    WHERE true
    ON CONFLICT(user_id, source_video_id, video_id) DO UPDATE SET
      updated_at = MAX(updated_at, excluded.updated_at);
    INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
    SELECT NEW.user_id, recent.video_id, NEW.video_id, MIN(NEW.updated_at, recent.updated_at)
    FROM (
      SELECT video_id, updated_at FROM watch_time
      WHERE user_id = NEW.user_id AND video_id != NEW.video_id
        AND updated_at > datetime('now', '-${exploreCowatchMaxAgeDays} days')
        AND duration > 0 AND ${watchCompletionSql('')} > 0.3
      ORDER BY updated_at DESC LIMIT ${exploreCowatchPerUserLimit}
    ) recent
    WHERE true
    ON CONFLICT(user_id, source_video_id, video_id) DO UPDATE SET
      updated_at = MAX(updated_at, excluded.updated_at);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_watch_delete
  AFTER DELETE ON watch_time
  WHEN OLD.duration > 0 AND ${watchCompletionSql('OLD')} > 0.3
  BEGIN
    UPDATE explore_video_rollups SET engaged_users = MAX(0, engaged_users - 1), updated_at = datetime('now')
      WHERE video_id = OLD.video_id;
    DELETE FROM explore_cowatch_edges
      WHERE user_id = OLD.user_id AND (source_video_id = OLD.video_id OR video_id = OLD.video_id);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_rating_insert AFTER INSERT ON video_ratings BEGIN
    INSERT INTO explore_video_rollups(video_id, rating_up, rating_down, updated_at)
    VALUES (NEW.video_id, CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END,
      CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END, datetime('now'))
    ON CONFLICT(video_id) DO UPDATE SET
      rating_up = MAX(0, rating_up + CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END),
      rating_down = MAX(0, rating_down + CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END),
      updated_at = datetime('now');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_explore_rating_update AFTER UPDATE OF rating ON video_ratings BEGIN
    UPDATE explore_video_rollups SET
      rating_up = MAX(0, rating_up + CASE WHEN NEW.rating = 1 THEN 1 ELSE 0 END - CASE WHEN OLD.rating = 1 THEN 1 ELSE 0 END),
      rating_down = MAX(0, rating_down + CASE WHEN NEW.rating = -1 THEN 1 ELSE 0 END - CASE WHEN OLD.rating = -1 THEN 1 ELSE 0 END),
      updated_at = datetime('now') WHERE video_id = NEW.video_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_explore_rating_delete AFTER DELETE ON video_ratings BEGIN
    UPDATE explore_video_rollups SET
      rating_up = MAX(0, rating_up - CASE WHEN OLD.rating = 1 THEN 1 ELSE 0 END),
      rating_down = MAX(0, rating_down - CASE WHEN OLD.rating = -1 THEN 1 ELSE 0 END),
      updated_at = datetime('now') WHERE video_id = OLD.video_id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_subscription_insert AFTER INSERT ON subscriptions BEGIN
    INSERT INTO explore_channel_rollups(channel_id, subscriber_users, updated_at)
    VALUES (NEW.channel_id, 1, datetime('now'))
    ON CONFLICT(channel_id) DO UPDATE SET subscriber_users = subscriber_users + 1, updated_at = datetime('now');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_explore_subscription_delete AFTER DELETE ON subscriptions BEGIN
    UPDATE explore_channel_rollups SET subscriber_users = MAX(0, subscriber_users - 1), updated_at = datetime('now')
      WHERE channel_id = OLD.channel_id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_impression_delete AFTER DELETE ON explore_events
  WHEN OLD.event_type = 'impression' BEGIN
    UPDATE explore_channel_rollups SET total_impressions = MAX(0, total_impressions - OLD.impression_count),
      updated_at = datetime('now') WHERE channel_id = OLD.channel_id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_explore_user_event_insert AFTER INSERT ON explore_events
  WHEN NEW.event_type != 'impression' BEGIN
    INSERT INTO explore_user_channel_rollups(
      user_id, channel_id, clicks, bounces, returns, last_return_at, updated_at
    ) VALUES (
      NEW.user_id, NEW.channel_id,
      CASE WHEN NEW.event_type = 'click' THEN 1 ELSE 0 END,
      CASE WHEN NEW.event_type = 'bounce' THEN 1 ELSE 0 END,
      CASE WHEN NEW.event_type = 'return' THEN NEW.impression_count ELSE 0 END,
      CASE WHEN NEW.event_type = 'return' THEN NEW.created_at ELSE NULL END,
      datetime('now')
    ) ON CONFLICT(user_id, channel_id) DO UPDATE SET
      clicks = clicks + CASE WHEN NEW.event_type = 'click' THEN 1 ELSE 0 END,
      bounces = bounces + CASE WHEN NEW.event_type = 'bounce' THEN 1 ELSE 0 END,
      returns = returns + CASE WHEN NEW.event_type = 'return' THEN NEW.impression_count ELSE 0 END,
      last_return_at = CASE WHEN NEW.event_type = 'return' THEN NEW.created_at ELSE last_return_at END,
      updated_at = datetime('now');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_explore_user_event_update AFTER UPDATE ON explore_events
  WHEN NEW.event_type = 'return' BEGIN
    UPDATE explore_user_channel_rollups SET
      returns = MAX(0, returns + NEW.impression_count - OLD.impression_count),
      last_return_at = NEW.created_at,
      updated_at = datetime('now')
    WHERE user_id = NEW.user_id AND channel_id = NEW.channel_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_explore_user_event_delete AFTER DELETE ON explore_events BEGIN
    UPDATE explore_user_channel_rollups SET
      impressions = MAX(0, impressions - CASE WHEN OLD.event_type = 'impression' THEN OLD.impression_count ELSE 0 END),
      clicks = MAX(0, clicks - CASE WHEN OLD.event_type = 'click' THEN 1 ELSE 0 END),
      bounces = MAX(0, bounces - CASE WHEN OLD.event_type = 'bounce' THEN 1 ELSE 0 END),
      returns = MAX(0, returns - CASE WHEN OLD.event_type = 'return' THEN OLD.impression_count ELSE 0 END),
      updated_at = datetime('now')
    WHERE user_id = OLD.user_id AND channel_id = OLD.channel_id;
  END;
`);
  runSqliteSchemaMigration(schemaMigrationIds['explore-user-channel-rollup-backfill-v1'], () => {
    db.exec(`INSERT INTO explore_user_channel_rollups(
      user_id, channel_id, impressions, clicks, bounces, returns, last_return_at, updated_at
    )
    SELECT events.user_id, events.channel_id,
      SUM(CASE WHEN events.event_type = 'impression' THEN events.impression_count ELSE 0 END),
      SUM(CASE WHEN events.event_type = 'click' THEN 1 ELSE 0 END),
      SUM(CASE WHEN events.event_type = 'bounce' THEN 1 ELSE 0 END),
      SUM(CASE WHEN events.event_type = 'return' THEN events.impression_count ELSE 0 END),
      MAX(CASE WHEN events.event_type = 'return' THEN events.created_at ELSE NULL END),
      datetime('now')
    FROM explore_events events
    LEFT JOIN explore_user_channel_rollups rollups
      ON rollups.user_id = events.user_id AND rollups.channel_id = events.channel_id
    WHERE rollups.user_id IS NULL
    GROUP BY events.user_id, events.channel_id`);
  });
  // Reconcile the structural invariant even if an older application release
  // incorrectly recorded the generation marker before all DDL completed.
  // ADD COLUMN is guarded by table_info, so this remains safe and idempotent.
  if (schemaMigrationAllowed(
    schemaMigrationIds['watch-time-write-revision-v1'],
    runtimeConfig.database.migrationPhase,
  )) {
    ensureSqliteColumn('watch_time', 'write_revision', 'INTEGER NOT NULL DEFAULT 0');
  }
  runSqliteSchemaMigration(schemaMigrationIds['watch-time-write-revision-v1'], () => {});

  // Migrate: fix double-protocol thumbnail URLs (e.g. "https:https://...")
  const fixed = db.prepare(`UPDATE subscriptions SET thumbnail = SUBSTR(thumbnail, 7) WHERE thumbnail LIKE 'https:https:%'`).run();
  const fixed2 = db.prepare(`UPDATE channels SET thumbnail = SUBSTR(thumbnail, 7) WHERE thumbnail LIKE 'https:https:%'`).run();
  if (fixed.changes || fixed2.changes) {
    console.log(`[db] fixed double-protocol thumbnails: ${fixed.changes} subscriptions, ${fixed2.changes} channels`);
  }
}

// Migrate data/subscriptions.json → DB on startup (one-time)
function migrateLegacySqliteSubscriptions(db: Database.Database, dataDir: string, upsertSubscription: Database.Statement) {
  const subsFile = path.join(dataDir, 'subscriptions.json');
  try {
    if (!fs.existsSync(subsFile)) return;
    const all = JSON.parse(fs.readFileSync(subsFile, 'utf8')) as Record<string, Array<{ channelId: string; title?: string; thumbnail?: string; description?: string }>>;
    const insert = db.transaction(() => {
      for (const [userId, subs] of Object.entries(all)) {
        for (const s of subs) {
          upsertSubscription.run(userId, s.channelId, s.title || '', normalizeThumbnail(s.thumbnail), s.description || '');
        }
      }
    });
    insert();
    fs.renameSync(subsFile, subsFile + '.migrated');
    console.log('Migrated subscriptions.json → SQLite');
  } catch {}
}

export { initializeSqliteSchema, migrateLegacySqliteSubscriptions };
