#!/bin/sh
set -eu

command_name=${1:-deploy}
deploy_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose_file=${COMPOSE_FILE:-$deploy_dir/docker-compose.prod.yml}
env_file=${PRODUCTION_ENV_FILE:-$deploy_dir/.env.production}
state_dir=${RELEASE_STATE_DIR:-$deploy_dir/.release-state}
current_file=$state_dir/current
previous_file=$state_dir/previous
app_image_file=$state_dir/app-image
edge_image_file=$state_dir/edge-image
public_health_file=$state_dir/public-health-url
lock_file=$state_dir/deploy.lock
deploying=0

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
mkdir -p "$state_dir" "$deploy_dir/backups"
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
[ ! -s "$current_file" ] || current_release=$(cat "$current_file")
[ ! -s "$previous_file" ] || previous_release=$(cat "$previous_file")

compose() {
  RELEASE_SHA=$RELEASE_SHA APP_IMAGE=$APP_IMAGE EDGE_IMAGE=$EDGE_IMAGE \
    docker compose --env-file "$env_file" -f "$compose_file" "$@"
}

wait_for_service() {
  service_name=$1
  attempts=${2:-30}
  while [ "$attempts" -gt 0 ]; do
    if compose exec -T "$service_name" node -e \
      "fetch('http://127.0.0.1:3000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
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

start_release() {
  compose up -d --no-deps web
  wait_for_service web || return 1
  compose up -d --no-deps edge
  wait_for_edge || return 1
  if [ -n "${PUBLIC_HEALTH_URL:-}" ]; then
    require_command curl
    curl --fail --silent --show-error --max-time 15 \
      "${PUBLIC_HEALTH_URL%/}/health/ready" >/dev/null || return 1
  fi
}

rollback_after_failure() {
  status=$?
  trap - EXIT INT TERM
  [ "$deploying" -eq 1 ] || exit "$status"
  if [ -z "$current_release" ]; then
    printf '%s\n' "release failed and no previous release is recorded" >&2
    exit "$status"
  fi
  printf '%s\n' "release failed; restoring $current_release" >&2
  RELEASE_SHA=$current_release
  export RELEASE_SHA
  if start_release; then
    printf '%s\n' "$current_release" >"$current_file"
    printf '%s\n' "rollback completed" >&2
  else
    printf '%s\n' "automatic rollback also failed; inspect Compose logs" >&2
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

  compose config --quiet
  compose pull migrate web edge backup

  # Make rollback possible before interrupting the current containers.
  if [ -n "$current_release" ]; then
    target_release=$RELEASE_SHA
    RELEASE_SHA=$current_release
    export RELEASE_SHA
    compose pull web edge
    RELEASE_SHA=$target_release
    export RELEASE_SHA
  fi

  deploying=1
  trap rollback_after_failure EXIT INT TERM
  compose stop edge web >/dev/null 2>&1 || true

  backup_name="app-data-$(date -u +%Y%m%dT%H%M%SZ)-before-${RELEASE_SHA}.tar.gz"
  compose --profile maintenance run --rm --no-deps --user 0 --entrypoint tar backup \
    -czf "/backup/$backup_name" -C /data .
  find "$deploy_dir/backups" -type f -name 'app-data-*.tar.gz' -mtime +30 -delete

  compose run --rm --no-deps migrate
  start_release

  if [ -n "$current_release" ]; then
    printf '%s\n' "$current_release" >"$previous_file"
  fi
  printf '%s\n' "$RELEASE_SHA" >"$current_file"
  printf '%s\n' "$APP_IMAGE" >"$app_image_file"
  printf '%s\n' "$EDGE_IMAGE" >"$edge_image_file"
  [ -z "${PUBLIC_HEALTH_URL:-}" ] || printf '%s\n' "$PUBLIC_HEALTH_URL" >"$public_health_file"
  deploying=0
  trap - EXIT INT TERM
  printf '%s\n' "release $RELEASE_SHA is healthy; backup: $backup_name"
}

manual_rollback() {
  [ -n "$previous_release" ] || fail "no previous release is recorded"
  RELEASE_SHA=$previous_release
  export RELEASE_SHA
  validate_release "$RELEASE_SHA"
  compose config --quiet
  compose pull web edge
  deploying=1
  trap rollback_after_failure EXIT INT TERM
  start_release
  [ -z "$current_release" ] || printf '%s\n' "$current_release" >"$previous_file"
  printf '%s\n' "$RELEASE_SHA" >"$current_file"
  deploying=0
  trap - EXIT INT TERM
  printf '%s\n' "rolled back to $RELEASE_SHA"
}

case "$command_name" in
  deploy) deploy_release ;;
  rollback) manual_rollback ;;
  *) fail "usage: $0 [deploy|rollback]" ;;
esac
