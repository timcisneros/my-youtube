import assert from 'node:assert/strict';
import { it, after } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeObservedContinuation, inspectContinuationResponse, inspectContinuationStep } from '../scripts/youtube-continuation-state.mjs';

// Synthetic wire fixtures, not production tokens or a claimed complete schema.
const variable = value => {
  let n = BigInt(value);
  const out = [];
  do { const byte = Number(n & 127n); n >>= 7n; out.push(byte | (n ? 128 : 0)); } while (n);
  return Buffer.from(out);
};
const field = (number, bytes) => Buffer.concat([variable(BigInt(number) * 8n + 2n), variable(bytes.length), bytes]);
const scalar = (number, value) => Buffer.concat([variable(BigInt(number) * 8n), variable(value)]);
const id = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b.toString('base64url'); };
const fromState = state => field(5, Buffer.from(field(430726379, field(1, state)).toString('base64url'))).toString('base64url');
const entry = n => Buffer.concat([field(1, field(1006, Buffer.alloc(0))), field(1, field(1000, scalar(1, n)))]);
const token = values => fromState(Buffer.concat(values.map(entry)));
const card = (n, type = 'LOCKUP_CONTENT_TYPE_VIDEO') => ({ lockupViewModel: { contentId: id(n), contentType: type } });
const continuation = value => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: value } } } });
const response = items => ({ contents: { twoColumnWatchNextResults: { secondaryResults: { secondaryResults: { results: items } } } } });
const append = items => ({ onResponseReceivedEndpoints: [{ appendContinuationItemsAction: { continuationItems: items } }] });

it('verifies cumulative ID history rather than comparing only the current page', () => {
  const previous = response([card(1n), continuation(token([1n]))]);
  const next = append([card(2n, 'LOCKUP_CONTENT_TYPE_MOVIE'), continuation(token([1n, 2n]))]);
  const result = inspectContinuationStep(previous, next);
  assert.equal(result.orderedCumulativeContentIdsMatch, true);
  assert.equal(result.priorContentIdCount, 1);
  assert.equal(result.currentPageContentIdCount, 1);
  assert.equal(result.outgoingContentIdCount, 2);
  assert.equal(result.requestLinkage, 'not-verified-by-response-files');
  assert.equal(result.exactYouTubeParity, 'not-established');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(id(1n)));
});

it('uses the predecessor token cumulative history for later pages and preserves duplicates', () => {
  const previous = append([card(2n), continuation(token([1n, 2n]))]);
  const next = append([card(2n), card(3n), continuation(token([1n, 2n, 2n, 3n]))]);
  assert.equal(inspectContinuationStep(previous, next).orderedCumulativeContentIdsMatch, true);
});

it('detects missing, reordered and extra cumulative IDs', () => {
  const previous = response([card(1n), continuation(token([1n]))]);
  for (const values of [[2n], [2n, 1n], [1n, 2n, 3n]]) {
    assert.equal(inspectContinuationStep(previous, append([card(2n), continuation(token(values))])).orderedCumulativeContentIdsMatch, false);
  }
});

it('rejects ambiguous append actions and initial pages passed as continuation steps', () => {
  const previous = response([card(1n), continuation(token([1n]))]);
  const next = append([card(2n), continuation(token([1n, 2n]))]);
  assert.throws(() => inspectContinuationStep(previous, previous), /appended/);
  assert.throws(() => inspectContinuationStep(previous, { ...previous, ...next }), /Ambiguous/);
  assert.throws(() => inspectContinuationStep(previous, { onResponseReceivedEndpoints: [...next.onResponseReceivedEndpoints, ...next.onResponseReceivedEndpoints] }), /one append/);
  assert.throws(() => inspectContinuationStep(previous, { onResponseReceivedEndpoints: {} }), /Unsupported/);
  assert.throws(() => inspectContinuationStep(previous, { onResponseReceivedActions: Array(5001).fill({}) }), /Unsupported/);
});

it('recovers ordered uint64 content IDs exactly, including values beyond Number precision', () => {
  const values = [0n, 1n, 9007199254740993n, (1n << 64n) - 1n];
  assert.deepEqual(decodeObservedContinuation(token(values)), { contentIds: values.map(id), markerCount: 4 });
});

it('preserves duplicate IDs and sequence', () => {
  assert.deepEqual(decodeObservedContinuation(token([3n, 1n, 3n])).contentIds, [id(3n), id(1n), id(3n)]);
});

it('accepts standard, URL-safe and percent-encoded padded base64', () => {
  const t = token([123n]);
  const padded = Buffer.from(t, 'base64url').toString('base64');
  assert.deepEqual(decodeObservedContinuation(encodeURIComponent(padded)), decodeObservedContinuation(t));
});

it('rejects invalid, noncanonical and oversized encodings', () => {
  for (const t of [null, '', '%xx', '***', 'A', 'AB', 'AA=', 'AA===', 'x'.repeat(16385)]) {
    assert.throws(() => decodeObservedContinuation(t), /encoding/);
  }
});

it('rejects truncated, overflowing, invalid-tag and unsupported-wire input', () => {
  const cases = [[8, 128], [18, 4, 65], [0], [9, 1], [13, 1], [11], [8, ...Array(9).fill(255), 2]];
  for (const bytes of cases) assert.throws(() => decodeObservedContinuation(Buffer.from(bytes).toString('base64url')));
});

it('rejects missing, duplicated and wrong-wire required fields', () => {
  const outer = Buffer.from(token([1n]), 'base64url');
  assert.throws(() => decodeObservedContinuation(Buffer.concat([outer, outer]).toString('base64url')), /layout/);
  assert.throws(() => decodeObservedContinuation(scalar(5, 1).toString('base64url')), /layout/);
  assert.throws(() => decodeObservedContinuation(field(6, Buffer.from('AA')).toString('base64url')), /layout/);
});

it('rejects unknown entries, missing markers and empty lists rather than silently truncating', () => {
  for (const state of [Buffer.alloc(0), field(1, field(999, Buffer.alloc(0))), field(1, field(1000, scalar(1, 1)))]) {
    assert.throws(() => decodeObservedContinuation(fromState(state)), /entry/);
  }
  assert.throws(() => decodeObservedContinuation(fromState(Buffer.concat([
    field(1, field(1006, Buffer.alloc(0))), field(1, field(1000, Buffer.concat([scalar(1, 1), scalar(2, 1)]))),
  ]))), /ID/);
});

it('bounds the number of wire fields', () => {
  const bytes = Buffer.concat(Array.from({ length: 2049 }, () => scalar(1, 0)));
  assert.throws(() => decodeObservedContinuation(bytes.toString('base64url')), /field/);
});

it('compares nested cards including movie IDs, without following menu continuations', () => {
  const items = [{ itemSectionRenderer: { contents: [card(1n), { richItemRenderer: { content: card(2n, 'LOCKUP_CONTENT_TYPE_MOVIE') } }, continuation(token([1n, 2n]))] } },
    { menuRenderer: { continuationCommand: { token: 'private-menu-token' } } }];
  const result = inspectContinuationResponse(response(items));
  assert.equal(result.orderedContentIdsMatch, true);
  assert.equal(result.contentCardCount, 2);
  assert.equal(result.exactYouTubeParity, 'not-established');
  assert.equal(result.additionalRequests, 0);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${id(1n)}|private-menu-token`));
});

it('reports ordering and count mismatches as mismatches', () => {
  assert.equal(inspectContinuationResponse(response([card(2n), card(1n), continuation(token([1n, 2n]))])).orderedContentIdsMatch, false);
  assert.equal(inspectContinuationResponse(response([card(1n), continuation(token([1n, 2n]))])).orderedContentIdsMatch, false);
});

it('rejects missing results, ambiguous continuations, non-video-sized IDs and excessive layout nodes', () => {
  assert.throws(() => inspectContinuationResponse({}), /Missing/);
  assert.throws(() => inspectContinuationResponse(response([])), /one/);
  assert.throws(() => inspectContinuationResponse(response([continuation(token([1n])), continuation(token([1n]))])), /one/);
  assert.throws(() => inspectContinuationResponse(response([{ lockupViewModel: { contentId: 'playlist' } }])), /content ID/);
  assert.throws(() => inspectContinuationResponse(response(Array(5001).fill({}))), /node limit/);
});

const directory = await mkdtemp(join(tmpdir(), 'youtube-continuation-test-'));
after(() => rm(directory, { recursive: true, force: true }));
const script = fileURLToPath(new URL('../scripts/youtube-continuation-state.mjs', import.meta.url));
it('CLI reads only a local capture and outputs a redacted comparison', async () => {
  const file = join(directory, 'synthetic.json');
  await writeFile(file, JSON.stringify(response([card(1n), continuation(token([1n]))])));
  const run = spawnSync(process.execPath, [script, '--response', file], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).orderedContentIdsMatch, true);
  assert.doesNotMatch(run.stdout, new RegExp(id(1n)));
});

it('CLI errors do not echo private input, paths or parser values', async () => {
  const file = join(directory, 'private-secret.json');
  await writeFile(file, '{private-secret');
  for (const args of [[], ['--response', file], ['--response', `${file}-missing`], ['--private-secret']]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.doesNotMatch(run.stderr, /private-secret/);
  }
});

it('CLI verifies a saved append response against its supplied predecessor without exposing IDs', async () => {
  const previousFile = join(directory, 'previous.json'), nextFile = join(directory, 'next.json');
  await writeFile(previousFile, JSON.stringify(response([card(1n), continuation(token([1n]))])));
  await writeFile(nextFile, JSON.stringify(append([card(2n), continuation(token([1n, 2n]))])));
  const run = spawnSync(process.execPath, [script, '--response', nextFile, '--previous-response', previousFile], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).orderedCumulativeContentIdsMatch, true);
  assert.doesNotMatch(run.stdout, new RegExp(id(1n)));
  const missingPrevious = spawnSync(process.execPath, [script, '--response', nextFile], { encoding: 'utf8' });
  assert.equal(missingPrevious.status, 1);
});
