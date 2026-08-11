import { publishTaskEvent } from './task-events.js';

function videoDetailsTopic(videoId: string) {
  return `video-details:${videoId}`;
}

function videoDetailsEventPayload(details) {
  return {
    videoId: details.videoId,
    title: details.title || '',
    channelTitle: details.channelTitle || '',
    channelId: details.channelId || '',
    channelHandle: details.channelHandle || '',
    description: details.description || '',
    descriptionLinks: Array.isArray(details.descriptionLinks) ? details.descriptionLinks : [],
    viewCount: details.viewCount ?? null,
    likeCount: details.likeCount ?? null,
    subscriberCount: details.subscriberCount ?? null,
    publishedAt: details.publishedAt || '',
    liveStatus: details.liveStatus || 'not_live',
    detailsComplete: details.detailsComplete === true,
  };
}

async function publishVideoDetails(details, status: 'details' | 'complete' = 'details') {
  if (!details?.videoId) return;
  await publishTaskEvent(videoDetailsTopic(details.videoId), status, {
    details: videoDetailsEventPayload(details),
  });
}

export { publishVideoDetails, videoDetailsEventPayload, videoDetailsTopic };
