import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const TOKEN_LIMIT = 16_384;
const RESPONSE_LIMIT = 4 * 1024 * 1024;

// Wire framing only, not a recovered protobuf schema. Keep uint64 values as
// BigInt: converting an encoded content ID to Number silently loses precision.
function fields(bytes) {
  if (bytes.length > TOKEN_LIMIT) throw new Error('Continuation exceeds byte limit');
  let offset = 0;
  const result = [];
  function variable() {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) throw new Error('Truncated continuation varint');
      const b = bytes[offset++];
      if (i === 9 && b > 1) throw new Error('Continuation varint overflow');
      value |= BigInt(b & 127) << BigInt(i * 7);
      if (!(b & 128)) return value;
    }
    throw new Error('Continuation varint overflow');
  }
  while (offset < bytes.length) {
    const tag = variable(), number = Number(tag >> 3n), wire = Number(tag & 7n);
    if (number < 1 || number > 536870911 || result.length >= 2048) throw new Error('Invalid continuation field');
    const item = { number, wire };
    if (wire === 0) item.value = variable();
    else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? Number(variable()) : wire === 1 ? 8 : 4;
      if (!Number.isSafeInteger(length) || length > bytes.length - offset) throw new Error('Truncated continuation field');
      item.bytes = bytes.subarray(offset, offset + length);
      offset += length;
    } else throw new Error('Unsupported continuation wire type');
    result.push(item);
  }
  return result;
}

function one(items, number, wire) {
  const matches = items.filter(f => f.number === number);
  if (matches.length !== 1 || matches[0].wire !== wire) throw new Error('Unrecognized continuation layout');
  return matches[0];
}

function base64(value) {
  if (typeof value !== 'string' || value.length > TOKEN_LIMIT) throw new Error('Invalid continuation encoding');
  let decoded;
  try { decoded = decodeURIComponent(value); }
  catch { throw new Error('Invalid continuation encoding'); }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(decoded)) throw new Error('Invalid continuation encoding');
  const unpadded = decoded.replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
  const bytes = Buffer.from(decoded, 'base64url');
  if (bytes.toString('base64url') !== unpadded || (decoded.includes('=') && decoded.length % 4 !== 0)) {
    throw new Error('Invalid continuation encoding');
  }
  return bytes;
}

/** Decode the ID-bearing path observed on 2026-09-08; never execute a token.
 * Returned IDs are private capture data. This is not a full-state decoder,
 * recommendation generator, reset operation or proof of algorithm parity.
 */
export function decodeObservedContinuation(token) {
  const outer = fields(base64(token));
  const inner = fields(base64(one(outer, 5, 2).bytes.toString('utf8')));
  const extension = fields(one(inner, 430726379, 2).bytes);
  const state = fields(one(extension, 1, 2).bytes);
  const contentIds = [];
  let markerCount = 0;
  for (const entry of state.filter(f => f.number === 1)) {
    if (entry.wire !== 2) throw new Error('Unrecognized continuation entry');
    const nested = fields(entry.bytes);
    // These are the two entry kinds seen in all six captures. Refuse an unknown
    // entry rather than silently returning a misleadingly complete ID list.
    if (nested.length !== 1) throw new Error('Unrecognized continuation entry');
    if (nested[0].number === 1006 && nested[0].wire === 2 && nested[0].bytes.length === 0) {
      markerCount++;
    } else if (nested[0].number === 1000 && nested[0].wire === 2) {
      const idFields = fields(nested[0].bytes);
      if (idFields.length !== 1) throw new Error('Unrecognized continuation ID');
      const id = one(idFields, 1, 0).value;
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64BE(id);
      contentIds.push(bytes.toString('base64url'));
    } else throw new Error('Unrecognized continuation entry');
  }
  if (!contentIds.length || markerCount !== contentIds.length) throw new Error('Unrecognized continuation entry counts');
  return { contentIds, markerCount };
}

function cardsAndToken(results) {
  if (!Array.isArray(results)) throw new Error('Missing Watch Next results');
  const stack = [...results].reverse(), tokens = [], contentIds = [];
  let visited = 0;
  while (stack.length) {
    if (++visited > 5000) throw new Error('Recommendation layout exceeds node limit');
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    const id = value.lockupViewModel?.contentId ?? value.compactVideoRenderer?.videoId;
    if (id !== undefined) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('Unrecognized content ID');
      contentIds.push(id);
    }
    const token = value.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (token !== undefined) tokens.push(token);
    const children = value.itemSectionRenderer?.contents;
    if (Array.isArray(children)) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    if (value.richItemRenderer?.content) stack.push(value.richItemRenderer.content);
  }
  if (tokens.length !== 1) throw new Error('Expected one recommendation continuation');
  return { contentIds, token: tokens[0] };
}

/** Redacted offline comparison, including movie cards. No HTTP, token replay,
 * account access or runtime application changes. Unknown layouts fail closed.
 */
export function inspectContinuationResponse(data) {
  const { contentIds, token } = cardsAndToken(data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results);
  const decoded = decodeObservedContinuation(token);
  return {
    schemaVersion: 1, mode: 'offline-only', additionalRequests: 0,
    exactYouTubeParity: 'not-established',
    contentCardCount: contentIds.length, decodedContentIdCount: decoded.contentIds.length,
    orderedContentIdsMatch: contentIds.length === decoded.contentIds.length
      && contentIds.every((id, i) => id === decoded.contentIds[i]),
    decodedMarkerCount: decoded.markerCount,
    scope: 'Observed ID-bearing token path only; other state fields and ranking logic are not decoded.',
  };
}

function responsePage(data) {
  const initial = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results;
  const endpoints = data?.onResponseReceivedEndpoints ?? [];
  const actions = data?.onResponseReceivedActions ?? [];
  if (!Array.isArray(endpoints) || !Array.isArray(actions) || endpoints.length + actions.length > 5000) {
    throw new Error('Unsupported continuation commands');
  }
  const appends = [...endpoints, ...actions].filter(e => e?.appendContinuationItemsAction);
  if (initial !== undefined) {
    if (appends.length) throw new Error('Ambiguous response layout');
    return { kind: 'initial', ...cardsAndToken(initial) };
  }
  if (appends.length !== 1) throw new Error('Expected one append continuation action');
  return { kind: 'append', ...cardsAndToken(appends[0].appendContinuationItemsAction.continuationItems) };
}

/** Check an observed cursor history transition, not selection/ranking logic.
 * The caller supplies the actual predecessor response. Response files alone do
 * not prove that the request used its token; collector provenance must verify it.
 */
export function inspectContinuationStep(previousResponse, response) {
  const previous = responsePage(previousResponse), current = responsePage(response);
  if (current.kind !== 'append') throw new Error('Expected an appended recommendation page');
  const priorIds = decodeObservedContinuation(previous.token).contentIds;
  const outgoingIds = decodeObservedContinuation(current.token).contentIds;
  const expected = [...priorIds, ...current.contentIds];
  return {
    schemaVersion: 1, mode: 'offline-only', additionalRequests: 0,
    exactYouTubeParity: 'not-established',
    priorContentIdCount: priorIds.length, currentPageContentIdCount: current.contentIds.length,
    outgoingContentIdCount: outgoingIds.length,
    orderedCumulativeContentIdsMatch: expected.length === outgoingIds.length
      && expected.every((id, i) => id === outgoingIds[i]),
    requestLinkage: 'not-verified-by-response-files',
    scope: 'Observed ID history only; caller must verify request provenance. No ranking, reset or full-state equivalence is established.',
  };
}

async function readResponse(filename) {
  const handle = await open(filename, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > RESPONSE_LIMIT) throw new Error('Expected a response file at most 4 MiB');
    const bytes = Buffer.alloc(RESPONSE_LIMIT + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > RESPONSE_LIMIT) throw new Error('Response exceeds 4 MiB');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    return JSON.parse(text);
  } finally { await handle.close(); }
}

async function main() {
  const { values } = parseArgs({ options: { response: { type: 'string' }, 'previous-response': { type: 'string' } }, strict: true });
  if (!values.response) throw new Error('Expected --response local-file.json');
  const data = await readResponse(values.response);
  const result = values['previous-response']
    ? inspectContinuationStep(await readResponse(values['previous-response']), data)
    : inspectContinuationResponse(data);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // Do not echo parser input, filesystem paths, content IDs or opaque tokens.
    console.error('Continuation inspection failed: require --response with a supported local Watch Next JSON file; append pages also require --previous-response (maximum 4 MiB per file).');
    process.exitCode = 1;
  });
}
