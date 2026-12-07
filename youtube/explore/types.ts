import type { DatabaseAPI, VideoTopic } from '../../types.js';
import type { ExploreConfig } from './config.js';

export interface ExploreVideo {
  videoId: string;
  title: string;
  thumbnail: string;
  channelTitle: string;
  channelId: string;
  publishedAt: string;
  reason?: string;
  topicKeys?: string[];
}

export interface ExploreResult {
  videos: ExploreVideo[];
  continueWatching: ExploreVideo[]; // deprecated — kept for interface compat
  newVideoIds: string[];
  boostedChannelIds: string[];
  watchLaterVideoIds: string[];
  mutedChannelIds: string[];
  ratings: Array<{ video_id: string; rating: number }>;
  topicFilters: Array<{ topic: string; filter: string }>;
  durationSeconds: Record<string, number>;
  liveStatuses: Record<string, string>;
  viewCounts: Record<string, number>;
  categoryIds: Record<string, string>;
  categoryTitles: Record<string, string>;
  videoTopics: Record<string, VideoTopic[]>;
  personalizedTopics: Array<{ topicKey: string; title: string; videoCount: number }>;
}

export type ExploreDatabase = Pick<DatabaseAPI,
  | 'getCoWatchedVideos'
  | 'getExploreCandidateSignals'
  | 'getExploreRssSnapshotForUser'
  | 'getExploreUserSignals'
  | 'getExploreWatchTimes'
  | 'getVideoTopics'
  | 'getRecentExploreSessions'
  | 'getRecentSubscriptionDates'
  | 'getRelatedVideosForSources'
>;

export type ExploreWatchTimes = Awaited<ReturnType<ExploreDatabase['getExploreWatchTimes']>>;

export interface ExploreRun {
  config: ExploreConfig;
  now: number;
  sessionStartMs?: number;
  cachedTokens(text: string): string[];
  pauseForCpuSlice(): Promise<void> | undefined;
}

export interface ScoredExploreVideo {
  video: ExploreVideo;
  score: number;
}
