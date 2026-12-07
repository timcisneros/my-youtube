import { publishTaskEvent } from './task-events.js';

type VideoStatusMetadata = {
  id: string;
  duration: number;
  liveStatus: string;
  viewCount?: number | null;
  publishedAt?: string;
  title?: string;
  channelTitle?: string;
  channelId?: string;
  categoryId?: string;
  categoryTitle?: string;
};

function videoStatusTopic(videoId: string) {
  return `video-status:${videoId}`;
}

function isTimeSensitiveVideoStatus(liveStatus: string | undefined) {
  return liveStatus === 'is_live' || liveStatus === 'is_upcoming';
}

async function publishVideoStatus(metadata: VideoStatusMetadata) {
  await publishTaskEvent(
    videoStatusTopic(metadata.id),
    isTimeSensitiveVideoStatus(metadata.liveStatus) ? 'status' : 'complete',
    { metadata },
  );
}

export {
  isTimeSensitiveVideoStatus,
  publishVideoStatus,
  videoStatusTopic,
};
export type { VideoStatusMetadata };
