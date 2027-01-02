import { readFile } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg } from 'node:os';

// Sample only on demand. Linux pressure captures time lost to contention
// on a shared host even when this container's own CPU use is low.
async function pressure(resource: 'cpu' | 'memory') {
  if (process.platform !== 'linux') return 0;
  const stats = await readFile('/proc/pressure/' + resource, 'utf8').catch(() => '');
  return Number(/^some avg10=([\d.]+)/m.exec(stats)?.[1] || 0);
}

export function preparationIntervalMs(load: number, cpuPressure: number, memoryPressure: number, freeMiB: number) {
  if (load >= 0.85 || cpuPressure >= 20 || memoryPressure >= 5 || freeMiB < 160) return 0;
  if (load >= 0.5 || cpuPressure >= 8 || memoryPressure >= 1 || freeMiB < 256) return 30_000;
  return 12_000;
}

let sample: Promise<number>;
let expires = 0;
export function preparationCapacity() {
  if (sample === undefined || performance.now() >= expires) {
    expires = performance.now() + 1000;
    sample = Promise.all([pressure('cpu'), pressure('memory')]).then(([cpu, memory]) =>
      preparationIntervalMs(loadavg()[0] / availableParallelism(), cpu, memory,
        Math.min(freemem(), process.availableMemory()) / 1024 ** 2));
  }
  return sample;
}
