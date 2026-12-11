#!/usr/bin/env bash
# fm_backlog_data_relative keeps the data/ name a home uses when data/ is a
# symlink to a sibling such as data.noindex, so a scout report recorded at
# teardown stays a path tasks-axi accepts (data/<id>/report.md).
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(fm_test_tmproot fm-backlog-data-relative)

relative_of() {  # <data-dir>
  bash -c '
    set -u
    . "$1/bin/fm-tasks-axi-lib.sh"
    . "$1/bin/fm-backlog-transition-lib.sh"
    fm_backlog_data_relative "$2"
  ' _ "$ROOT" "$1"
}

test_plain_data_dir_is_named_data() {
  local home="$TMP_ROOT/plain"
  mkdir -p "$home/data"
  [ "$(relative_of "$home/data")" = data ] || fail "plain data dir: got $(relative_of "$home/data")"
  pass "a plain data directory is named data"
}

test_symlinked_data_dir_keeps_the_data_name() {
  local home="$TMP_ROOT/linked"
  mkdir -p "$home/data.noindex"
  ln -s data.noindex "$home/data"
  [ "$(relative_of "$home/data")" = data ] || fail "data -> data.noindex: got $(relative_of "$home/data")"
  [ "$(relative_of "$home/data/")" = data ] || fail "trailing slash: got $(relative_of "$home/data/")"
  pass "a data symlink to data.noindex keeps the data name"
}

fm_test_run test_plain_data_dir_is_named_data test_symlinked_data_dir_keeps_the_data_name
