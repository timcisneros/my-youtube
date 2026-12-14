import { runtimeConfig } from './runtime-config.js';

type VideoJobPrefix = 'download' | 'extract';

function extractionUpstreamSuffix(prefix: VideoJobPrefix) {
  return prefix === 'extract' ? runtimeConfig.streaming.youtubeProxyCacheSuffix : '';
}

function videoQueueJobId(prefix: VideoJobPrefix, videoId: string) {
  return `${prefix}${extractionUpstreamSuffix(prefix)}-${videoId}`;
}

async function findVideoQueueJob<T>(
  queue: { getJob(id: string): Promise<T | undefined> },
  prefix: VideoJobPrefix,
  videoId: string,
) {
  const current = await queue.getJob(videoQueueJobId(prefix, videoId));
  if (extractionUpstreamSuffix(prefix)) return current;
  // Older BullMQ releases allowed colon-separated custom IDs.
  return current ?? await queue.getJob(`${prefix}:${videoId}`);
}

export { findVideoQueueJob, videoQueueJobId };
