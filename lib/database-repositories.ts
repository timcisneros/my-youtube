import database from './database-provider.js';
import type { DatabaseAPI } from '../types.js';

type AsyncValue<Value> = Value extends (...args: infer Args) => infer Result
  ? (...args: Args) => Promise<Awaited<Result>>
  : Promise<Awaited<Value>>;
type AsyncRepository<Keys extends keyof DatabaseAPI> = {
  readonly [Key in Keys]: AsyncValue<DatabaseAPI[Key]>;
};

function pickRepository<const Keys extends readonly (keyof DatabaseAPI)[]>(keys: Keys) {
  const repository = {} as AsyncRepository<Keys[number]>;
  for (const key of keys) {
    const value = database[key];
    Object.defineProperty(repository, key, {
      enumerable: true,
      value: typeof value === 'function'
        ? (...args: unknown[]) => Promise.resolve(
          (value as (...parameters: unknown[]) => unknown).apply(database, args),
        )
        : Promise.resolve(value),
    });
  }
  return Object.freeze(repository);
}

// Route families receive only the persistence capabilities they own. The
// adapters may remain SQLite or PostgreSQL, while feature code no longer takes
// a 100+ method god-interface as an implicit service locator.
const playbackDatabase = pickRepository([
  'getExploreUserSignals',
  'getExploreWatchTimes',
  'getLiveStatuses',
  'getLocalPlaylistItemsCursorPage',
  'getLocalPlaylistItems',
  'getPlayerBootstrapData',
  'getSavedPlaylist',
  'getThumbnailMetadata',
  'getWatchTimes',
] as const);

const playlistDatabase = pickRepository([
  'addLocalPlaylistItem',
  'getLocalPlaylistItems',
  'getLocalPlaylistItemsCursorPage',
  'getLocalPlaylistSummary',
  'getSavedPlaylist',
  'getSavedPlaylistsCursorPage',
  'getSavedYoutubePlaylistIds',
  'isPlaylistSaved',
  'moveLocalPlaylistItem',
  'removeLocalPlaylistItem',
  'savePlaylist',
  'unsavePlaylist',
] as const);

const downloadDatabase = pickRepository([
  '_ready',
  'adjustDownloadStorageBytes',
  'completeDownload',
  'deleteDownload',
  'failDownload',
  'getOwnedDownload',
  'getDownloadsCursorPage',
  'saveDownloadOwner',
  'removeDownloadOwner',
  'getDownloadStorageUsage',
  'getThumbnailMetadata',
  'reconcileDownloadStorageBytes',
  'updateDownloadProgress',
  'upsertDownload',
] as const);

const accountDatabase = pickRepository([
  'getAccount', 'getAccountSession', 'createAccount', 'updateAccount', 'deleteAccount',
] as const);

const applicationDatabase = pickRepository([
  '_ready',
  'claimMaintenanceLease',
  'close',
  'getDuration',
  'hasSchemaMigration',
  'getWatchTime',
  'getWatchTimes',
  'optimizeDatabase',
  'pruneExploreCowatchEdges',
  'pruneExploreEvents',
  'pruneExploreSessions',
  'pruneRelatedVideos',
  'setWatchTime',
] as const);

const mediaMetadataDatabase = pickRepository([
  'getChannel',
  'getDuration',
  'getDurations',
  'getLiveStatus',
  'getThumbnailMetadata',
  'getVideoTopics',
  'getVideoDisplayMetadata',
  'setVideoDescription',
  'setVideoMetadata',
  'setVideoTags',
  'setVideoTopics',
  'upsertChannel',
  'upsertRelatedVideos',
] as const);

const subscriptionDatabase = pickRepository([
  'deleteSubscription',
  'getSavedPlaylists',
  'getSubscriptionsCursorPage',
  'replaceLocalPlaylistItems',
  'savePlaylist',
  'unsavePlaylist',
  'upsertSubscriptions',
] as const);

const personalizationDatabase = pickRepository([
  'addTag',
  'boostChannel',
  'dismissVideo',
  'getDismissalCountByChannel',
  'getTopicFilters',
  'muteChannel',
  'rateVideo',
  'removeTag',
  'removeTopicFilter',
  'setTopicFilter',
  'unboostChannel',
  'undismissVideo',
  'unmuteChannel',
  'unrateVideo',
] as const);

const exploreDatabase = pickRepository([
  'getCoWatchedVideos',
  'getExploreCandidateSignals',
  'getExploreRssSnapshotForUser',
  'getExploreUserSignals',
  'getExploreWatchTimes',
  'getVideoTopics',
  'getRecentExploreSessions',
  'getRecentSubscriptionDates',
  'getRelatedVideosForSources',
  'logExploreBounce',
  'logExploreClick',
  'logExploreImpressions',
  'logExploreReturn',
  'resetRecommendations',
  'startExploreSession',
] as const);

const feedDatabase = pickRepository([
  'getRssCache',
  'getRssVideosCursorPageForUser',
  'getStaleRssRefreshCandidatesForUser',
  'getStaleSubscriptionActivityCandidatesForUser',
  'getSubscriptionActivitiesForUser',
  'setRssCache',
  'touchSubscriptionActivitySync',
  'upsertChannel',
  'upsertSubscriptionActivities',
] as const);

const systemPlaylistDatabase = pickRepository([
  'addLocalPlaylistItem',
  'getLocalPlaylistItems',
  'getLocalPlaylistSummary',
  'getSavedPlaylist',
  'removeLocalPlaylistItem',
  'savePlaylist',
] as const);

export {
  accountDatabase,
  applicationDatabase,
  downloadDatabase,
  exploreDatabase,
  feedDatabase,
  mediaMetadataDatabase,
  personalizationDatabase,
  playbackDatabase,
  playlistDatabase,
  subscriptionDatabase,
  systemPlaylistDatabase,
};
export type { AsyncRepository };
