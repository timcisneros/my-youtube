#!/bin/sh
set -eu

app_image=${1:?application image is required}
edge_image=${2:?edge image is required}
shift 2
suffix="$$"
network_name="my-youtube-edge-contract-$suffix"
app_container="my-youtube-edge-app-$suffix"
edge_container="my-youtube-edge-$suffix"
temp_dir=$(mktemp -d)

cleanup() {
  docker rm -f "$edge_container" "$app_container" >/dev/null 2>&1 || true
  docker network rm "$network_name" >/dev/null 2>&1 || true
  rm -rf "$temp_dir"
}
trap cleanup EXIT INT TERM

docker network create "$network_name" >/dev/null
fixture_revision=0123456789abcdef0123456789abcdef01234567
docker run -d --name "$app_container" --network "$network_name" --network-alias web \
  -e PLAYER_FIXTURES=1 \
  -e WEB_CONCURRENCY=1 \
  -e APP_RELEASE_SHA="$fixture_revision" \
  -e SESSION_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  -e PORT=3000 \
  "$app_image" >/dev/null
mkdir "$temp_dir/runtime"
printf '%s\n' 'upstream app_web { server web:3000; keepalive 64; }' \
  >"$temp_dir/runtime/active-upstream.conf"
# Simulate a peer address from before a restart.
printf '"/health/ready|203.0.113.10:3000" %s;\n' "$fixture_revision" \
  >"$temp_dir/runtime/readiness-release.conf"
cat >"$temp_dir/runtime/operator-cookie-boundary.conf" <<'NGINX'
location ~* "^/(api/cookies(/|$)|api/subscriptions/(fetch|fetch-cookies)(/|$))" {
    return 403;
}
NGINX
docker run -d --name "$edge_container" --network "$network_name" \
  --cap-drop ALL --cap-add CHOWN --cap-add KILL --cap-add NET_BIND_SERVICE \
  --cap-add SETGID --cap-add SETUID --security-opt no-new-privileges \
  -v "$temp_dir/runtime:/etc/nginx/runtime:ro" \
  -p 127.0.0.1::80 "$edge_image" >/dev/null

edge_port=$(docker port "$edge_container" 80/tcp)
edge_port=${edge_port##*:}
origin="http://127.0.0.1:$edge_port"
ready=0
attempt=0
while [ "$attempt" -lt 60 ]; do
  if curl --fail --silent --show-error "$origin/health/ready" >/dev/null 2>&1; then
    ready=1
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done
[ "$ready" -eq 1 ] || {
  docker logs "$app_container"
  docker logs "$edge_container"
  exit 1
}
curl --fail --silent --show-error --dump-header "$temp_dir/readiness.headers" \
  --output /dev/null "$origin/health/ready"
tr -d '\r' < "$temp_dir/readiness.headers" | grep -Fixq "X-My-YouTube-Release: $fixture_revision"
tr -d '\r' < "$temp_dir/readiness.headers" | grep -Fixq 'Cache-Control: no-store'

docker exec "$app_container" yt-dlp --ignore-config --version |
  grep -Eq '^[[:digit:]]{4}\.[[:digit:]]{2}\.[[:digit:]]{2}'
# Verify the pinned extractor and its HTTP transport in the packaged image
# with fixture responses and loopback only, before releasing the new slot.
docker exec -i -e PYTHONPATH=/opt/yt-dlp "$app_container" python3 - < "$(dirname "$0")/../tests/test_yt_dlp_launcher.py"
docker exec -i "$app_container" node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// A local file exercises the packaged launcher and an actual child process
// without relying on YouTube or a signed-in session.
async function verifyExtractionCancellation(useManagedGroup) {
  const directory = mkdtempSync(join(tmpdir(), 'ytdlp-process-tree-'));
  const fixture = join(directory, 'fixture.mp4');
  const childPidFile = join(directory, 'child.pid');
  writeFileSync(fixture, 'fixture');
  const childCommand = (useManagedGroup ? 'trap "" TERM; ' : '') + 'echo $$ > child.pid; exec sleep 60';
  const extraction = spawn('yt-dlp', [
    '--ignore-config', '--enable-file-urls', '--force-generic-extractor',
    '--exec', "before_dl:sh -c '" + childCommand + "'",
    '--output', 'output.mp4', pathToFileURL(fixture).href,
  ], {
    cwd: directory,
    stdio: 'ignore',
    detached: useManagedGroup,
    env: useManagedGroup ? { ...process.env, MY_YOUTUBE_YTDLP_MANAGED_PGROUP: '1' } : process.env,
  });
  const exit = once(extraction, 'exit');
  void exit.catch(() => {});
  let childPid;
  try {
    const started = await Promise.race([
      (async () => {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (existsSync(childPidFile)) {
            childPid = Number(readFileSync(childPidFile, 'utf8'));
            if (childPid > 1) return true;
          }
          await delay(50);
        }
        return false;
      })(),
      exit.then(() => false),
    ]);
    assert.ok(started, 'yt-dlp did not start the fixture child');
    const childStatus = `/proc/${childPid}/status`;
    assert.ok(existsSync(childStatus), 'the fixture child should be running');
    if (useManagedGroup) process.kill(-extraction.pid, 'SIGKILL');
    else assert.ok(extraction.kill('SIGTERM'));
    await exit;
    for (let attempt = 0; existsSync(childStatus) && attempt < 40; attempt++) await delay(50);
    assert.ok(!existsSync(childStatus), 'the child outlived the terminated extraction');
  } finally {
    extraction.kill('SIGKILL');
    if (childPid > 1 && existsSync(`/proc/${childPid}/status`)) process.kill(childPid, 'SIGKILL');
    rmSync(directory, { force: true, recursive: true });
  }
}

await verifyExtractionCancellation(false);
await verifyExtractionCancellation(true);
NODE

for route in /api/cookies/export /api/subscriptions/fetch-cookies; do
  status=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
    "$origin$route")
  [ "$status" = 403 ]
done

docker exec "$edge_container" cat /srv/my-youtube/public/assets-manifest.json |
  docker exec -i "$app_container" node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const app = JSON.parse(readFileSync("/app/public/assets-manifest.json", "utf8"));
    const edge = JSON.parse(readFileSync(0, "utf8"));
    assert.ok(app.current);
    assert.equal(app.current, edge.current, "Application and edge must package the same runtime revision");
  '

asset_version=$(docker run --rm --entrypoint sh "$edge_image" -c \
  'sha256sum /srv/my-youtube/public/app.js' | cut -c 1-16)
[ "${#asset_version}" -eq 16 ]
curl --fail --silent --show-error --raw -H 'Accept-Encoding: br' \
  -D "$temp_dir/asset.headers" -o "$temp_dir/asset.body" "$origin/assets/$asset_version/app.js"
grep -qi '^Content-Encoding: br' "$temp_dir/asset.headers"
grep -qi '^Cache-Control: public, max-age=31536000, immutable' "$temp_dir/asset.headers"

for asset in "$@"; do
  printf 'Checking retained runtime asset %s\n' "$asset"
  curl --fail --silent --show-error -D "$temp_dir/asset.headers" \
    -o "$temp_dir/asset.body" "$origin/$asset"
  version=${asset#assets/}
  [ "$(sha256sum "$temp_dir/asset.body" | cut -c 1-16)" = "${version%%/*}" ]
  grep -qi '^Cache-Control: public, max-age=31536000, immutable' "$temp_dir/asset.headers"
done

invalid_status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
  "$origin/assets/0000000000000000/app.js")
[ "$invalid_status" = 404 ]

curl --fail --silent --show-error -D "$temp_dir/manifest.headers" \
  -o "$temp_dir/manifest.body" \
  "$origin/api/stream/PLAYERTEST1/dash.mpd?attempt=edge-contract"
grep -qi '^Content-Type: application/dash+xml' "$temp_dir/manifest.headers"
grep -q '<MPD' "$temp_dir/manifest.body"

range_status=$(curl --silent --show-error -H 'Range: bytes=0-1023' \
  --output "$temp_dir/range.body" --write-out '%{http_code}' \
  "$origin/api/stream/PLAYERTEST1/fmt/v360")
[ "$range_status" = 206 ]
[ "$(wc -c < "$temp_dir/range.body")" -eq 1024 ]

printf '%s\n' 'edge runtime contract passed'
