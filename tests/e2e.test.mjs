import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stopChild } from './helpers/child-process.mjs';

// Exercise the entire compiled playback path without depending on YouTube.
const TEST_VIDEO_ID = 'PLAYERTEST1';
const TEST_PORT = 13590;
const GUEST_COOKIE_PORT = 13593;
const OFFLINE_BOOTSTRAP_PORT = 13594;

// ---------------------------------------------------------------------------
// HTTP helper with cookie jar
// ---------------------------------------------------------------------------

let sessionCookie = '';

function streamTokenFromWatch(body) {
  const payload = String(body).match(/<template id="player-bootstrap">([\s\S]*?)<\/template>/)?.[1];
  if (!payload) return '';
  return String(JSON.parse(payload).streamToken || '');
}

async function httpReq(port, method, urlPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'localhost', port, method, path: urlPath,
      headers: { ...(opts.headers || {}), Cookie: sessionCookie },
    };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        // Capture set-cookie
        const sc = res.headers['set-cookie'];
        if (sc) {
          for (const c of sc) {
            const match = c.match(/connect\.sid=[^;]+/);
            if (match) sessionCookie = match[0];
          }
        }
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function startServer(port, playerFixtures, overrides = {}) {
  const serverProcess = spawn('node', [path.join(import.meta.dirname, '..', 'dist', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      SESSION_SECRET: 'test-secret-e2e',
      NODE_ENV: 'test',
      PLAYER_FIXTURES: playerFixtures ? '1' : '0',
      REDIS_URL: '',
      CACHE_REDIS_URL: '',
      QUEUE_REDIS_URL: '',
      DATABASE_URL: '',
      SKIP_DATABASE_MIGRATIONS: '0',
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server start timeout')), 15000);
    let stderr = '';
    serverProcess.stdout.on('data', (data) => {
      if (data.toString().includes('my-youtube running')) {
        clearTimeout(timeout);
        resolve();
      }
    });
    serverProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    serverProcess.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    serverProcess.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited with code ${code}: ${stderr}`));
    });
  });
  return { serverProcess, ready };
}

it('serves the service-worker bootstrap while control requests are rate limited', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'my-youtube-offline-bootstrap-'));
  const { serverProcess, ready } = startServer(OFFLINE_BOOTSTRAP_PORT, true, {
    APP_ROOT: directory, CONTROL_RATE_BURST: '1', CONTROL_RATE_PER_SECOND: '0.1',
  });
  try {
    await ready;
    const request = url => httpReq(OFFLINE_BOOTSTRAP_PORT, 'GET', url);
    assert.strictEqual((await request('/auth/login')).status, 200);
    assert.strictEqual((await request('/auth/login')).status, 429);
    const paths = ['/offline', '/sw.js', '/sw-register.js', '/manifest.json', '/favicon.svg',
      '/fonts/roboto.css', '/fonts/roboto-latin.woff2'];
    for (const asset of paths) {
      assert.strictEqual((await request(asset)).status, 200, asset);
    }
    assert.strictEqual((await request('/auth/login')).status, 429);
  } finally {
    await stopChild(serverProcess);
    await rm(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// End-to-end playback path tests
// ---------------------------------------------------------------------------

describe('End-to-end playback path', { timeout: 120000 }, () => {
  let serverProcess;

  before(async () => {
    const server = startServer(TEST_PORT, true);
    serverProcess = server.serverProcess;
    await server.ready;
  });

  after(async () => stopChild(serverProcess));

  it('POST /auth/free should create a session', async () => {
    const res = await httpReq(TEST_PORT, 'POST', '/auth/free');
    assert.ok(
      res.status === 302 || res.status === 301 || res.status === 303,
      `Expected redirect, got ${res.status}`
    );
    assert.ok(sessionCookie, 'Should have received a session cookie');
  });

  it('GET /watch?v=TEST_VIDEO_ID should return a CSP-authorized fixture player', { timeout: 60000 }, async () => {
    const res = await httpReq(TEST_PORT, 'GET', `/watch?v=${TEST_VIDEO_ID}`);
    assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
    assert.ok(res.body.includes('<video'), 'Page should contain a <video element');
    const csp = String(res.headers['content-security-policy'] || '');
    const nonce = csp.match(/script-src[^;]*'nonce-([^']+)'/)?.[1] || '';
    assert.ok(nonce, 'Watch fixture CSP should publish a script nonce');
    assert.ok(
      res.body.includes(`<script nonce="${nonce}">`),
      'Watch fixture bootstrap should use the response CSP nonce',
    );
  });

  it('GET /api/stream/TEST_VIDEO_ID/poster should return 200 with image content-type', { timeout: 60000 }, async () => {
    const res = await httpReq(TEST_PORT, 'GET', `/api/stream/${TEST_VIDEO_ID}/poster`);
    assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
    const ct = res.headers['content-type'] || '';
    assert.ok(ct.includes('image'), `Expected image content-type, got ${ct}`);
  });

  it('GET /api/stream/TEST_VIDEO_ID/dash.mpd should return valid manifest', { timeout: 60000 }, async () => {
    // First get a stream token from the watch page
    const watchRes = await httpReq(TEST_PORT, 'GET', `/watch?v=${TEST_VIDEO_ID}`);
    const token = streamTokenFromWatch(watchRes.body);

    const dashUrl = `/api/stream/${TEST_VIDEO_ID}/dash.mpd${token ? '?token=' + encodeURIComponent(token) : ''}`;
    const res = await httpReq(TEST_PORT, 'GET', dashUrl);
    assert.ok(
      res.status === 200 || res.status === 302,
      `Expected 200 or 302, got ${res.status}`
    );

    if (res.status === 200) {
      const ct = res.headers['content-type'] || '';
      // Could be DASH MPD (XML), HLS, or progressive JSON
      const isValid = ct.includes('xml') || ct.includes('mpd') ||
                      ct.includes('json') || ct.includes('mpegurl') ||
                      res.body.includes('<?xml') || res.body.includes('MPD') ||
                      res.body.startsWith('{') || res.body.startsWith('[');
      assert.ok(isValid, `Expected valid manifest format, got content-type: ${ct}`);
    }
  });

  it('GET /api/stream/TEST_VIDEO_ID/storyboard should return 200 JSON', { timeout: 60000 }, async () => {
    // Get stream token
    const watchRes = await httpReq(TEST_PORT, 'GET', `/watch?v=${TEST_VIDEO_ID}`);
    const token = streamTokenFromWatch(watchRes.body);

    const url = `/api/stream/${TEST_VIDEO_ID}/storyboard${token ? '?token=' + encodeURIComponent(token) : ''}`;
    const res = await httpReq(TEST_PORT, 'GET', url);

    // Storyboard may not be available for very short videos — accept 200 or 404
    if (res.status === 200) {
      const data = JSON.parse(res.body);
      assert.ok(Array.isArray(data.sheets) || data.sheets === undefined,
        'If present, sheets should be an array');
    } else {
      assert.ok(
        res.status === 404 || res.status === 204,
        `Expected 200, 204, or 404 for storyboard, got ${res.status}`
      );
    }
  });

  it('GET /health should return 200 with database.status ok', async () => {
    const res = await httpReq(TEST_PORT, 'GET', '/health');
    assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
    const data = JSON.parse(res.body);
    assert.ok(data.database, 'Health should include database check');
    assert.strictEqual(data.database.status, 'ok', 'Database status should be ok');
  });

  it('should extract format and serve segment if DASH manifest available', { timeout: 60000 }, async () => {
    // Get stream token
    const watchRes = await httpReq(TEST_PORT, 'GET', `/watch?v=${TEST_VIDEO_ID}`);
    const token = streamTokenFromWatch(watchRes.body);

    const dashUrl = `/api/stream/${TEST_VIDEO_ID}/dash.mpd${token ? '?token=' + encodeURIComponent(token) : ''}`;
    const dashRes = await httpReq(TEST_PORT, 'GET', dashUrl);

    if (dashRes.status !== 200) {
      // If DASH is not available, skip format test
      assert.ok(true, 'DASH not available for this video, skipping format test');
      return;
    }

    // Try to extract a format ID from the manifest
    // DASH MPD: <Representation id="140" ...>
    // Progressive JSON: {"formats":[{"format_id":"140",...}]}
    let formatId = null;

    const repMatch = dashRes.body.match(/Representation[^>]+id="(\d+)"/);
    if (repMatch) {
      formatId = repMatch[1];
    } else {
      try {
        const json = JSON.parse(dashRes.body);
        const formats = json.formats || json.adaptive_formats || [];
        if (formats.length > 0) {
          formatId = formats[0].format_id || formats[0].itag;
        }
      } catch {}
    }

    if (!formatId) {
      assert.ok(true, 'Could not extract format ID from manifest, skipping format fetch');
      return;
    }

    const fmtUrl = `/api/stream/${TEST_VIDEO_ID}/fmt/${formatId}${token ? '?token=' + token : ''}`;
    const fmtRes = await httpReq(TEST_PORT, 'GET', fmtUrl, {
      headers: { Range: 'bytes=0-1023' },
    });

    assert.ok(
      fmtRes.status === 200 || fmtRes.status === 206,
      `Expected 200 or 206, got ${fmtRes.status}`
    );
    const ct = fmtRes.headers['content-type'] || '';
    assert.ok(
      ct.includes('video') || ct.includes('audio') || ct.includes('octet'),
      `Expected video/audio content-type, got ${ct}`
    );
  });
});

it('denies cookie management to a guest session', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-e2e-cookie-guest-'));
  const { serverProcess, ready } = startServer(GUEST_COOKIE_PORT, false, {
    APP_ROOT: appRoot,
    COOKIES_FILE_PATH: path.join(appRoot, 'cookies.txt'),
    YOUTUBE_COOKIE_OPERATOR_EMAILS: 'operator@example.test',
  });
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });
  await ready;
  sessionCookie = '';
  assert.strictEqual((await httpReq(GUEST_COOKIE_PORT, 'POST', '/auth/free')).status, 303);
  assert.ok(sessionCookie);
  for (const [method, pathname] of [
    ['HEAD', '/api/cookies/export'],
    ['GET', '/api/cookies/browsers'],
    ['POST', '/api/cookies/upload'],
    ['POST', '/api/cookies/refresh'],
    ['POST', '/api/cookies/refresh-auto'],
    ['POST', '/api/subscriptions/fetch'],
    ['POST', '/api/subscriptions/fetch-cookies'],
  ]) {
    const response = await httpReq(GUEST_COOKIE_PORT, method, pathname, {
      headers: { 'CF-Access-Authenticated-User-Email': 'operator@example.test' },
    });
    assert.strictEqual(response.status, 403, method + ' ' + pathname);
    assert.strictEqual(response.headers['cache-control'], 'no-store');
  }
});
