import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { stopChild } from './helpers/child-process.mjs';

// Exercise the entire compiled playback path without depending on YouTube.
const TEST_VIDEO_ID = 'PLAYERTEST1';
const TEST_PORT = 13590;
const RESET_PORT = 13591;
const IMPORT_PORT = 13592;
const GUEST_COOKIE_PORT = 13593;
const OFFLINE_BOOTSTRAP_PORT = 13594;
const PUBLISHER_PORT = 13595;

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
            const match = c.match(/^(?:connect\.sid|__Host-my-youtube-session)=[^;]+/);
            if (match) sessionCookie = match[0];
          }
        }
        const bytes = Buffer.concat(chunks);
        const body = opts.binary ? bytes : bytes.toString('utf8');
        resolve({ status: res.statusCode, body, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function startServer(port, appRoot, playerFixtures, fixtureEnvironment = {}, nodeOptions = []) {
  sessionCookie = '';
  const serverProcess = spawn('node', [...nodeOptions, path.join(import.meta.dirname, '..', 'dist', 'server.js')], {
    env: {
      ...process.env,
      APP_ROOT: appRoot,
      PORT: String(port),
      SESSION_SECRET: 'test-secret-e2e',
      NODE_ENV: 'test',
      PLAYER_FIXTURES: playerFixtures ? '1' : '0',
      REDIS_URL: '',
      CACHE_REDIS_URL: '',
      QUEUE_REDIS_URL: '',
      DATABASE_URL: '',
      SKIP_DATABASE_MIGRATIONS: '0',
      ...fixtureEnvironment,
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

function checkInstallLinks(html, base = '/') {
  const iconDir = base === '/' ? '/install/red/' : '/install/tinted/';
  assert.ok(html.includes(`rel="apple-touch-icon" sizes="180x180" href="${iconDir}apple-touch-icon.png?v=3"`));
  const manifest = html.match(/rel="manifest" href="([^"]+)"/);
  assert.ok(manifest, 'Page should advertise the install manifest');
  assert.strictEqual(manifest[1].split('?')[0], base + 'manifest.json');
  return manifest[1];
}

it('serves the service-worker bootstrap while control requests are rate limited', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-offline-bootstrap-'));
  const { serverProcess, ready } = startServer(OFFLINE_BOOTSTRAP_PORT, appRoot, false, {
    CONTROL_RATE_BURST: '1', CONTROL_RATE_PER_SECOND: '0.1',
  });
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });

  await ready;
  const request = url => httpReq(OFFLINE_BOOTSTRAP_PORT, 'GET', url);
  const login = await request('/auth/login');
  assert.strictEqual(login.status, 200);
  assert.strictEqual((await request('/auth/login')).status, 429);
  const tinted = await request('/install/tinted/');
  assert.strictEqual(tinted.status, 200);
  assert.strictEqual(tinted.headers['set-cookie'], undefined);

  const red = await request('/install/red/');
  assert.strictEqual(red.status, 200);
  checkInstallLinks(red.body);

  for (const [page, base] of [[login, '/'], [tinted, '/install/tinted/']]) {
    const manifestUrl = checkInstallLinks(page.body, base);
    const manifest = await request(manifestUrl);
    assert.strictEqual(manifest.status, 200);
    const { icons, id, start_url, display } = JSON.parse(manifest.body);
    assert.strictEqual(id, base);
    assert.strictEqual(start_url, base === '/' ? '/?appIcon=red' : '/?appIcon=tinted');
    assert.ok(icons.some(icon => icon.purpose === 'monochrome' && icon.src === '/icon-monochrome-512.png'));
    assert.strictEqual(display, 'standalone');
    for (const size of [192, 512]) {
      assert.ok(icons.some(icon => icon.sizes === `${size}x${size}` && (icon.purpose || 'any') === 'any'));
    }
    if (base === '/') assert.ok(icons.some(icon => icon.sizes === '512x512' && icon.purpose === 'maskable'));
    const appleSrc = page.body.match(/rel="apple-touch-icon"[^>]+href="([^"]+)"/)[1];
    for (const icon of [...icons, { src: appleSrc, sizes: '180x180' }]) {
      const src = new URL(icon.src, 'http://localhost' + manifestUrl).pathname;
      if (icon.purpose !== 'monochrome') assert.ok(src.startsWith(base), src);
      const response = await httpReq(OFFLINE_BOOTSTRAP_PORT, 'GET', src, { binary: true });
      assert.strictEqual(response.status, 200, src);
      assert.strictEqual(response.headers['content-type'], 'image/png');
      assert.strictEqual(response.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const width = response.body.readUInt32BE(16);
      const height = response.body.readUInt32BE(20);
      assert.strictEqual(`${width}x${height}`, icon.sizes, src);
    }
  }
  const appleIcon = url => httpReq(OFFLINE_BOOTSTRAP_PORT, 'GET', url, { binary: true });
  const bright = await appleIcon('/install/tinted/apple-touch-icon.png');
  for (const url of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
    assert.deepStrictEqual((await appleIcon(url)).body, bright.body, url);
  }
  assert.notDeepStrictEqual((await appleIcon('/install/red/apple-touch-icon.png')).body, bright.body);
  const assets = ['/offline', '/sw.js', '/sw-register.js', '/favicon.svg',
    '/fonts/roboto.css', '/fonts/roboto-latin.woff2'];
  for (const asset of assets) {
    assert.strictEqual((await request(asset)).status, 200, asset);
  }
  assert.strictEqual((await request('/auth/login')).status, 429);
});

it('keeps each icon choice through launch, sign-in and ordinary navigation', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-install-icon-'));
  const port = 13599;
  const { serverProcess, ready } = startServer(port, appRoot, false);
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });
  await ready;
  const origin = 'http://localhost:' + port;
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)';
  for (const [style, base, agent] of [['tinted', '/install/tinted/', 'Desktop'], ['red', '/', iphone]]) {
    const cookies = new Map();
    async function visit(url, method = 'GET') {
      const response = await fetch(origin + url, {
        method, redirect: 'manual',
        headers: { 'User-Agent': agent, Cookie: Array.from(cookies.values()).join('; ') },
      });
      for (const cookie of response.headers.getSetCookie()) {
        cookies.set(cookie.split('=')[0], cookie.split(';')[0]);
      }
      return { status: response.status, location: response.headers.get('location'), html: await response.text() };
    }
    checkInstallLinks((await visit('/auth/login')).html, agent === iphone ? '/install/tinted/' : '/');
    const selected = await visit('/install/' + style + '/');
    const manifest = JSON.parse((await visit(checkInstallLinks(selected.html, base))).html);
    const start = await visit(manifest.start_url);
    assert.equal(start.status, 302);
    checkInstallLinks((await visit(start.location)).html, base);
    const signedIn = await visit('/auth/free?returnTo=' + encodeURIComponent(manifest.start_url), 'POST');
    assert.equal(signedIn.status, 303);
    assert.equal(signedIn.location, manifest.start_url);
    for (const url of [signedIn.location, '/subscriptions', '/auth/account', '/offline']) {
      const page = await visit(url);
      assert.equal(page.status, 200, url);
      checkInstallLinks(page.html, base);
    }
  }
});

// ---------------------------------------------------------------------------
// End-to-end playback path tests
// ---------------------------------------------------------------------------

describe('End-to-end playback path', { timeout: 120000 }, () => {
  let serverProcess;
  let appRoot;

  before(async () => {
    appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-e2e-'));
    const server = startServer(TEST_PORT, appRoot, true);
    serverProcess = server.serverProcess;
    await server.ready;
  });

  after(async () => {
    await stopChild(serverProcess);
    if (appRoot) await rm(appRoot, { recursive: true, force: true });
  });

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
    assert.deepStrictEqual(data.session, { status: 'ok', backend: 'memory' });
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

it('ignores a retired publisher feed on the normal watch and manifest routes', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-publisher-'));
  const root = path.join(appRoot, 'data/publisher-live');
  const videoId = 'LocalLive01';
  const directory = path.join(root, videoId);
  const retiredTitle = 'Retired publisher broadcast';
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(root, 'feeds.json'), JSON.stringify({
    [videoId]: { title: retiredTitle, channelTitle: 'Publisher' },
  }));
  await writeFile(path.join(directory, 'index.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nchunk.ts\n');
  await writeFile(path.join(directory, 'chunk.ts'), 'retired media');
  const bin = path.join(appRoot, 'bin');
  const preload = path.join(appRoot, 'fail-upstream.mjs');
  const extractor = path.join(bin, 'yt-dlp');
  await mkdir(bin);
  await writeFile(path.join(bin, 'curl'), '#!/bin/sh\nexit 22\n', { mode: 0o755 });
  await writeFile(extractor,
    '#!/bin/sh\necho "ERROR: Sign in to confirm you’re not a bot." >&2\nexit 1\n', { mode: 0o755 });
  await writeFile(preload, "globalThis.fetch = async () => new Response(null, { status: 503 });");
  const { serverProcess, ready } = startServer(PUBLISHER_PORT, appRoot, false, {
    YTDLP_BIN: extractor,
    COOKIES_FILE_PATH: path.join(appRoot, 'unused-cookies.txt'),
    YT_COOKIES_FROM_BROWSER: '',
    PATH: bin + path.delimiter + process.env.PATH,
  }, ['--import', preload]);
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });

  await ready;
  const get = url => httpReq(PUBLISHER_PORT, 'GET', url);
  await httpReq(PUBLISHER_PORT, 'POST', '/auth/free');
  const watch = await get('/watch?v=' + videoId);
  assert.strictEqual(watch.status, 200);
  checkInstallLinks(watch.body);
  const token = streamTokenFromWatch(watch.body);
  assert.ok(token);
  const base = '/api/stream/' + videoId;
  const query = '?token=' + encodeURIComponent(token);
  const manifest = await get(base + '/dash.mpd' + query);
  assert.strictEqual(manifest.status, 503, manifest.body);
  assert.strictEqual(manifest.headers['x-stream-extraction-retry'], '1');
  assert.ok(watch.body.includes(base + '/poster'));
  assert.ok(!watch.body.includes(retiredTitle));
  assert.strictEqual((await get(base + '/publisher/index.m3u8' + query)).status, 404);
  assert.strictEqual((await get(base + '/publisher/chunk.ts' + query)).status, 404);
});

it('keeps watch history cleared when an older player reports after a recommendation reset', async () => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-e2e-reset-'));
  const { serverProcess, ready } = startServer(RESET_PORT, appRoot, false);
  const watchTimeUrl = `/api/watch-time/${TEST_VIDEO_ID}`;
  const save = async (position, revision, playbackStartedAt) => {
    const res = await httpReq(RESET_PORT, 'POST', watchTimeUrl, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        position, duration: 100, revision, serverClock: true, playbackStartedAt,
        playedRanges: [[0, position]],
      }),
    });
    assert.strictEqual(res.status, 200);
    return JSON.parse(res.body).applied;
  };
  const getSavedProgress = async () => {
    const res = await httpReq(RESET_PORT, 'GET', watchTimeUrl);
    assert.strictEqual(res.status, 200);
    return JSON.parse(res.body);
  };

  try {
    await ready;
    const readiness = await httpReq(RESET_PORT, 'GET', '/health/ready');
    assert.strictEqual(readiness.status, 200);
    assert.deepStrictEqual(JSON.parse(readiness.body).checks.session, { status: 'ok', backend: 'sqlite' });
    assert.strictEqual((await httpReq(RESET_PORT, 'POST', '/auth/free')).status, 303);
    assert.ok(sessionCookie);

    const previousPlayer = Date.now() - 1_000;
    assert.strictEqual(await save(75, previousPlayer * 1024, previousPlayer), true);
    assert.strictEqual((await httpReq(RESET_PORT, 'POST', '/explore/reset')).status, 200);

    assert.strictEqual(await save(75, previousPlayer * 1024), false);
    assert.strictEqual(await save(75, Date.now() * 1024, previousPlayer), false);
    assert.deepStrictEqual(await getSavedProgress(), { position: 0, duration: 0 });

    const freshPlayer = Date.now();
    assert.strictEqual(await save(10, freshPlayer * 1024, freshPlayer), true);
    assert.deepStrictEqual(await getSavedProgress(), { position: 10, duration: 100 });
  } finally {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  }
});

it('keeps cookie management unavailable to public guests while allowing ordinary subscription imports', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-e2e-cookie-guest-'));
  const cookiesPath = path.join(appRoot, 'cookies.txt');
  const cookieFile = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tfixture\toriginal\n';
  await writeFile(cookiesPath, cookieFile, { mode: 0o600 });
  const { serverProcess, ready } = startServer(GUEST_COOKIE_PORT, appRoot, false, {
    COOKIES_FILE_PATH: cookiesPath,
    YOUTUBE_COOKIE_OPERATOR_EMAILS: 'operator@example.test',
  });
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });
  await ready;
  const response = (method, target, body) => httpReq(GUEST_COOKIE_PORT, method, target, {
    headers: { 'Content-Type': 'text/plain', 'CF-Access-Authenticated-User-Email': 'operator@example.test' },
    body,
  });
  assert.strictEqual((await response('POST', '/auth/free')).status, 303);
  for (const [method, route] of [
    ['GET', '/api/cookies/browsers'],
    ['GET', '/api/cookies/export'],
    ['POST', '/api/cookies/upload'],
    ['POST', '/api/cookies/refresh'],
    ['POST', '/api/cookies/refresh-auto'],
    ['POST', '/api/subscriptions/fetch'],
    ['POST', '/api/subscriptions/fetch-cookies'],
  ]) {
    const denied = await response(method, route, method === 'POST' ? cookieFile : undefined);
    assert.strictEqual(denied.status, 403, route);
    assert.strictEqual(denied.headers['cache-control'], 'no-store');
    assert.strictEqual(JSON.parse(denied.body).error, 'YouTube cookie operator access required');
  }
  assert.strictEqual(await readFile(cookiesPath, 'utf8'), cookieFile);
  const imported = await response('POST', '/api/subscriptions/import',
    'Channel Id,Channel Url,Channel Title\nUCaaaaaaaaaaaaaaaaaaaaaa,,Guest Channel\n');
  assert.strictEqual(imported.status, 200, imported.body);
  const page = await response('GET', '/subscriptions');
  assert.strictEqual(page.status, 200);
  assert.match(page.body, /id="import-file"/);
  assert.doesNotMatch(page.body, /id="(?:account-cookies-file|cookies-export-btn|cookie-refresh-btn)"/);
});

it('preserves saved cookies on failed imports and saved channels on partial imports', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-e2e-subscriptions-'));
  let serverProcess;
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });

  const bin = path.join(appRoot, 'bin');
  const cookiesPath = path.join(appRoot, 'cookies.txt');
  const channelsPath = path.join(appRoot, 'channels.html');
  const storedCookies = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tfixture\tstored\n';
  const uploadedCookies = storedCookies.replace('stored', 'uploaded')
    + '.example.test\tTRUE\t/\tTRUE\t0\tfixture\tunrelated\n'
    + 'youtube.com.example.test\tFALSE\t/\tTRUE\t0\tfixture\tlookalike\n'
    + '#HttpOnly_www.youtube.com\tFALSE\t/\tTRUE\t0\tfixture-https\thttponly\n';
  const youtubeCookies = storedCookies.replace('stored', 'uploaded')
    + '#HttpOnly_www.youtube.com\tFALSE\t/\tTRUE\t0\tfixture-https\thttponly\n';
  await mkdir(bin);
  await writeFile(cookiesPath, storedCookies);
  await writeFile(channelsPath, '<html><title>Sign in</title><a href="https://accounts.google.com/ServiceLogin">Sign in</a></html>');
  await writeFile(path.join(bin, 'curl'), `#!/bin/sh
case " $* " in
  *" https://www.youtube.com/feed/channels "*) cat "$TEST_SUBSCRIPTION_CHANNELS" ;;
  *) exit 22 ;;
esac
`, { mode: 0o755 });
  const issuer = 'https://fixture.cloudflareaccess.com';
  const audience = 'my-youtube-cookie-test-audience';
  const publicOrigin = 'https://video.example.test';
  const operatorEmail = 'operator@example.test';
  const keyId = 'cookie-test-key';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...await exportJWK(publicKey), kid: keyId, alg: 'RS256' }] };
  const tokenFor = email => new SignJWT({ email })
    .setProtectedHeader({ alg: 'RS256', kid: keyId })
    .setIssuer(issuer).setAudience(audience).setSubject(email)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const operator = await tokenFor(operatorEmail);
  const viewer = await tokenFor('viewer@example.test');
  const preload = path.join(appRoot, 'local-jwks.mjs');
  await writeFile(preload, `
    const fetchUpstream = globalThis.fetch;
    globalThis.fetch = (input, options) => String(input) === ${JSON.stringify(issuer + '/cdn-cgi/access/certs')}
      ? Promise.resolve(Response.json(${JSON.stringify(jwks)}))
      : fetchUpstream(input, options);
  `);
  const serverEnv = {
    NODE_ENV: 'production',
    DEPLOYMENT_PROFILE: 'cloudflare-tunnel',
    PUBLIC_BASE_URL: publicOrigin,
    BIND_ADDRESS: '127.0.0.1',
    TRUST_PROXY_HOPS: '1',
    CLOUDFLARE_ACCESS_TEAM_DOMAIN: issuer,
    CLOUDFLARE_ACCESS_AUD: audience,
    YOUTUBE_COOKIE_OPERATOR_EMAILS: 'Operator@Example.Test',
    SESSION_SECRET: 'isolated-cookie-operator-verification-secret',
    SKIP_DATABASE_MIGRATIONS: '1',
    COOKIES_FILE_PATH: cookiesPath,
    PATH: `${bin}:${process.env.PATH}`,
    TEST_SUBSCRIPTION_CHANNELS: channelsPath,
  };
  execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'dist', 'migrate.js')], {
    env: { ...process.env, ...serverEnv, APP_ROOT: appRoot, DATABASE_URL: '', SKIP_DATABASE_MIGRATIONS: '0' },
    timeout: 15_000,
  });
  const server = startServer(IMPORT_PORT, appRoot, false, serverEnv, ['--import', preload]);
  serverProcess = server.serverProcess;
  await server.ready;

  const channelId = suffix => 'UC' + suffix.repeat(22);
  const request = (method, route, body, token = operator, origin = publicOrigin) => httpReq(IMPORT_PORT, method, route, {
    headers: {
      'Content-Type': 'text/plain',
      Accept: 'text/html',
      'Cf-Access-Jwt-Assertion': token,
      'X-Forwarded-Proto': 'https',
      Origin: origin,
    },
    body,
  });
  const postText = (route, body) => request('POST', `/api/subscriptions/${route}`, body);
  assert.strictEqual((await request('GET', '/api/cookies/export', undefined, viewer)).status, 403);
  assert.strictEqual((await request('POST', '/api/cookies/upload', uploadedCookies, operator, 'https://other.example.test')).status, 403);
  assert.strictEqual((await request('POST', '/api/cookies/upload', '.example.test\tTRUE\t/\tTRUE\t0\tfixture\tunrelated')).status, 400);
  assert.strictEqual(await readFile(cookiesPath, 'utf8'), storedCookies);
  const seeded = await postText('import', `Channel Id,Channel Url,Channel Title\n${channelId('a')},,Saved Channel\n`);
  assert.strictEqual(seeded.status, 200, seeded.body);
  const failed = await postText('fetch-cookies', uploadedCookies);
  assert.strictEqual(failed.status, 500);
  assert.match(JSON.parse(failed.body).error, /sign-in page/);
  assert.strictEqual(await readFile(cookiesPath, 'utf8'), storedCookies);

  const renderer = { channelRenderer: { channelId: channelId('b'), title: { simpleText: 'Fetched Channel' } } };
  const continuation = { continuationItemRenderer: {
    continuationEndpoint: { continuationCommand: { token: 'next-page' } },
  } };
  const writeChannels = contents => writeFile(channelsPath,
    `<script>var ytInitialData = ${JSON.stringify({ contents })};</script>`);
  await writeChannels([renderer, continuation]);
  const partial = await postText('fetch-cookies', uploadedCookies);
  assert.strictEqual(partial.status, 200, partial.body);
  assert.strictEqual(JSON.parse(partial.body).partial, true);
  assert.strictEqual(await readFile(cookiesPath, 'utf8'), youtubeCookies);
  const exported = await request('GET', '/api/cookies/export');
  assert.strictEqual(exported.status, 200);
  assert.strictEqual(exported.body, youtubeCookies);

  const partialPage = await request('GET', '/subscriptions');
  assert.strictEqual(partialPage.status, 200);
  assert.strictEqual(partialPage.headers['cache-control'], 'private, no-store');
  assert.match(partialPage.body, /Saved Channel/);
  assert.match(partialPage.body, /Fetched Channel/);
  assert.match(partialPage.body, /id="cookies-export-btn"/);

  await writeChannels([renderer]);
  const complete = await postText('fetch-cookies', uploadedCookies);
  assert.strictEqual(complete.status, 200, complete.body);
  assert.strictEqual(JSON.parse(complete.body).partial, false);
  const completePage = await request('GET', '/subscriptions');
  assert.strictEqual(completePage.status, 200);
  assert.doesNotMatch(completePage.body, /Saved Channel/);
  assert.match(completePage.body, /Fetched Channel/);
});

it('isolates guest and persistent libraries, protects the old library and revokes stale sessions', async t => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-accounts-'));
  const port = 13596;
  const { serverProcess, ready } = startServer(port, appRoot, false);
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });
  await ready;
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(path.join(appRoot, 'data', 'tags.db'));
  const sessions = new Database(path.join(appRoot, 'data', 'sessions.db'));
  t.after(() => { db.close(); sessions.close(); });
  db.prepare('INSERT INTO subscriptions(user_id,channel_id,title) VALUES(?,?,?)')
    .run('local', 'UC' + 'x'.repeat(22), 'Private legacy channel');
  function visitor() {
    let cookie = '';
    return async (route, body, origin) => {
      const raw = typeof body === 'string';
      const res = await fetch('http://localhost:' + port + route, {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined || raw ? body : new URLSearchParams(body),
        headers: { Cookie: cookie, Accept: 'text/html', ...(origin ? { Origin: origin } : {}) },
        redirect: 'manual',
      });
      const next = res.headers.get('set-cookie');
      if (next) cookie = next.split(';')[0];
      return { status: res.status, body: await res.text(), headers: res.headers, cookie };
    };
  }
  const a = visitor(), b = visitor(), other = visitor(), legacy = visitor();
  const password = 'fixture password for the first user';
  const username = 'example.one';
  const channel = 'UC' + 'a'.repeat(22);
  const legacyLogin = await legacy('/auth/free', {});
  const sid = decodeURIComponent(legacyLogin.cookie.split('=')[1]).slice(2).split('.')[0];
  sessions.prepare("UPDATE sessions SET data = json_set(data, '$.userId', 'local') WHERE sid = ?").run(sid);
  assert.equal((await legacy('/subscriptions')).status, 302);
  assert.equal((await a('/downloads')).status, 302);
  assert.equal((await a('/auth/register', { username: 'owner', password })).status, 409);
  assert.equal((await a('/auth/register', { username, password }, 'https://unrelated.example')).status, 403);
  assert.equal((await a('/auth/register', { username, password }, 'null')).status, 403);
  assert.equal((await a('/auth/free', {})).status, 303);
  assert.equal((await b('/auth/free', {})).status, 303);
  assert.equal((await a('/api/subscriptions/import', channel + ',,Private A')).status, 200);
  assert.match((await a('/subscriptions')).body, /Private A/);
  assert.doesNotMatch((await b('/subscriptions')).body, /Private A|Private legacy channel/);
  const registered = await a('/auth/register', { username, password, userId: 'local' });
  assert.equal(registered.status, 200);
  const recovery = registered.body.match(/id="recovery-code">([\w-]{43})</)?.[1];
  assert.ok(recovery);
  assert.match(registered.headers.get('cache-control'), /no-store/);
  const row = db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
  assert.notEqual(row.user_id, 'local');
  assert.notEqual(row.password_hash, password);
  assert.notEqual(row.recovery_hash, recovery);
  assert.equal((await b('/auth/register', { username: username.toUpperCase(), password })).status, 409);
  assert.equal((await b('/auth/register', { username: 'example-two', password })).status, 200);
  assert.equal((await b('/api/subscriptions/import', 'UC' + 'b'.repeat(22) + ',,Private B')).status, 200);
  assert.doesNotMatch((await a('/subscriptions')).body, /Private B|Private legacy channel/);
  assert.equal((await other('/auth/login', { username, password: 'incorrect' })).status, 401);
  assert.equal((await other('/auth/login', { username, password })).status, 303);
  assert.match((await other('/subscriptions')).body, /Private A/);
  const nextPassword = password + ' changed';
  assert.equal((await a('/auth/account', { action: 'password', current: password, password: nextPassword })).status, 303);
  assert.equal((await other('/subscriptions')).status, 302);
  assert.equal((await other('/auth/login', { username, password })).status, 401);
  assert.equal((await other('/auth/recover', { username, code: recovery, password })).status, 200);
  assert.equal((await a('/auth/recover', { username, code: recovery, password })).status, 401);
  assert.equal((await other('/auth/account', { action: 'username', current: password, username: 'renamed' })).status, 303);
  const accountPage = await other('/auth/account');
  assert.match(accountPage.body, /renamed/);
  assert.ok(accountPage.body.includes('href="/install/red/?v=3"'));
  assert.equal((await other('/auth/account', { action: 'delete', current: password, confirm: 'wrong' })).status, 400);
  assert.equal((await other('/auth/account', { action: 'delete', current: password, confirm: 'renamed' })).status, 303);
  assert.equal((await other('/subscriptions')).status, 302);
  assert.equal(db.prepare('SELECT count(*) AS n FROM subscriptions WHERE user_id=?').get(row.user_id).n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM subscriptions WHERE user_id='local'").get().n, 1);
  assert.match((await b('/subscriptions')).body, /Private B/);
  assert.equal((await b('/auth/logout', {})).status, 303);
  assert.equal((await b('/subscriptions')).status, 302);
});

it('protects the production owner library through activation, restarts and session renewal', async t => {
  const { createHash, randomBytes } = await import('node:crypto');
  const { default: Database } = await import('better-sqlite3');
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-activation-'));
  const port = 13597;
  let child;
  t.after(async () => {
    if (child) await stopChild(child);
    await rm(appRoot, { recursive: true, force: true });
  });
  const origin = 'https://accounts.example.test';
  const env = {
    NODE_ENV: 'production', SESSION_SECRET: randomBytes(32).toString('hex'), APP_ROOT: appRoot,
    TRUST_PROXY_HOPS: '1', PUBLIC_BASE_URL: origin, DATABASE_URL: '', SKIP_DATABASE_MIGRATIONS: '1',
  };
  const run = (script, input = '', overrides = {}) => execFileSync(process.execPath,
    [path.join(import.meta.dirname, '..', 'dist', script)], {
      env: { ...process.env, ...env, ...overrides }, input, timeout: 15_000, stdio: 'pipe',
    });
  run('migrate.js', '', { SKIP_DATABASE_MIGRATIONS: '0' });
  const db = new Database(path.join(appRoot, 'data', 'tags.db'));
  db.prepare('INSERT INTO subscriptions(user_id,channel_id,title) VALUES(?,?,?)')
    .run('local', 'UC' + 'z'.repeat(22), 'Original owner library');
  db.close();
  const code = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(code).digest('hex');
  run('scripts/provision-owner.js', digest);
  assert.throws(() => run('scripts/provision-owner.js', digest));
  const start = async () => {
    const server = startServer(port, appRoot, false, env);
    child = server.serverProcess;
    await server.ready;
  };
  await start();
  const request = (route, body, secure = true) => httpReq(port, body ? 'POST' : 'GET', route, {
    headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html', 'X-Forwarded-Proto': secure ? 'https' : 'http' },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const username = 'owner';
  const password = randomBytes(24).toString('hex');
  assert.equal((await request('/auth/login', { username, password }, false)).status, 403);
  assert.equal((await request('/auth/login', { username, password: 'pending' })).status, 401);
  const result = await request('/auth/recover', { username, password, code });
  assert.equal(result.status, 200);
  assert.match(result.headers['set-cookie'][0], /^__Host-my-youtube-session=.*HttpOnly; Secure; SameSite=Lax/);
  assert.match((await request('/subscriptions')).body, /Original owner library/);
  await stopChild(child);
  await start();
  assert.equal((await request('/auth/recover', { username, password, code })).status, 401);
  assert.equal((await request('/auth/login', { username, password })).status, 303);
  assert.match((await request('/subscriptions')).body, /Original owner library/);
  assert.equal((await request('/auth/logout', {})).status, 303);
  assert.equal((await request('/auth/free', {})).status, 303);
  assert.doesNotMatch((await request('/subscriptions')).body, /Original owner library/);
});

it('accepts native browser account forms without supplying an Origin header in the test', async t => {
  const { chromium } = await import('@playwright/test');
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
  if (!process.env.CI && !executablePath && !existsSync(chromium.executablePath())) {
    return t.skip('Install Playwright Chromium to exercise native form submissions');
  }
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-browser-account-'));
  const port = 13598;
  const { serverProcess, ready } = startServer(port, appRoot, false);
  t.after(async () => {
    await stopChild(serverProcess);
    await rm(appRoot, { recursive: true, force: true });
  });
  await ready;
  const baseURL = 'http://127.0.0.1:' + port;
  const page = await browser.newPage({ baseURL, viewport: { width: 375, height: 844 } });
  const newPassword = page.getByLabel('New password', { exact: true });
  const recoveryCode = page.getByLabel('Recovery code', { exact: true });
  const toggle = name => page.getByRole('button', { name, exact: true });
  const submit = async (name, status) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST'),
      page.getByRole('button', { name, exact: true }).click(),
    ]);
    assert.equal(response.status(), status, name);
    assert.equal(await response.request().headerValue('origin'), baseURL);
  };

  await page.goto('/auth/register');
  await page.getByLabel('Username').fill('form-user');
  await newPassword.fill('first browser test password');
  await submit('Create an account', 200);
  const code = await page.locator('#recovery-code').innerText();
  await page.goto('/auth/logout');
  await submit('Sign out', 303);

  await page.goto('/auth/recover?returnTo=%2Fauth%2Faccount');
  await page.getByLabel('Username').fill('form-user');
  await recoveryCode.fill(code);
  await newPassword.fill('second browser test password');
  assert.equal(await newPassword.getAttribute('type'), 'password');
  await toggle('Show new password').click();
  assert.equal(await newPassword.getAttribute('type'), 'text');
  assert.equal(await newPassword.inputValue(), 'second browser test password');
  assert.equal(await recoveryCode.getAttribute('type'), 'password');
  await toggle('Show recovery code').press('Enter');
  await toggle('Hide new password').click();
  assert.equal(await newPassword.getAttribute('type'), 'password');
  assert.equal(await recoveryCode.getAttribute('type'), 'text');
  await toggle('Hide recovery code').click();
  assert.equal(await recoveryCode.getAttribute('type'), 'password');
  await submit('Set a new password', 200);
  assert.notEqual(await page.locator('#recovery-code').innerText(), code);
  await page.getByRole('link', { name: 'I’ve saved the code' }).click();
  assert.equal(await page.locator('strong').innerText(), 'form-user');
  await page.getByText('Change password', { exact: true }).first().click();
  const current = page.locator('details[open]').getByLabel('Current password', { exact: true });
  await toggle('Show current password').click();
  assert.equal(await current.getAttribute('type'), 'text');
  assert.equal(await newPassword.getAttribute('type'), 'password');
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth));
});
