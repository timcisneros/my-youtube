import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HELP = `Usage:
  LIVE_CANARY_VIDEO_ID=VIDEO_ID pnpm run canary:live:matrix

The production matrix runs a 30-minute native-network soak plus constrained,
mobile, and cross-browser samples. Use --smoke for short configuration checks.
Use --preflight to validate the production gates without launching browsers.

Optional environment:
  LIVE_MATRIX_BROWSERS=chromium,firefox,webkit
  LIVE_MATRIX_SOAK_SECONDS=1800
  LIVE_MATRIX_STRESS_SECONDS=300
  LIVE_MATRIX_FANOUT_VIEWERS=8
  LIVE_MATRIX_QUALITY_VIDEO_ID=VIDEO_ID
  LIVE_MATRIX_TARGET_HEIGHT=1080
  LIVE_MATRIX_REQUIRE_QUALITY=true
  LIVE_MATRIX_REQUIRE_CROSS_BROWSER=true
  LIVE_MATRIX_REQUIRE_NETWORK_MATRIX=true
  LIVE_MATRIX_REQUIRE_CHAT=true
  LIVE_MATRIX_REQUIRE_CHAT_ADVANCE=true
  LIVE_MATRIX_REQUIRE_LIVE=true
  LIVE_MATRIX_REQUIRE_MANIFEST_ADVANCE=true
  LIVE_MATRIX_MIN_CHAT_MESSAGES=1
  LIVE_MATRIX_QUALIFICATION_SECONDS=30
  LIVE_MATRIX_SKIP_SOURCE_QUALIFICATION=false
  LIVE_MATRIX_OUTAGE_AFTER_SECONDS=60
  LIVE_MATRIX_OUTAGE_DURATION_SECONDS=20
  LIVE_MATRIX_OUTPUT_DIR=tmp/live-canary/matrix
`;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}

function boundedInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function videoId(name, required) {
  const value = String(process.env[name] || '').trim();
  if (!value && !required) return '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(value)) throw new Error(`${name} must be an 11-character video ID`);
  return value;
}

function booleanValue(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  if (/^(1|true|yes)$/i.test(raw)) return true;
  if (/^(0|false|no)$/i.test(raw)) return false;
  throw new Error(`${name} must be true or false`);
}

const smoke = process.argv.includes('--smoke');
const primaryVideoId = videoId('LIVE_CANARY_VIDEO_ID', true);
const qualityVideoId = videoId('LIVE_MATRIX_QUALITY_VIDEO_ID', false);
const requireQuality = booleanValue('LIVE_MATRIX_REQUIRE_QUALITY', !smoke);
const requireCrossBrowser = booleanValue('LIVE_MATRIX_REQUIRE_CROSS_BROWSER', !smoke);
const requireNetworkMatrix = booleanValue('LIVE_MATRIX_REQUIRE_NETWORK_MATRIX', !smoke);
const requireChat = booleanValue('LIVE_MATRIX_REQUIRE_CHAT', !smoke);
const requireChatAdvance = booleanValue('LIVE_MATRIX_REQUIRE_CHAT_ADVANCE', !smoke);
const requireLive = booleanValue('LIVE_MATRIX_REQUIRE_LIVE', !smoke);
const requireManifestAdvance = booleanValue('LIVE_MATRIX_REQUIRE_MANIFEST_ADVANCE', !smoke);
const skipSourceQualification = booleanValue('LIVE_MATRIX_SKIP_SOURCE_QUALIFICATION', false);
const browsers = String(process.env.LIVE_MATRIX_BROWSERS || 'chromium,firefox,webkit')
  .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
for (const browser of browsers) {
  if (!['chromium', 'firefox', 'webkit'].includes(browser)) {
    throw new Error(`Unsupported LIVE_MATRIX_BROWSERS entry: ${browser}`);
  }
}
if (requireQuality && !qualityVideoId) {
  throw new Error('LIVE_MATRIX_QUALITY_VIDEO_ID is required by the production 1080p release gate');
}
if (requireCrossBrowser) {
  const missing = ['chromium', 'firefox', 'webkit'].filter(browser => !browsers.includes(browser));
  if (missing.length) throw new Error(`Production cross-browser gate is missing: ${missing.join(', ')}`);
}
if (requireNetworkMatrix && !browsers.includes('chromium')) {
  throw new Error('The production network and recovery matrix requires Chromium');
}
const soakSeconds = smoke ? 15 : boundedInteger('LIVE_MATRIX_SOAK_SECONDS', 1800, 1800, 3600);
const stressSeconds = smoke ? 10 : boundedInteger('LIVE_MATRIX_STRESS_SECONDS', 300, 300, 3600);
const fanoutViewers = boundedInteger('LIVE_MATRIX_FANOUT_VIEWERS', 8, 2, 100);
const targetHeight = boundedInteger('LIVE_MATRIX_TARGET_HEIGHT', 1080, 144, 4320);
const minChatMessages = boundedInteger('LIVE_MATRIX_MIN_CHAT_MESSAGES', 1, 1, 400);
const qualificationSeconds = smoke ? 15 : boundedInteger('LIVE_MATRIX_QUALIFICATION_SECONDS', 30, 15, 120);
const outageAfterSeconds = smoke ? 2 : boundedInteger('LIVE_MATRIX_OUTAGE_AFTER_SECONDS', 60, 10, 600);
const outageDurationSeconds = smoke ? 3 : boundedInteger('LIVE_MATRIX_OUTAGE_DURATION_SECONDS', 20, 5, 120);
const outputDir = path.resolve(process.env.LIVE_MATRIX_OUTPUT_DIR || 'tmp/live-canary/matrix');
const canaryPath = path.resolve('scripts/live-performance-canary.mjs');
const watchQuery = process.env.LIVE_CANARY_WATCH_QUERY || '';
const fixtureRunId = `${process.pid}-${Date.now()}`;

const scenarios = [];
if (browsers.includes('chromium')) {
  scenarios.push({
    name: 'chromium-desktop-soak',
    duration: soakSeconds,
    browser: 'chromium',
    device: 'desktop',
    network: 'native',
    cpu: 1,
  }, {
    name: 'chromium-constrained-laptop',
    duration: stressSeconds,
    browser: 'chromium',
    device: 'laptop',
    network: 'constrained',
    cpu: 2,
  }, {
    name: 'chromium-slow-network',
    duration: stressSeconds,
    browser: 'chromium',
    device: 'desktop',
    network: 'slow',
    cpu: 1,
  }, {
    name: 'chromium-lossy-mobile',
    duration: stressSeconds,
    browser: 'chromium',
    device: 'mobile',
    network: 'lossy',
    cpu: 4,
  }, {
    name: 'chromium-reconnection',
    duration: stressSeconds,
    browser: 'chromium',
    device: 'desktop',
    network: 'constrained',
    cpu: 1,
    outageAfterSeconds: smoke ? 0 : outageAfterSeconds,
    outageDurationSeconds: smoke ? 0 : outageDurationSeconds,
    maxMediaRetries: 20,
    maxOutageRecoverySeconds: 45,
  });
}
for (const browser of browsers.filter(value => value !== 'chromium')) {
  scenarios.push({
    name: `${browser}-desktop`,
    duration: stressSeconds,
    browser,
    device: 'desktop',
    network: 'native',
    cpu: 1,
  });
}
if (qualityVideoId) {
  scenarios.push({
    name: `required-${targetHeight}p`,
    duration: stressSeconds,
    browser: 'chromium',
    device: 'desktop',
    network: 'good',
    cpu: 1,
    videoId: qualityVideoId,
    requireTarget: true,
    minActiveHeight: targetHeight,
  });
}

// Fan-out is a server/chat capacity gate, not a browser rendering dimension.
// Source qualification runs it once before any expensive soak begins.
scenarios.forEach((scenario, index) => { scenario.skipFanout = !skipSourceQualification || index !== 0; });

if (process.argv.includes('--preflight')) {
  process.stdout.write(`${JSON.stringify({
    production: !smoke,
    browsers,
    qualityVideoId,
    targetHeight,
    soakSeconds,
    stressSeconds,
    fanoutViewers,
    requireNetworkMatrix,
    requireChat,
    requireChatAdvance,
    requireLive,
    requireManifestAdvance,
    minChatMessages,
    qualificationSeconds,
    skipSourceQualification,
    outageAfterSeconds,
    outageDurationSeconds,
    scenarioNames: scenarios.map(scenario => scenario.name),
  }, null, 2)}\n`);
  process.exit(0);
}

mkdirSync(outputDir, { recursive: true });

function scenarioWatchQuery(scenario) {
  const query = new URLSearchParams(watchQuery);
  if (query.get('fixtureQuality') !== '1080' && query.get('fixtureQuality') !== 'adaptive') return watchQuery;
  // Each local fixture session starts its finite live window on the first MPD request.
  const prefix = (query.get('fixtureLiveKey') || 'matrix').slice(0, 40);
  query.set('fixtureLiveKey', `${prefix}-${fixtureRunId}-${scenario.name}`);
  query.set('fixtureQuality', scenario.requireTarget ? '1080' : 'adaptive');
  return query.toString();
}

function runScenario(scenario) {
  const output = path.join(outputDir, `${scenario.name}.json`);
  const env = {
    ...process.env,
    LIVE_CANARY_VIDEO_ID: scenario.videoId || primaryVideoId,
    LIVE_CANARY_WATCH_QUERY: scenarioWatchQuery(scenario),
    LIVE_CANARY_DURATION_SECONDS: String(scenario.duration),
    LIVE_CANARY_FANOUT_VIEWERS: String(fanoutViewers),
    LIVE_CANARY_FANOUT_SECONDS: String(smoke ? 5 : 20),
    LIVE_CANARY_SKIP_FANOUT: scenario.skipFanout ? 'true' : 'false',
    LIVE_CANARY_BROWSER: scenario.browser,
    LIVE_CANARY_DEVICE_PROFILE: scenario.device,
    LIVE_CANARY_NETWORK_PROFILE: scenario.network,
    LIVE_CANARY_CPU_SLOWDOWN: String(scenario.cpu),
    LIVE_CANARY_TARGET_HEIGHT: String(targetHeight),
    LIVE_CANARY_REQUIRE_TARGET_HEIGHT: scenario.requireTarget ? 'true' : 'false',
    LIVE_CANARY_FORCE_TARGET_HEIGHT: scenario.requireTarget ? 'true' : 'false',
    LIVE_CANARY_MIN_ACTIVE_HEIGHT: String(scenario.minActiveHeight || 0),
    LIVE_CANARY_REQUIRE_CHAT_LOAD: requireChat ? 'true' : 'false',
    LIVE_CANARY_REQUIRE_CHAT_ADVANCE: (scenario.requireChatAdvance ?? requireChatAdvance) ? 'true' : 'false',
    LIVE_CANARY_MIN_CHAT_MESSAGES: String(minChatMessages),
    LIVE_CANARY_REQUIRE_LIVE: (scenario.requireLive ?? requireLive) ? 'true' : 'false',
    LIVE_CANARY_REQUIRE_MANIFEST_ADVANCE: (scenario.requireManifestAdvance ?? requireManifestAdvance) ? 'true' : 'false',
    LIVE_CANARY_OUTAGE_AFTER_SECONDS: String(scenario.outageAfterSeconds || 0),
    LIVE_CANARY_OUTAGE_DURATION_SECONDS: String(scenario.outageDurationSeconds || 0),
    LIVE_CANARY_MAX_OUTAGE_RECOVERY_SECONDS: String(scenario.maxOutageRecoverySeconds || 45),
    LIVE_CANARY_MAX_MEDIA_RETRIES: String(scenario.maxMediaRetries || 2),
    LIVE_CANARY_REQUIRE_STABLE_MEMORY: (!smoke && scenario.browser === 'chromium'
      && scenario.duration >= 300) ? 'true' : 'false',
    LIVE_CANARY_OUTPUT: output,
    ...(smoke ? {
      LIVE_CANARY_MAX_REBUFFER_SECONDS_PER_MINUTE: '60',
      LIVE_CANARY_MIN_PLAYBACK_RATIO: '0.5',
      LIVE_CANARY_MAX_LONG_TASK_P95_MS: '1000',
      LIVE_CANARY_MAX_STARTUP_LONG_TASK_MS: '2000',
      LIVE_CANARY_MAX_MEDIA_RETRIES: '10',
      LIVE_CANARY_STARTUP_TIMEOUT_SECONDS: '120',
    } : {}),
  };
  process.stderr.write(`[live-matrix] ${scenario.name} (${scenario.duration}s)\n`);
  return new Promise(resolve => {
    const child = spawn(process.execPath, [canaryPath], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('error', error => resolve({ scenario, output, exitCode: 1, error: error.message }));
    child.once('exit', (code, signal) => resolve({
      scenario,
      output,
      exitCode: code == null ? 1 : code,
      error: signal ? `terminated by ${signal}` : '',
    }));
  });
}

function summarizeScenarioResult(result) {
  let report = null;
  try { report = JSON.parse(readFileSync(result.output, 'utf8')); } catch {}
  return {
    name: result.scenario.name,
    exitCode: result.exitCode,
    passed: result.exitCode === 0 && report?.passed === true,
    error: result.error || '',
    failures: Array.isArray(report?.failures) ? report.failures : [],
    metrics: report?.playback ? {
      playbackRatio: report.playback.playbackRatio,
      playbackRatioExcludingPlannedOutage: report.playback.playbackRatioExcludingPlannedOutage,
      rebufferSecondsPerMinute: report.playback.rebufferSecondsPerMinute,
      unplannedRebufferSecondsPerMinute: report.playback.unplannedRebufferSecondsPerMinute,
      retries: report.playback.retries,
      liveLatencySeconds: report.playback.diagnostics?.liveLatency,
      activeHeight: report.playback.diagnostics?.activeHeight,
      decodedHeight: report.playback.diagnostics?.decodedHeight,
      chatHistory: report.playback.history,
      mountedChatRows: report.playback.mounted,
      chatAdvanced: report.playback.chatAdvanced,
      manifestRefreshes: report.playback.manifestRefreshes,
      manifestNetworkRefreshes: report.playback.manifestNetworkRefreshes,
      localManifestAdvances: report.playback.localManifestAdvances,
      liveWindowAdvanceSeconds: report.playback.liveWindowAdvanceSeconds,
      isLive: report.playback.diagnostics?.isLive,
      outage: report.playback.outage,
      processMemory: report.playback.processMemory,
    } : null,
    report: report ? path.relative(process.cwd(), result.output) : null,
  };
}

let sourceQualification = null;
if (!skipSourceQualification) {
  const qualificationScenario = {
    name: 'source-qualification',
    duration: qualificationSeconds,
    browser: browsers.includes('chromium') ? 'chromium' : browsers[0],
    device: 'desktop',
    network: 'native',
    cpu: 1,
    skipFanout: false,
    requireLive,
    requireManifestAdvance,
    requireChatAdvance,
  };
  sourceQualification = summarizeScenarioResult(await runScenario(qualificationScenario));
}

const results = [];
if (!sourceQualification || sourceQualification.passed) {
  for (const scenario of scenarios) {
    const result = await runScenario(scenario);
    results.push(summarizeScenarioResult(result));
  }
}

const configuredNetworkProfiles = [...new Set(scenarios.filter(scenario => scenario.browser === 'chromium')
  .map(scenario => scenario.network))];
const executedNames = new Set(results.map(result => result.name));
const networkProfilesCovered = [...new Set(scenarios.filter(scenario => (
  scenario.browser === 'chromium' && executedNames.has(scenario.name)
)).map(scenario => scenario.network))];
const requiredNetworkProfiles = ['native', 'constrained', 'slow', 'lossy'];
const missingNetworkProfiles = requiredNetworkProfiles.filter(profile => !networkProfilesCovered.includes(profile));
const reconnectionConfigured = scenarios.some(scenario => scenario.outageDurationSeconds > 0);
const reconnectionCovered = scenarios.some(scenario => (
  scenario.outageDurationSeconds > 0 && executedNames.has(scenario.name)
));

const summary = {
  generatedAt: new Date().toISOString(),
  smoke,
  releaseGates: {
    qualityRequired: requireQuality,
    crossBrowserRequired: requireCrossBrowser,
    networkMatrixRequired: requireNetworkMatrix,
    chatRequired: requireChat,
    chatAdvanceRequired: requireChatAdvance,
    activeLivestreamRequired: requireLive,
    manifestAdvanceRequired: requireManifestAdvance,
    stableMemoryRequiredForChromiumStressRuns: !smoke,
    minimumSoakSeconds: smoke ? 0 : 1800,
    minimumStressSeconds: smoke ? 0 : 300,
  },
  qualityScenarioSkipped: !qualityVideoId,
  sourceQualification,
  coverage: {
    configuredNetworkProfiles,
    networkProfiles: networkProfilesCovered,
    missingNetworkProfiles,
    reconnectionConfigured,
    reconnection: reconnectionCovered,
  },
  results,
  passed: (!sourceQualification || sourceQualification.passed)
    && results.length === scenarios.length
    && results.every(result => result.passed)
    && (!requireNetworkMatrix || (!missingNetworkProfiles.length && reconnectionCovered)),
};
const summaryPath = path.join(outputDir, 'summary.json');
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!summary.passed) process.exitCode = 1;
