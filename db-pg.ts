import { accountQueries } from './lib/database/postgres/accounts.js';
import type { DatabaseAPI } from './types.js';
import { close, ready, runInSavepoint } from './lib/database/postgres/connection.js';
import { tagQueries } from './lib/database/postgres/tags.js';
import { subscriptionQueries } from './lib/database/postgres/subscriptions.js';
import { feedQueries } from './lib/database/postgres/feeds.js';
import { downloadQueries } from './lib/database/postgres/downloads.js';
import { videoMetadataQueries } from './lib/database/postgres/video-metadata.js';
import { watchHistoryQueries } from './lib/database/postgres/watch-history.js';
import { playlistQueries } from './lib/database/postgres/playlists.js';
import { personalizationQueries } from './lib/database/postgres/personalization.js';
import { exploreEventQueries } from './lib/database/postgres/explore-events.js';
import { recommendationQueries } from './lib/database/postgres/recommendations.js';
import { maintenanceQueries } from './lib/database/postgres/maintenance.js';

const api: DatabaseAPI = {
  _ready: ready,
  ...accountQueries,
  ...tagQueries,
  ...subscriptionQueries,
  ...feedQueries,
  ...downloadQueries,
  ...videoMetadataQueries,
  ...watchHistoryQueries,
  ...playlistQueries,
  ...personalizationQueries,
  ...exploreEventQueries,
  ...recommendationQueries,
  ...maintenanceQueries,
  runInSavepoint,
  close,
};

export default api;
