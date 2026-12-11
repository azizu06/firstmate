#!/usr/bin/env bash
# A home may keep data/ as a symlink to a directory inside the home, such as
# data -> data.noindex for Spotlight. Scripts that refuse a symlinked data
# directory must accept that layout and still refuse a link leaving the home.
set -eu
# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=bin/fm-home-dir-lib.sh
. "$ROOT/bin/fm-home-dir-lib.sh"
TMP_ROOT=$(fm_test_tmproot fm-home-data-symlink)
got=

new_home() {  # name link-target
  local home="$TMP_ROOT/$1"
  mkdir -p "$home/state" "$home/config" "$home/projects" "$2"
  ln -s "$2" "$home/data"
  printf '# Backlog\n\n## Queued\n' > "$2/backlog.md"
  printf '%s\n' "$home"
}

run_in() {  # home command...
  local home=$1; shift
  env -u FM_DATA_OVERRIDE -u FM_STATE_OVERRIDE -u FM_CONFIG_OVERRIDE \
    FM_HOME="$home" FM_ROOT_OVERRIDE="$ROOT" "$@"
}

home=$(new_home inside "$TMP_ROOT/inside/data.noindex")
real=$(cd -P "$home/data.noindex" && pwd -P)
fm_home_resolve_dir_to got "$home/data" "$home"
[ "$got" = "$real" ] || fail "in-home data symlink did not resolve: $got"
fm_home_resolve_dir_to got "$home/state" "$home"
[ "$got" = "$home/state" ] || fail 'plain directory changed'
outside=$(new_home outside "$TMP_ROOT/elsewhere")
fm_home_resolve_dir_to got "$outside/data" "$outside"
[ "$got" = "$outside/data" ] || fail 'data symlink leaving the home was resolved'
pass 'resolver accepts only an in-home data symlink'

url=https://github.com/o/r/pull/1
run_in "$home" bash "$ROOT/bin/fm-contributions.sh" enroll t1 "$url" >/dev/null 2>"$TMP_ROOT/err" \
  || fail "contributions refused the in-home data symlink: $(cat "$TMP_ROOT/err")"
[ -f "$home/data.noindex/t1/contributions.json" ] || fail 'enrollment did not land in the link target'
run_in "$home" bash "$ROOT/bin/fm-contributions.sh" owned | jq -e --arg url "$url" 'any(.[]; .url == $url)' >/dev/null \
  || fail 'owned did not read records through the data symlink'
if run_in "$outside" bash "$ROOT/bin/fm-contributions.sh" enroll t1 "$url" >/dev/null 2>"$TMP_ROOT/err"; then
  fail 'contributions accepted a data symlink leaving the home'
fi
grep -q 'data directory unavailable' "$TMP_ROOT/err" || fail "unexpected refusal: $(cat "$TMP_ROOT/err")"
pass 'contributions accepts data -> data.noindex and refuses an outside link'

state_surface() {  # home
  printf '%s\n' "$$" > "$1/state/.lock"
  jq -n --arg owner "$$" --argjson now "$(date +%s)" '{surface:"pi",owner:$owner,epoch:$now}' \
    > "$1/state/.pr-follow-surface"
  touch "$1/config/pr-follow"
}
mkdir -p "$TMP_ROOT/tools"
cat > "$TMP_ROOT/tools/gh" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *'--json state --jq .state') echo OPEN ;;
  *) echo '{"state":"OPEN","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","reviewDecision":"","statusCheckRollup":[]}' ;;
esac
SH
chmod +x "$TMP_ROOT/tools/gh"
state_surface "$home"
PATH="$TMP_ROOT/tools:$PATH" run_in "$home" bash "$ROOT/bin/fm-pr-follow.sh" add "$url" --requested 'Follow it' \
  >/dev/null 2>"$TMP_ROOT/err" || fail "pr-follow refused the in-home data symlink: $(cat "$TMP_ROOT/err")"
[ -f "$home/data.noindex/pr-follows.json" ] || fail 'follow did not land in the link target'
state_surface "$outside"
if PATH="$TMP_ROOT/tools:$PATH" run_in "$outside" bash "$ROOT/bin/fm-pr-follow.sh" add "$url" --requested 'Follow it' \
  >/dev/null 2>"$TMP_ROOT/err"; then
  fail 'pr-follow accepted a data symlink leaving the home'
fi
pass 'pr-follow accepts data -> data.noindex and refuses an outside link'
