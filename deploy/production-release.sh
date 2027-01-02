#!/bin/sh
set -eu

command_name=${1:-deploy}
deploy_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose_file=${COMPOSE_FILE:-$deploy_dir/docker-compose.prod.yml}
env_file=${PRODUCTION_ENV_FILE:-$deploy_dir/.env.production}
state_dir=${RELEASE_STATE_DIR:-$deploy_dir/.release-state}
current_file=$state_dir/current
previous_file=$state_dir/previous
active_slot_file=$state_dir/active-slot
blue_release_file=$state_dir/blue-release
green_release_file=$state_dir/green-release
edge_release_file=$state_dir/edge-release
nginx_state_dir=$state_dir/nginx
app_image_file=$state_dir/app-image
edge_image_file=$state_dir/edge-image
public_health_file=$state_dir/public-health-url
lock_file=$state_dir/deploy.lock
deploying=0
gateway_switch_attempted=0

fail() {
  printf '%s\n' "production release: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command is missing: $1"
}

validate_release() {
  case "$1" in
    ''|*[!0-9a-f]*) fail "RELEASE_SHA must be a lowercase hexadecimal commit SHA" ;;
  esac
  [ "${#1}" -eq 40 ] || fail "RELEASE_SHA must be a full 40-character commit SHA"
}

require_command docker
require_command flock
[ -f "$compose_file" ] || fail "missing Compose file: $compose_file"
[ -f "$env_file" ] || fail "missing production environment: $env_file"
mkdir -p "$state_dir" "$nginx_state_dir" "$deploy_dir/backups"
chmod 0755 "$nginx_state_dir"
[ -n "${APP_IMAGE:-}" ] || [ ! -s "$app_image_file" ] || APP_IMAGE=$(cat "$app_image_file")
[ -n "${EDGE_IMAGE:-}" ] || [ ! -s "$edge_image_file" ] || EDGE_IMAGE=$(cat "$edge_image_file")
[ -n "${PUBLIC_HEALTH_URL:-}" ] || [ ! -s "$public_health_file" ] || PUBLIC_HEALTH_URL=$(cat "$public_health_file")
: "${APP_IMAGE:?Set APP_IMAGE to the immutable application image repository}"
: "${EDGE_IMAGE:?Set EDGE_IMAGE to the immutable edge image repository}"
case "${PUBLIC_HEALTH_URL:-}" in
  ''|http://*|https://*) ;;
  *) fail "PUBLIC_HEALTH_URL must be an HTTP(S) origin" ;;
esac

exec 9>"$lock_file"
flock -n 9 || fail "another production release is running"

current_release=''
previous_release=''
active_slot=''
blue_release=''
green_release=''
edge_release=''
[ ! -s "$current_file" ] || current_release=$(cat "$current_file")
[ ! -s "$previous_file" ] || previous_release=$(cat "$previous_file")
[ ! -s "$active_slot_file" ] || active_slot=$(cat "$active_slot_file")
[ ! -s "$blue_release_file" ] || blue_release=$(cat "$blue_release_file")
[ ! -s "$green_release_file" ] || green_release=$(cat "$green_release_file")
[ ! -s "$edge_release_file" ] || edge_release=$(cat "$edge_release_file")
case "$active_slot" in ''|blue|green) ;; *) fail "invalid active slot state: $active_slot" ;; esac

# Existing single-slot installations have release state but no slot state. The
# first deployment through this controller seeds both variables from the last
# known healthy release and performs the one-time gateway topology transition.
[ -n "$blue_release" ] || blue_release=${current_release:-${RELEASE_SHA:-}}
[ -n "$green_release" ] || green_release=${current_release:-${RELEASE_SHA:-}}
[ -n "$edge_release" ] || edge_release=${current_release:-${RELEASE_SHA:-}}

compose() {
  RELEASE_SHA=${RELEASE_SHA:-$current_release} APP_IMAGE=$APP_IMAGE EDGE_IMAGE=$EDGE_IMAGE \
    WEB_BLUE_RELEASE=$blue_release WEB_GREEN_RELEASE=$green_release EDGE_RELEASE=$edge_release \
    docker compose --env-file "$env_file" -f "$compose_file" "$@"
}

wait_for_service() {
  service_name=$1
  attempts=${2:-30}
  while [ "$attempts" -gt 0 ]; do
    if compose exec -T "$service_name" curl --fail --silent --max-time 4 \
      --output /dev/null http://127.0.0.1:3000/health/ready \
      >/dev/null 2>&1; then
      return 0
    fi
    attempts=$((attempts - 1))
    sleep 4
  done
  return 1
}

wait_for_edge() {
  attempts=${1:-30}
  while [ "$attempts" -gt 0 ]; do
    if compose exec -T edge wget -q --spider http://127.0.0.1/health/ready \
      >/dev/null 2>&1; then
      return 0
    fi
    attempts=$((attempts - 1))
    sleep 4
  done
  return 1
}

inactive_slot() {
  [ "$active_slot" = blue ] && printf '%s\n' green || printf '%s\n' blue
}

write_active_upstream() (
  slot=$1
  revision=$2
  case "$slot" in blue|green) ;; *) fail "invalid upstream slot: $slot" ;; esac
  validate_release "$revision"
  container=$(compose ps --quiet "web_$slot") || return 1
  [ -n "$container" ] || return 1
  image_and_peers=$(docker inspect --type container --format \
    '{{println .Config.Image}}{{range .NetworkSettings.Networks}}{{if .IPAddress}}{{printf "%s:3000\n" .IPAddress}}{{end}}{{if .GlobalIPv6Address}}{{printf "[%s]:3000\n" .GlobalIPv6Address}}{{end}}{{end}}' \
    "$container") || return 1

  # Nginx labels the peer that answered readiness. This also identifies
  # rollback images that predate the release header.
  readiness_tmp=$nginx_state_dir/readiness-release.conf.tmp
  if ! printf '%s\n' "$image_and_peers" | awk -v revision="$revision" '
    NR == 1 { if ($0 !~ (":" revision "$")) exit 1; next }
    NF == 1 { printf "\"/health/ready|%s\" %s;\n", $1, revision; peers++ }
    END { if (!peers) exit 1 }
  ' >"$readiness_tmp"; then
    printf 'could not identify a gateway peer for slot %s at release %s\n' "$slot" "$revision" >&2
    return 1
  fi

  upstream_tmp=$nginx_state_dir/active-upstream.conf.tmp
  {
    printf '%s\n' 'upstream app_web {'
    printf '    server web_%s:3000;\n' "$slot"
    printf '%s\n' '    keepalive 64;' '}'
  } >"$upstream_tmp" || return
  chmod 0644 "$upstream_tmp" "$readiness_tmp" || return
  mv "$readiness_tmp" "$nginx_state_dir/readiness-release.conf" || return
  mv "$upstream_tmp" "$nginx_state_dir/active-upstream.conf"
)

ensure_gateway() {
  write_active_upstream "$1" "$2" || return
  compose up -d --no-deps edge
  wait_for_edge
}

reload_gateway() {
  compose exec -T edge nginx -t >/dev/null || return
  compose exec -T edge nginx -s reload
}

switch_gateway() {
  gateway_switch_attempted=1
  write_active_upstream "$1" "$2" && reload_gateway
}

readiness_headers() {
  if [ -n "${PUBLIC_HEALTH_URL:-}" ]; then
    curl --fail --silent --max-time 5 --dump-header - --output /dev/null \
      --header 'Cache-Control: no-cache' "${PUBLIC_HEALTH_URL%/}/health/ready"
  else
    compose exec -T edge wget -S -T 5 -O /dev/null http://127.0.0.1/health/ready 2>&1
  fi
}

wait_for_served_release() (
  expected=$1
  if [ -n "${PUBLIC_HEALTH_URL:-}" ]; then require_command curl; fi
  attempts=10
  while [ "$attempts" -gt 0 ]; do
    if headers=$(readiness_headers) && printf '%s\n' "$headers" | awk -v expected="$expected" '
      /^[[:space:]]*HTTP\/[0-9.]+[[:space:]]/ { status=$2; revision=""; seen=0 }
      tolower($0) ~ /^[[:space:]]*x-my-youtube-release:/ {
        revision=$0
        sub(/^[^:]*:[[:space:]]*/, "", revision)
        sub(/[[:space:]]+$/, "", revision)
        seen++
      }
      END { exit !(status == 200 && seen == 1 && revision == expected) }
    '; then
      return 0
    fi
    attempts=$((attempts - 1))
    [ "$attempts" -eq 0 ] || sleep 2
  done
  printf 'gateway readiness did not confirm release %s\n' "$expected" >&2
  return 1
)

start_slot() {
  slot=$1
  compose up -d --no-deps "web_$slot"
  wait_for_service "web_$slot"
}

# Both slots retain the same hard limit. The old web server stays up for
# draining and rollback. Its helper can retire after the last extraction.
slot_memory() (
  slot=$1
  container=$(compose ps --quiet "web_$slot") || return 1
  [ -n "$container" ] || return 1
  if [ "$2" = active ]; then
    compose exec -T "web_$slot" rm -f /tmp/my-youtube-standby || return 1
    docker update --memory-reservation 256m "$container" >/dev/null
  else
    compose exec -T "web_$slot" touch /tmp/my-youtube-standby || return 1
    docker update --memory-reservation 32m "$container" >/dev/null
  fi
)

prioritize_serving_slot() {
  slot_memory "$1" active || printf 'could not prioritize serving slot\n' >&2
  if [ -n "$2" ]; then
    slot_memory "$2" standby || printf 'could not trim standby slot\n' >&2
  fi
}

start_upstream_relay() {
  services=$(compose config --services) || return 1
  if printf '%s\n' "$services" | grep -qx youtube_ipv6; then
    compose up -d --no-deps --wait --wait-timeout 35 youtube_ipv6
  fi
}

rollback_after_failure() {
  status=$?
  trap - EXIT INT TERM
  [ "$deploying" -eq 1 ] || exit "$status"
  if [ -z "$current_release" ] || [ -z "$active_slot" ]; then
    printf '%s\n' "release failed and no previous release is recorded" >&2
    exit "$status"
  fi
  if [ "$gateway_switch_attempted" -eq 1 ]; then
    printf '%s\n' "release failed during gateway handoff; restoring slot $active_slot ($current_release)" >&2
    if write_active_upstream "$active_slot" "$current_release" && wait_for_service "web_$active_slot" \
      && reload_gateway && wait_for_served_release "$current_release"; then
      printf '%s\n' "rollback completed" >&2
    else
      printf '%s\n' "automatic gateway rollback failed; inspect Compose logs" >&2
    fi
  else
    printf '%s\n' "release failed before handoff; slot $active_slot remains active" >&2
  fi
  exit "$status"
}

deploy_release() {
  : "${RELEASE_SHA:?Set RELEASE_SHA to the commit SHA to deploy}"
  validate_release "$RELEASE_SHA"
  [ "$RELEASE_SHA" != "$current_release" ] || {
    printf '%s\n' "release $RELEASE_SHA is already current"
    exit 0
  }

  target_slot=$(inactive_slot)
  [ -n "$active_slot" ] || target_slot=blue
  if [ "$target_slot" = blue ]; then blue_release=$RELEASE_SHA; else green_release=$RELEASE_SHA; fi
  [ -n "$edge_release" ] || edge_release=$RELEASE_SHA

  compose config --quiet
  compose pull migrate "web_$target_slot" edge backup

  deploying=1
  trap rollback_after_failure EXIT INT TERM

  backup_name="app-data-$(date -u +%Y%m%dT%H%M%SZ)-before-${RELEASE_SHA}.tar.gz"
  # The backup helper uses SQLite's online backup API, so taking a consistent
  # rollback point does not require stopping the currently healthy release.
  compose --profile maintenance run --rm --no-deps --user 0 backup \
    dist/scripts/backup-data.js /data "/backup/$backup_name"
  find "$deploy_dir/backups" -type f -name 'app-data-*.tar.gz' -mtime +30 -delete

  compose run --rm --no-deps migrate
  start_upstream_relay
  start_slot "$target_slot"

  if [ -z "$active_slot" ]; then
    ensure_gateway "$target_slot" "$RELEASE_SHA"
  else
    # Both application generations are healthy at this point. Nginx reloads
    # atomically: existing workers drain connections to the prior slot while
    # new connections use the candidate slot.
    ensure_gateway "$active_slot" "$current_release"
    switch_gateway "$target_slot" "$RELEASE_SHA"
  fi
  wait_for_served_release "$RELEASE_SHA"

  if [ -n "$current_release" ]; then
    printf '%s\n' "$current_release" >"$previous_file"
  fi
  printf '%s\n' "$RELEASE_SHA" >"$current_file"
  printf '%s\n' "$target_slot" >"$active_slot_file"
  printf '%s\n' "$blue_release" >"$blue_release_file"
  printf '%s\n' "$green_release" >"$green_release_file"
  printf '%s\n' "$edge_release" >"$edge_release_file"
  printf '%s\n' "$APP_IMAGE" >"$app_image_file"
  printf '%s\n' "$EDGE_IMAGE" >"$edge_image_file"
  [ -z "${PUBLIC_HEALTH_URL:-}" ] || printf '%s\n' "$PUBLIC_HEALTH_URL" >"$public_health_file"
  deploying=0
  trap - EXIT INT TERM
  prioritize_serving_slot "$target_slot" "$active_slot"
  active_slot=$target_slot
  printf '%s\n' "release $RELEASE_SHA is healthy; backup: $backup_name"
}

manual_rollback() {
  [ -n "$previous_release" ] || fail "no previous release is recorded"
  [ -n "$active_slot" ] || fail "no active blue/green slot is recorded"
  rollback_slot=$(inactive_slot)
  rollback_release=$([ "$rollback_slot" = blue ] && printf '%s' "$blue_release" || printf '%s' "$green_release")
  [ "$rollback_release" = "$previous_release" ] || fail "inactive slot does not record the previous release"
  RELEASE_SHA=$previous_release; export RELEASE_SHA
  validate_release "$previous_release"
  compose config --quiet
  deploying=1
  trap rollback_after_failure EXIT INT TERM
  # A failed deploy may have replaced this container without updating slot state.
  start_slot "$rollback_slot"
  switch_gateway "$rollback_slot" "$previous_release"
  wait_for_served_release "$previous_release"
  [ -z "$current_release" ] || printf '%s\n' "$current_release" >"$previous_file"
  printf '%s\n' "$previous_release" >"$current_file"
  printf '%s\n' "$rollback_slot" >"$active_slot_file"
  deploying=0
  trap - EXIT INT TERM
  prioritize_serving_slot "$rollback_slot" "$active_slot"
  printf '%s\n' "rolled back to $previous_release on slot $rollback_slot"
}

finalize_schema() {
  [ -n "$current_release" ] || fail "no healthy release is recorded"
  [ -n "$active_slot" ] || fail "no active blue/green slot is recorded"
  inactive=$(inactive_slot)
  wait_for_service "web_$active_slot" || fail "active slot is not healthy"

  # Contract migrations may remove compatibility structures. Retire the old
  # generation first, then reseed the inactive slot from the current image so
  # every process that can receive traffic implements the contracted schema.
  compose stop "web_$inactive"
  DATABASE_MIGRATION_PHASE=contract compose run --rm --no-deps migrate
  if [ "$inactive" = blue ]; then blue_release=$current_release; else green_release=$current_release; fi
  start_slot "$inactive"
  printf '%s\n' "$blue_release" >"$blue_release_file"
  printf '%s\n' "$green_release" >"$green_release_file"
  wait_for_service "web_$active_slot" || fail "active slot failed after schema finalization"
  prioritize_serving_slot "$active_slot" "$inactive"
  printf '%s\n' "schema contracts finalized; both slots run $current_release"
}

case "$command_name" in
  deploy) deploy_release ;;
  rollback) manual_rollback ;;
  finalize-schema) finalize_schema ;;
  *) fail "usage: $0 [deploy|rollback|finalize-schema]" ;;
esac
