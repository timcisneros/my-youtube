import { createAccountQueries } from './accounts.js';
import type { DatabaseAPI } from '../../../types.js';
import { openSqliteConnection } from './connection.js';
import { createTagQueries } from './tags.js';
import { createSubscriptionQueries } from './subscriptions.js';
import { createFeedQueries } from './feeds.js';
import { createDownloadQueries } from './downloads.js';
import { createVideoMetadataQueries } from './video-metadata.js';
import { createWatchHistoryQueries } from './watch-history.js';
import { createPlaylistQueries } from './playlists.js';
import { createPersonalizationQueries } from './personalization.js';
import { createExploreEventQueries } from './explore-events.js';
import { createRecommendationQueries } from './recommendations.js';
import { createMaintenanceQueries } from './maintenance.js';

export async function createLocalSqliteDatabase(ownsSqliteDatabase: boolean): Promise<DatabaseAPI> {
  const connection = await openSqliteConnection(ownsSqliteDatabase);
  return {
    ...createAccountQueries(connection),
    ...createTagQueries(connection),
    ...createSubscriptionQueries(connection),
    ...createFeedQueries(connection),
    ...createDownloadQueries(connection),
    ...createVideoMetadataQueries(connection),
    ...createWatchHistoryQueries(connection),
    ...createPlaylistQueries(connection),
    ...createPersonalizationQueries(connection),
    ...createExploreEventQueries(connection),
    ...createRecommendationQueries(connection),
    ...createMaintenanceQueries(connection),
    optimizeDatabase: connection.optimizeDatabase,
    runInSavepoint: connection.runInSavepoint,
    close: connection.close,
  };
}
