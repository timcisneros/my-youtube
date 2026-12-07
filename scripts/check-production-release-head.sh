#!/bin/sh
set -eu

release=${1:?release SHA required}
case "${2:?workflow event required}" in
  workflow_dispatch) printf '%s\n' true ;;
  workflow_run)
    remote=$(git ls-remote --exit-code origin refs/heads/master)
    master=${remote%%[[:space:]]*}
    if [ "$release" = "$master" ]; then
      printf '%s\n' true
    else
      printf 'Skipping superseded release %s. Master is %s.\n' "$release" "$master" >&2
      printf '%s\n' false
    fi
    ;;
  *) exit 1 ;;
esac
