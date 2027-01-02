import assert from 'node:assert/strict';
import { execFileSync, execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer as httpsServer } from 'node:https';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { request } from 'node:http';
import { connect, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { createYouTubeIpv6Relay } from '../scripts/youtube-ipv6-relay.ts';

const repositoryRoot = resolve(import.meta.dirname, '..');
const releaseScript = join(repositoryRoot, 'deploy', 'production-release.sh');
const composeFile = join(repositoryRoot, 'docker-compose.prod.yml');

function createHarness() {
  const root = mkdtempSync(join(tmpdir(), 'my-youtube-release-'));
  const deployDirectory = join(root, 'deploy');
  const binaryDirectory = join(root, 'bin');
  mkdirSync(deployDirectory);
  mkdirSync(binaryDirectory);
  copyFileSync(releaseScript, join(deployDirectory, 'production-release.sh'));
  copyFileSync(composeFile, join(root, 'docker-compose.prod.yml'));
  chmodSync(join(deployDirectory, 'production-release.sh'), 0o755);
  writeFileSync(join(root, '.env.production'), [
    `SESSION_SECRET=${'a'.repeat(64)}`,
    'APP_DATA_VOLUME=release-test-data',
    '',
  ].join('\n'));

  const dockerMock = `#!/bin/sh
printf '%s|%s|%s\\n' "\${RELEASE_SHA:-unset}" "\${DATABASE_MIGRATION_PHASE:-unset}" "$*" >> "$RELEASE_TEST_LOG"
case " $* " in
  *" config --services "*)
    if [ "$TEST_IPV6_RELAY" = 1 ]; then echo youtube_ipv6; fi
    ;;
  *" up -d --no-deps --wait --wait-timeout 35 youtube_ipv6 "*)
    if [ "$FAIL_IPV6_RELAY" = 1 ]; then exit 1; fi
    ;;
  *" up -d --no-deps web_blue "*) printf '%s\\n' "$WEB_BLUE_RELEASE" > "$RELEASE_TEST_LOG.web_blue" ;;
  *" up -d --no-deps web_green "*) printf '%s\\n' "$WEB_GREEN_RELEASE" > "$RELEASE_TEST_LOG.web_green" ;;
  *" ps --quiet web_blue "*) printf '%s\\n' web_blue ;;
  *" ps --quiet web_green "*) printf '%s\\n' web_green ;;
  *" exec -T edge wget -S "*) exec curl ;;
esac
if [ "$1" = inspect ]; then
  for container do :; done
  revision=$(cat "$RELEASE_TEST_LOG.$container")
  case "$container" in web_blue) peer=172.21.0.2 ;; web_green) peer=172.21.0.3 ;; *) exit 1 ;; esac
  printf 'registry.example/my-youtube/app:%s\\n%s:3000\\n' "$revision" "$peer"
fi
case " $* " in
  *" exec -T edge nginx -s reload "*)
    if [ "\${FAIL_GATEWAY_RELOAD:-}" = 1 ]; then exit 1; fi
    ;;
esac
case " $* " in
  *" exec -T web_blue "*|*" exec -T web_green "*|*" exec -T edge "*)
    if [ -n "\${FAIL_RELEASE:-}" ] && [ "\${RELEASE_SHA:-}" = "$FAIL_RELEASE" ]; then
      exit 1
    fi
    ;;
esac
exit 0
`;
  writeFileSync(join(binaryDirectory, 'docker'), dockerMock);
  writeFileSync(join(binaryDirectory, 'flock'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(binaryDirectory, 'sleep'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(binaryDirectory, 'curl'), `#!/bin/sh
upstream="$(dirname "$RELEASE_TEST_LOG")/.release-state/nginx/active-upstream.conf"
service=$(sed -n 's/^ *server \\(web_[a-z]*\\):3000;.*/\\1/p' "$upstream")
candidate=$(cat "$RELEASE_TEST_LOG.$service")
if [ "$candidate" = "$FAIL_PUBLIC_RELEASE" ]; then
  exit 22
fi
revision=$candidate
if [ "$candidate" = "$STALE_PUBLIC_RELEASE" ]; then
  revision=$STALE_PUBLIC_RESPONSE
elif [ "$candidate" = "$STALE_PUBLIC_ONCE" ] && [ ! -e "$RELEASE_TEST_LOG.stale-once" ]; then
  : > "$RELEASE_TEST_LOG.stale-once"
  revision=$STALE_PUBLIC_RESPONSE
fi
printf 'health|%s|%s\\n' "$candidate" "$revision" >> "$RELEASE_TEST_LOG"
printf 'HTTP/1.1 200 OK\\r\\nX-My-YouTube-Release: %s\\r\\n\\r\\n' "$revision"
exit 0
`, { mode: 0o755 });
  chmodSync(join(binaryDirectory, 'docker'), 0o755);
  chmodSync(join(binaryDirectory, 'flock'), 0o755);
  chmodSync(join(binaryDirectory, 'sleep'), 0o755);

  const baseEnvironment = {
    ...process.env,
    PATH: `${binaryDirectory}:${process.env.PATH}`,
    APP_IMAGE: 'registry.example/my-youtube/app',
    EDGE_IMAGE: 'registry.example/my-youtube/edge',
    PUBLIC_HEALTH_URL: 'http://release.fixture.invalid',
    RELEASE_TEST_LOG: join(root, 'release.log'),
  };

  return {
    root,
    run(command, release, extraEnvironment = {}) {
      return execFileSync(join(deployDirectory, 'production-release.sh'), [command], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...baseEnvironment,
          RELEASE_SHA: release,
          ...extraEnvironment,
        },
      });
    },
    state(name) {
      return readFileSync(join(root, '.release-state', name), 'utf8').trim();
    },
    runningRevision(slot) {
      return readFileSync(join(root, `release.log.web_${slot}`), 'utf8').trim();
    },
    log() {
      return readFileSync(join(root, 'release.log'), 'utf8');
    },
  };
}

test('production release records healthy revisions and supports manual rollback', () => {
  const harness = createHarness();
  const first = '1'.repeat(40);
  const second = '2'.repeat(40);

  assert.match(harness.run('deploy', first), new RegExp(`release ${first} is healthy`));
  assert.equal(harness.state('current'), first);
  assert.equal(harness.state('active-slot'), 'blue');
  assert.match(harness.run('deploy', second), new RegExp(`release ${second} is healthy`));
  assert.equal(harness.state('current'), second);
  assert.equal(harness.state('previous'), first);
  assert.equal(harness.state('active-slot'), 'green');
  const before = harness.log();
  assert.ok(before.indexOf('health|' + second) < before.indexOf('touch /tmp/my-youtube-standby'));
  assert.match(before, /update --memory-reservation 256m web_green/);
  assert.match(before, /update --memory-reservation 32m web_blue/);

  assert.match(harness.run('rollback', second), new RegExp(`rolled back to ${first}`));
  const swapped = harness.log().slice(before.length);
  assert.match(swapped, /web_blue rm -f \/tmp\/my-youtube-standby/);
  assert.match(swapped, /update --memory-reservation 256m web_blue/);
  assert.match(swapped, /update --memory-reservation 32m web_green/);
  assert.equal(harness.state('current'), first);
  assert.equal(harness.state('previous'), second);
  assert.equal(harness.state('active-slot'), 'blue');
});

test('production release keeps the healthy app serving while validating the inactive slot before handoff', () => {
  const harness = createHarness();
  const release = '3'.repeat(40);
  harness.run('deploy', release);
  const log = harness.log();
  const backup = log.indexOf('run --rm --no-deps --user 0 backup dist/scripts/backup-data.js');
  const migrate = log.indexOf('run --rm --no-deps migrate');
  const edge = log.indexOf('up -d --no-deps edge');
  const candidate = log.indexOf('up -d --no-deps web_blue');

  assert.ok(backup >= 0, 'online backup helper should run');
  assert.ok(backup < migrate, 'backup should finish before migration');
  assert.ok(migrate < candidate, 'migration should finish before candidate startup');
  assert.ok(candidate < edge, 'the candidate should be healthy before the gateway publishes it');
  assert.doesNotMatch(log, /stop edge web_(?:blue|green)/);
  assert.doesNotMatch(log, /up .* youtube_ipv6/);
});

test('production release waits for the enabled IPv6 relay before starting the new slot', t => {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  const healthy = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  harness.run('deploy', healthy, { TEST_IPV6_RELAY: '1' });
  const before = harness.log().length;
  assert.throws(() => harness.run('deploy', candidate, { TEST_IPV6_RELAY: '1', FAIL_IPV6_RELAY: '1' }));
  assert.equal(harness.state('current'), healthy);
  assert.doesNotMatch(harness.log().slice(before), /up .* web_green/);
  const log = harness.log();
  assert.ok(log.indexOf('up -d --no-deps --wait --wait-timeout 35 youtube_ipv6') < log.indexOf('up -d --no-deps web_blue'));
});

async function listenLocally(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

function openTunnel(port, target) {
  return new Promise((resolve, reject) => {
    const req = request({ method: 'CONNECT', host: '127.0.0.1', port, path: target });
    req.once('error', reject);
    req.once('connect', (response, socket) => resolve({ status: response.statusCode, socket }));
    req.end();
  });
}

test('the private relay forwards only YouTube HTTPS tunnels over IPv6', async t => {
  const echoPort = await listenLocally(t, createServer(socket => socket.once('data', chunk => socket.end(chunk))));
  const destinations = [];
  const port = await listenLocally(t, createYouTubeIpv6Relay(options => {
    destinations.push(options);
    return connect({ host: '127.0.0.1', port: echoPort });
  }));

  for (const target of ['youtube.com.example.org:443', 'youtube.com:80', '127.0.0.1:443', '0.999.0.999:443']) {
    const denied = await openTunnel(port, target);
    denied.socket.destroy();
    assert.equal(denied.status, 403);
  }
  assert.deepEqual(destinations, []);

  const tunnel = await openTunnel(port, 'R1.GOOGLEVIDEO.COM:443');
  t.after(() => tunnel.socket.destroy());
  assert.equal(tunnel.status, 200);
  const packet = once(tunnel.socket, 'data');
  tunnel.socket.write('media');
  assert.equal((await packet)[0].toString(), 'media');
  assert.deepEqual(destinations.map(({ host, port, family }) => ({ host, port, family })),
    [{ port: 443, host: 'r1.googlevideo.com', family: 6 }]);
});

test('relay shares concurrent lookups only and retries after DNS failure', {timeout:5000}, async t => {
  let calls = 0, settle, connections = 0;
  const port = await listenLocally(t, createYouTubeIpv6Relay(options => {
    const upstream = new Socket();
    options.lookup(options.host, {family:6}, error => upstream.destroy(error || new Error('fixture')));
    if (++connections >= 2) settle(new Error('dns'));
    return upstream;
  }, () => new Promise((_, reject) => { calls++; settle = reject; })));
  const pending = [openTunnel(port, 'r1.googlevideo.com:443'), openTunnel(port, 'r1.googlevideo.com:443')];
  for (const result of await Promise.all(pending)) {
    result.socket.destroy();
    assert.equal(result.status, 502);
  }
  assert.equal(calls, 1);
  (await openTunnel(port, 'r1.googlevideo.com:443')).socket.destroy();
  assert.equal(calls, 2);
});

test('timed media connections survive the availability wait but never extend past the hard limit', async t => {
  const { mediaConnections } = await import('../lib/media-preconnect.ts');
  t.after(() => mediaConnections.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const advance = ms => { now += ms; t.mock.timers.tick(ms); };
  const origin = 'https://video.googlevideo.com';
  const sockets = [];
  const dial = async () => {
    const socket = new Socket();
    sockets.push(socket);
    return socket;
  };
  await mediaConnections.prepare(origin, dial);
  advance(3700);
  mediaConnections.prepare(origin, dial, undefined, 350);
  advance(400);
  assert.equal(sockets[0].destroyed, false);
  assert.equal(sockets.length, 1);
  advance(850);
  mediaConnections.prepare(origin, dial, undefined, 350);
  advance(1051);
  assert.equal(sockets[0].destroyed, true);
  assert.equal(sockets.length, 1);
});

test('a stalled speculative tunnel yields promptly to the ordinary connector', { timeout: 2000 }, async t => {
  const { mediaConnections } = await import('../lib/media-preconnect.ts');
  t.after(() => mediaConnections.close());
  const origin = 'https://slow.googlevideo.com';
  let cancelled = false;
  const pending = mediaConnections.prepare(origin, (_, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); });
  }));
  const normal = new Socket();
  t.after(() => normal.destroy());
  const dial = mediaConnections.connector((params, done) => done(null, normal));
  const result = await new Promise(resolve => dial({
    hostname: 'slow.googlevideo.com', port: '443', protocol: 'https:',
  }, (_, socket) => resolve(socket)));
  assert.equal(result, normal);
  assert.equal(cancelled, true);
  assert.equal(await pending, false);
});

for (const preconnect of [false, true]) test('two HTTPS media requests reuse a verified tunnel, preconnect=' + preconnect, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tls-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=fixture.googlevideo.com', '-addext', 'subjectAltName=DNS:fixture.googlevideo.com'],
  { stdio:'ignore' });
  const requests = [];
  const origin = await listenLocally(t, httpsServer({ key:readFileSync(key), cert:readFileSync(cert) },
    (req, response) => { requests.push(req.method); response.end('media'); }));
  let tunnels = 0;
  const port = await listenLocally(t, createYouTubeIpv6Relay(options => {
    assert.equal(options.host, 'fixture.googlevideo.com');
    tunnels++;
    return connect({ port:origin, host:'127.0.0.1' });
  }));
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--eval', `
    const {fetchUpstream, closeYouTubeUpstream, prepareMediaConnection} = await import('./lib/bounded-fetch.ts');
    const {renderPerformanceMetrics} = await import('./lib/performance-metrics.ts');
    if (${preconnect}) {
      for (const invalid of ['https://fixture.googlevideo.com.fake', 'http://fixture.googlevideo.com',
        'https://fixture.googlevideo.com:8443', 'https://u@fixture.googlevideo.com', 'https://fixture.googlevideo.com/x']) {
        if (prepareMediaConnection(invalid) !== undefined) throw Error('invalid origin accepted');
      }
      if (!await prepareMediaConnection('https://fixture.googlevideo.com')) throw Error('TLS preconnect failed');
      if (prepareMediaConnection('https://fixture.googlevideo.com')) throw Error('duplicate preconnect');
    }
    for (let i = 0; i < 2; i++) {
      const response = await fetchUpstream('https://fixture.googlevideo.com/v?private-test');
      if (await response.text() !== 'media') throw Error('empty');
    }
    await closeYouTubeUpstream();
    console.log(renderPerformanceMetrics());
  `], {cwd:repositoryRoot, timeout:15000, env:{ ...process.env, NODE_EXTRA_CA_CERTS:cert,
    YOUTUBE_UPSTREAM_PROXY_URL:'http://127.0.0.1:' + port, UNDICI_CONNECTIONS:'1' }});
  assert.equal(tunnels, 1);
  assert.deepEqual(requests, ['GET', 'GET']);
  if (preconnect) assert.match(stdout, /playback_preconnect_total\{result="used"\} 1/);
  for (const stage of ['dns', 'tcp', 'tls', 'response']) {
    assert.ok(stdout.includes('upstream_relay_stage_ms_count{host="youtube_media",stage="' + stage + '"} '
      + (stage === 'response' ? 2 : 1)), stage);
  }
  assert.doesNotMatch(stdout, /private-test|fixture\.googlevideo/);
});

test('the private relay reports an IPv6 connection failure without direct fallback', async t => {
  const port = await listenLocally(t, createYouTubeIpv6Relay(() => {
    const upstream = new Socket();
    process.nextTick(() => upstream.destroy(new Error('IPv6 unavailable')));
    return upstream;
  }));
  const tunnel = await openTunnel(port, 'www.youtube.com:443');
  tunnel.socket.destroy();
  assert.equal(tunnel.status, 502);
});

test('production release rejects a healthy response from the previous slot', t => {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  const previous = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  harness.run('deploy', previous);

  assert.throws(() => harness.run('deploy', candidate, {
    STALE_PUBLIC_RELEASE: candidate,
    STALE_PUBLIC_RESPONSE: previous,
  }), error => {
    assert.match(error.stderr, /readiness did not confirm release/);
    assert.match(error.stderr, /rollback completed/);
    return true;
  });
  assert.doesNotMatch(harness.log(), /touch \/tmp\/my-youtube-standby/);
  assert.equal(harness.state('current'), previous);
  assert.equal(harness.state('active-slot'), 'blue');
  assert.match(harness.state('nginx/active-upstream.conf'), /server web_blue:3000/);
  assert.equal(harness.state('nginx/readiness-release.conf'), '"/health/ready|172.21.0.2:3000" ' + previous + ';');
});

test('production release retries readiness until the candidate serves the response', t => {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  const previous = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  harness.run('deploy', previous);

  harness.run('deploy', candidate, { STALE_PUBLIC_ONCE: candidate, STALE_PUBLIC_RESPONSE: previous });
  assert.deepEqual(harness.log().split('\n').filter(line => line.startsWith('health|' + candidate)), [
    'health|' + candidate + '|' + previous,
    'health|' + candidate + '|' + candidate,
  ]);
  assert.equal(harness.state('current'), candidate);
  assert.equal(harness.state('active-slot'), 'green');
  assert.equal(harness.state('nginx/readiness-release.conf'), '"/health/ready|172.21.0.3:3000" ' + candidate + ';');
});

test('production release verifies the gateway directly when no public URL is configured', t => {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  const candidate = 'b'.repeat(40);
  harness.run('deploy', candidate, { PUBLIC_HEALTH_URL: '' });
  assert.match(harness.log(), /exec -T edge wget -S .*http:\/\/127\.0\.0\.1\/health\/ready/);
  assert.match(harness.log(), new RegExp('health\\|' + candidate + '\\|' + candidate));
  assert.equal(harness.state('current'), candidate);
});

test('production release leaves the active slot untouched after candidate readiness failure', () => {
  const harness = createHarness();
  const healthy = 'a'.repeat(40);
  const broken = 'b'.repeat(40);
  harness.run('deploy', healthy);
  const before = harness.log().length;

  assert.throws(() => harness.run('deploy', broken, { FAIL_RELEASE: broken }));
  assert.equal(harness.state('current'), healthy);
  assert.equal(harness.state('active-slot'), 'blue');
  assert.match(harness.log(), new RegExp(`${broken}\\|.*up -d --no-deps web_green`));
  const brokenLog = harness.log().slice(before);
  assert.doesNotMatch(brokenLog, /nginx -s reload/);
});

test('production release restores the active upstream file when Nginx reload fails', () => {
  const harness = createHarness();
  const healthy = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  harness.run('deploy', healthy);
  const before = harness.log().length;

  assert.throws(() => harness.run('deploy', candidate, { FAIL_GATEWAY_RELOAD: '1' }), error => {
    assert.match(error.stderr, /restoring slot blue/);
    assert.match(error.stderr, /automatic gateway rollback failed/);
    return true;
  });
  assert.equal(harness.state('current'), healthy);
  assert.equal(harness.state('active-slot'), 'blue');
  assert.match(harness.state('nginx/active-upstream.conf'), /server web_blue:3000/);
  assert.equal(harness.log().slice(before).match(/nginx -s reload/g)?.length, 2);
});

test('manual rollback restores the current upstream file when Nginx reload fails', () => {
  const harness = createHarness();
  const previous = 'a'.repeat(40);
  const current = 'b'.repeat(40);
  harness.run('deploy', previous);
  harness.run('deploy', current);

  assert.throws(() => harness.run('rollback', current, { FAIL_GATEWAY_RELOAD: '1' }));
  assert.equal(harness.state('current'), current);
  assert.equal(harness.state('previous'), previous);
  assert.equal(harness.state('active-slot'), 'green');
  assert.match(harness.state('nginx/active-upstream.conf'), /server web_green:3000/);
});

test('manual rollback starts the recorded image after a failed deploy replaced its slot', t => {
  const harness = createHarness();
  t.after(() => rmSync(harness.root, { recursive: true, force: true }));
  const previous = '1'.repeat(40);
  const current = '2'.repeat(40);
  const candidate = '3'.repeat(40);
  harness.run('deploy', previous);
  harness.run('deploy', current);

  assert.throws(() => harness.run('deploy', candidate, { FAIL_PUBLIC_RELEASE: candidate }));
  assert.equal(harness.runningRevision('blue'), candidate);
  assert.equal(harness.state('blue-release'), previous);
  assert.equal(harness.state('active-slot'), 'green');

  harness.run('rollback', current);
  assert.equal(harness.runningRevision('blue'), previous);
  assert.equal(harness.state('current'), previous);
  assert.equal(harness.state('active-slot'), 'blue');
});

test('contract migrations retire the old generation before both slots are reseeded', () => {
  const harness = createHarness();
  const first = 'c'.repeat(40);
  const second = 'd'.repeat(40);
  harness.run('deploy', first);
  harness.run('deploy', second);
  const before = harness.log().length;
  assert.match(harness.run('finalize-schema', second), /schema contracts finalized/);
  const log = harness.log().slice(before);
  assert.match(log, /stop web_blue/);
  assert.match(log, /\|contract\|.*run --rm --no-deps migrate/);
  assert.match(log, /up -d --no-deps web_blue/);
  assert.equal(harness.state('blue-release'), second);
  assert.equal(harness.state('green-release'), second);
});

test('production workflow gates deployment on a real edge-to-app contract', () => {
  const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'production-release.yml'), 'utf8');
  const verifier = readFileSync(join(repositoryRoot, 'scripts', 'verify-edge-runtime.sh'), 'utf8');
  assert.match(workflow, /edge-contract:[\s\S]*verify-edge-runtime\.sh/);
  assert.match(workflow, /deploy:[\s\S]*needs: \[prepare, publish, edge-contract\]/);
  assert.match(workflow, /Seed retained runtime assets from the healthy release/);
  assert.match(workflow, /node scripts\/seed-runtime-assets\.mjs "\$STABLE_EDGE_IMAGE"/);
  assert.match(workflow, /RETAINED_ASSETS: \$\{\{ needs\.publish\.outputs\.retained_assets \}\}/);
  assert.match(verifier, /Checking retained runtime asset/);
  assert.match(workflow, /Retain this healthy edge generation for the next release/);
  assert.match(workflow, /deploy\/nginx-compose\.conf/);
  assert.match(verifier, /Accept-Encoding: br/);
  assert.match(verifier, /server web:3000;[\s\S]*active-upstream\.conf[\s\S]*\$temp_dir\/runtime:\/etc\/nginx\/runtime:ro/);
  assert.match(verifier, /\/api\/stream\/PLAYERTEST1\/dash\.mpd/);
  assert.match(verifier, /Range: bytes=0-1023/);
});

function releaseJobCondition(workflow, job) {
  const header = workflow.split(`\n  ${job}:\n`)[1]?.split('\n    runs-on:')[0] ?? '';
  const condition = header.match(/\n    if: >-\n((?:      [^\n]+\n?)+)/)?.[1];
  assert.ok(condition, `${job} must explicitly evaluate its required jobs`);
  return condition.trim().replace(/\s+/g, ' ');
}

test('release checks continue after the manual-only job is skipped and require every direct dependency to pass', () => {
  const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'production-release.yml'), 'utf8');
  assert.equal(releaseJobCondition(workflow, 'edge-contract'), [
    '!cancelled()',
    "needs.prepare.result == 'success'",
    "needs.publish.result == 'success'",
  ].join(' && '));
  assert.equal(releaseJobCondition(workflow, 'deploy'), [
    '!cancelled()',
    "needs.prepare.result == 'success'",
    "needs.publish.result == 'success'",
    "needs.edge-contract.result == 'success'",
  ].join(' && '));
});

test('production workflow deploys only successful master pushes from CI', () => {
  const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'production-release.yml'), 'utf8');
  assert.match(workflow, /workflow_run:\s*\n\s+workflows: \[CI\]\s*\n\s+types: \[completed\]\s*\n\s+branches: \[master\]/);
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(workflow, /github\.event\.workflow_run\.event == 'push'/);
  assert.match(workflow, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
  assert.match(workflow, /github\.event\.workflow_run\.head_sha \|\| inputs\.ref/);
  assert.match(workflow, /verify:[\s\S]*if: github\.event_name == 'workflow_dispatch'/);
  assert.equal(releaseJobCondition(workflow, 'publish'), [
    '!cancelled()',
    "needs.prepare.result == 'success'",
    "needs.prepare.outputs.eligible == 'true'",
    "(github.event_name == 'workflow_run' || needs.verify.result == 'success')",
  ].join(' && '));
});

test('automatic releases skip stale master commits and manual releases can select a ref', t => {
  const root = mkdtempSync(join(tmpdir(), 'my-youtube-release-head-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const current = 'a'.repeat(40);
  const previous = 'b'.repeat(40);
  writeFileSync(join(root, 'git'), [
    '#!/bin/sh',
    'test "$*" = "ls-remote --exit-code origin refs/heads/master" || exit 1',
    'test "$FAIL_REMOTE" != 1 || exit 1',
    'printf "%s\\trefs/heads/master\\n" "$REMOTE_SHA"',
    '',
  ].join('\n'), { mode: 0o755 });
  function check(sha, event, extra = {}) {
    return spawnSync('sh', [join(repositoryRoot, 'scripts/check-production-release-head.sh'), sha, event], {
      encoding: 'utf8',
      env: { ...process.env, PATH: root + ':' + process.env.PATH, REMOTE_SHA: current, ...extra },
    });
  }
  assert.equal(check(current, 'workflow_run').stdout.trim(), 'true');
  assert.equal(check(previous, 'workflow_run').stdout.trim(), 'false');
  assert.equal(check(previous, 'workflow_dispatch', { FAIL_REMOTE: '1' }).stdout.trim(), 'true');
  assert.equal(check(current, 'workflow_run', { FAIL_REMOTE: '1' }).status, 1);

  const workflow = readFileSync(join(repositoryRoot, '.github/workflows/production-release.yml'), 'utf8');
  assert.match(workflow, /concurrency:\s*\n\s+group: production-release\s*\n\s+queue: max/);
  assert.equal(workflow.match(/sh scripts\/check-production-release-head\.sh/g)?.length, 2);
  assert.match(workflow, /name: Upload release controller\n\s+if: steps\.head\.outputs\.eligible == 'true'/);
  assert.match(workflow, /name: Deploy and verify\n\s+if: steps\.head\.outputs\.eligible == 'true'/);
  assert.match(workflow, /name: Retain this healthy edge generation[^\n]*\n\s+if: steps\.head\.outputs\.eligible == 'true'/);
});

test('release publication reuses a matching immutable digest and fails closed on registry errors', t => {
  const root = mkdtempSync(join(tmpdir(), 'my-youtube-release-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const revision = 'a'.repeat(40);
  const digest = 'sha256:' + 'c'.repeat(64);
  const source = 'https://github.com/example/my-youtube';
  const image = 'ghcr.io/example/my-youtube-app:' + revision;
  writeFileSync(join(root, 'docker'), [
    '#!/bin/sh',
    'case "$1 $2 $3" in',
    '  "buildx imagetools inspect")',
    '    case "$REGISTRY_RESULT" in',
    '      missing) echo "manifest unknown" >&2; exit 1 ;;',
    '      denied) echo "unauthorized: token expired" >&2; exit 1 ;;',
    '      context) echo "ERROR: docker context: not found" >&2; exit 1 ;;',
    '    esac',
    '    printf \'{"digest":"%s"}\\n\' "$IMAGE_DIGEST" ;;',
    '  "image inspect "*) printf \'%s\\n\' "$IMAGE_LABELS" ;;',
    '  "pull "*) test "$2" = "ghcr.io/example/my-youtube-app@$IMAGE_DIGEST" ;;',
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  function inspect(extra = {}) {
    return spawnSync('sh', [join(repositoryRoot, 'scripts/published-release-digest.sh'), image, revision, source], {
      encoding: 'utf8',
      env: {
        ...process.env, PATH: root + ':' + process.env.PATH, IMAGE_DIGEST: digest,
        IMAGE_LABELS: JSON.stringify({
          'org.opencontainers.image.revision': revision,
          'org.opencontainers.image.source': source,
        }),
        ...extra,
      },
    });
  }
  const existing = inspect();
  assert.equal(existing.status, 0, existing.stderr);
  assert.equal(existing.stdout.trim(), digest);
  const missing = inspect({ REGISTRY_RESULT: 'missing' });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.equal(inspect({ REGISTRY_RESULT: 'denied' }).status, 1);
  assert.equal(inspect({ REGISTRY_RESULT: 'context' }).status, 1);
  assert.equal(inspect({ IMAGE_LABELS: '{}' }).status, 1);
  assert.notEqual(inspect({ IMAGE_DIGEST: 'not-a-digest' }).status, 0);

  const workflow = readFileSync(join(repositoryRoot, '.github/workflows/production-release.yml'), 'utf8');
  for (const component of ['app', 'edge']) {
    assert.match(workflow, new RegExp("id: " + component + "\\n\\s+if: steps\\.published\\.outputs\\." + component + "_digest == ''"));
    assert.match(workflow, new RegExp("subject-digest: .*steps\\." + component + "\\.outputs\\.digest \\|\\| steps\\.published\\.outputs\\." + component + "_digest"));
  }
});

test('live quality certification uses the version-pinned Playwright browser by default', () => {
  const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'live-performance-canary.yml'), 'utf8');
  const canary = readFileSync(join(repositoryRoot, 'scripts', 'live-performance-canary.mjs'), 'utf8');
  assert.match(workflow, /playwright install --with-deps chromium/);
  assert.match(canary, /LIVE_CANARY_CHROMIUM_EXECUTABLE[\s\S]*PLAYWRIGHT_CHROMIUM_EXECUTABLE/);
  assert.doesNotMatch(canary, /['"]\/usr\/bin\/chromium-browser['"]/);
  assert.match(canary, /configured Chromium executable does not exist/);
});
