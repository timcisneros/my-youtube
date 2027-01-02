import { runtimeConfig } from '../../lib/runtime-config.js';
import { hasRedis } from '../../lib/cache.js';
import { hasQueue } from '../../lib/extraction-queue.js';
import { verificationDeadline } from '../../lib/playback-availability.js';
import { preparationCapacity } from '../../lib/playback-capacity.js';
import { trackPrediction, type PredictionSource } from '../../lib/playback-prediction.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import { mpdCache, playbackIdle } from './shared.js';

type Task = {
  videoId: string; controller: AbortController; session?: string;
  source: PredictionSource; completion?: Promise<void>;
  deadline?: NodeJS.Timeout; remainingMs: number; startedAt: number;
  capacity: typeof preparationCapacity;
  wake?: () => void;
};
type Build = (id: string, options: { signal: AbortSignal; priority: 'prefetch' }) => Promise<unknown>;

// One interruptible job can run. A second may hold only a wake-up timer
// and its already extracted result. Both remain joinable through single-flight.
export function createPreparationScheduler(build: Build, inflightCount: () => number) {
  let active: Task | null = null;
  let waiting: Task | null = null;
  let lastPreparation = -Infinity;
  let checking = false;

  function supported() {
    return runtimeConfig.cluster.workerCount === 1 && !hasQueue() && !hasRedis();
  }

  function idle() {
    return supported() && !verificationDeadline() && playbackIdle() && !active
      && inflightCount() <= (waiting ? 1 : 0);
  }

  function activate(task: Task) {
    active = task;
    task.startedAt = performance.now();
    task.deadline = setTimeout(() => {
      if (active === task) task.controller.abort();
    }, task.remainingMs);
    task.deadline.unref();
  }

  function release(task: Task) {
    clearTimeout(task.deadline);
    if (active === task) active = null;
    if (waiting === task) waiting = null;
    task.wake?.();
  }

  // A tap takes ownership of a matching build, including one asleep until
  // media becomes available. No speculative deadline may outlive the claim.
  function claim(videoId: string, compatible: boolean) {
    for (const task of [active, waiting]) {
      if (!task) continue;
      const matches = compatible && task.videoId === videoId;
      release(task);
      if (!matches) task.controller.abort();
      incrementMetric('feed_preparations_total', { result: matches ? 'joined' : 'cancelled' });
    }
  }

  async function park(signal: AbortSignal, until: number) {
    const task = active;
    const delay = until - Date.now();
    if (!task || task.controller.signal !== signal || delay < 350 || delay > 15_000) return;
    signal.throwIfAborted();
    if (waiting) {
      // A newer prediction is less valuable than the one almost ready.
      task.controller.abort();
      signal.throwIfAborted();
    }
    task.remainingMs -= performance.now() - task.startedAt;
    clearTimeout(task.deadline);
    active = null;
    waiting = task;
    incrementMetric('playback_preparation_waits_total');
    await new Promise<void>(resolve => {
      const resume = async () => {
        const capacity = await task.capacity().catch(() => 0);
        if (waiting !== task) return; // Claimed while checking pressure.
        if (capacity && idle() && !checking) {
          waiting = null;
          activate(task);
          task.wake();
        } else task.controller.abort();
      };
      const timer = setTimeout(() => { void resume(); }, delay - 350);
      task.wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', task.wake);
        task.wake = undefined;
        resolve();
      };
      signal.addEventListener('abort', task.wake, { once: true });
    });
    signal.throwIfAborted();
  }

  async function prepare(videoId: string, admit: () => Promise<boolean>,
    source: PredictionSource = 'feed', capacity = preparationCapacity, session?: string) {
    function decision(state: string, retrySeconds = 0, completion?: Promise<void>) {
      incrementMetric('playback_preparation_total', { source, state });
      return { state, retrySeconds, completion };
    }
    const cached = () => mpdCache.get(videoId)?.expires > Date.now();
    if (cached()) return decision('cached');
    if (!supported()) return decision('disabled');
    const touch = source === 'touch';
    if ([active, waiting].some(t => t?.videoId === videoId && !t.controller.signal.aborted)) return decision('joined');
    const previous = touch && session && active?.session === session
      && (active.source === 'feed' || active.source === 'ranked') ? active : null;
    if (checking || (!previous && !idle())) return decision('busy', 3);
    checking = true;
    try {
      const interval = await capacity();
      if (!interval) return decision('pressure', 10);
      const remaining = lastPreparation + interval - Date.now();
      if (remaining > 0 && (!touch || interval > 12_000)) return decision('cooldown', Math.ceil(remaining / 1000));
      if (!previous && !idle()) return decision('busy', 3);
      if (!await admit()) return decision('limited', 30);
      if (previous && active === previous) {
        previous.controller.abort();
        await previous.completion;
      }
      if (cached()) return decision('cached');
      if (!idle()) return decision('busy', 3);
    } finally {
      checking = false;
    }
    const task: Task = { videoId, controller: new AbortController(), session, source, capacity,
      remainingMs: 15_000, startedAt: 0 };
    activate(task);
    lastPreparation = Date.now();
    const outcome = session ? trackPrediction(session, videoId, source) : null;
    incrementMetric('feed_preparations_total', { result: 'started' });
    task.completion = build(videoId, { priority: 'prefetch', signal: task.controller.signal })
      .then(() => cached() ? 'ready' : 'miss', () => task.controller.signal.aborted ? 'cancelled' : 'failed')
      .then(result => {
        outcome?.(result);
        incrementMetric('playback_preparation_outcomes_total', { source, result });
      }).finally(() => release(task));
    return decision('started', 0, task.completion);
  }
  return { prepare, idle, claim, park };
}
