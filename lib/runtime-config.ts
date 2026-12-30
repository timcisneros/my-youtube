import { createHash } from 'node:crypto';

type RuntimeEnvironment = NodeJS.ProcessEnv;
type WorkerCapability = 'extraction' | 'downloads' | 'rss-refresh' | 'playlist-refresh';

const operationalTextKeys = new Set([
  'APP_ROOT',
  'CLOUDFLARE_ACCESS_AUD',
  'CLOUDFLARE_ACCESS_TEAM_DOMAIN',
  'COOKIES_FILE_PATH',
  'YOUTUBE_COOKIE_OPERATOR_EMAILS',
  'DATABASE_PROCESS_ROLE',
  'METRICS_TOKEN',
  'STREAM_SECRET',
  'WIDEVINE_LICENSE_URL',
  'YTDLP_BIN',
  'YTDLP_WARMUP_VIDEO',
  'YTDLP_JS_RUNTIME',
  'YT_COOKIES_FROM_BROWSER',
]);
const operationalBooleanKeys = new Set([
  'EXTRACTION_PARSE_WORKER',
  'YTDLP_PLAYBACK_WORKER',
  'METRICS_ALLOW_PUBLIC',
  'METRICS_CLUSTER_AGGREGATION',
  'SKIP_DATABASE_MIGRATIONS',
  'SQLITE_EXPLORE_WORKER',
  'UPSTREAM_PARSE_WORKER',
]);

function validatedOperationalEnvironment(env: RuntimeEnvironment = process.env) {
  return new Proxy(Object.create(null) as Record<string, string | undefined>, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined;
      const value = env[property];
      if (value === undefined) return undefined;
      const normalized = String(value).trim();
      if (operationalTextKeys.has(property)) return normalized;
      if (operationalBooleanKeys.has(property)) {
        if (!['0', '1'].includes(normalized)) {
          throw new Error(`${property} must be 0 or 1`);
        }
        return normalized;
      }
      if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(normalized)
        || !Number.isFinite(Number(normalized))) {
        throw new Error(`${property} must be a finite number`);
      }
      return normalized;
    },
  }) as Readonly<Record<string, string | undefined>>;
}

function textValue(env: RuntimeEnvironment, key: string, fallback = '') {
  const value = env[key];
  return value === undefined ? fallback : String(value).trim();
}

function integerValue(
  env: RuntimeEnvironment,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const raw = textValue(env, key);
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw)) throw new Error(`${key} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${key} must be a safe integer`);
  if (value < minimum || value > maximum) {
    throw new Error(`${key} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function numberValue(
  env: RuntimeEnvironment,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const raw = textValue(env, key);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${key} must be a finite number`);
  if (value < minimum || value > maximum) {
    throw new Error(`${key} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function booleanValue(env: RuntimeEnvironment, key: string, fallback = false) {
  const raw = textValue(env, key).toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`${key} must be a boolean value`);
}

function optionalUrl(
  env: RuntimeEnvironment,
  key: string,
  protocols: readonly string[],
) {
  const raw = textValue(env, key);
  if (!raw) return '';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${key} must be a valid URL`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${key} must use ${protocols.join(' or ')}`);
  }
  return parsed.href;
}

function validProductionSecret(secret: string) {
  return secret.length >= 32 && !/replace|changeme|generate-a-random|dev-secret/i.test(secret);
}

function workerCapabilities(env: RuntimeEnvironment) {
  const allowed = new Set<WorkerCapability>(['extraction', 'downloads', 'rss-refresh', 'playlist-refresh']);
  const capabilities = textValue(env, 'REQUIRED_WORKER_CAPABILITIES')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  for (const capability of capabilities) {
    if (!allowed.has(capability as WorkerCapability)) {
      throw new Error(`REQUIRED_WORKER_CAPABILITIES contains unsupported capability: ${capability}`);
    }
  }
  return Object.freeze([...new Set(capabilities)] as WorkerCapability[]);
}

function loadRuntimeConfig(env: RuntimeEnvironment = process.env) {
  const nodeEnv = textValue(env, 'NODE_ENV', 'development');
  const production = nodeEnv === 'production';
  const sessionSecret = textValue(env, 'SESSION_SECRET', production ? '' : 'dev-secret');
  if (production && !validProductionSecret(sessionSecret)) {
    throw new Error('Production requires SESSION_SECRET with at least 32 non-placeholder characters');
  }
  const releaseSha = textValue(env, 'APP_RELEASE_SHA');
  if (releaseSha && !/^[0-9a-f]{40}$/.test(releaseSha)) {
    throw new Error('APP_RELEASE_SHA must be a full lowercase hexadecimal commit SHA');
  }

  const redisUrl = optionalUrl(env, 'REDIS_URL', ['redis:', 'rediss:']);
  const cacheRedisUrl = optionalUrl(env, 'CACHE_REDIS_URL', ['redis:', 'rediss:']) || redisUrl;
  const queueRedisUrl = optionalUrl(env, 'QUEUE_REDIS_URL', ['redis:', 'rediss:']) || redisUrl;
  const databaseUrl = optionalUrl(env, 'DATABASE_URL', ['postgres:', 'postgresql:']);
  const databaseSslRaw = textValue(env, 'DATABASE_SSL').toLowerCase();
  const databaseSsl = databaseSslRaw
    ? (booleanValue(env, 'DATABASE_SSL') ? 'require' : 'disable')
    : 'auto';
  const publicBaseUrl = optionalUrl(env, 'PUBLIC_BASE_URL', ['http:', 'https:']);
  if (publicBaseUrl) {
    const parsedPublicBaseUrl = new URL(publicBaseUrl);
    if (parsedPublicBaseUrl.username || parsedPublicBaseUrl.password
      || parsedPublicBaseUrl.pathname !== '/' || parsedPublicBaseUrl.search || parsedPublicBaseUrl.hash) {
      throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin without credentials, path, query, or fragment');
    }
  }
  const youtubeProxyUrl = optionalUrl(env, 'YOUTUBE_UPSTREAM_PROXY_URL', ['http:', 'https:']);
  if (youtubeProxyUrl && new URL(youtubeProxyUrl).origin + '/' !== youtubeProxyUrl) {
    throw new Error('YOUTUBE_UPSTREAM_PROXY_URL must be an HTTP(S) origin without credentials, path, query, or fragment');
  }
  const downloadStorageMode = textValue(env, 'DOWNLOAD_STORAGE_MODE', 'local').toLowerCase();
  if (downloadStorageMode !== 'local') {
    throw new Error('DOWNLOAD_STORAGE_MODE currently supports only local persistent filesystems');
  }
  const databaseProcessRole = textValue(env, 'DATABASE_PROCESS_ROLE', 'application');
  if (databaseProcessRole !== 'application' && databaseProcessRole !== 'migrator') {
    throw new Error('DATABASE_PROCESS_ROLE must be application or migrator');
  }
  const databaseMigrationPhase = textValue(
    env,
    'DATABASE_MIGRATION_PHASE',
    production ? 'expand' : 'all',
  );
  if (!['all', 'expand', 'contract'].includes(databaseMigrationPhase)) {
    throw new Error('DATABASE_MIGRATION_PHASE must be all, expand, or contract');
  }
  const requiredWorkerCapabilities = workerCapabilities(env);
  const downloadStorageSharedFilesystem = booleanValue(env, 'DOWNLOAD_STORAGE_SHARED_FILESYSTEM');
  if (requiredWorkerCapabilities.length > 0 && !queueRedisUrl) {
    throw new Error('REQUIRED_WORKER_CAPABILITIES requires QUEUE_REDIS_URL or REDIS_URL');
  }
  if (requiredWorkerCapabilities.includes('rss-refresh')
    && !booleanValue(env, 'RSS_REFRESH_QUEUE_ENABLED')) {
    throw new Error('rss-refresh capability requires RSS_REFRESH_QUEUE_ENABLED');
  }
  if (requiredWorkerCapabilities.includes('playlist-refresh')
    && !booleanValue(env, 'PLAYLIST_REFRESH_QUEUE_ENABLED')) {
    throw new Error('playlist-refresh capability requires PLAYLIST_REFRESH_QUEUE_ENABLED');
  }
  if (requiredWorkerCapabilities.includes('downloads') && !downloadStorageSharedFilesystem) {
    throw new Error('downloads capability requires DOWNLOAD_STORAGE_SHARED_FILESYSTEM');
  }
  const extractionQueueMaxJobs = integerValue(env, 'EXTRACTION_QUEUE_MAX_JOBS', 200, 2, 100_000);
  const downloadQueueMaxJobs = integerValue(env, 'DOWNLOAD_QUEUE_MAX_JOBS', 100, 1, 100_000);
  const streamingDispatcherConnections = integerValue(env, 'UNDICI_GLOBAL_CONNECTIONS', 128, 16, 4_096);

  return Object.freeze({
    environment: Object.freeze({
      nodeEnv,
      production,
      fixtureMode: booleanValue(env, 'PLAYER_FIXTURES'),
      deploymentProfile: textValue(env, 'DEPLOYMENT_PROFILE'),
      releaseSha,
    }),
    http: Object.freeze({
      port: integerValue(env, 'PORT', 3000, 1, 65_535),
      bindAddress: textValue(env, 'BIND_ADDRESS'),
      publicBaseUrl,
      trustProxyHops: integerValue(env, 'TRUST_PROXY_HOPS', 0, 0, 16),
    }),
    session: Object.freeze({
      secret: sessionSecret,
      allowClusteredSqlite: booleanValue(env, 'ALLOW_CLUSTERED_SQLITE_SESSIONS'),
    }),
    redis: Object.freeze({
      coordinationUrl: redisUrl,
      cacheUrl: cacheRedisUrl,
      queueUrl: queueRedisUrl,
      connectTimeoutMs: integerValue(env, 'REDIS_CONNECT_TIMEOUT_MS', 2_000, 250, 60_000),
      commandTimeoutMs: integerValue(env, 'REDIS_COMMAND_TIMEOUT_MS', 2_000, 250, 60_000),
    }),
    database: Object.freeze({
      url: databaseUrl,
      ssl: databaseSsl,
      skipMigrations: booleanValue(env, 'SKIP_DATABASE_MIGRATIONS'),
      sqliteWorkerEnabled: booleanValue(env, 'SQLITE_DATABASE_WORKER', true),
      poolMax: integerValue(env, 'DATABASE_POOL_MAX', 0, 0, 1_000),
      connectTimeoutMs: integerValue(env, 'DATABASE_CONNECT_TIMEOUT_MS', 3_000, 500, 60_000),
      idleTimeoutMs: integerValue(env, 'DATABASE_IDLE_TIMEOUT_MS', 30_000, 1_000, 600_000),
      queryTimeoutMs: integerValue(env, 'DATABASE_QUERY_TIMEOUT_MS', 15_000, 1_000, 600_000),
      sqliteWorkerMaximumPending: integerValue(env, 'SQLITE_DATABASE_WORKER_MAX_PENDING', 1_024, 16, 100_000),
      sqliteWorkerCallTimeoutMs: integerValue(env, 'SQLITE_DATABASE_WORKER_CALL_TIMEOUT_MS', 30_000, 1_000, 600_000),
      migrationProcess: databaseProcessRole === 'migrator',
      migrationPhase: databaseMigrationPhase as 'all' | 'expand' | 'contract',
      legacyRssMigrationBatchSize: integerValue(env, 'RSS_LEGACY_MIGRATION_BATCH_SIZE', 200, 1, 1_000),
      exploreCowatchMaximumAgeDays: integerValue(env, 'EXPLORE_COWATCH_MAX_AGE_DAYS', 90, 7, 365),
      exploreCowatchPerUserLimit: integerValue(env, 'EXPLORE_COWATCH_PER_USER_LIMIT', 50, 5, 200),
      exploreCowatchRefreshIntervalMinutes: integerValue(
        env,
        'EXPLORE_COWATCH_REFRESH_INTERVAL_MINUTES',
        60,
        5,
        24 * 60,
      ),
    }),
    cluster: Object.freeze({
      requestedWorkers: integerValue(
        env,
        env.WEB_CONCURRENCY !== undefined ? 'WEB_CONCURRENCY' : 'WORKER_COUNT',
        0,
        0,
        16,
      ),
      workerCount: integerValue(env, 'CLUSTER_WORKER_COUNT', 1, 1, 16),
      workerSlot: integerValue(env, 'CLUSTER_WORKER_SLOT', 0, 0, 15),
      metricsCollectionTimeoutMs: integerValue(env, 'CLUSTER_METRICS_TIMEOUT_MS', 1_000, 100, 60_000),
      metricsSnapshotTtlMs: integerValue(env, 'METRICS_SNAPSHOT_TTL_MS', 1_000, 250, 60_000),
    }),
    statusConnections: Object.freeze({
      maximum: integerValue(env, 'STATUS_MAX_CONNECTIONS', 1_000, 1, 100_000),
      perIpMaximum: integerValue(env, 'STATUS_MAX_CONNECTIONS_PER_IP', 8, 1, 1_000),
    }),
    admission: Object.freeze({
      controlBurst: integerValue(env, 'CONTROL_RATE_BURST', 60, 1, 100_000),
      controlPerSecond: numberValue(env, 'CONTROL_RATE_PER_SECOND', 8, 0.1, 10_000),
      chatImageBurst: integerValue(env, 'CHAT_IMAGE_RATE_BURST', 160, 1, 100_000),
      chatImagePerSecond: numberValue(env, 'CHAT_IMAGE_RATE_PER_SECOND', 30, 0.1, 10_000),
      liveChatBurst: integerValue(env, 'LIVE_CHAT_RATE_BURST', 12, 1, 100_000),
      liveChatPerSecond: numberValue(env, 'LIVE_CHAT_RATE_PER_SECOND', 2, 0.1, 10_000),
      playerTelemetryBurst: integerValue(env, 'PLAYER_TELEMETRY_RATE_BURST', 30, 1, 100_000),
      playerTelemetryPerSecond: numberValue(env, 'PLAYER_TELEMETRY_RATE_PER_SECOND', 5, 0.1, 10_000),
      extractionBurst: integerValue(env, 'EXTRACTION_RATE_BURST', 5, 1, 10_000),
      extractionWindowMs: integerValue(env, 'EXTRACTION_RATE_WINDOW_MS', 60_000, 1_000, 3_600_000),
    }),
    watchTime: Object.freeze({
      writeDelayMs: integerValue(env, 'WATCH_TIME_WRITE_DELAY_MS', 5_000, 1_000, 60_000),
      maximumPending: integerValue(env, 'WATCH_TIME_MAX_PENDING', 10_000, 100, 1_000_000),
      writeConcurrency: integerValue(
        env,
        'WATCH_TIME_WRITE_CONCURRENCY',
        databaseUrl ? 4 : 1,
        1,
        64,
      ),
    }),
    telemetry: Object.freeze({
      playerEventLogSampleRate: numberValue(env, 'PLAYER_EVENT_LOG_SAMPLE_RATE', 0.01, 0, 1),
    }),
    metrics: Object.freeze({
      maximumSeries: integerValue(env, 'MAX_METRIC_SERIES', 2_000, 100, 1_000_000),
    }),
    streaming: Object.freeze({
      youtubeProxyUrl,
      // Signed formats from a different egress can fail even while fresh.
      youtubeProxyCacheSuffix: youtubeProxyUrl
        ? '-' + createHash('sha256').update(youtubeProxyUrl).digest('hex').slice(0, 16)
        : '',
      basicExtractionTtlMs: integerValue(env, 'BASIC_EXTRACTION_TTL_MS', 45_000, 1_000, 600_000),
      dispatcherConnections: streamingDispatcherConnections,
      outboundGlobalConcurrency: integerValue(
        env,
        'OUTBOUND_MEDIA_GLOBAL_CONCURRENCY',
        streamingDispatcherConnections,
        1,
        4_096,
      ),
      originConnections: integerValue(env, 'UNDICI_CONNECTIONS', 16, 1, 512),
      outboundMaximumQueue: integerValue(env, 'OUTBOUND_MEDIA_MAX_QUEUE', 512, 16, 100_000),
      outboundQueueTimeoutMs: integerValue(env, 'OUTBOUND_MEDIA_QUEUE_TIMEOUT_MS', 10_000, 1_000, 600_000),
      extractionConcurrency: integerValue(env, 'MAX_CONCURRENT_YTDLP', 4, 1, 128),
      extractionMaximumQueue: integerValue(env, 'YTDLP_MAX_QUEUE', 128, 8, 100_000),
      extractionQueueTimeoutMs: integerValue(env, 'YTDLP_QUEUE_TIMEOUT_MS', 75_000, 500, 600_000),
      extractionCacheMaximumBytes: integerValue(env, 'EXTRACTION_CACHE_MAX_BYTES', 1024 * 1024, 128 * 1024, 64 * 1024 * 1024),
      formatCacheMaximumBytes: integerValue(env, 'FORMAT_CACHE_L1_BYTES', 64 * 1024 * 1024, 4 * 1024 * 1024, 2 * 1024 ** 3),
      formatCacheMaximumValueBytes: integerValue(env, 'FORMAT_CACHE_L1_MAX_VALUE_BYTES', 4 * 1024 * 1024, 1024 * 1024, 128 * 1024 * 1024),
      captionCacheMaximumBytes: integerValue(env, 'VTT_CACHE_L1_BYTES', 32 * 1024 * 1024, 8 * 1024 * 1024, 512 * 1024 * 1024),
      captionMaximumBytes: integerValue(env, 'MAX_VTT_BYTES', 5 * 1024 * 1024, 256 * 1024, 64 * 1024 * 1024),
    }),
    workers: Object.freeze({
      requiredCapabilities: requiredWorkerCapabilities,
      extractionConcurrency: integerValue(env, 'MAX_EXTRACTION_WORKERS', 2, 1, 64),
      extractionJobMaxAgeMs: integerValue(env, 'EXTRACTION_QUEUE_JOB_MAX_AGE_MS', 180_000, 30_000, 3_600_000),
      downloadConcurrency: integerValue(env, 'DOWNLOAD_JOB_CONCURRENCY', 2, 1, 32),
      downloadFormatGlobalConcurrency: integerValue(env, 'DOWNLOAD_FORMAT_GLOBAL_CONCURRENCY', 4, 1, 128),
      downloadFormatLeaseMs: integerValue(env, 'DOWNLOAD_FORMAT_SLOT_LEASE_MS', 120_000, 30_000, 3_600_000),
      downloadFormatWaitMs: integerValue(env, 'DOWNLOAD_FORMAT_SLOT_WAIT_MS', 600_000, 5_000, 3_600_000),
      downloadJobMaxAgeMs: integerValue(env, 'DOWNLOAD_QUEUE_JOB_MAX_AGE_MS', 600_000, 60_000, 3_600_000),
      rssRefreshEnabled: booleanValue(env, 'RSS_REFRESH_QUEUE_ENABLED'),
      rssRefreshConcurrency: integerValue(env, 'RSS_REFRESH_CONCURRENCY', 6, 1, 64),
      playlistRefreshEnabled: booleanValue(env, 'PLAYLIST_REFRESH_QUEUE_ENABLED'),
      playlistRefreshConcurrency: integerValue(env, 'PLAYLIST_REFRESH_CONCURRENCY', 2, 1, 32),
    }),
    queues: Object.freeze({
      metricsDebounceMs: integerValue(env, 'QUEUE_METRICS_DEBOUNCE_MS', 100, 25, 60_000),
      extraction: Object.freeze({
        maximumJobs: extractionQueueMaxJobs,
        playbackReserve: integerValue(
          env,
          'EXTRACTION_QUEUE_PLAYBACK_RESERVE',
          Math.min(50, extractionQueueMaxJobs - 1),
          1,
          extractionQueueMaxJobs - 1,
        ),
        admissionLeaseMs: integerValue(
          env,
          'EXTRACTION_QUEUE_ADMISSION_LEASE_MS',
          900_000,
          60_000,
          86_400_000,
        ),
      }),
      downloads: Object.freeze({
        maximumJobs: downloadQueueMaxJobs,
        maximumJobsPerOwner: integerValue(
          env,
          'DOWNLOAD_QUEUE_MAX_JOBS_PER_OWNER',
          Math.min(5, downloadQueueMaxJobs),
          1,
          downloadQueueMaxJobs,
        ),
        admissionLeaseMs: integerValue(
          env,
          'DOWNLOAD_QUEUE_ADMISSION_LEASE_MS',
          7_200_000,
          60_000,
          86_400_000,
        ),
      }),
      rssRefresh: Object.freeze({
        waitTimeoutMs: integerValue(env, 'RSS_QUEUE_WAIT_TIMEOUT_MS', 25_000, 5_000, 600_000),
        batchWaitTimeoutMs: integerValue(env, 'RSS_QUEUE_BATCH_WAIT_TIMEOUT_MS', 180_000, 5_000, 600_000),
        dedupeMs: integerValue(env, 'RSS_REFRESH_DEDUPE_MS', 900_000, 60_000, 86_400_000),
        jitterMs: integerValue(env, 'RSS_REFRESH_JITTER_MS', 5_000, 0, 600_000),
      }),
    }),
    storage: Object.freeze({
      downloadMode: downloadStorageMode as 'local',
      sharedFilesystem: downloadStorageSharedFilesystem,
      manifestCacheTtlMs: integerValue(env, 'DOWNLOAD_MANIFEST_CACHE_TTL_MS', 30_000, 5_000, 300_000),
      manifestNegativeTtlMs: integerValue(env, 'DOWNLOAD_MANIFEST_NEGATIVE_TTL_MS', 5_000, 1_000, 30_000),
      maximumFormatBytes: integerValue(env, 'DOWNLOAD_MAX_FORMAT_BYTES', 12 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
      maximumVideoBytes: integerValue(env, 'DOWNLOAD_MAX_VIDEO_BYTES', 20 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
      maximumBytes: integerValue(env, 'DOWNLOAD_STORAGE_MAX_BYTES', 200 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
      minimumFreeBytes: integerValue(env, 'DOWNLOAD_MIN_FREE_BYTES', 2 * 1024 ** 3, 0, Number.MAX_SAFE_INTEGER),
      minimumFreeRatio: numberValue(env, 'DOWNLOAD_MIN_FREE_RATIO', 0.05, 0, 0.95),
      unknownFormatReservationBytes: integerValue(env, 'DOWNLOAD_UNKNOWN_FORMAT_RESERVATION_BYTES', 2 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
      reservationLeaseMs: integerValue(env, 'DOWNLOAD_STORAGE_RESERVATION_LEASE_MS', 7_200_000, 60_000, 86_400_000),
      partMaximumAgeMs: integerValue(env, 'DOWNLOAD_PART_MAX_AGE_MS', 21_600_000, 60_000, 604_800_000),
      maintenanceBatchSize: integerValue(env, 'DOWNLOAD_MAINTENANCE_BATCH_SIZE', 64, 1, 10_000),
      maintenanceTimeBudgetMs: integerValue(env, 'DOWNLOAD_MAINTENANCE_TIME_BUDGET_MS', 5_000, 100, 600_000),
      maintenanceIntervalMs: integerValue(env, 'DOWNLOAD_MAINTENANCE_INTERVAL_MS', 3_600_000, 1_000, 86_400_000),
      maintenanceInitialDelayMs: integerValue(env, 'DOWNLOAD_MAINTENANCE_INITIAL_DELAY_MS', 30_000, 0, 600_000),
      reconcileIntervalMs: integerValue(env, 'DOWNLOAD_STORAGE_RECONCILE_INTERVAL_MS', 3_600_000, 1_000, 86_400_000),
      reconcileInitialDelayMs: integerValue(env, 'DOWNLOAD_STORAGE_RECONCILE_INITIAL_DELAY_MS', 60_000, 0, 600_000),
      reconcileBatchSize: integerValue(env, 'DOWNLOAD_STORAGE_RECONCILE_BATCH_SIZE', 256, 1, 10_000),
      manifestMigrationConcurrency: integerValue(env, 'DOWNLOAD_MANIFEST_CONCURRENCY', 8, 1, 32),
      manifestMigrationBatchSize: integerValue(env, 'DOWNLOAD_MANIFEST_BATCH_SIZE', 256, 16, 2_000),
    }),
    lifecycle: Object.freeze({
      shutdownGraceMs: integerValue(env, 'SHUTDOWN_GRACE_MS', 25_000, 5_000, 120_000),
    }),
  });
}

const runtimeConfig = loadRuntimeConfig();
const operationalEnvironment = validatedOperationalEnvironment();

export {
  loadRuntimeConfig,
  operationalEnvironment,
  runtimeConfig,
  validatedOperationalEnvironment,
};
