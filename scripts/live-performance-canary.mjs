import { chromium, firefox, webkit } from '@playwright/test';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HELP = `Usage:
  LIVE_CANARY_BASE_URL=http://localhost:3001 \\
  LIVE_CANARY_VIDEO_ID=VIDEO_ID pnpm run canary:live

Optional environment:
  LIVE_CANARY_DURATION_SECONDS=120
  LIVE_CANARY_FANOUT_VIEWERS=3
  LIVE_CANARY_FANOUT_SECONDS=20
  LIVE_CANARY_SKIP_FANOUT=false
  LIVE_CANARY_STARTUP_TIMEOUT_SECONDS=90
  LIVE_CANARY_BROWSER_LAUNCH_TIMEOUT_SECONDS=60
  LIVE_CANARY_TARGET_HEIGHT=1080
  LIVE_CANARY_REQUIRE_TARGET_HEIGHT=false
  LIVE_CANARY_FORCE_TARGET_HEIGHT=true
  LIVE_CANARY_MIN_ACTIVE_HEIGHT=0
  LIVE_CANARY_REQUIRE_CHAT_LOAD=false
  LIVE_CANARY_REQUIRE_CHAT_ADVANCE=false
  LIVE_CANARY_MIN_CHAT_MESSAGES=200
  LIVE_CANARY_REQUIRE_LIVE=false
  LIVE_CANARY_REQUIRE_MANIFEST_ADVANCE=false
  LIVE_CANARY_START_AT_LIVE_EDGE=true
  LIVE_CANARY_BROWSER=chromium                  # chromium, firefox, webkit
  LIVE_CANARY_DEVICE_PROFILE=desktop            # wide, desktop, laptop, mobile
  LIVE_CANARY_NETWORK_PROFILE=native             # native, good, constrained, slow, lossy
  LIVE_CANARY_CPU_SLOWDOWN=1                     # Chromium only, 1-6
  LIVE_CANARY_OUTAGE_AFTER_SECONDS=0             # Chromium only; 0 disables
  LIVE_CANARY_OUTAGE_DURATION_SECONDS=0
  LIVE_CANARY_MAX_OUTAGE_RECOVERY_SECONDS=45
  LIVE_CANARY_MAX_REBUFFER_SECONDS_PER_MINUTE=2
  LIVE_CANARY_MIN_PLAYBACK_RATIO=0.96
  LIVE_CANARY_MAX_LONG_TASK_P95_MS=150
  LIVE_CANARY_MAX_STARTUP_LONG_TASK_MS=500
  LIVE_CANARY_MAX_MEDIA_RETRIES=2
  LIVE_CANARY_MAX_AVATAR_ERRORS=2
  LIVE_CANARY_MAX_LIVE_LATENCY_SECONDS=45
  LIVE_CANARY_REQUIRE_STABLE_MEMORY=false       # Chromium; >=5m, slope gate at >=15m
  LIVE_CANARY_MAX_PROCESS_PEAK_PSS_MIB=1280
  LIVE_CANARY_MAX_RENDERER_FINAL_PSS_MIB=768
  LIVE_CANARY_MAX_FINAL_QUARTER_PSS_GROWTH_MIB=48
  LIVE_CANARY_MAX_FINAL_QUARTER_PSS_SLOPE_MIB_PER_MINUTE=16
  LIVE_CANARY_COOKIE='connect.sid=...'
  LIVE_CANARY_STORAGE_STATE=/secure/path/storage-state.json
  LIVE_CANARY_WATCH_QUERY=fixtureQuality=1080&fixtureLiveKey=run-id
  LIVE_CANARY_OUTPUT=tmp/live-canary/latest.json
`;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}

function finiteNumber(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function enumValue(name, fallback, values) {
  const value = String(process.env[name] || fallback).trim().toLowerCase();
  if (!values.includes(value)) throw new Error(`${name} must be one of: ${values.join(', ')}`);
  return value;
}

function booleanValue(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  if (/^(1|true|yes)$/i.test(raw)) return true;
  if (/^(0|false|no)$/i.test(raw)) return false;
  throw new Error(`${name} must be true or false`);
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return Number(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)].toFixed(2));
}

function parseCookieHeader(header) {
  return String(header || '').split(';').map(value => value.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf('=');
    if (separator < 1) throw new Error('LIVE_CANARY_COOKIE must contain name=value pairs');
    return { name: entry.slice(0, separator), value: entry.slice(separator + 1) };
  });
}

function chromiumProcessMemorySample() {
  if (process.platform !== 'linux' || !existsSync('/proc')) return null;
  const processes = [];
  for (const entry of readdirSync('/proc', { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const parentPid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]) || 0;
      const rssBytes = (Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1]) || 0) * 1024;
      const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      processes.push({ pid, parentPid, rssBytes, pssBytes: 0, command });
    } catch {}
  }
  const descendants = new Set([process.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of processes) {
      if (!descendants.has(item.pid) && descendants.has(item.parentPid)) {
        descendants.add(item.pid);
        changed = true;
      }
    }
  }
  const chromiumProcesses = processes.filter(item => (
    descendants.has(item.pid) && /(?:chrome|chromium|headless_shell)/i.test(item.command)
  ));
  if (!chromiumProcesses.length) return null;
  for (const item of chromiumProcesses) {
    try {
      const rollup = readFileSync(`/proc/${item.pid}/smaps_rollup`, 'utf8');
      item.pssBytes = (Number(rollup.match(/^Pss:\s+(\d+)\s+kB/m)?.[1]) || 0) * 1024;
    } catch {}
  }
  const byType = {};
  for (const item of chromiumProcesses) {
    const type = item.command.match(/--type=([^\s]+)/)?.[1] || 'browser';
    if (!byType[type]) byType[type] = { rssBytes: 0, pssBytes: 0, processCount: 0 };
    byType[type].rssBytes += item.rssBytes;
    byType[type].pssBytes += item.pssBytes;
    byType[type].processCount++;
  }
  return {
    atMs: Date.now(),
    rssBytes: chromiumProcesses.reduce((total, item) => total + item.rssBytes, 0),
    pssBytes: chromiumProcesses.reduce((total, item) => total + item.pssBytes, 0),
    processCount: chromiumProcesses.length,
    byType,
  };
}

function memorySlopeBytesPerMinute(samples) {
  if (samples.length < 3) return 0;
  const origin = samples[0].atMs;
  const points = samples.map(sample => ({
    x: (sample.atMs - origin) / 60_000,
    y: sample.pssBytes,
  }));
  const meanX = points.reduce((total, point) => total + point.x, 0) / points.length;
  const meanY = points.reduce((total, point) => total + point.y, 0) / points.length;
  let numerator = 0;
  let denominator = 0;
  for (const point of points) {
    numerator += (point.x - meanX) * (point.y - meanY);
    denominator += (point.x - meanX) ** 2;
  }
  return denominator > 0 ? numerator / denominator : 0;
}

function summarizeProcessMemory(samples) {
  if (!samples.length) return {
    supported: false, sampleCount: 0, initialRssBytes: 0, finalRssBytes: 0,
    peakRssBytes: 0, peakRssGrowthBytes: 0, finalRssGrowthBytes: 0,
    initialPssBytes: 0, finalPssBytes: 0, peakPssBytes: 0, peakPssGrowthBytes: 0,
    maxProcessCount: 0, finalQuarterPssGrowthBytes: 0, byType: {},
    postWarmupSampleCount: 0, postWarmupDurationSeconds: 0, postWarmupPssSlopeBytesPerMinute: 0,
    finalQuarterSampleCount: 0, finalQuarterDurationSeconds: 0, finalQuarterPssSlopeBytesPerMinute: 0,
  };
  const first = samples[0];
  const last = samples.at(-1);
  const peakRssBytes = Math.max(...samples.map(sample => sample.rssBytes));
  const peakPssBytes = Math.max(...samples.map(sample => sample.pssBytes));
  const quarter = samples[Math.floor(samples.length * 0.75)] || first;
  const finalQuarter = samples.slice(Math.floor(samples.length * 0.75));
  const measuredDurationMs = Math.max(0, last.atMs - first.atMs);
  const warmupMs = Math.min(120_000, measuredDurationMs * 0.5);
  const postWarmup = samples.filter(sample => sample.atMs >= first.atMs + warmupMs);
  const types = new Set(samples.flatMap(sample => Object.keys(sample.byType || {})));
  const byType = {};
  for (const type of types) {
    const initial = first.byType?.[type] || { rssBytes: 0, pssBytes: 0, processCount: 0 };
    const final = last.byType?.[type] || { rssBytes: 0, pssBytes: 0, processCount: 0 };
    byType[type] = {
      initialPssBytes: initial.pssBytes,
      finalPssBytes: final.pssBytes,
      pssGrowthBytes: final.pssBytes - initial.pssBytes,
      finalRssBytes: final.rssBytes,
      processCount: final.processCount,
    };
  }
  return {
    supported: true,
    sampleCount: samples.length,
    initialRssBytes: first.rssBytes,
    finalRssBytes: last.rssBytes,
    peakRssBytes,
    peakRssGrowthBytes: Math.max(0, peakRssBytes - first.rssBytes),
    finalRssGrowthBytes: Math.max(0, last.rssBytes - first.rssBytes),
    initialPssBytes: first.pssBytes,
    finalPssBytes: last.pssBytes,
    peakPssBytes,
    peakPssGrowthBytes: Math.max(0, peakPssBytes - first.pssBytes),
    finalQuarterPssGrowthBytes: Math.max(0, last.pssBytes - quarter.pssBytes),
    finalQuarterSampleCount: finalQuarter.length,
    finalQuarterDurationSeconds: finalQuarter.length > 1
      ? (finalQuarter.at(-1).atMs - finalQuarter[0].atMs) / 1000
      : 0,
    finalQuarterPssSlopeBytesPerMinute: memorySlopeBytesPerMinute(finalQuarter),
    postWarmupSampleCount: postWarmup.length,
    postWarmupDurationSeconds: postWarmup.length > 1
      ? (postWarmup.at(-1).atMs - postWarmup[0].atMs) / 1000
      : 0,
    postWarmupPssSlopeBytesPerMinute: memorySlopeBytesPerMinute(postWarmup),
    maxProcessCount: Math.max(...samples.map(sample => sample.processCount)),
    byType,
  };
}

const baseUrl = new URL(String(process.env.LIVE_CANARY_BASE_URL || 'http://localhost:3001'));
const videoId = String(process.env.LIVE_CANARY_VIDEO_ID || '').trim();
if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error('Set LIVE_CANARY_VIDEO_ID to an 11-character video ID');
const durationSeconds = finiteNumber('LIVE_CANARY_DURATION_SECONDS', 120, 10, 3600);
const fanoutViewers = Math.floor(finiteNumber('LIVE_CANARY_FANOUT_VIEWERS', 3, 2, 100));
const fanoutSeconds = finiteNumber('LIVE_CANARY_FANOUT_SECONDS', 20, 5, 120);
const skipFanout = booleanValue('LIVE_CANARY_SKIP_FANOUT');
const startupTimeoutSeconds = finiteNumber('LIVE_CANARY_STARTUP_TIMEOUT_SECONDS', 90, 15, 300);
const browserLaunchTimeoutSeconds = finiteNumber('LIVE_CANARY_BROWSER_LAUNCH_TIMEOUT_SECONDS', 60, 15, 180);
const targetHeight = Math.floor(finiteNumber('LIVE_CANARY_TARGET_HEIGHT', 1080, 144, 4320));
const requireTargetHeight = booleanValue('LIVE_CANARY_REQUIRE_TARGET_HEIGHT');
const forceTargetHeight = booleanValue('LIVE_CANARY_FORCE_TARGET_HEIGHT', true);
const minActiveHeight = Math.floor(finiteNumber('LIVE_CANARY_MIN_ACTIVE_HEIGHT', 0, 0, 4320));
const requireChatLoad = booleanValue('LIVE_CANARY_REQUIRE_CHAT_LOAD');
const requireChatAdvance = booleanValue('LIVE_CANARY_REQUIRE_CHAT_ADVANCE');
const minChatMessages = Math.floor(finiteNumber('LIVE_CANARY_MIN_CHAT_MESSAGES', 200, 1, 400));
const requireLive = booleanValue('LIVE_CANARY_REQUIRE_LIVE');
const requireManifestAdvance = booleanValue('LIVE_CANARY_REQUIRE_MANIFEST_ADVANCE');
const startAtLiveEdge = booleanValue('LIVE_CANARY_START_AT_LIVE_EDGE', true);
const browserName = enumValue('LIVE_CANARY_BROWSER', 'chromium', ['chromium', 'firefox', 'webkit']);
const deviceProfile = enumValue('LIVE_CANARY_DEVICE_PROFILE', 'desktop', ['wide', 'desktop', 'laptop', 'mobile']);
const networkProfile = enumValue('LIVE_CANARY_NETWORK_PROFILE', 'native', ['native', 'good', 'constrained', 'slow', 'lossy']);
const cpuSlowdown = finiteNumber('LIVE_CANARY_CPU_SLOWDOWN', 1, 1, 6);
const outageAfterSeconds = finiteNumber('LIVE_CANARY_OUTAGE_AFTER_SECONDS', 0, 0, 3600);
const outageDurationSeconds = finiteNumber('LIVE_CANARY_OUTAGE_DURATION_SECONDS', 0, 0, 600);
const outageEnabled = outageAfterSeconds > 0 && outageDurationSeconds > 0;
const requireStableMemory = booleanValue('LIVE_CANARY_REQUIRE_STABLE_MEMORY');
const budgets = {
  maxRebufferSecondsPerMinute: finiteNumber('LIVE_CANARY_MAX_REBUFFER_SECONDS_PER_MINUTE', 2, 0, 60),
  minPlaybackRatio: finiteNumber('LIVE_CANARY_MIN_PLAYBACK_RATIO', 0.96, 0.5, 1.1),
  maxLongTaskP95Ms: finiteNumber('LIVE_CANARY_MAX_LONG_TASK_P95_MS', 150, 1, 10_000),
  maxStartupLongTaskMs: finiteNumber('LIVE_CANARY_MAX_STARTUP_LONG_TASK_MS', 500, 1, 10_000),
  maxMediaRetries: Math.floor(finiteNumber('LIVE_CANARY_MAX_MEDIA_RETRIES', 2, 0, 100)),
  maxAvatarErrors: Math.floor(finiteNumber('LIVE_CANARY_MAX_AVATAR_ERRORS', 2, 0, 100)),
  maxLiveLatencySeconds: finiteNumber('LIVE_CANARY_MAX_LIVE_LATENCY_SECONDS', 45, 1, 600),
  maxOutageRecoverySeconds: finiteNumber('LIVE_CANARY_MAX_OUTAGE_RECOVERY_SECONDS', 45, 1, 300),
  maxProcessPeakPssMiB: finiteNumber('LIVE_CANARY_MAX_PROCESS_PEAK_PSS_MIB', 1280, 1, 16_384),
  maxRendererFinalPssMiB: finiteNumber('LIVE_CANARY_MAX_RENDERER_FINAL_PSS_MIB', 768, 1, 16_384),
  maxFinalQuarterPssGrowthMiB: finiteNumber('LIVE_CANARY_MAX_FINAL_QUARTER_PSS_GROWTH_MIB', 48, 0, 16_384),
  maxFinalQuarterPssSlopeMiBPerMinute: finiteNumber(
    'LIVE_CANARY_MAX_FINAL_QUARTER_PSS_SLOPE_MIB_PER_MINUTE', 16, 0, 16_384,
  ),
};
const storageState = String(process.env.LIVE_CANARY_STORAGE_STATE || '').trim() || undefined;
const cookieHeader = String(process.env.LIVE_CANARY_COOKIE || '').trim();
const watchQuery = String(process.env.LIVE_CANARY_WATCH_QUERY || '').trim();
const outputPath = path.resolve(process.env.LIVE_CANARY_OUTPUT || 'tmp/live-canary/latest.json');
const executableCandidate = String(
  process.env.LIVE_CANARY_CHROMIUM_EXECUTABLE
    || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    || '',
).trim();
if (executableCandidate && !existsSync(executableCandidate)) {
  throw new Error(`configured Chromium executable does not exist: ${executableCandidate}`);
}
// Default to Playwright's version-pinned browser. Runner images can expose a
// system Chromium with a different codec build, which makes media capability
// certification depend on the host image instead of the checked-in lockfile.
const launchOptions = executableCandidate ? { executablePath: executableCandidate } : {};
const browserType = { chromium, firefox, webkit }[browserName];
const deviceOptions = {
  wide: { viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1, hasTouch: false },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, hasTouch: false },
  laptop: { viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, hasTouch: false },
  mobile: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, hasTouch: true },
}[deviceProfile];
const networkConditions = {
  native: null,
  good: { latency: 20, downloadThroughput: 1_250_000, uploadThroughput: 625_000 },
  constrained: { latency: 80, downloadThroughput: 312_500, uploadThroughput: 125_000 },
  slow: { latency: 150, downloadThroughput: 250_000, uploadThroughput: 62_500 },
  lossy: { latency: 100, downloadThroughput: 312_500, uploadThroughput: 125_000, packetLoss: 2 },
}[networkProfile];
const environment = {
  browser: browserName,
  deviceProfile,
  networkProfile,
  cpuSlowdown,
  requireTargetHeight,
  forceTargetHeight,
  minActiveHeight,
  requireChatLoad,
  requireChatAdvance,
  minChatMessages,
  requireLive,
  requireManifestAdvance,
  outageEnabled,
  outageAfterSeconds,
  outageDurationSeconds,
  startAtLiveEdge,
  skipFanout,
  requireStableMemory,
};

if (browserName !== 'chromium' && (networkConditions || cpuSlowdown !== 1)) {
  throw new Error('Network and CPU emulation currently require LIVE_CANARY_BROWSER=chromium');
}
if ((outageAfterSeconds > 0) !== (outageDurationSeconds > 0)) {
  throw new Error('LIVE_CANARY_OUTAGE_AFTER_SECONDS and LIVE_CANARY_OUTAGE_DURATION_SECONDS must both be set');
}
if (outageEnabled && browserName !== 'chromium') {
  throw new Error('Planned outage recovery currently requires LIVE_CANARY_BROWSER=chromium');
}
if (requireStableMemory && browserName !== 'chromium') {
  throw new Error('Whole-browser stable-memory gating currently requires LIVE_CANARY_BROWSER=chromium');
}
if (requireStableMemory && durationSeconds < 300) {
  throw new Error('Whole-browser stable-memory gating requires at least a 300-second sample');
}
if (outageEnabled && outageAfterSeconds + outageDurationSeconds + budgets.maxOutageRecoverySeconds >= durationSeconds) {
  throw new Error('The canary duration must leave time for the planned outage and its recovery budget');
}

async function authenticate(context) {
  if (storageState) return;
  if (cookieHeader) {
    await context.addCookies(parseCookieHeader(cookieHeader).map(cookie => ({ ...cookie, url: baseUrl.origin })));
    return;
  }
  const response = await context.request.post(new URL('/auth/free', baseUrl).href, { maxRedirects: 0 });
  if (response.status() < 300 || response.status() >= 400) {
    throw new Error(`/auth/free returned HTTP ${response.status()}; provide LIVE_CANARY_COOKIE or LIVE_CANARY_STORAGE_STATE`);
  }
}

async function sampleFanout(context) {
  const cookies = await context.cookies(baseUrl.origin);
  const cookie = cookies.map(item => `${item.name}=${item.value}`).join('; ');
  const connectionResults = await Promise.allSettled(Array.from({ length: fanoutViewers }, async (_, viewer) => {
    const controller = new AbortController();
    const openTimeout = setTimeout(() => controller.abort(), 30_000);
    let response;
    try {
      response = await fetch(new URL(`/api/live-chat/${videoId}/stream`, baseUrl), {
        headers: { Accept: 'text/event-stream', Cookie: cookie },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(openTimeout);
    }
    if (!response.ok || !response.body) {
      controller.abort();
      throw new Error(`fan-out viewer ${viewer} received HTTP ${response.status}`);
    }
    const sample = { viewer, opened: true, sequences: [], sizes: [] };
    const consume = (async () => {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          let boundary;
          while ((boundary = buffered.search(/\r?\n\r?\n/)) >= 0) {
            const block = buffered.slice(0, boundary);
            const separatorLength = buffered.slice(boundary).startsWith('\r\n\r\n') ? 4 : 2;
            buffered = buffered.slice(boundary + separatorLength);
            let event = '';
            const data = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            }
            if (event !== 'page' || !data.length) continue;
            const serialized = data.join('\n');
            const page = JSON.parse(serialized);
            sample.sequences.push(Number(page.sequence) || 0);
            sample.sizes.push(serialized.length);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        await reader.cancel().catch(() => {});
      }
    })();
    return { sample, controller, consume };
  }));
  const connections = connectionResults.filter(result => result.status === 'fulfilled').map(result => result.value);
  const rejected = connectionResults.find(result => result.status === 'rejected');
  if (rejected) {
    for (const connection of connections) connection.controller.abort();
    await Promise.allSettled(connections.map(connection => connection.consume));
    throw rejected.reason;
  }
  try {
    await new Promise(resolve => setTimeout(resolve, fanoutSeconds * 1000));
    const samples = connections.map(connection => connection.sample);
    const latestSequences = samples.map(sample => sample.sequences.at(-1) || 0);
    return {
      viewers: samples,
      latestSequenceShared: latestSequences.every(sequence => sequence > 0 && sequence === latestSequences[0]),
    };
  } finally {
    for (const connection of connections) connection.controller.abort();
    await Promise.allSettled(connections.map(connection => connection.consume));
  }
}

async function applyRuntimeEmulation(page) {
  if (browserName !== 'chromium' || (!networkConditions && cpuSlowdown === 1 && !outageEnabled)) return null;
  const session = await page.context().newCDPSession(page);
  const applyNetworkState = async (offline) => {
    await session.send('Network.enable');
    await session.send('Network.emulateNetworkConditions', {
      offline,
      connectionType: networkProfile === 'good' ? 'wifi' : 'cellular3g',
      ...(networkConditions || { latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    });
  };
  if (networkConditions || outageEnabled) await applyNetworkState(false);
  if (cpuSlowdown !== 1) {
    await session.send('Emulation.setCPUThrottlingRate', { rate: cpuSlowdown });
  }
  return { setOffline: applyNetworkState };
}

async function capturePlaybackDiagnostics(page) {
  return page.evaluate(() => {
    const video = document.querySelector('video');
    const player = window._playerEngine?.getPlayer?.() || window._player;
    let stats = {};
    try { stats = player?.getStats?.() || {}; } catch {}
    const ranges = [];
    if (video?.buffered) {
      for (let index = 0; index < video.buffered.length; index++) {
        ranges.push({
          start: Number(video.buffered.start(index).toFixed(3)),
          end: Number(video.buffered.end(index).toFixed(3)),
        });
      }
    }
    return {
      media: video ? {
        currentTime: Number((video.currentTime || 0).toFixed(3)),
        duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(3)) : String(video.duration),
        paused: video.paused,
        seeking: video.seeking,
        ended: video.ended,
        readyState: video.readyState,
        networkState: video.networkState,
        errorCode: video.error?.code || 0,
        buffered: ranges,
      } : null,
      player: {
        provider: String(stats.provider || ''),
        activeHeight: Number(stats.activeVariant?.height) || 0,
        decodedWidth: Number(video?.videoWidth) || 0,
        decodedHeight: Number(video?.videoHeight) || 0,
        bandwidthEstimate: Number(stats.bandwidthEstimate) || 0,
        bufferAhead: Number(stats.bufferAhead) || 0,
        startupBufferComplete: Boolean(stats.startupBufferComplete),
        startupBufferMs: Number(stats.startupBufferMs) || 0,
        lastError: String(stats.lastError || ''),
        lastHttpStatus: Number(stats.lastHttpStatus) || 0,
        fatalError: String(stats.fatalError || ''),
        manifestRefreshCount: Number(stats.manifestRefreshCount) || 0,
        manifestNetworkRefreshCount: Number(stats.manifestNetworkRefreshCount) || 0,
        localManifestAdvanceCount: Number(stats.localManifestAdvanceCount) || 0,
        manifestRefreshFailed: Boolean(stats.manifestRefreshFailed),
        liveWindowStart: Number(stats.liveWindowStart) || 0,
        liveWindowEnd: Number(stats.liveWindowEnd) || 0,
        liveLatency: Number(stats.liveLatency) || 0,
        pendingSegmentCount: Number(stats.pendingSegmentCount) || 0,
        schedulerQueueDepth: Number(stats.schedulerQueueDepth) || 0,
        mediaFetchInFlightCount: Number(stats.mediaFetchInFlightCount) || 0,
        mediaFetchCompletedCount: Number(stats.mediaFetchCompletedCount) || 0,
        mediaFetchRetryCount: Number(stats.mediaFetchRetryCount) || 0,
        appendQueueDepth: Number(stats.appendQueueDepth) || 0,
        schedulerCandidateCount: Number(stats.schedulerCandidateCount) || 0,
        videoAppendInFlight: Boolean(stats.videoAppendInFlight),
        audioAppendInFlight: Boolean(stats.audioAppendInFlight),
        activeVideoSegmentState: stats.activeVideoSegmentState || null,
        activeAudioSegmentState: stats.activeAudioSegmentState || null,
        stallReports: Number(stats.stallReports) || 0,
        stallRecoveryStage: Number(stats.stallRecoveryStage) || 0,
        dashControlTransitionInFlight: Boolean(stats.dashControlTransitionInFlight),
        dashSourceBufferConfigUncertain: Boolean(stats.dashSourceBufferConfigUncertain),
      },
    };
  }).catch(() => null);
}

async function samplePlayback(context) {
  const page = await context.newPage();
  const startupDeadline = Date.now() + startupTimeoutSeconds * 1000;
  let startupPhase = 'navigation';
  const startupTimeout = maximum => Math.max(1_000, Math.min(maximum, startupDeadline - Date.now()));
  const traffic = { avatarErrors: 0, streamErrors: 0 };
  page.on('response', response => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.startsWith('/api/comments/avatar/') && response.status() >= 400) traffic.avatarErrors++;
    if (pathname.startsWith(`/api/stream/${videoId}/`) && response.status() >= 400) traffic.streamErrors++;
  });
  await page.addInitScript(() => {
    window.__liveCanary = { longTasks: [], animationFrames: [], attribution: {} };
    try {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) window.__liveCanary.longTasks.push(entry.duration);
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          window.__liveCanary.animationFrames.push(entry.duration);
          for (const script of entry.scripts || []) {
            const source = String(script.sourceURL || 'inline').split('?')[0];
            const functionName = String(script.sourceFunctionName || 'anonymous');
            const invoker = String(script.invoker || script.invokerType || 'unknown');
            const position = Number(script.sourceCharPosition) || 0;
            const key = `${source}#${functionName}@${position}:${invoker}`;
            window.__liveCanary.attribution[key] = (window.__liveCanary.attribution[key] || 0)
              + (Number(script.duration) || 0);
          }
        }
      }).observe({ type: 'long-animation-frame', buffered: true });
    } catch {}
  });
  try {
    startupPhase = 'runtime emulation';
    const runtimeEmulation = await applyRuntimeEmulation(page);
    startupPhase = 'navigation';
    const watchUrl = new URL('/watch', baseUrl);
    watchUrl.searchParams.set('v', videoId);
    for (const [key, value] of new URLSearchParams(watchQuery.replace(/^\?/, ''))) {
      if (key !== 'v') watchUrl.searchParams.set(key, value);
    }
    await page.goto(watchUrl.href, {
      waitUntil: 'domcontentloaded', timeout: startupTimeout(45_000),
    });
    startupPhase = 'video element';
    await page.locator('video').waitFor({ state: 'attached', timeout: startupTimeout(30_000) });
    await page.evaluate(() => {
      const video = document.querySelector('video');
      video.muted = true;
      // The timed readiness checks below own the deadline, even if play stays pending.
      void video.play().catch(() => {});
    });
    startupPhase = 'variant discovery';
    await page.waitForFunction(() => {
    const player = window._playerEngine?.getPlayer?.() || window._player;
    return document.querySelector('video')?.currentTime > 0 && player?.getVariantTracks?.().length > 0;
    }, null, { timeout: startupTimeout(startupTimeoutSeconds * 1000) });
    const selected = await page.evaluate(({ maximumHeight, forceTarget }) => {
    const player = window._playerEngine?.getPlayer?.() || window._player;
    const tracks = player.getVariantTracks().filter(track => (
      !track.audioOnly && track.selectable !== false && Number(track.height) <= maximumHeight
    )).sort((left, right) => Number(right.height) - Number(left.height));
    const exactTarget = tracks.find(track => Number(track.height) === maximumHeight);
    // Do not manufacture a manual quality transition when the requested
    // resolution is absent. In that case the soak observes normal ABR at the
    // source's highest selectable capability and reports the missing target.
    if (forceTarget && exactTarget) player.selectVariantTrack(exactTarget, false);
    else if (!forceTarget && player.configure) {
      player.configure({ abr: { restrictions: { maxHeight: maximumHeight } } });
    }
    return {
      id: String(forceTarget ? exactTarget?.id || '' : ''),
      height: Number(forceTarget ? exactTarget?.height : 0) || 0,
      targetHeight: maximumHeight,
      targetUnavailable: !exactTarget,
      forced: Boolean(forceTarget && exactTarget),
      highestSelectableHeight: Number(tracks[0]?.height) || 0,
      availableHeights: [...new Set(player.getVariantTracks().filter(track => track.selectable !== false)
        .map(track => Number(track.height) || 0).filter(Boolean))].sort((a, b) => b - a),
    };
  }, { maximumHeight: targetHeight, forceTarget: forceTargetHeight });
    if (startAtLiveEdge) {
      startupPhase = 'live-edge alignment';
      await page.evaluate(() => {
        const player = window._playerEngine?.getPlayer?.() || window._player;
        if (player?.isLive?.() && player.seekToLiveEdge) player.seekToLiveEdge();
      });
    }
    startupPhase = 'steady buffer';
    await page.waitForFunction(({ height, forced }) => {
    const player = window._playerEngine?.getPlayer?.() || window._player;
    const video = document.querySelector('video');
    if (!video || video.readyState < 3) return false;
    if (forced && Number(player?.getStats?.().activeVariant?.height) !== height) return false;
    for (let index = 0; index < video.buffered.length; index++) {
      if (video.buffered.start(index) <= video.currentTime + 0.05 && video.buffered.end(index) - video.currentTime >= 2) return true;
    }
    return false;
    }, selected, { timeout: startupTimeout(startupTimeoutSeconds * 1000) });
    startupPhase = 'advancing playback';
    const steadyTime = await page.locator('video').evaluate(video => video.currentTime);
    await page.waitForFunction(start => document.querySelector('video')?.currentTime >= start + 0.5,
      steadyTime, { timeout: startupTimeout(networkProfile === 'native' ? 10_000 : 30_000) });
    const baseline = await page.evaluate(() => {
    const player = window._playerEngine?.getPlayer?.() || window._player;
    const stats = player.getStats();
    const startupLongTasks = window.__liveCanary.longTasks.slice();
    const startupAnimationFrames = window.__liveCanary.animationFrames.slice();
    const startupAttribution = Object.assign({}, window.__liveCanary.attribution);
    window.__liveCanary.longTasks = [];
    window.__liveCanary.animationFrames = [];
    window.__liveCanary.attribution = {};
    return {
      time: document.querySelector('video').currentTime,
      rebufferCount: Number(stats.rebufferCount) || 0,
      rebufferDuration: Number(stats.rebufferDuration) || 0,
      retries: Number(stats.mediaFetchRetryCount) || 0,
      manifestRefreshCount: Number(stats.manifestRefreshCount) || 0,
      manifestNetworkRefreshCount: Number(stats.manifestNetworkRefreshCount) || 0,
      localManifestAdvanceCount: Number(stats.localManifestAdvanceCount) || 0,
      liveWindowEnd: Number(stats.liveWindowEnd) || 0,
      chatHistory: Number(document.querySelector('.player-live-chat-list')?.dataset.messageCount || 0),
      chatLastId: String(document.querySelector('.live-chat-message:last-child')?.dataset.chatId || ''),
      startupLongTasks,
      startupAnimationFrames,
      startupAttribution,
    };
    });
    startupPhase = 'soak playback';
    const buffers = [];
    const heapSamples = [];
    const processMemorySamples = [];
    let nextProcessMemorySampleAt = 0;
    const startedAt = Date.now();
    const outage = {
      configured: outageEnabled,
      afterSeconds: outageAfterSeconds,
      durationSeconds: outageDurationSeconds,
      started: false,
      restored: false,
      recovered: false,
      disruptedPlayback: false,
      chatAdvancedAfterRestore: false,
      startedAtSeconds: 0,
      restoredAtSeconds: 0,
      recoveredAtSeconds: 0,
      recoverySeconds: 0,
      mediaTimeAtStart: 0,
      mediaTimeAtRestore: 0,
      mediaProgressDuringOutage: 0,
      minimumBufferAhead: Infinity,
      chatIdAtStart: '',
      rebufferDurationAtStart: 0,
      rebufferDurationAtRecovery: 0,
    };
    while (Date.now() - startedAt < durationSeconds * 1000) {
    const sample = await page.evaluate(() => {
      const video = document.querySelector('video');
      const player = window._playerEngine?.getPlayer?.() || window._player;
      const chatRows = document.querySelectorAll('.live-chat-message');
      let stats = {};
      try { stats = player?.getStats?.() || {}; } catch {}
      let bufferAhead = 0;
      for (let index = 0; index < video.buffered.length; index++) {
        if (video.buffered.start(index) <= video.currentTime + 0.05 && video.buffered.end(index) >= video.currentTime) {
          bufferAhead = Math.max(0, video.buffered.end(index) - video.currentTime);
          break;
        }
      }
      return {
        bufferAhead,
        heapBytes: Number(performance.memory?.usedJSHeapSize) || 0,
        mediaTime: Number(video?.currentTime) || 0,
        rebufferDuration: Number(stats.rebufferDuration) || 0,
        chatLastId: String(chatRows[chatRows.length - 1]?.dataset.chatId || ''),
      };
    });
      const elapsedSeconds = (Date.now() - startedAt) / 1000;
      if (outage.configured && !outage.started && elapsedSeconds >= outage.afterSeconds) {
        outage.started = true;
        outage.startedAtSeconds = elapsedSeconds;
        outage.mediaTimeAtStart = sample.mediaTime;
        outage.chatIdAtStart = sample.chatLastId;
        outage.rebufferDurationAtStart = sample.rebufferDuration;
        await runtimeEmulation.setOffline(true);
      }
      if (outage.started && !outage.restored) {
        outage.minimumBufferAhead = Math.min(outage.minimumBufferAhead, sample.bufferAhead);
        if (elapsedSeconds >= outage.afterSeconds + outage.durationSeconds) {
          outage.restored = true;
          outage.restoredAtSeconds = elapsedSeconds;
          outage.mediaTimeAtRestore = sample.mediaTime;
          outage.mediaProgressDuringOutage = Math.max(0, sample.mediaTime - outage.mediaTimeAtStart);
          outage.disruptedPlayback = outage.minimumBufferAhead <= 0.25
            || outage.mediaProgressDuringOutage < outage.durationSeconds - 2;
          await runtimeEmulation.setOffline(false);
        }
      } else if (outage.restored) {
        if (!outage.chatAdvancedAfterRestore && sample.chatLastId
          && sample.chatLastId !== outage.chatIdAtStart) {
          outage.chatAdvancedAfterRestore = true;
        }
        if (!outage.recovered && sample.mediaTime >= outage.mediaTimeAtRestore + 0.5
          && sample.bufferAhead >= 0.5) {
          outage.recovered = true;
          outage.recoveredAtSeconds = elapsedSeconds;
          outage.recoverySeconds = Math.max(0, elapsedSeconds - outage.restoredAtSeconds);
          outage.rebufferDurationAtRecovery = sample.rebufferDuration;
        }
      }
      buffers.push(sample.bufferAhead);
      if (sample.heapBytes > 0) heapSamples.push(sample.heapBytes);
      if (Date.now() >= nextProcessMemorySampleAt) {
        const processSample = chromiumProcessMemorySample();
        if (processSample) processMemorySamples.push(processSample);
        nextProcessMemorySampleAt = Date.now() + 2_000;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    startupPhase = 'final diagnostics';
    const final = await page.evaluate(() => {
    const player = window._playerEngine?.getPlayer?.() || window._player;
    const stats = player.getStats();
    return {
      time: document.querySelector('video').currentTime,
      height: Number(stats.activeVariant?.height) || 0,
      rebufferCount: Number(stats.rebufferCount) || 0,
      rebufferDuration: Number(stats.rebufferDuration) || 0,
      retries: Number(stats.mediaFetchRetryCount) || 0,
      history: Number(document.querySelector('.player-live-chat-list')?.dataset.messageCount || 0),
      mounted: Number(document.querySelector('.player-live-chat-list')?.dataset.renderedCount || 0),
      chatLastId: String(document.querySelector('.live-chat-message:last-child')?.dataset.chatId || ''),
      longTasks: window.__liveCanary.longTasks,
      animationFrames: window.__liveCanary.animationFrames,
      attribution: window.__liveCanary.attribution,
      diagnostics: {
        isLive: Boolean(player.isLive?.() ?? stats.isLive),
        activeHeight: Number(stats.activeVariant?.height) || 0,
        decodedWidth: Number(document.querySelector('video')?.videoWidth) || 0,
        decodedHeight: Number(document.querySelector('video')?.videoHeight) || 0,
        lastSwitchReason: String(stats.lastSwitchReason || ''),
        lastError: String(stats.lastError || ''),
        stallReports: Number(stats.stallReports) || 0,
        stallRecoveryStage: Number(stats.stallRecoveryStage) || 0,
        stallRecoveryVerificationPending: Boolean(stats.stallRecoveryVerificationPending),
        recoveryCount: Number(stats.recoveryCount) || 0,
        nativeRecoveryAttemptCount: Number(stats.nativeRecoveryAttemptCount) || 0,
        nativeRecoverySuccessCount: Number(stats.nativeRecoverySuccessCount) || 0,
        lastNativeRecoveryReason: String(stats.lastNativeRecoveryReason || ''),
        manifestRefreshCount: Number(stats.manifestRefreshCount) || 0,
        manifestNetworkRefreshCount: Number(stats.manifestNetworkRefreshCount) || 0,
        localManifestAdvanceCount: Number(stats.localManifestAdvanceCount) || 0,
        liveWindowStart: Number(stats.liveWindowStart) || 0,
        liveWindowEnd: Number(stats.liveWindowEnd) || 0,
        liveLatency: Number(stats.liveLatency) || 0,
        schedulerDrainCount: Number(stats.schedulerDrainCount) || 0,
        pendingSegmentCount: Number(stats.pendingSegmentCount) || 0,
        activeVideoSegmentCount: Number(stats.activeVideoSegmentCount) || 0,
        activeAudioSegmentCount: Number(stats.activeAudioSegmentCount) || 0,
        bufferedStart: Number(stats.bufferedStart) || 0,
        bufferedEnd: Number(stats.bufferedEnd) || 0,
        effectiveBufferBehind: Number(stats.effectiveBufferBehind) || 0,
        mediaFetchInFlightCount: Number(stats.mediaFetchInFlightCount) || 0,
        dashControlTransitionInFlight: Boolean(stats.dashControlTransitionInFlight),
        dashSourceBufferConfigUncertain: Boolean(stats.dashSourceBufferConfigUncertain),
      },
    };
  });
    if (outage.configured && outage.restored && !outage.chatAdvancedAfterRestore) {
      const finalChatId = await page.evaluate(() => {
        const rows = document.querySelectorAll('.live-chat-message');
        return String(rows[rows.length - 1]?.dataset.chatId || '');
      }).catch(() => '');
      outage.chatAdvancedAfterRestore = Boolean(finalChatId && finalChatId !== outage.chatIdAtStart);
    }
    if (!Number.isFinite(outage.minimumBufferAhead)) outage.minimumBufferAhead = 0;
    await page.close();
  const playbackProgress = final.time - baseline.time;
  const rebufferDuration = Math.max(0, final.rebufferDuration - baseline.rebufferDuration);
    const plannedOutageRebufferDuration = outage.configured
      ? Math.max(0, (outage.rebufferDurationAtRecovery || final.rebufferDuration) - outage.rebufferDurationAtStart)
      : 0;
    const unplannedRebufferDuration = Math.max(0, rebufferDuration - plannedOutageRebufferDuration);
    const adjustedPlaybackDenominator = Math.max(1, durationSeconds - plannedOutageRebufferDuration);
    return {
    selected,
    playbackProgress: Number(playbackProgress.toFixed(3)),
    mediaFinalTime: Number(final.time.toFixed(3)),
    playbackRatio: Number((playbackProgress / durationSeconds).toFixed(4)),
    playbackRatioExcludingPlannedOutage: Number((playbackProgress / adjustedPlaybackDenominator).toFixed(4)),
    rebufferCount: Math.max(0, final.rebufferCount - baseline.rebufferCount),
    rebufferDuration: Number(rebufferDuration.toFixed(3)),
    rebufferSecondsPerMinute: Number((rebufferDuration * 60 / durationSeconds).toFixed(3)),
    unplannedRebufferDuration: Number(unplannedRebufferDuration.toFixed(3)),
    unplannedRebufferSecondsPerMinute: Number((unplannedRebufferDuration * 60 / durationSeconds).toFixed(3)),
    retries: Math.max(0, final.retries - baseline.retries),
    manifestRefreshes: Math.max(0, final.diagnostics.manifestRefreshCount - baseline.manifestRefreshCount),
    manifestNetworkRefreshes: Math.max(0, final.diagnostics.manifestNetworkRefreshCount - baseline.manifestNetworkRefreshCount),
    localManifestAdvances: Math.max(0, final.diagnostics.localManifestAdvanceCount - baseline.localManifestAdvanceCount),
    liveWindowAdvanceSeconds: Number(Math.max(0, final.diagnostics.liveWindowEnd - baseline.liveWindowEnd).toFixed(3)),
    chatAdvanced: Boolean(final.chatLastId && final.chatLastId !== baseline.chatLastId)
      || final.history > baseline.chatHistory,
    bufferMin: Number(Math.min(...buffers).toFixed(3)),
    bufferP50: percentile(buffers, 0.5),
    bufferFinal: Number((buffers.at(-1) || 0).toFixed(3)),
    heapSampleCount: heapSamples.length,
    heapInitialBytes: heapSamples[0] || 0,
    heapFinalBytes: heapSamples.at(-1) || 0,
    heapPeakBytes: heapSamples.length ? Math.max(...heapSamples) : 0,
    heapPeakGrowthBytes: heapSamples.length ? Math.max(0, Math.max(...heapSamples) - heapSamples[0]) : 0,
    processMemory: summarizeProcessMemory(processMemorySamples),
    outage,
    history: final.history,
    mounted: final.mounted,
    longTaskCount: final.longTasks.length,
    longTaskP95Ms: percentile(final.longTasks, 0.95),
    longAnimationFrameP95Ms: percentile(final.animationFrames, 0.95),
    startupLongTaskCount: baseline.startupLongTasks.length,
    startupLongTaskMaxMs: percentile(baseline.startupLongTasks, 1),
    startupLongAnimationFrameMaxMs: percentile(baseline.startupAnimationFrames, 1),
    startupTopAttribution: Object.entries(baseline.startupAttribution)
      .sort((left, right) => right[1] - left[1]).slice(0, 10)
      .map(([source, milliseconds]) => ({ source, milliseconds: Number(milliseconds.toFixed(2)) })),
    topAttribution: Object.entries(final.attribution)
      .sort((left, right) => right[1] - left[1]).slice(0, 10)
      .map(([source, milliseconds]) => ({ source, milliseconds: Number(milliseconds.toFixed(2)) })),
    diagnostics: final.diagnostics,
    ...traffic,
    };
  } catch (error) {
    const diagnostics = await capturePlaybackDiagnostics(page);
    await page.close().catch(() => {});
    const startupError = new Error(`playback failed during ${startupPhase}: ${error?.message || error}`);
    startupError.startupPhase = startupPhase;
    startupError.diagnostics = diagnostics;
    throw startupError;
  }
}

const canaryDeadlineMs = (fanoutSeconds + startupTimeoutSeconds + durationSeconds + 30) * 1000;
let canaryDeadlineExpired = false;
let canaryDeadline = null;
let browser = null;
let context = null;
let report;
const browserRuntimeRoot = mkdtempSync(path.join(tmpdir(), 'my-youtube-live-canary-'));
const browserCacheDir = path.join(browserRuntimeRoot, 'cache');
const browserConfigDir = path.join(browserRuntimeRoot, 'config');
const browserRuntimeDir = path.join(browserRuntimeRoot, 'runtime');
mkdirSync(browserCacheDir, { recursive: true });
mkdirSync(browserConfigDir, { recursive: true });
mkdirSync(browserRuntimeDir, { recursive: true, mode: 0o700 });
chmodSync(browserRuntimeDir, 0o700);
try {
  browser = await browserType.launch({
    headless: true,
    timeout: browserLaunchTimeoutSeconds * 1000,
    env: {
      ...process.env,
      XDG_CACHE_HOME: browserCacheDir,
      XDG_CONFIG_HOME: browserConfigDir,
      XDG_RUNTIME_DIR: browserRuntimeDir,
      MOZ_HEADLESS_WIDTH: String(deviceOptions.viewport.width),
      MOZ_HEADLESS_HEIGHT: String(deviceOptions.viewport.height),
      LIBGL_ALWAYS_SOFTWARE: '1',
    },
    ...(browserName === 'chromium' ? launchOptions : {}),
    ...(browserName === 'chromium' ? { args: ['--enable-precise-memory-info'] } : {}),
  });
  context = await browser.newContext({
    ...(storageState ? { storageState } : {}),
    serviceWorkers: 'block',
    ...deviceOptions,
  });
  canaryDeadline = setTimeout(() => {
    canaryDeadlineExpired = true;
    browser?.close().catch(() => {});
  }, canaryDeadlineMs);
  canaryDeadline.unref?.();
  await authenticate(context);
  const fanout = skipFanout
    ? { skipped: true, viewers: [], latestSequenceShared: null }
    : await sampleFanout(context);
  const playback = await samplePlayback(context);
  const failures = [];
  if (!skipFanout && !fanout.latestSequenceShared) failures.push('concurrent viewers did not converge on the same chat sequence');
  if (!skipFanout && fanout.viewers.some(viewer => viewer.sequences.length === 0)) failures.push('a fan-out viewer received no chat pages');
  if (requireTargetHeight && playback.selected.targetUnavailable) {
    failures.push(`required ${targetHeight}p rendition is unavailable (highest is ${playback.selected.highestSelectableHeight}p)`);
  }
  if (minActiveHeight && playback.diagnostics.activeHeight < minActiveHeight) {
    failures.push(`active rendition ${playback.diagnostics.activeHeight}p < required ${minActiveHeight}p`);
  }
  if (minActiveHeight && playback.diagnostics.decodedHeight < minActiveHeight) {
    failures.push(`decoded video frame ${playback.diagnostics.decodedHeight}p < required ${minActiveHeight}p`);
  }
  if (requireLive && !playback.diagnostics.isLive) failures.push('source is not an active livestream');
  if (requireManifestAdvance && playback.liveWindowAdvanceSeconds <= 0) {
    failures.push('live manifest window did not advance during the sample');
  }
  const budgetPlaybackRatio = outageEnabled
    ? playback.playbackRatioExcludingPlannedOutage
    : playback.playbackRatio;
  if (budgetPlaybackRatio < budgets.minPlaybackRatio) failures.push(`playback ratio ${budgetPlaybackRatio} < ${budgets.minPlaybackRatio}`);
  const budgetRebufferSecondsPerMinute = outageEnabled
    ? playback.unplannedRebufferSecondsPerMinute
    : playback.rebufferSecondsPerMinute;
  if (budgetRebufferSecondsPerMinute > budgets.maxRebufferSecondsPerMinute) {
    failures.push(`unplanned rebuffer ${budgetRebufferSecondsPerMinute}s/min > ${budgets.maxRebufferSecondsPerMinute}s/min`);
  }
  if (playback.longTaskP95Ms > budgets.maxLongTaskP95Ms) failures.push(`long-task p95 ${playback.longTaskP95Ms}ms > ${budgets.maxLongTaskP95Ms}ms`);
  if (playback.startupLongTaskMaxMs > budgets.maxStartupLongTaskMs) {
    failures.push(`startup long-task max ${playback.startupLongTaskMaxMs}ms > ${budgets.maxStartupLongTaskMs}ms`);
  }
  if (playback.retries > budgets.maxMediaRetries) failures.push(`media retries ${playback.retries} > ${budgets.maxMediaRetries}`);
  if (startAtLiveEdge && playback.diagnostics.isLive
    && playback.diagnostics.liveLatency > budgets.maxLiveLatencySeconds) {
    failures.push(`live latency ${playback.diagnostics.liveLatency}s > ${budgets.maxLiveLatencySeconds}s`);
  }
  if (playback.mounted > 120) failures.push(`mounted chat rows ${playback.mounted} > 120`);
  if (requireChatLoad && playback.history < minChatMessages) {
    failures.push(`chat history ${playback.history} < required ${minChatMessages}`);
  }
  if (requireChatLoad && playback.mounted < 1) failures.push('chat workload mounted no visible rows');
  if (requireChatAdvance && !playback.chatAdvanced) failures.push('live chat did not advance during the sample');
  if (playback.avatarErrors > budgets.maxAvatarErrors) {
    failures.push(`chat image request failures ${playback.avatarErrors} > budget ${budgets.maxAvatarErrors}`);
  }
  if (playback.streamErrors > budgets.maxMediaRetries) {
    failures.push(`stream request failures ${playback.streamErrors} > retry budget ${budgets.maxMediaRetries}`);
  }
  if (requireStableMemory) {
    const memory = playback.processMemory;
    const mib = 1024 * 1024;
    const minimumSamples = Math.max(5, Math.floor(durationSeconds / 3));
    if (!memory.supported || memory.sampleCount < minimumSamples) {
      failures.push(`whole-browser memory sampling was unavailable or incomplete (${memory.sampleCount} samples)`);
    }
    if (memory.initialPssBytes <= 0 || memory.maxProcessCount < 3) {
      failures.push('whole-browser memory sample did not include the Chromium process tree');
    }
    if (memory.peakPssBytes > budgets.maxProcessPeakPssMiB * mib) {
      failures.push(`whole-browser peak PSS exceeded ${budgets.maxProcessPeakPssMiB} MiB`);
    }
    if ((memory.byType?.renderer?.finalPssBytes || 0) > budgets.maxRendererFinalPssMiB * mib) {
      failures.push(`Chromium renderer PSS exceeded ${budgets.maxRendererFinalPssMiB} MiB`);
    }
    if (memory.finalQuarterPssGrowthBytes > budgets.maxFinalQuarterPssGrowthMiB * mib) {
      failures.push(`whole-browser PSS grew by more than ${budgets.maxFinalQuarterPssGrowthMiB} MiB during the final quarter`);
    }
    // Short cold samples include browser/media cache warm-up. Use absolute
    // growth and process caps there; a slope becomes a leak signal only after
    // a long enough soak to reach steady state.
    if (durationSeconds >= 900 && memory.finalQuarterPssSlopeBytesPerMinute
      > budgets.maxFinalQuarterPssSlopeMiBPerMinute * mib) {
      failures.push(`steady-state whole-browser PSS slope exceeded ${budgets.maxFinalQuarterPssSlopeMiBPerMinute} MiB/min during the final quarter`);
    }
  }
  if (outageEnabled) {
    if (!playback.outage.started || !playback.outage.restored) failures.push('planned network outage did not execute completely');
    if (!playback.outage.disruptedPlayback) failures.push('planned network outage did not drain playback enough to exercise recovery');
    if (!playback.outage.recovered) failures.push('playback did not recover after the planned network outage');
    if (playback.outage.recoverySeconds > budgets.maxOutageRecoverySeconds) {
      failures.push(`outage recovery ${playback.outage.recoverySeconds}s > ${budgets.maxOutageRecoverySeconds}s`);
    }
    if (requireChatLoad && !playback.outage.chatAdvancedAfterRestore) {
      failures.push('live chat did not advance after network restoration');
    }
  }
  report = {
    generatedAt: new Date().toISOString(),
    baseUrl: baseUrl.origin,
    videoId,
    durationSeconds,
    environment,
    budgets,
    fanout,
    playback,
    failures,
    passed: failures.length === 0,
  };
} catch (error) {
  const failure = canaryDeadlineExpired
    ? `live canary exceeded its ${Math.round(canaryDeadlineMs / 1000)}s end-to-end deadline`
    : String(error?.message || error);
  report = {
    generatedAt: new Date().toISOString(),
    baseUrl: baseUrl.origin,
    videoId,
    durationSeconds,
    environment,
    budgets,
    ...(error?.startupPhase ? {
      startupFailure: {
        phase: error.startupPhase,
        diagnostics: error.diagnostics || null,
      },
    } : {}),
    failures: [failure],
    passed: false,
  };
} finally {
  if (canaryDeadline) clearTimeout(canaryDeadline);
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  rmSync(browserRuntimeRoot, { recursive: true, force: true });
}

mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.passed) process.exitCode = 1;
