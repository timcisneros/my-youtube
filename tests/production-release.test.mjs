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
printf '%s|%s\\n' "\${RELEASE_SHA:-unset}" "$*" >> "$RELEASE_TEST_LOG"
case " $* " in
  *" exec -T web "*|*" exec -T edge "*)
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
  assert.match(harness.run('deploy', second), new RegExp(`release ${second} is healthy`));
  assert.equal(harness.state('current'), second);
  assert.equal(harness.state('previous'), first);

  assert.match(harness.run('rollback', second), new RegExp(`rolled back to ${first}`));
  assert.equal(harness.state('current'), first);
  assert.equal(harness.state('previous'), second);
});

test('production release restores the current image after a readiness failure', () => {
  const harness = createHarness();
  const healthy = 'a'.repeat(40);
  const broken = 'b'.repeat(40);
  harness.run('deploy', healthy);

  assert.throws(() => harness.run('deploy', broken, { FAIL_RELEASE: broken }));
  assert.equal(harness.state('current'), healthy);
  assert.match(harness.log(), new RegExp(`${healthy}\\|.*up -d --no-deps web`));
});
