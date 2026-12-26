#!/usr/bin/env bash

fm_afk_service_paths() {
  FM_AFK_SERVICE_HOME=$(cd "$FM_HOME" && pwd -P) || return 1
  FM_AFK_SERVICE_STATE="$FM_AFK_SERVICE_HOME/state"
  FM_AFK_SERVICE_RECORD="$FM_AFK_SERVICE_STATE/.afk-service"
  FM_AFK_SERVICE_READY="$FM_AFK_SERVICE_STATE/.afk-service-ready"
}

fm_afk_service_with_binding_lock() {
  local lock="$FM_AFK_SERVICE_STATE/.afk-service-binding.lock" result=0
  fm_lock_try_acquire "$lock" || return 1
  "$@" || result=$?
  fm_lock_release "$lock" || return 1
  return "$result"
}

fm_afk_service_write() {
  local file=$1 value=$2 pending
  pending=$(mktemp "$file.XXXXXX") || return 1
  if ! printf '%s\n' "$value" > "$pending" || ! mv -f "$pending" "$file"; then
    rm -f "$pending"
    return 1
  fi
}

fm_afk_service_load() {
  FM_AFK_SERVICE=$(jq -ce --arg home "$FM_AFK_SERVICE_HOME" '
    select(.version == 1 and .home == $home and .backend == "t3code"
      and (.phase | IN("starting","away","stopping","returning"))
      and (.episode | type == "string" and test("^[0-9a-f-]{36}$"))
      and (.attempts | IN(1,2,3)))' "$FM_AFK_SERVICE_RECORD") || return 1
  FM_AFK_SERVICE_EPISODE=$(jq -er .episode <<< "$FM_AFK_SERVICE")
  FM_AFK_SERVICE_TARGET=$(jq -er .thread <<< "$FM_AFK_SERVICE")
}

fm_afk_service_transition() {
  local next
  next=$(jq -ce --arg phase "$1" '.phase = $phase' <<< "$FM_AFK_SERVICE") || return 1
  fm_afk_service_write "$FM_AFK_SERVICE_RECORD" "$next" && fm_afk_service_load
}

fm_afk_service_instance() {
  local journal="$FM_AFK_SERVICE_STATE/plan-failover.json" owner
  if [ ! -e "$journal" ] && [ ! -L "$journal" ]; then
    jq -er '.instance' <<< "$FM_AFK_SERVICE"
    return
  fi
  owner=$(fm_afk_service_binding) || return 1
  jq -esr --argjson owner "$owner" '
    select(length == 1) | .[0]
    | select(.version == 1 and (.binding | type == "object"))
    | (.binding | .backend == $owner.backend and .environmentId == $owner.environment and .threadId == $owner.thread) as $sameThread
    | select(($sameThread and (.pending.phase | IN("configure","send"))) | not)
    | if .away.owner.episode == $owner.episode then
        select($sameThread and .binding.home == $owner.home and .binding.role == $owner.logicalId
          and .binding.projectId == $owner.project and .binding.generation == $owner.generation
          and .away.owner == $owner and .away.instance == .current.instanceId)
        | .away.instance
      else $owner.instance end
    | select(type == "string" and length > 0)' "$journal"
}

fm_afk_service_verify_binding() {
  local status project read expected path branch lease root credential thread_branch
  FM_AFK_SERVICE_INSTANCE=$(fm_afk_service_instance) || return 1
  fm_backend_source t3code || return 1
  credential=$(jq -er .config <<< "$FM_AFK_SERVICE") || return 1
  expected=$(jq -er .environment <<< "$FM_AFK_SERVICE") || return 1
  status=$(FM_CONFIG_OVERRIDE="$credential" fm_backend_t3code_mcp status 2>/dev/null) || return 1
  jq -e --arg env "$expected" '.ok == true and .environmentId == $env' <<< "$status" >/dev/null || return 1
  project=$(jq -er .project <<< "$FM_AFK_SERVICE") || return 1
  read=$(FM_CONFIG_OVERRIDE="$credential" fm_backend_t3code_mcp read --thread "$FM_AFK_SERVICE_TARGET") || return 1
  jq -e --arg id "$FM_AFK_SERVICE_TARGET" --arg project "$project" --arg instance "$FM_AFK_SERVICE_INSTANCE" '
    .ok == true and (.thread | .threadId == $id and .projectId == $project
      and .providerInstanceId == $instance and .archived == false and .archivedAt == null
      and (.pendingRequestCount | type == "number" and . >= 0)
      and (.status | IN("idle","completed","interrupted","cancelled","rolled_back","preparing","queued","starting","running","waiting"))) ' <<< "$read" >/dev/null || return 1
  path=$(jq -r '.thread.worktreePath // empty' <<< "$read") || return 1
  thread_branch=$(jq -r '.thread.branch // empty' <<< "$read") || return 1
  if [ -z "$path" ]; then
    root=$(FM_CONFIG_OVERRIDE="$credential" fm_backend_t3code_mcp project-read --project "$project") || return 1
    path=$(jq -er '.project.workspaceRoot' <<< "$root") || return 1
  fi
  path=$(cd "$path" && pwd -P) || return 1
  [ "$path" = "$(jq -er .cwd <<< "$FM_AFK_SERVICE")" ] || return 1
  branch=$(git -C "$path" symbolic-ref --quiet --short HEAD) || return 1
  lease=$(git -C "$path" rev-parse --absolute-git-dir) || return 1
  [ "$branch" = "$(jq -er .branch <<< "$FM_AFK_SERVICE")" ] &&
    { [ -z "$thread_branch" ] || [ "$thread_branch" = "$branch" ]; } &&
    [ "$lease" = "$(jq -er .lease <<< "$FM_AFK_SERVICE")" ] || return 1
  if [ "${1:-}" = settled ]; then
    jq -e '.thread | .pendingRequestCount == 0 and .activeRunId == null
      and (.status | IN("idle","completed","interrupted","cancelled","rolled_back"))' <<< "$read" >/dev/null
  fi
}

fm_afk_service_driver() {
  local driver unit
  driver=$(jq -er '.driver | select(startswith("/"))' <<< "$FM_AFK_SERVICE") || return 1
  unit=$(jq -er .unit <<< "$FM_AFK_SERVICE") || return 1
  fm_run_timed 15 "$driver" "$1" "$unit" "$FM_AFK_SERVICE_HOME" "$FM_AFK_SERVICE_EPISODE" "${@:2}"
}

fm_afk_service_status() {
  local unit
  unit=$(jq -er .unit <<< "$FM_AFK_SERVICE") || return 1
  FM_AFK_SERVICE_STATUS=$(fm_afk_service_driver status) || return 1
  jq -e --arg unit "$unit" --arg home "$FM_AFK_SERVICE_HOME" --arg episode "$FM_AFK_SERVICE_EPISODE" '
    .unit == $unit and .home == $home and .episode == $episode and
    ((.state == "stopped" and .restart == "disarmed" and .pid == null and .identity == null) or
     (.state == "running" and .restart == "disarmed" and
       (.pid | type == "number" and . > 1 and floor == .) and (.identity | type == "string" and length > 0)))'     <<< "$FM_AFK_SERVICE_STATUS" >/dev/null
}

fm_afk_service_process() {
  local pid identity
  pid=$(jq -er .pid <<< "$FM_AFK_SERVICE_STATUS") || return 1
  identity=$(jq -er .identity <<< "$FM_AFK_SERVICE_STATUS") || return 1
  [ "$pid" = "$(cat "$FM_AFK_SERVICE_STATE/.supervise-daemon.lock/pid" 2>/dev/null)" ] &&
    [ "$identity" = "$(cat "$FM_AFK_SERVICE_STATE/.supervise-daemon.lock/pid-identity" 2>/dev/null)" ] &&
    [ "$identity" = "$(fm_pid_identity "$pid" 2>/dev/null)" ]
}

fm_afk_service_gone() {
  local pid started owner
  local lock="$FM_AFK_SERVICE_STATE/.supervise-daemon.lock"
  [ ! -e "$lock" ] && [ ! -L "$lock" ] && return 0
  if [ -L "$lock" ]; then
    owner=$(fm_lock_link_owner "$lock") || return 1
    case "$owner" in "$lock".owner.*) ;; *) return 1 ;; esac
  fi
  [ -d "$lock" ] || return 1
  pid=$(cat "$lock/pid") || return 1
  started=$(cat "$lock/pid-start" 2>/dev/null || true)
  fm_afk_service_identity_gone "$pid" "$started"
}

fm_afk_service_ready_process_gone() {
  local pid started
  [ -e "$FM_AFK_SERVICE_READY" ] || return 0
  pid=$(jq -er .pid "$FM_AFK_SERVICE_READY") && started=$(jq -er .started "$FM_AFK_SERVICE_READY") || return 1
  fm_afk_service_identity_gone "$pid" "$started"
}

fm_afk_service_identity_gone() {
  local pid=$1 started=$2 current
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$pid" -gt 1 ] || return 1
  if current=$(fm_pid_start_time "$pid" 2>/dev/null) && [ -n "$current" ]; then
    [ -n "$started" ] && [ "$current" != "$started" ]
  else
    ! kill -0 "$pid" 2>/dev/null && [ -z "$(ps -p "$pid" -o pid= 2>/dev/null)" ]
  fi
}

fm_afk_service_admit() {
  local episode=$1
  fm_afk_service_paths && fm_afk_service_load || return 1
  [ "$episode" = "$FM_AFK_SERVICE_EPISODE" ] &&
    [ "$(jq -r .phase <<< "$FM_AFK_SERVICE")" = starting ] &&
    [ -f "$FM_AFK_SERVICE_STATE/.afk" ] &&
    [ ! -e "$FM_AFK_SERVICE_STATE/.supervision-host" ] &&
    fm_afk_service_verify_binding
}

fm_afk_service_binding() {
  jq -cS 'del(.phase,.attempts,.stopOwner)' <<< "$FM_AFK_SERVICE"
}

fm_afk_service_auth() {
  local path
  path=$(fm_backend_t3code_token_file) || return 1
  node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
  ' "$path"
}

fm_afk_service_can_send() {
  local phase expected
  fm_afk_service_load || return 1
  phase=$(jq -er .phase <<< "$FM_AFK_SERVICE") || return 1
  expected=$(jq -er .config <<< "$FM_AFK_SERVICE") || return 1
  [ "$FM_AFK_SERVICE_BINDING" = "$(fm_afk_service_binding)" ] &&
    [ ! -e "$FM_AFK_SERVICE_STATE/.supervision-host" ] &&
    [ "$FM_AFK_SERVICE_EPISODE" = "$FM_AFK_SERVICE_RUN" ] &&
    [ "$FM_AFK_SERVICE_TARGET" = "$FM_SUPERVISOR_TARGET" ] &&
    [ "$expected" = "$FM_CONFIG_OVERRIDE" ] &&
    { { [ "$phase" = away ] && [ ! -e "$FM_AFK_SERVICE_STATE/.afk-return-catchup" ]; } ||
      { [ "$phase" = stopping ] && [ "${FM_AFK_SERVICE_FINAL_FLUSH:-0}" = 1 ]; }; } &&
    [ "$$" = "$(cat "$FM_AFK_SERVICE_STATE/.supervise-daemon.lock/pid" 2>/dev/null)" ] &&
    [ "$(fm_pid_identity "$$")" = "$(cat "$FM_AFK_SERVICE_STATE/.supervise-daemon.lock/pid-identity" 2>/dev/null)" ] &&
    fm_afk_service_verify_binding settled
}
