#!/bin/sh
set -eu

app_image=${1:?application image is required}
edge_image=${2:?edge image is required}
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
docker run -d --name "$app_container" --network "$network_name" --network-alias web \
  -e PLAYER_FIXTURES=1 \
  -e WEB_CONCURRENCY=1 \
  -e SESSION_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  -e PORT=3000 \
  "$app_image" >/dev/null
docker run -d --name "$edge_container" --network "$network_name" \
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

asset_path=$(docker run --rm --entrypoint sh "$edge_image" -c \
  'find /srv/my-youtube/public/assets -type f -name app.js | head -n 1')
[ -n "$asset_path" ]
asset_url=${asset_path#/srv/my-youtube/public}
curl --fail --silent --show-error --raw -H 'Accept-Encoding: br' \
  -D "$temp_dir/asset.headers" -o "$temp_dir/asset.body" "$origin$asset_url"
grep -qi '^Content-Encoding: br' "$temp_dir/asset.headers"
grep -qi '^Cache-Control: public, max-age=31536000, immutable' "$temp_dir/asset.headers"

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
