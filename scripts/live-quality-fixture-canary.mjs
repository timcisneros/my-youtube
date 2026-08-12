import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import path from 'node:path';

function boundedInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

const durationSeconds = boundedInteger('LIVE_QUALITY_FIXTURE_DURATION_SECONDS', 600, 30, 600);
const port = boundedInteger('LIVE_QUALITY_FIXTURE_PORT', 3013, 1024, 65535);
const serverPath = path.resolve('dist/server.js');
const canaryPath = path.resolve('scripts/live-performance-canary.mjs');
const outputPath = path.resolve(process.env.LIVE_QUALITY_FIXTURE_OUTPUT || 'tmp/live-canary/fixture-1080p.json');
const prepareTimeoutSeconds = boundedInteger('LIVE_QUALITY_FIXTURE_PREPARE_TIMEOUT_SECONDS', 900, 60, 1800);

if (!existsSync(serverPath)) {
  throw new Error('dist/server.js is missing; run pnpm run build before the fixture canary');
}

function waitForServer(baseUrl, child) {
  const deadline = Date.now() + 45_000;
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onExit = (code, signal) => finish(new Error(
      `fixture server exited before readiness (code=${code ?? 'none'}, signal=${signal || 'none'})`,
    ));
    child.once('exit', onExit);
    const probe = async () => {
      try {
        const response = await fetch(new URL('/auth/login', baseUrl), { signal: AbortSignal.timeout(2_000) });
        if (response.ok) return finish();
      } catch {}
      if (Date.now() >= deadline) return finish(new Error('fixture server did not become ready within 45 seconds'));
      timer = setTimeout(probe, 250);
    };
    void probe();
  });
}

function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function runCanary(baseUrl) {
  const liveKey = `quality-${process.pid}-${Date.now()}`;
  const env = {
    ...process.env,
    LIVE_CANARY_BASE_URL: baseUrl.href,
    LIVE_CANARY_VIDEO_ID: 'PLAYERTEST1',
    LIVE_CANARY_DURATION_SECONDS: String(durationSeconds),
    LIVE_CANARY_SKIP_FANOUT: 'true',
    LIVE_CANARY_BROWSER: 'chromium',
    LIVE_CANARY_DEVICE_PROFILE: 'wide',
    LIVE_CANARY_NETWORK_PROFILE: 'good',
    LIVE_CANARY_TARGET_HEIGHT: '1080',
    LIVE_CANARY_REQUIRE_TARGET_HEIGHT: 'true',
    LIVE_CANARY_MIN_ACTIVE_HEIGHT: '1080',
    LIVE_CANARY_REQUIRE_CHAT_LOAD: 'true',
    LIVE_CANARY_REQUIRE_CHAT_ADVANCE: 'true',
    LIVE_CANARY_MIN_CHAT_MESSAGES: '300',
    LIVE_CANARY_REQUIRE_LIVE: 'true',
    LIVE_CANARY_REQUIRE_MANIFEST_ADVANCE: 'true',
    LIVE_CANARY_START_AT_LIVE_EDGE: 'true',
    LIVE_CANARY_MAX_LIVE_LATENCY_SECONDS: '30',
    LIVE_CANARY_OUTPUT: outputPath,
    LIVE_CANARY_WATCH_QUERY: `fixtureQuality=1080&fixtureLiveKey=${encodeURIComponent(liveKey)}`,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [canaryPath], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`1080p fixture canary failed (code=${code ?? 'none'}, signal=${signal || 'none'})`));
    });
  });
}

async function prepareFixture(baseUrl) {
  process.stderr.write(`[live-quality-fixture] preparing ${durationSeconds + 35}s of 1080p30 fragmented media\n`);
  const url = new URL('/api/stream/PLAYERTEST1/dash.mpd', baseUrl);
  url.searchParams.set('fixtureLive', 'quality1080');
  url.searchParams.set('fixtureLiveKey', `prepare-${process.pid}-${Date.now()}`);
  const signal = AbortSignal.timeout(prepareTimeoutSeconds * 1000);
  const { statusCode, body: manifest } = await new Promise((resolve, reject) => {
    const request = httpGet(url, { signal }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({
        statusCode: response.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
  });
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`fixture preparation returned HTTP ${statusCode}`);
  }
  if (!manifest.includes('width="1920" height="1080" frameRate="30"')) {
    throw new Error('fixture preparation did not produce the required 1080p30 representation');
  }
}

function assertFixtureReport() {
  const report = JSON.parse(readFileSync(outputPath, 'utf8'));
  const playback = report.playback;
  const diagnostics = playback?.diagnostics;
  const minimumRefreshes = Math.max(3, Math.floor(durationSeconds * 0.5));
  const minimumWindowEnd = 20 + durationSeconds * 0.8;
  const minimumWindowStart = Math.max(1, minimumWindowEnd - 32);
  const failures = [];
  if (report.passed !== true) failures.push('the underlying live canary did not pass');
  if (diagnostics?.isLive !== true) failures.push('the fixture was not recognized as live');
  if (playback?.chatAdvanced !== true) failures.push('fixture live chat did not advance during the sample');
  if ((playback?.liveWindowAdvanceSeconds || 0) <= 0) failures.push('fixture live manifest window did not advance');
  if (diagnostics?.decodedWidth !== 1920 || diagnostics?.decodedHeight !== 1080) {
    failures.push(`decoded frame was ${diagnostics?.decodedWidth || 0}x${diagnostics?.decodedHeight || 0}, expected 1920x1080`);
  }
  if ((diagnostics?.manifestNetworkRefreshCount || 0) < minimumRefreshes) {
    failures.push(`manifest refreshed ${diagnostics?.manifestNetworkRefreshCount || 0} times, expected at least ${minimumRefreshes}`);
  }
  if ((diagnostics?.liveWindowEnd || 0) < minimumWindowEnd) {
    failures.push(`live window ended at ${diagnostics?.liveWindowEnd || 0}s, expected at least ${minimumWindowEnd}s`);
  }
  if ((diagnostics?.liveWindowStart || 0) < minimumWindowStart) {
    failures.push(`live window started at ${diagnostics?.liveWindowStart || 0}s, expected at least ${minimumWindowStart}s`);
  }
  if ((diagnostics?.liveWindowEnd || 0) - (diagnostics?.liveWindowStart || 0) > 32) {
    failures.push(`live window retained more than 32 seconds of manifest history`);
  }
  if ((diagnostics?.activeVideoSegmentCount || 0) > 32 || (diagnostics?.activeAudioSegmentCount || 0) > 34) {
    failures.push(`segment metadata grew beyond its bound (video=${diagnostics?.activeVideoSegmentCount || 0}, audio=${diagnostics?.activeAudioSegmentCount || 0})`);
  }
  if (diagnostics?.lastError === 'stall' || diagnostics?.lastError === 'buffer-underrun') {
    failures.push(`recovered playback retained stale diagnostic state: ${diagnostics.lastError}`);
  }
  if ((playback?.heapSampleCount || 0) < durationSeconds) {
    failures.push(`collected only ${playback?.heapSampleCount || 0} heap samples during a ${durationSeconds}s soak`);
  }
  if ((playback?.heapPeakGrowthBytes || 0) > 64 * 1024 * 1024) {
    failures.push(`renderer heap grew by ${playback.heapPeakGrowthBytes} bytes, exceeding 64 MiB`);
  }
  const processMemory = playback?.processMemory;
  if (!processMemory?.supported || processMemory.sampleCount < Math.max(5, Math.floor(durationSeconds / 3))) {
    failures.push(`whole-browser memory sampling was unavailable or incomplete (${processMemory?.sampleCount || 0} samples)`);
  }
  if ((processMemory?.initialPssBytes || 0) <= 0 || (processMemory?.maxProcessCount || 0) < 3) {
    failures.push(`whole-browser memory sample did not include the Chromium process tree`);
  }
  if ((processMemory?.peakPssBytes || 0) > 1280 * 1024 * 1024) {
    failures.push(`whole-browser peak PSS exceeded 1280 MiB`);
  }
  if ((processMemory?.byType?.renderer?.finalPssBytes || 0) > 768 * 1024 * 1024) {
    failures.push(`Chromium renderer PSS exceeded 768 MiB`);
  }
  if ((processMemory?.finalQuarterPssGrowthBytes || 0) > 48 * 1024 * 1024) {
    failures.push(`whole-browser PSS grew by more than 48 MiB during the final quarter of the soak`);
  }
  if (durationSeconds >= 300 && (processMemory?.finalQuarterPssSlopeBytesPerMinute || 0) > 16 * 1024 * 1024) {
    failures.push(`steady-state whole-browser PSS slope exceeded 16 MiB/min during the final quarter`);
  }
  const retainedMediaSeconds = Math.max(0, (playback?.mediaFinalTime || 0) - (diagnostics?.bufferedStart || 0));
  if (retainedMediaSeconds > (diagnostics?.effectiveBufferBehind || 30) + 5) {
    failures.push(`MediaSource retained ${retainedMediaSeconds.toFixed(1)}s behind playback, exceeding its configured bound`);
  }
  if ((playback?.history || 0) < 300 || (playback?.mounted || 0) < 1 || (playback?.mounted || 0) > 120) {
    failures.push(`production chat workload was not bounded correctly (history=${playback?.history || 0}, mounted=${playback?.mounted || 0})`);
  }
  if (failures.length) throw new Error(`fixture certification failed: ${failures.join('; ')}`);
}

const baseUrl = new URL(`http://127.0.0.1:${port}`);
const server = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    PORT: String(port),
    BIND_ADDRESS: '127.0.0.1',
    NODE_ENV: 'test',
    PLAYER_FIXTURES: '1',
    PLAYER_QUALITY_FIXTURE_DURATION_SECONDS: String(durationSeconds + 35),
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let serverOutput = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', chunk => {
  serverOutput = (serverOutput + chunk).slice(-30_000);
});

try {
  await waitForServer(baseUrl, server);
  await prepareFixture(baseUrl);
  process.stderr.write(`[live-quality-fixture] validating ${durationSeconds}s of moving live 1920x1080 playback\n`);
  await runCanary(baseUrl);
  assertFixtureReport();
} catch (error) {
  if (serverOutput) process.stderr.write(`[live-quality-fixture] fixture server log tail:\n${serverOutput}`);
  throw error;
} finally {
  server.kill('SIGTERM');
  await waitForExit(server);
}
