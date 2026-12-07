import assert from 'node:assert/strict';
import { after, it } from 'node:test';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { literalObject, inspectDump } from '../scripts/youtube-observability-audit.mjs';

const html = data => Buffer.from(`var ytInitialData = ${JSON.stringify(data)};`);
const watch = results => ({ contents: { twoColumnWatchNextResults: { secondaryResults: { secondaryResults: { results } } } } });
const compact = () => ({ compactVideoRenderer: { videoId: 'test-video', longBylineText: { runs: [{ navigationEndpoint: { browseEndpoint: { browseId: 'test-channel' } } }] } } });

it('parses nested literal JSON with escaped quotes and braces', () => {
  const value = { a: ['} " \\', { b: 1 }] };
  assert.deepEqual(literalObject(`  ${JSON.stringify(value)};throw 1`, 0), value);
});

it('rejects executable expressions without evaluating them or exposing values', () => {
  globalThis.auditExecuted = false;
  assert.throws(() => literalObject('{"private": (globalThis.auditExecuted = true)}', 0), /^Error: Invalid literal JSON$/);
  assert.equal(globalThis.auditExecuted, false);
  delete globalThis.auditExecuted;
  assert.throws(() => literalObject('{"x":', 0), /Incomplete/);
  assert.throws(() => literalObject('run()', 0), /Expected literal/);
});

it('finds modern nested recommendation layouts discarded by the current legacy rule', () => {
  const report = inspectDump(html(watch([{ itemSectionRenderer: { contents: [
    { lockupViewModel: { contentId: 'private-video', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' } },
    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'private-token' } } } },
  ] } }])), 'watch-html');
  const secondary = report.initialDataObjects[0].watchNextSecondaryResults;
  assert.equal(secondary.knownFieldOccurrences.lockupViewModel, 1);
  assert.equal(secondary.retainedByLegacyAppRule, 0);
  assert.equal(secondary.knownFieldOccurrences.continuationCommand, 1);
  assert.doesNotMatch(JSON.stringify(report), /private-video|private-token/);
});

it('models legacy channel filtering and the 20-item cap explicitly', () => {
  const result = inspectDump(html(watch([...Array.from({ length: 24 }, compact), { compactVideoRenderer: { videoId: 'no-channel' } }])), 'watch-html');
  const secondary = result.initialDataObjects[0].watchNextSecondaryResults;
  assert.equal(secondary.directCompactVideos, 25);
  assert.equal(secondary.acceptedByLegacyAppRuleBeforeCap, 24);
  assert.equal(secondary.retainedByLegacyAppRule, 20);
});

it('distinguishes missing evidence from an explicitly empty slate', () => {
  assert.equal(inspectDump(html({}), 'watch-html').initialDataObjects[0].watchNextSecondaryResults, null);
  assert.equal(inspectDump(html(watch([])), 'watch-html').initialDataObjects[0].watchNextSecondaryResults.directItems, 0);
  assert.deepEqual(inspectDump(Buffer.from('<html></html>'), 'watch-html').initialDataObjects, []);
});

it('supports window assignments and reports unparsed literals', () => {
  const result = inspectDump(Buffer.from('window["ytInitialData"] = {}; var ytInitialData = notJSON();'), 'watch-html');
  assert.equal(result.initialDataObjects.length, 1);
  assert.equal(result.invalidInitialDataLiterals, 1);
});

it('reports config field presence without secrets and labels nonliteral calls', () => {
  const result = inspectDump(Buffer.from('ytcfg.set({"VISITOR_DATA":"private-visitor","INNERTUBE_API_KEY":"private-key","INNERTUBE_CLIENT_VERSION":"2.20260828.01.00"}); ytcfg.set("other", true);'), 'embed-html');
  assert.equal(result.configFieldPresence.VISITOR_DATA, true);
  assert.equal(result.unparsedConfigCalls, 1);
  assert.deepEqual(result.declaredClientVersions, ['2.20260828.01.00']);
  assert.doesNotMatch(JSON.stringify(result), /private-visitor|private-key/);
});

it('does not treat JavaScript keywords as proven model artifacts', () => {
  const result = inspectDump(Buffer.from('WebAssembly; "recommendations";'), 'player-javascript');
  assert.equal(result.lexicalIndicators.webAssembly, true);
  assert.match(result.limitations[0], /do not establish/);
});

it('fingerprints order changes without outputting raw identifiers', () => {
  const items = [compact(), { messageRenderer: { text: 'private-text' } }];
  const a = inspectDump(html(watch(items)), 'watch-html');
  const b = inspectDump(html(watch([...items].reverse())), 'watch-html');
  assert.notEqual(a.initialDataObjects[0].watchNextSecondaryResults.orderedPayloadSha256,
    b.initialDataObjects[0].watchNextSecondaryResults.orderedPayloadSha256);
  assert.doesNotMatch(JSON.stringify(a), /private-text|test-video|test-channel/);
});

it('rejects invalid encodings, malformed JSON, unsupported types and oversize input', () => {
  assert.throws(() => inspectDump(Buffer.from([0xff]), 'watch-html'), /Invalid UTF-8/);
  assert.throws(() => inspectDump(Buffer.from('{private-secret'), 'player-json'), /^Error: Invalid player JSON$/);
  assert.throws(() => inspectDump(Buffer.from('{}'), 'unknown'), /Unsupported/);
  assert.throws(() => inspectDump(Buffer.alloc(16 * 1024 * 1024 + 1), 'watch-html'), /16 MiB/);
});

const directory = await mkdtemp(join(tmpdir(), 'youtube-observability-test-'));
after(() => rm(directory, { recursive: true, force: true }));
const script = fileURLToPath(new URL('../scripts/youtube-observability-audit.mjs', import.meta.url));
const run = args => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 });

it('requires explicit inputs and offers help', () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(['--help']).status, 0);
  assert.equal(run(['--directory', directory]).status, 2);
});

it('audits local files without filenames or symlink traversal', async () => {
  const filename = 'private-name_https_-_www.youtube.com_watchv=test.dump';
  await writeFile(join(directory, filename), html(watch([compact()])));
  await symlink(join(directory, filename), join(directory, 'link_https_-_www.youtube.com_watchv=test.dump'));
  await writeFile(join(directory, 'private-url.dump'), 'ignored');
  const result = run(['--directory', directory]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.artifacts.length, 1);
  assert.equal(report.ignoredDumpEntries, 2);
  assert.equal(report.exactYouTubeParity, 'not-established');
  assert.doesNotMatch(result.stdout, /private-name|private-url|test-video/);
});
