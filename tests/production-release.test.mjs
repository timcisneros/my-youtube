import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';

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
  chmodSync(join(binaryDirectory, 'docker'), 0o755);
  chmodSync(join(binaryDirectory, 'flock'), 0o755);
  chmodSync(join(binaryDirectory, 'sleep'), 0o755);

  const baseEnvironment = {
    ...process.env,
    PATH: `${binaryDirectory}:${process.env.PATH}`,
    APP_IMAGE: 'registry.example/my-youtube/app',
    EDGE_IMAGE: 'registry.example/my-youtube/edge',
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

  assert.match(harness.run('rollback', second), new RegExp(`rolled back to ${first}`));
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
  assert.match(workflow, /Retain this healthy edge generation for the next release/);
  assert.match(workflow, /deploy\/nginx-compose\.conf/);
  assert.match(verifier, /Accept-Encoding: br/);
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
    "(github.event_name == 'workflow_run' || needs.verify.result == 'success')",
  ].join(' && '));
});

test('live quality certification uses the version-pinned Playwright browser by default', () => {
  const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'live-performance-canary.yml'), 'utf8');
  const canary = readFileSync(join(repositoryRoot, 'scripts', 'live-performance-canary.mjs'), 'utf8');
  assert.match(workflow, /playwright install --with-deps chromium/);
  assert.match(canary, /LIVE_CANARY_CHROMIUM_EXECUTABLE[\s\S]*PLAYWRIGHT_CHROMIUM_EXECUTABLE/);
  assert.doesNotMatch(canary, /['"]\/usr\/bin\/chromium-browser['"]/);
  assert.match(canary, /configured Chromium executable does not exist/);
});
