import { operationalEnvironment } from '../../lib/runtime-config.js';
import { extractionStatus } from './shared.js';
import { openEventStream } from '../../lib/sse.js';
import { publishTaskEvent, subscribeTaskEvents } from '../../lib/task-events.js';

const STATUS_CONNECTION_MAX_AGE_MS = Math.max(10_000, Number(operationalEnvironment.STATUS_CONNECTION_MAX_AGE_MS) || 45_000);

function extractionProgressTopic(videoId: string) {
  return `extraction-progress:${videoId}`;
}

function notifyExtractionStep(videoId, step) {
  extractionStatus.set(videoId, { step, ts: Date.now() });
  void publishTaskEvent(extractionProgressTopic(videoId), 'progress', { step });
}

function notifyExtractionDone(videoId) {
  extractionStatus.delete(videoId);
  void publishTaskEvent(extractionProgressTopic(videoId), 'complete', { done: true });
}

function mountStatusRoutes(router) {
  router.get('/:videoId/status', (req, res) => {
    const { videoId } = req.params;
    const stream = openEventStream(req, res, STATUS_CONNECTION_MAX_AGE_MS);
    if (!stream) return;
    void subscribeTaskEvents(extractionProgressTopic(videoId), event => {
      if (event.status === 'progress') stream.send('message', event.data);
      else if (event.status === 'complete') {
        stream.send('done');
        stream.close();
      }
    }).then(unsubscribe => {
      stream.addCleanup(unsubscribe);
      const current = extractionStatus.get(videoId);
      if (current && !stream.closed) stream.send('message', { step: current.step });
    }).catch(() => stream.close());
  });
}

export {
  notifyExtractionStep,
  notifyExtractionDone,
  mountStatusRoutes,
};
