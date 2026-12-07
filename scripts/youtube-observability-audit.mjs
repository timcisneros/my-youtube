import { createHash } from 'node:crypto';
import { open, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIMIT = 16 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

// Parse literal JSON only. Never evaluate downloaded JavaScript or follow URLs.
export function literalObject(source, offset) {
  while (/\s/.test(source[offset] || '') && offset < source.length) offset++;
  if (source[offset] !== '{') throw new Error('Expected literal JSON object');
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = offset; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try { return JSON.parse(source.slice(offset, i + 1)); }
      catch { throw new Error('Invalid literal JSON'); }
    }
  }
  throw new Error('Incomplete literal JSON');
}

function embedded(source, name) {
  const pattern = new RegExp(`(?:\\b(?:var|let|const)\\s+${name}|window\\s*\\[\\s*["']${name}["']\\s*\\])\\s*=\\s*`, 'g');
  const values = [];
  let invalid = 0;
  for (const match of source.matchAll(pattern)) {
    try { values.push(literalObject(source, match.index + match[0].length)); }
    catch { invalid++; }
  }
  return { values, invalid };
}

const knownKeys = [
  'compactVideoRenderer', 'videoRenderer', 'lockupViewModel', 'reelItemRenderer',
  'reelShelfRenderer', 'richItemRenderer', 'itemSectionRenderer', 'continuationItemRenderer',
  'continuationCommand', 'continuationEndpoint', 'trackingParams', 'clickTrackingParams',
  'visitorData', 'responseContext', 'frameworkUpdates', 'entityBatchUpdate',
];

function inspectTree(root) {
  const counts = Object.fromEntries(knownKeys.map(key => [key, 0]));
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    if (++visited > 500_000) throw new Error('JSON tree exceeds audit node limit');
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) { for (const item of value) stack.push(item); continue; }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(counts, key)) counts[key]++;
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count));
}

function inspectInitialData(data) {
  const items = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results;
  const present = Array.isArray(items);
  const accepted = present ? items.filter(item => item?.compactVideoRenderer?.videoId
    && item.compactVideoRenderer.longBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId) : [];
  return {
    knownFieldOccurrences: inspectTree(data),
    watchNextSecondaryResults: present ? {
      directItems: items.length,
      knownFieldOccurrences: inspectTree(items),
      directCompactVideos: items.filter(item => item?.compactVideoRenderer?.videoId).length,
      acceptedByLegacyAppRuleBeforeCap: accepted.length,
      retainedByLegacyAppRule: Math.min(20, accepted.length),
      // Hash the full ordered JSON, not a reduced list; hashes are not authentication.
      orderedPayloadSha256: digest(JSON.stringify(items)),
    } : null,
  };
}

export function inspectDump(bytes, kind) {
  if (bytes.length > LIMIT) throw new Error('Dump exceeds 16 MiB');
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('Invalid UTF-8'); }
  const common = { bytes: bytes.length, sha256: digest(bytes), kind };
  if (kind === 'watch-html' || kind === 'embed-html') {
    const data = embedded(source, 'ytInitialData');
    const player = embedded(source, 'ytInitialPlayerResponse');
    const configs = [];
    let invalidConfigs = 0;
    for (const match of source.matchAll(/\bytcfg\.set\s*\(\s*/g)) {
      try { configs.push(literalObject(source, match.index + match[0].length)); }
      catch { invalidConfigs++; }
    }
    const configFields = ['INNERTUBE_CONTEXT', 'INNERTUBE_CLIENT_VERSION', 'INNERTUBE_API_KEY',
      'VISITOR_DATA', 'EXPERIMENT_FLAGS', 'EXPERIMENTS_FORCED_FLAGS', 'LOGGED_IN'];
    return { ...common,
      initialDataObjects: data.values.map(inspectInitialData), invalidInitialDataLiterals: data.invalid,
      initialPlayerObjects: player.values.length, invalidInitialPlayerLiterals: player.invalid,
      configObjects: configs.length, unparsedConfigCalls: invalidConfigs,
      configFieldPresence: Object.fromEntries(configFields.map(key => [key, configs.some(c => Object.hasOwn(c, key))])),
      declaredClientVersions: [...new Set(configs.map(c => c.INNERTUBE_CLIENT_VERSION)
        .filter(value => typeof value === 'string' && /^\d+\.\d{8}\.\d{2}\.\d{2}$/.test(value)))],
      limitations: ['Literal-pattern inspection, not JavaScript execution or a complete HTML parser.',
        'Response configuration and opaque tokens are not proven complete decision inputs or server state.',
        'Client versions do not identify recommendation model versions.'],
    };
  }
  if (kind === 'player-json') {
    let data;
    try { data = JSON.parse(source); } catch { throw new Error('Invalid player JSON'); }
    return { ...common, knownFieldOccurrences: inspectTree(data),
      fieldPresence: Object.fromEntries(['playabilityStatus', 'streamingData', 'videoDetails', 'playerConfig',
        'playbackTracking', 'storyboards', 'captions'].map(key => [key, Object.hasOwn(data ?? {}, key)])),
    };
  }
  if (kind === 'player-javascript') {
    return { ...common, lexicalIndicators: Object.fromEntries([
      ['webAssembly', /\bWebAssembly\b/], ['webGPU', /\b(?:requestAdapter|GPUDevice)\b/],
      ['modelFileExtension', /\.(?:onnx|tflite|safetensors)\b/],
      ['recommendationTerms', /\b(?:recommendation|recommendations|ranking)\b/i],
      ['playerTerms', /\b(?:playback|video|audio)\b/i],
    ].map(([key, pattern]) => [key, pattern.test(source)])),
    limitations: ['Lexical indicators do not establish the presence or absence of a recommendation model.'],
    };
  }
  throw new Error('Unsupported dump kind');
}

async function readBounded(filePath) {
  const file = await open(filePath, 'r');
  try {
    if (!(await file.stat()).isFile()) throw new Error('Not a regular file');
    const buffer = Buffer.alloc(LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count > LIMIT) throw new Error('Dump exceeds 16 MiB');
    return buffer.subarray(0, count);
  } finally { await file.close(); }
}

async function main() {
  const { values } = parseArgs({ options: { directory: { type: 'string' }, help: { type: 'boolean' } }, strict: true, allowPositionals: false });
  if (values.help) {
    console.log('Usage: node scripts/youtube-observability-audit.mjs --directory DIRECTORY\nOffline structural audit of existing top-level watch/embed/player .dump files. No network, credentials, or downloaded code execution.');
    return;
  }
  if (!values.directory) throw new Error('An explicit --directory is required');
  const entries = await readdir(resolve(values.directory), { withFileTypes: true });
  const artifacts = [];
  let ignoredDumpEntries = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith('.dump')) continue;
    const kind = entry.name.includes('_youtubei_v1_player') ? 'player-json'
      : entry.name.includes('_www.youtube.com_watchv=') ? 'watch-html'
      : entry.name.includes('_www.youtube.com_embed_') ? 'embed-html'
      : entry.name.includes('_www.youtube.com_s_player_') && entry.name.endsWith('_base.js.dump') ? 'player-javascript' : null;
    if (!entry.isFile() || !kind) { ignoredDumpEntries++; continue; }
    artifacts.push(inspectDump(await readBounded(resolve(values.directory, entry.name)), kind));
  }
  if (!artifacts.length) throw new Error('No supported regular dump files found');
  console.log(JSON.stringify({ schemaVersion: 1, status: 'offline-inspection', exactYouTubeParity: 'not-established',
    artifacts, ignoredDumpEntries, limitations: ['Only explicitly selected top-level dump types inspected; no full filesystem or binary audit.',
      'Raw filenames, URLs, identifiers, cookies and token values are omitted.',
      'Capture times, matching request bodies, state resets and provenance are not established by this audit.'],
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // File paths and parser excerpts can contain private data.
    console.error('Offline audit failed: check directory, supported regular files, UTF-8/JSON and size limits.');
    process.exitCode = 2;
  });
}
