#!/usr/bin/env bash
# fm-home-dir-lib.sh - resolve a home directory such as data/ when the home
# keeps it as a symlink, e.g. data -> data.noindex so Spotlight skips it.
#
# fm_home_resolve_dir_to <output-variable> <dir> <home>
#   Assigns the symlink-resolved path of <dir> when <dir> is a symlink whose
#   target is a directory inside the resolved <home>. Otherwise assigns <dir>
#   unchanged, so a caller's existing "[ ! -L ]" guard still refuses a link
#   that leaves the home or does not resolve to a directory.

fm_home_resolve_dir_to() {  # <output-variable> <dir> <home>
  local fm_dir=$2 fm_home=$3 fm_real fm_home_real
  if [ -L "$fm_dir" ] && [ -d "$fm_dir" ] \
    && fm_real=$(CDPATH='' cd -P -- "$fm_dir" 2>/dev/null && pwd -P) \
    && fm_home_real=$(CDPATH='' cd -P -- "$fm_home" 2>/dev/null && pwd -P); then
    case "$fm_real" in
      "$fm_home_real"/?*) fm_dir=$fm_real ;;
    esac
  fi
  printf -v "$1" '%s' "$fm_dir"
}
