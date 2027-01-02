import { AsyncLocalStorage } from 'node:async_hooks';
import { currentPlaybackAttemptId } from './playback-trace.js';
import { observeMetric } from './performance-metrics.js';
import logger from './logger.js';

type Stage = 'extraction' | 'availability' | 'validation';

// Keep breakdowns on the manifest build so a tap joining a speculative
// request gets its actual timings. Nothing is added to cached metadata.
const lookups = new AsyncLocalStorage<StartupTiming>();
export function recordLookupStage(stage: string, elapsed: number) {
  const timing = lookups.getStore();
  if (timing && Number.isFinite(elapsed) && elapsed >= 0) {
    timing.lookupMs[stage] = (timing.lookupMs[stage] || 0) + Math.round(elapsed);
  }
}

// Parallel audio and video work counts once per stage. Different stages
// can overlap, e.g. checking an early track while extraction continues.
export class StartupTiming {
  private stages = new Map<Stage, { elapsed: number; active: number; start: number }>();
  readonly lookupMs: Record<string, number> = {};
  readonly started = performance.now();

  extract<T>(work: () => Promise<T>) {
    return lookups.run(this, () => this.measure('extraction', work()));
  }

  measure<T>(name: Stage, work: Promise<T>): Promise<T> {
    let stage = this.stages.get(name);
    if (!stage) {
      stage = { elapsed: 0, active: 0, start: 0 };
      this.stages.set(name, stage);
    }
    if (stage.active === 0) stage.start = performance.now();
    stage.active++;
    return work.finally(() => {
      stage.active--;
      if (stage.active === 0) stage.elapsed += performance.now() - stage.start;
    });
  }

  snapshot() {
    const now = performance.now();
    const elapsed = (key: Stage) => {
      const stage = this.stages.get(key);
      return stage ? Math.round(stage.elapsed + (stage.active ? now - stage.start : 0)) : 0;
    };
    return {
      extractionMs: elapsed('extraction'), availabilityMs: elapsed('availability'),
      validationMs: elapsed('validation'), buildMs: Math.round(now - this.started),
    };
  }
}

// A press can join a prediction already in flight. Share only its timing,
// with the same lifetime as the manifest promise, never the viewer identity.
const builds = new WeakMap<Promise<unknown>, StartupTiming>();

export function timeManifest<T>(build: Promise<T>, local: StartupTiming, watch: boolean, cached = false) {
  const timing = builds.get(build) || local;
  if (timing === local) builds.set(build, timing);
  const playbackAttemptId = currentPlaybackAttemptId();
  if (!playbackAttemptId) return build;
  const report = (result: string) => {
    const stages = timing.snapshot();
    const source = cached ? 'cached' : timing === local ? 'new' : 'joined';
    logger.info('playback-startup-server', {
      playbackAttemptId, request: watch ? 'watch' : 'manifest', result, source, ...stages,
      lookupMs: Object.keys(timing.lookupMs).length ? { ...timing.lookupMs } : undefined,
      requestMs: Math.round(performance.now() - local.started),
    });
    if (watch && !cached) {
      for (const [stage, ms] of Object.entries(stages)) observeMetric('playback_startup_stage_ms', ms, { stage });
    }
  };
  void build.then(value => report(!value || (typeof value === 'object' && 'unavailable' in value) ? 'unavailable' : 'ready'),
    () => report('error'));
  return build;
}
