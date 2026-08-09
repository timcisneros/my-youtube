import type { QueueEvents } from 'bullmq';

/**
 * Refresh queue-depth gauges after actual BullMQ state transitions. Bursts are
 * coalesced and a slow refresh can request at most one follow-up read.
 */
function watchQueueMetricEvents(
  events: QueueEvents,
  refresh: () => Promise<void>,
  debounceMs = 100,
) {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let rerun = false;

  const schedule = (delayMs = debounceMs) => {
    if (running) {
      rerun = true;
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      running = true;
      void refresh().catch(() => {}).finally(() => {
        running = false;
        if (rerun) {
          rerun = false;
          schedule();
        }
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
  };

  const changed = () => schedule();
  events.on('waiting', changed);
  events.on('active', changed);
  events.on('delayed', changed);
  events.on('completed', changed);
  events.on('failed', changed);
  events.on('removed', changed);
  events.on('drained', changed);
  events.on('stalled', changed);
  schedule(0);
}

export { watchQueueMetricEvents };
