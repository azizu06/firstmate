#!/usr/bin/env bash
set -eu

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=tests/t3-fake-lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/t3-fake-lib.sh"

command -v node >/dev/null 2>&1 || { echo 'skip: node absent'; exit 0; }
TMP_ROOT=$(fm_test_tmproot fm-plan-failover)
trap 't3_fake_stop; fm_test_cleanup' EXIT
t3_fake_start "$TMP_ROOT/server"
CLI="$ROOT/bin/fm-plan-failover.mjs"
POLICY="$TMP_ROOT/policy"
cat > "$POLICY" <<'JS'
#!/usr/bin/env node
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const dir = input.binding.home;
const scenario = JSON.parse(fs.readFileSync(dir + "/policy.json", "utf8"));
const clock = Math.floor(Date.now() / 1000);
const quota = Object.entries(scenario.quota).map(([lane, status]) => ({
  lane, status, included: lane !== scenario.priced,
  observedAt: clock - (lane === scenario.stale ? 1000 : 0),
}));
if (scenario.duplicate) quota.push(quota[0]);
const answer = { version: 1, checkpoint: input.checkpoint.key, observedAt: clock,
  safe: !scenario.hold, replaySafeRunId: scenario.replay ? input.checkpoint.latestRunId : null, quota };
fs.writeFileSync(dir + "/policy-entered", "");
setTimeout(() => console.log(JSON.stringify(answer)), scenario.delay ?? 0);
JS
chmod +x "$POLICY"

fresh() {
  CASE_HOME="$TMP_ROOT/$1"
  mkdir -p "$CASE_HOME/config"
  CASE_HOME=$(cd "$CASE_HOME" && pwd -P)
  CONFIG="$CASE_HOME/config/t3-plan-failover.json"
  t3_fake_case "$CASE_HOME"
  t3_fake_credential "$CASE_HOME/config/t3code-token"
  CASE_HOME=$CASE_HOME t3_fake_set '
    w.projects = [{id:"project",workspaceRoot:process.env.CASE_HOME}];
    w.threads = {thread: {threadId:"thread",projectId:"project",worktreePath:null,branch:null,
      status:"failed",runtimeMode:"full-access",interactionMode:"default",archived:false,settled:false,snoozed:false,
      pendingRequestCount:0,activeRunId:null,latestRunId:"fixture-run",providerInstanceId:"codex",model:"gpt-6-luna",
      runs:[{runId:"fixture-run",status:"failed"}],items:[]}};'
  jq -n --arg home "$CASE_HOME" --arg command "$POLICY" '{
    version:1,mode:"apply",initialLane:"primary",allowContinuation:true,
    binding:{backend:"t3code",role:"fixture",home:$home,generation:1,environmentId:"env-fake-1",projectId:"project",
      threadId:"thread",branch:null,runtimeMode:"full-access",interactionMode:"default"},
    lanes:[{id:"primary",driverKind:"codex",selection:{instanceId:"codex",model:"gpt-6-luna"}},
      {id:"alternate",driverKind:"claudeAgent",selection:{instanceId:"claudeAgent",model:"claude-sonnet-5-5",
        options:[{id:"effort",value:"low"}]}}],
    policyCommand:[$command]}' > "$CONFIG"
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"replay":true}'
}

quota() { printf '%s\n' "$1" > "$CASE_HOME/policy.json"; }

setting() {
  jq "$1" "$CONFIG" > "$CONFIG.tmp"
  mv "$CONFIG.tmp" "$CONFIG"
}

run() {
  FM_HOME="$CASE_HOME" FM_CONFIG_OVERRIDE="$CASE_HOME/config" FM_STATE_OVERRIDE="$CASE_HOME/state" "$CLI" "$1"
}

expect() {
  local result
  result=$(run "$1")
  if ! jq -e "$2" >/dev/null <<< "$result"; then fail "$1 expected $2, got $result"; fi
}

writes() {
  jq -s '[.[] | select(.tool == "t3_thread_send" or (.tool == "t3_thread_configure" and .arguments.modelSelection))] | length' "$T3_FAKE_LOG"
}


test_policy_eligibility() {
  fresh quota
  quota '{"quota":{"primary":"available","alternate":"available"}}'
  expect tick '.outcome == "healthy"'
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"stale":"primary"}'
  expect tick '.reason == "quota-unknown" and .newIncident'
  expect tick '.reason == "quota-unknown" and (.newIncident | not)'
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"stale":"alternate"}'
  expect tick '.reason == "no-eligible-lane" and (.newIncident | not)'
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"priced":"alternate"}'
  expect tick '.reason == "no-eligible-lane"'
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"duplicate":true}'
  expect tick '.reason == "ambiguous-quota"'
  assert_equals "0" "$(writes)" "unknown, stale, priced and ambiguous evidence did not write"
  quota '{"quota":{"primary":"exhausted","alternate":"available"}}'
  setting '.mode = "report"'
  expect tick '.outcome == "would-switch" and .lane == "alternate"'
  assert_equals "0" "$(writes)" "report-only mode did not write"
  setting '.mode = "apply"'
  expect tick '.outcome == "configured"'
  assert_equals "1" "$(writes)" "one switch"
  quota '{"quota":{"primary":"available","alternate":"available"}}'
  setting '.returnToPreferred = true | .cooldownSeconds = 1 | .switchBudget = 1'
  setting '.cooldownSeconds = 300'
  expect tick '.outcome == "cooldown"'
  assert_equals "1" "$(writes)" "cooldown held"
  setting '.cooldownSeconds = 1'
  sleep 1
  expect tick '.reason == "switch-budget"'
  assert_equals "1" "$(writes)" "rolling switch budget held"
  pass 'quota eligibility, report mode, cooldown and switch budget'
}

test_configure_reconciliation() {
  fresh configure-drop
  t3_fake_set 'w.dropReplyTools = {t3_thread_configure:1}'
  expect tick '.reason == "configure-unconfirmed" and .newIncident'
  expect status '.pending == "configure"'
  t3_fake_set 'w.dropTools = {t3_thread_read:1}'
  expect tick '.reason == "observation-unavailable" and (.newIncident | not)'
  expect tick '.outcome == "configured"'
  assert_equals "1" "$(writes)" "lost configure reply reconciled without repeating configure"
  expect status '.pending == "ready"'
  expect hold '.outcome == "held"'
  expect tick '.outcome == "held"'
  expect resume '.outcome == "resumed"'
  expect tick '.outcome == "continuation-accepted"'
  assert_equals "2" "$(writes)" "one continuation after operator resumed"
  pass 'configure commit-then-drop, hold and resume'
}

test_reauth_reconciliation() {
  fresh send-drop
  expect tick '.outcome == "configured"'
  t3_fake_set 'w.dropReplyTools = {t3_thread_send:1}'
  expect tick '.reason == "continuation-unconfirmed"'
  expect status '.pending == "send"'
  t3_fake_set 'w.tokens = []'
  expect tick '.reason == "credential-rejected" and (.newIncident | not)'
  t3_fake_credential "$CASE_HOME/config/t3code-token"
  expect tick '.outcome == "continuation-reconciled"'
  assert_equals "2" "$(writes)" "reauthentication did not replay a committed send"
  pass 'continuation commit-then-drop and reauthentication'
}

test_uncertain_send() {
  fresh unconfirmed
  expect tick '.outcome == "configured"'
  t3_fake_set 'w.dropTools = {t3_thread_send:1}'
  expect tick '.reason == "continuation-unconfirmed" and .newIncident'
  expect tick '.reason == "continuation-unconfirmed" and (.newIncident | not)'
  expect status '.pending == "send"'
  assert_equals "2" "$(writes)" "missing activity never proved non-delivery"
  pass 'unknown send remains held without replay'
}

test_resume_budget() {
  fresh budget
  setting '.resumeBudget = 0'
  expect tick '.outcome == "configured"'
  expect tick '.reason == "resume-budget"'
  assert_equals "1" "$(writes)" "zero resume budget held"
  expect status '.pending == null'
  pass 'continuation budget'
}

test_checkpoint_guards() {
  fresh checkpoint
  t3_fake_set 'w.threads.thread.pendingRequestCount = 1'
  expect tick '.reason == "checkpoint-held"'
  t3_fake_set 'w.threads.thread.pendingRequestCount = 0'
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"hold":true}'
  expect tick '.reason == "policy-hold"'
  t3_fake_set 'w.threads.thread.runtimeMode = "approval-required"'
  expect tick '.reason == "binding-drift"'
  assert_equals "0" "$(writes)" "person, policy and permission holds blocked writes"
  pass 'pending requests, policy hold and binding drift'
}

test_concurrent_writer() {
  fresh writer
  quota '{"quota":{"primary":"exhausted","alternate":"available"},"delay":1200}'
  run tick > "$CASE_HOME/writer-result" &
  writer=$!
  for _ in $(seq 1 100); do
    [ ! -f "$CASE_HOME/policy-entered" ] || break
    sleep 0.02
  done
  [ -f "$CASE_HOME/policy-entered" ] || fail 'first writer never entered policy'
  expect tick '.outcome == "writer-busy"'
  expect hold '.outcome == "writer-busy"'
  wait "$writer"
  jq -e '.outcome == "configured"' "$CASE_HOME/writer-result" >/dev/null || fail 'winning writer did not configure'
  assert_equals "1" "$(writes)" "concurrent writer did not mutate"
  pass 'competing tick and hold share one writer'
}

test_away_binding_requires_the_same_owner_and_an_unfrozen_queue() {
  local result state driver lease
  fresh away-same-thread
  git -C "$CASE_HOME" init -qb fixture
  git -C "$CASE_HOME" -c user.name=fixture -c user.email=fixture@example.invalid commit --allow-empty -qm fixture
  lease=$(git -C "$CASE_HOME" rev-parse --absolute-git-dir)
  t3_fake_set 'Object.assign(w.threads.thread, {status:"idle",latestRunId:null,runs:[],branch:"fixture"});'
  setting '.binding.branch = "fixture"'
  state="$CASE_HOME/state"
  driver="$CASE_HOME/service"
  mkdir -p "$state"
  cat > "$driver" <<'SH'
#!/usr/bin/env bash
[ "$1" = status ] || exit 1
jq -n --arg unit "$2" --arg home "$3" --arg episode "$4" '
  {$unit,$home,$episode,state:"stopped",restart:"disarmed",pid:null,identity:null}'
SH
  chmod +x "$driver"
  jq -n --arg cwd "$CASE_HOME" --arg driver "$driver" '{
    version:1,backend:"t3code",$cwd,$driver,unit:"fixture.away",environment:"env-fake-1",project:"project",
    thread:"thread",instance:"codex",logicalId:"fixture",generation:1
  }' > "$CASE_HOME/config/t3-away-service.json"
  jq --arg config "$CASE_HOME/config" --arg lease "$lease" '. + {
    home:.cwd,$config,$lease,branch:"fixture",posture:"1",phase:"away",attempts:1,
    episode:"11111111-1111-1111-1111-111111111111"
  }' "$CASE_HOME/config/t3-away-service.json" > "$state/.afk-service"
  printf 'away\n1\n' > "$state/.afk"
  cp "$state/.afk-service" "$CASE_HOME/owner"
  jq '.generation += 1' "$CASE_HOME/owner" > "$state/.afk-service"
  expect tick '.reason == "away-ownership-unproved"'
  mv "$CASE_HOME/owner" "$state/.afk-service"
  printf 'unconfirmed digest\n' > "$state/.subsuper-escalations.frozen"
  expect tick '.reason == "away-delivery-pending"'
  assert_equals 0 "$(writes)" "ambiguous ownership and a frozen digest must both block the switch"
  rm "$state/.subsuper-escalations.frozen"
  result=$(FM_HOME="$CASE_HOME" "$ROOT/bin/fm-afk-launch.sh" status-service)
  jq -e '.binding == "verified" and .instance == "codex"' <<< "$result" >/dev/null ||
    fail "original Codex binding did not verify: $result"
  expect tick '.outcome == "configured"'
  assert_equals 1 "$(writes)" "the switch must configure the same thread once"
  result=$(FM_HOME="$CASE_HOME" "$ROOT/bin/fm-afk-launch.sh" status-service)
  jq -e '.binding == "verified" and .instance == "claudeAgent" and .episode.generation == 1' <<< "$result" >/dev/null ||
    fail "verified switch did not rebind the same episode: $result"
  pass 'a settled away episode follows one verified provider switch after ownership and frozen-delivery checks'
}

fm_test_run test_policy_eligibility \
  test_configure_reconciliation \
  test_reauth_reconciliation \
  test_uncertain_send \
  test_resume_budget \
  test_checkpoint_guards \
  test_concurrent_writer \
  test_away_binding_requires_the_same_owner_and_an_unfrozen_queue
