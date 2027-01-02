import LRUMap from '../../lib/lru-map.js';

// A DASH player asks for the initialization box, the index and the first
// segment separately. Keep a small prefix from validation on the web worker.
// Use the exact signed source as the key so refreshes cannot mix generations.
const PREFIX_BYTES = 256 * 1024;
const MAX_INDEX_BYTES = 16 * 1024;
type Prefix = {
  expires: number; total: number; type: string; buffer: Buffer; received: number;
  failed: boolean;
  readers: Set<() => void>;
};
const prefixes = new LRUMap<string, Prefix>(24);
// Keep small alternate indexes separate so they never evict a prepared pair.
const indexes = new LRUMap<string, Prefix>(16);

function captureStartupBytes(url: string, response: Response, requested = PREFIX_BYTES) {
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
  const type = response.headers.get('content-type') || '';
  const length = Number(range?.[1]) + 1;
  const total = Number(range?.[2]);
  const declared = response.headers.get('content-length');
  if (response.status !== 206 || !response.body || !range || !Number.isSafeInteger(total) || length > total
    || (declared !== null && Number(declared) !== length)
    || !Number.isSafeInteger(requested) || (requested !== PREFIX_BYTES && requested > MAX_INDEX_BYTES) || length > requested
    || !/^(video|audio)\/mp4\b/i.test(type) || response.headers.has('content-encoding')) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  // The index usually arrives in the first network chunk, long before the
  // whole prefix. It can inform the manifest while the rest downloads.
  const reader = response.body.getReader();
  const entry = {
    total, type, buffer: Buffer.alloc(length), received: 0,
    // A prepared card or queue item may sit idle for a few minutes. Entries
    // remain capped at 24 prefixes and cannot cross signed URL generations.
    readers: new Set<() => void>(), failed: false, expires: Date.now() + 5 * 60_000,
  };
  function notify() {
    for (const check of entry.readers) check();
  }
  async function readPrefix() {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          entry.failed = entry.received !== length;
          return;
        }
        if (value.length > length - entry.received) {
          entry.failed = true;
          void reader.cancel().catch(() => {});
          return;
        }
        entry.buffer.set(value, entry.received);
        entry.received += value.length;
        notify();
      }
    } catch {
      entry.failed = true;
    } finally {
      notify();
      reader.releaseLock();
    }
  }
  void readPrefix();
  if (requested === PREFIX_BYTES) {
    indexes.delete(url);
    prefixes.set(url, entry);
  } else indexes.set(url, entry);
}

// A direct first SIDX reference tells the native player exactly how many
// bytes to request for initialization, the index and one media segment.
// Unknown layouts retain the ordinary independent range requests.
function startupSegmentEnd(url: string, indexRange: string): number | null {
  const prefix = prefixes.get(url);
  if (!prefix || prefix.failed || prefix.expires <= Date.now()) return null;
  const buf = prefix.buffer;
  const match = /^(\d+)-(\d+)$/.exec(indexRange);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const size = end - start + 1;
  if (end >= prefix.received || size < 44 || size !== buf.readUInt32BE(start)
    || buf.toString('latin1', start + 4, start + 8) !== 'sidx') return null;
  const version = buf[start + 8];
  if (version > 1 || (version === 1 && size < 52)) return null;
  const offset = version === 0 ? buf.readUInt32BE(start + 24) : Number(buf.readBigUInt64BE(start + 28));
  const records = start + (version === 0 ? 32 : 40);
  const count = buf.readUInt16BE(records - 2);
  if (!count || records + count * 12 !== end + 1) return null;
  const length = buf.readUInt32BE(records);
  const last = end + offset + length;
  return length && last < Math.min(buf.length, PREFIX_BYTES) ? last : null;
}

async function startupRange(url: string, range: string, signal?: AbortSignal) {
  const full = prefixes.get(url);
  const entry = full && full.expires > Date.now() ? full : indexes.get(url);
  if (!entry || entry.expires <= Date.now()) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > end || end >= entry.buffer.length || entry.failed || signal?.aborted) return null;
  // Readers of a small initialization or index range need only its last
  // byte. Keep draining the shared response for subsequent media requests.
  if (entry.received <= end) {
    if (entry.readers.size >= 32) return null;
    await new Promise<void>(resolve => {
      function finish() {
        entry.readers.delete(check);
        signal?.removeEventListener('abort', finish);
        resolve();
      }
      function check() {
        if (entry.failed || entry.received > end) finish();
      }
      entry.readers.add(check);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
  // Let a queued EOF or error invalidate a truncated response before use.
  await Promise.resolve();
  if (entry.failed || signal?.aborted || entry.expires <= Date.now() || entry.received <= end) return null;
  const buf = entry.buffer;
  return new Response(new Uint8Array(buf.subarray(start, end + 1)), {
    status: 206,
    headers: {
      'content-type': entry.type,
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${entry.total}`,
      'accept-ranges': 'bytes',
    },
  });
}

export { captureStartupBytes, startupSegmentEnd, startupRange, PREFIX_BYTES, MAX_INDEX_BYTES };
