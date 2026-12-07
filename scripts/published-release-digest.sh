#!/bin/sh
set -eu

tag=${1:?release image tag required}
release=${2:?release SHA required}
source=${3:?image source repository required}
error_log=$(mktemp)
trap 'rm -f "$error_log"' EXIT

if manifest=$(docker buildx imagetools inspect "$tag" --format '{{json .Manifest}}' 2>"$error_log"); then
  digest=$(printf '%s\n' "$manifest" | jq -er '.digest | select(test("^sha256:[a-f0-9]{64}$"))')
elif grep -Eqi 'manifest unknown|manifest.*not found' "$error_log" \
  || grep -Fxq "ERROR: $tag: not found" "$error_log"; then
  exit 0
else
  cat "$error_log" >&2
  exit 1
fi

image="${tag%:*}@$digest"
docker pull "$image" >&2
labels=$(docker image inspect --format '{{json .Config.Labels}}' "$image")
if ! printf '%s\n' "$labels" | jq -e --arg release "$release" --arg source "$source" \
  '."org.opencontainers.image.revision" == $release and ."org.opencontainers.image.source" == $source' >/dev/null; then
  printf 'Existing release image %s does not match %s from %s.\n' "$tag" "$release" "$source" >&2
  exit 1
fi
printf '%s\n' "$digest"
