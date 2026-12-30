import { readBodyBounded } from '../../lib/bounded-fetch.js';
import LRUMap from '../../lib/lru-map.js';

// A DASH player asks for the initialization box, the index and the first
// segment separately. Keep a small prefix from validation on the web worker.
// Use the exact signed source as the key so refreshes cannot mix generations.
const PREFIX_BYTES = 256 * 1024;
const prefixes = new LRUMap<string, {
  expires: number; length: number; total: number; type: string; bytes: Promise<Buffer | null>;
}>(24);

function captureStartupBytes(url: string, response: Response) {
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
  const type = response.headers.get('content-type') || '';
  const length = Number(range?.[1]) + 1;
  const total = Number(range?.[2]);
  if (response.status !== 206 || !range || !Number.isSafeInteger(total) || length > total
    || length > PREFIX_BYTES || !/^(video|audio)\/mp4\b/i.test(type) || response.headers.has('content-encoding')) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  const bytes = readBodyBounded(response, PREFIX_BYTES).then(buf => buf.length === length ? buf : null, () => null);
  prefixes.set(url, { length, total, type, bytes, expires: Date.now() + 60_000 });
}

async function startupRange(url: string, range: string) {
  const entry = prefixes.get(url);
  if (!entry || entry.expires <= Date.now()) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > end || end >= entry.length) return null;
  const buf = await entry.bytes;
  if (!buf) return null;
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

export { captureStartupBytes, startupRange, PREFIX_BYTES };
