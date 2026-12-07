type VideoJobPrefix = 'download' | 'extract';

function videoQueueJobId(prefix: VideoJobPrefix, videoId: string) {
  return `${prefix}-${videoId}`;
}

async function findVideoQueueJob<T>(
  queue: { getJob(id: string): Promise<T | undefined> },
  prefix: VideoJobPrefix,
  videoId: string,
) {
  const current = await queue.getJob(videoQueueJobId(prefix, videoId));
  // Older BullMQ releases allowed colon-separated custom IDs.
  return current ?? await queue.getJob(`${prefix}:${videoId}`);
}

export { findVideoQueueJob, videoQueueJobId };
