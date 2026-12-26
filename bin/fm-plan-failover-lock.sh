#!/usr/bin/env bash
set -eu
umask 077
case "${2:-}" in ''|*[!A-Za-z0-9_-]*) exit 2 ;; esac
FM_STATE_OVERRIDE=$1
# shellcheck source=bin/fm-wake-lib.sh
. "${BASH_SOURCE[0]%/*}/fm-wake-lib.sh"
home_lock="$STATE/.plan-failover.lock"
role_lock="$STATE/.control-$2.lock"
away_lock=
if [ -n "$3" ]; then away_lock="$3/.afk-service-binding.lock"; fi
fm_lock_try_acquire "$home_lock" || exit 3
release_locks() {
  if [ -n "$away_lock" ]; then fm_lock_release "$away_lock"; fi
  fm_lock_release "$role_lock"
  fm_lock_release "$home_lock"
}
trap release_locks EXIT
fm_lock_try_acquire "$role_lock" || exit 3
if [ -n "$away_lock" ]; then fm_lock_try_acquire "$away_lock" || exit 3; fi
printf '%s\n' ready
read -r _ || true
