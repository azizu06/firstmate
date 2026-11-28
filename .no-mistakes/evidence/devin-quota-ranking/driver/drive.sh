#!/usr/bin/env bash
# Drives the real bin/fm-dispatch-resolve.sh against a disposable lab FM_HOME,
# a localhost System One emulator, and a synthetic quota-axi snapshot.
set -u
WT=$1 SCR=$2 OUT=$3
LAB=$(mktemp -d "${TMPDIR:-/tmp}/fm-lab.XXXXXX")
"$WT/bin/fm-lab-home.sh" create "$LAB" >/dev/null || { echo "lab create failed"; exit 1; }
export LAB_RESP="$SCR/resp.json" LAB_REQLOG="$LAB/server-requests.log" LAB_PORTFILE="$LAB/port" LAB_QUOTA_CALLS="$LAB/quota-calls.log"
cat > "$LAB_RESP" <<'JSON'
{ "model": "jev-1.13.0",
  "answers": { "rule": { "type": "choice", "choice": "rule_1", "confidence": 0.9,
    "probabilities": { "rule_1": 0.9, "default": 0.1 } } },
  "usage": { "input_tokens": 10, "output_tokens": 4 } }
JSON
python3 -I "$SCR/server.py" & SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null; rm -rf "$LAB"' EXIT
for _ in $(seq 50); do [ -s "$LAB_PORTFILE" ] && break; sleep 0.1; done
PORT=$(cat "$LAB_PORTFILE")
mkdir -p "$LAB/data/devin-task"
BRIEF="$LAB/data/devin-task/brief.md"
printf '# Task\n## Captain'"'"'s intent\nDevin work on the pager.\n' > "$BRIEF"

snapshot() {  # <devin included_quota pct> <runway> <spendPriority|null> [extra devin rows json]
  local pct=$1 run=$2 sp=$3 extra=${4:-}
  local sel; [ "$sp" = null ] && sel='{}' || sel="{\"spendPriority\":$sp}"
  cat <<JSON
{ "generatedAt": "2030-01-01T00:00:00Z", "schemaVersion": 5, "providers": [
  { "provider": "claude", "state": { "status": "fresh" }, "quotaSemantics": { "status": "known", "effectiveAvailability": [
    { "scope": "all_models", "status": "known", "effectivePercentRemaining": 79, "runway": { "status": "projected_exhaustion" }, "selection": { "spendPriority": -0.4627 } } ] } },
  { "provider": "codex", "state": { "status": "fresh" }, "quotaSemantics": { "status": "known", "effectiveAvailability": [
    { "scope": "all_models", "status": "known", "effectivePercentRemaining": 31, "runway": { "status": "projected_exhaustion" }, "selection": { "spendPriority": -0.1649 } } ] } },
  { "provider": "devin", "state": { "status": "fresh" }, "quotaSemantics": { "status": "known", "effectiveAvailability": [
    { "scope": "included_quota", "status": "known", "effectivePercentRemaining": $pct, "runway": { "status": "$run" }, "selection": $sel }$extra ] } }
] }
JSON
}

PRICED='fusion-claude-fable-5-1-high-sidekick-swe-2-medium'
run_case() {  # <name> <rules json> <snapshot file>
  local name=$1 rules=$2 snap=$3
  printf '%s\n' "$rules" > "$LAB/config/crew-dispatch.json"
  : > "$LAB_QUOTA_CALLS"; : > "$LAB_REQLOG"
  export LAB_QUOTA_SNAPSHOT=$snap
  local out err code
  out=$(env -u NO_MISTAKES_GATE -u FM_GATE_REFUSE_BYPASS -u FM_ROOT_OVERRIDE -u FM_STATE_OVERRIDE -u FM_DATA_OVERRIDE \
        -u FM_CONFIG_OVERRIDE -u FM_PROJECTS_OVERRIDE -u OPENROUTER_API_KEY -u OPENAI_API_KEY -u FM_DISPATCH_PROVIDER \
        -u FM_DISPATCH_MODEL -u FM_DISPATCH_BASE_URL -u FM_DISPATCH_API_KEY \
        FM_HOME="$LAB" TYPESAFE_API_KEY=lab-dummy-key TYPESAFE_BASE="http://127.0.0.1:$PORT" PATH="$SCR/bin:$PATH" \
        "$WT/bin/fm-dispatch-resolve.sh" "$BRIEF" 2>"$LAB/err"); code=$?
  err=$(cat "$LAB/err")
  {
    printf '=== %s ===\n' "$name"
    printf '$ FM_HOME=<lab> TYPESAFE_BASE=http://127.0.0.1:<port> bin/fm-dispatch-resolve.sh <lab>/data/devin-task/brief.md\n'
    printf -- '--- rules (config/crew-dispatch.json):\n%s\n' "$(jq -c . "$LAB/config/crew-dispatch.json")"
    printf -- '--- devin quota rows: %s\n' "$(jq -c '.providers[]|select(.provider=="devin")|.quotaSemantics.effectiveAvailability' "$snap")"
    printf -- '--- exit: %s\n--- stdout:\n%s\n' "$code" "$out"
    [ -n "$err" ] && printf -- '--- stderr:\n%s\n' "$err"
    printf -- '--- quota-axi calls: %s\n' "$(wc -l < "$LAB_QUOTA_CALLS" | tr -d ' ')"
    printf -- '--- classifier POSTs: %s\n' "$(wc -l < "$LAB_REQLOG" | tr -d ' ')"
    printf -- '--- task record data/devin-task/dispatch-resolution.json:\n%s\n\n' "$(cat "$LAB/data/devin-task/dispatch-resolution.json" 2>/dev/null || echo '<absent>')"
  } >> "$OUT"
}

snapshot 100 through_reset 12.9 > "$LAB/q-healthy.json"
snapshot 0 exhausted_now null > "$LAB/q-exhausted.json"
snapshot 0 exhausted_now null ',{ "scope": "credits", "status": "known", "effectivePercentRemaining": 100, "runway": { "status": "through_reset" }, "selection": { "spendPriority": 50 } }' > "$LAB/q-credits.json"

R_MIX=$(jq -nc --arg p "$PRICED" '{rules:[{when:"Devin work.",use:[{harness:"devin",model:"swe-2-medium"},{harness:"devin"},{harness:"devin",model:$p},{harness:"claude",model:"sonnet",effort:"high"}]}]}')
run_case "S1 priced Devin line wins on a healthy included window -> escalate" "$R_MIX" "$LAB/q-healthy.json"
run_case "S2 exhausted included window: Free and modelless stay eligible, priced vetoed, claude clears" "$R_MIX" "$LAB/q-exhausted.json"
for m in acme/swe-2-max SWE-2-MAX Swe-2-Medium swe-2-max; do
  run_case "S3 model id '$m' vs exact Free ids" "$(jq -nc --arg m "$m" '{rules:[{when:"Devin work.",use:[{harness:"devin",model:$m},{harness:"claude",model:"sonnet",effort:"high"}]}]}')" "$LAB/q-healthy.json"
done
run_case "S4a shared_quota: priced Devin line declared first -> escalate, no quota-axi call" "$(jq -nc --arg p "$PRICED" '{shared_quota:true,rules:[{when:"Devin work.",use:[{harness:"devin",model:$p},{harness:"devin",model:"swe-2-medium"},{harness:"claude",model:"sonnet"}]}]}')" "$LAB/q-healthy.json"
run_case "S4b shared_quota: Free Devin line declared first -> clear devin swe-2-medium" "$(jq -nc --arg p "$PRICED" '{shared_quota:true,rules:[{when:"Devin work.",use:[{harness:"devin",model:"swe-2-medium"},{harness:"devin",model:$p},{harness:"claude",model:"sonnet"}]}]}')" "$LAB/q-healthy.json"
run_case "S4c shared_quota: case-variant SWE-2-HIGH declared first -> escalate" "$(jq -nc '{shared_quota:true,rules:[{when:"Devin work.",use:[{harness:"devin",model:"SWE-2-HIGH"},{harness:"claude",model:"sonnet"}]}]}')" "$LAB/q-healthy.json"
run_case "S5 credits headroom never counts as included_quota headroom" "$(jq -nc --arg p "$PRICED" '{rules:[{when:"Devin work.",use:[{harness:"devin",model:$p},{harness:"claude",model:"sonnet",effort:"high"}]}]}')" "$LAB/q-credits.json"
run_case "S6a explicit provider codex on a priced devin profile wins over the map; gate still escalates" "$(jq -nc --arg p "$PRICED" '{rules:[{when:"Devin work.",use:[{harness:"devin",model:$p,provider:"codex"},{harness:"claude",model:"sonnet",effort:"high"}]}]}')" "$LAB/q-healthy.json"
run_case "S6b explicit provider codex on a Free devin profile ranks on codex and clears" "$(jq -nc '{rules:[{when:"Devin work.",use:[{harness:"devin",model:"swe-2-medium",provider:"codex"},{harness:"claude",model:"sonnet",effort:"high"}]}]}')" "$LAB/q-healthy.json"
run_case "S6c pi lane declaring provider devin gets no included_quota row" "$(jq -nc --arg p "devin/$PRICED" '{rules:[{when:"Devin work.",use:[{harness:"pi",model:$p,provider:"devin"},{harness:"claude",model:"sonnet",effort:"high"}]}]}')" "$LAB/q-healthy.json"
echo "lab=$LAB done"
