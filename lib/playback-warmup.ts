import { incrementMetric } from './performance-metrics.js';

// One retry at a time. Do not let a failed deployment probe keep waking
// an active server or a standby slot indefinitely.
export class WarmupRecovery {
  private timer?: NodeJS.Timeout;
  private current?: AbortController;
  private stopped = false;

  schedule(idle: () => Promise<boolean>, run: (signal: AbortSignal) => Promise<boolean>) {
    const deadline = Date.now() + 300_000;
    let attempts = 0;
    const later = (ms: number) => {
      if (this.stopped || attempts >= 2 || Date.now() + ms > deadline) return;
      this.timer = setTimeout(() => void check(), ms);
      this.timer.unref?.();
    };
    const check = async () => {
      if (this.stopped || Date.now() > deadline) return;
      if (!await idle().catch(() => false)) return later(15_000);
      if (this.stopped) return;
      const controller = this.current = new AbortController();
      attempts++;
      const ready = await run(controller.signal).catch(() => false);
      this.current = undefined;
      const result = controller.signal.aborted ? 'preempted' : ready ? 'ready' : 'unavailable';
      incrementMetric('playback_warmup_retries_total', { result });
      if (!ready) later(60_000);
    };
    later(45_000);
  }

  interrupt() {
    this.current?.abort();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.interrupt();
  }
}

export const warmupRecovery = new WarmupRecovery();
