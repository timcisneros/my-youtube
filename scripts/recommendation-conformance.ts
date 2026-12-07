import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { compareRecommendationBundles } from '../lib/recommendation-conformance.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;

async function loadBundle(path: string) {
  const file = await open(path, 'r');
  try {
    if (!(await file.stat()).isFile()) throw new Error('Bundle input must be a regular JSON file');
    // Bound the read itself, including files that grow after opening.
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_FILE_BYTES) throw new Error('Bundle exceeds the 16 MiB input limit');
    const bytes = buffer.subarray(0, total);
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      // Do not include JSON parser excerpts: traces may contain private history.
      throw new Error('Bundle must contain valid UTF-8 JSON');
    }
    return { value, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      reference: { type: 'string' },
      candidate: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log('Usage: pnpm run eval:recommendations --reference reference.json --candidate local.json\n'
      + 'Compares complete recorded JSON inputs, outputs and available state in order.\n'
      + 'Exit 0: recordings match; 1: differences; 2: missing/invalid/incomparable evidence.\n'
      + 'A match never establishes exact YouTube algorithm parity. No network or database access.');
    return;
  }
  if (!values.reference || !values.candidate) {
    throw new Error('Both --reference and --candidate are required; no production YouTube reference is bundled.');
  }
  const [reference, candidate] = await Promise.all([
    loadBundle(values.reference), loadBundle(values.candidate),
  ]);
  const report = compareRecommendationBundles(reference.value, candidate.value);
  console.log(JSON.stringify({
    ...report,
    artifacts: { referenceSha256: reference.sha256, candidateSha256: candidate.sha256 },
  }, null, 2));
  process.exitCode = report.status === 'matched-recordings' ? 0 : report.status === 'mismatched' ? 1 : 2;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unable to compare recommendation evidence';
  console.error(JSON.stringify({ status: 'invalid-evidence', exactYouTubeParity: 'not-established', error: message }));
  process.exitCode = 2;
});
