#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { gate, McpSession, readCredential } from "./fm-t3-mcp.mjs";
import { configOf, policy, required, same, selection, string, validateLane, verifyProject, whole } from "./fm-plan-policy.mjs";

const bin = path.dirname(fileURLToPath(import.meta.url));
const terminal = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const waitFlags = ["waitingForInput", "readOnly", "blockedOnThreadWait"];
const hardFlags = ["archived", "settled", "snoozed"];
const now = () => Math.floor(Date.now() / 1000);
const parse = (file) => JSON.parse(readFileSync(file, "utf8"));
const optional = (read) => {
  try {
    return read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
};
const tokenPath = (dir) => path.join(dir, "t3code-token");

function persist(file, state) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(state) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  const dir = openSync(path.dirname(file), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

async function lock(dir, role, awayDir, run) {
  const locks = [path.join(dir, ".plan-failover.lock"), path.join(dir, `.control-${role}.lock`)];
  if (awayDir) locks.push(path.join(awayDir, ".afk-service-binding.lock"));
  const keeper = spawn("bash", [path.join(bin, "fm-plan-failover-lock.sh"), dir, role, awayDir], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  keeper.stdin.on("error", () => {});
  const closed = new Promise((resolve) => keeper.once("close", resolve));
  const ready = await new Promise((resolve, reject) => {
    keeper.once("error", reject);
    keeper.stdout.once("data", (data) => resolve(String(data).trim() === "ready"));
    closed.then(() => resolve(false));
  });
  if (!ready) {
    required(await closed === 3, "lock-failed");
    return { outcome: "writer-busy" };
  }
  const assertOwner = () => {
    const owns = locks.every((lockPath) =>
      optional(() => readFileSync(path.join(lockPath, "pid"), "utf8").trim()) === String(keeper.pid));
    required(keeper.exitCode === null && owns, "writer-lost");
  };
  try {
    return await run(assertOwner);
  } finally {
    keeper.stdin.end();
    await closed;
  }
}

function journal(file, config) {
  const state = optional(() => parse(file));
  if (!state) return { version: 1, binding: config.binding,
    current: config.lanes.find((lane) => lane.id === config.initialLane).selection,
    switches: [], resumes: [], lastResumeRunId: null, held: false, pending: null, incident: null };
  required(state.version === 1 && same(state.binding, config.binding) && selection(state.current) &&
    typeof state.held === "boolean" && [state.switches, state.resumes].every((entries) =>
      Array.isArray(entries) && entries.every((at) => whole(at, 0, now()))) &&
    (state.lastResumeRunId === null || string(state.lastResumeRunId)) &&
    (state.incident === null || (string(state.incident?.id) && string(state.incident.reason))), "journal-drift");
  const p = state.pending;
  required(p === null || (["configure", "ready", "send"].includes(p?.phase) && string(p.id) &&
    selection(p.target) && selection(p.source) && string(p.checkpoint?.key) &&
    (p.checkpoint.latestRunId === null || string(p.checkpoint.latestRunId)) && whole(p.checkpoint.itemCount) &&
    typeof p.resume === "boolean" && (p.phase !== "send" || string(p.message))), "invalid-journal");
  return state;
}

async function snapshot(session, binding, { activity = false, since } = {}) {
  const { threadId } = binding;
  const cfg = await session.call("t3_thread_configure", { threadId });
  const out = await session.call("t3_thread_read", {
    threadId, view: "activity", runLimit: 1, limit: activity ? 100 : 1,
    ...(activity && since > 1 ? { afterPosition: since - 2 } : {}),
  });
  const t = out?.thread;
  const model = selection(cfg?.modelSelection);
  required(t?.threadId === threadId && cfg?.threadId === threadId && t.projectId === binding.projectId &&
    t.relationshipToParent !== "subagent" && !t.worktreePath &&
    (t.branch ?? null) === binding.branch &&
    t.runtimeMode === binding.runtimeMode && cfg.runtimeMode === binding.runtimeMode &&
    t.interactionMode === binding.interactionMode && cfg.interactionMode === binding.interactionMode &&
    model?.instanceId === t.providerInstanceId && model?.model === t.model, "binding-drift");
  required(hardFlags.every((key) => typeof t[key] === "boolean") &&
    waitFlags.every((key) => t[key] == null || typeof t[key] === "boolean") &&
    whole(t.pendingRequestCount) && whole(t.itemCount) &&
    [t.activeRunId, t.latestRunId].every((id) => id === null || string(id)) &&
    Array.isArray(out.recentRuns) &&
    (t.latestRunId === null ? out.recentRuns.length === 0 : out.recentRuns[0]?.runId === t.latestRunId) &&
    (t.pendingBackgroundTasks == null || Array.isArray(t.pendingBackgroundTasks)), "checkpoint-unreadable");
  const checkpoint = {
    selection: model, latestRunId: t.latestRunId, status: t.status, itemCount: t.itemCount,
  };
  checkpoint.key = JSON.stringify(checkpoint);
  const settled = (t.status === "idle" && t.latestRunId === null) ||
    (terminal.has(t.status) && out.recentRuns[0]?.status === t.status);
  const busy = string(t.activeRunId) && t.pendingRequestCount === 0 &&
    !t.archivedAt && !hardFlags.concat(waitFlags).some((key) => t[key]);
  return { checkpoint, busy, safe: settled && t.activeRunId === null && t.pendingRequestCount === 0 &&
    !t.archivedAt && !hardFlags.concat(waitFlags).some((key) => t[key]) &&
    !t.pendingBackgroundTasks?.length, archived: t.archived || Boolean(t.archivedAt), items: out.items };
}

function awayOwner(awayDir, dir, configDir, binding, state) {
  const present = (name) => optional(() => lstatSync(path.join(awayDir, name))) !== null;
  const recordPath = path.join(awayDir, ".afk-service");
  const enrolled = optional(() => lstatSync(path.join(configDir, "t3-away-service.json"))) !== null;
  const record = optional(() => lstatSync(recordPath));
  if (enrolled || record) {
    required(realpathSync(dir) === realpathSync(awayDir), "away-ownership-unproved");
  }
  if (!record) {
    required(!present(".afk-service-handover") && !present(".subsuper-escalations.frozen-service"), "away-delivery-pending");
    return null;
  }
  required(record.isFile(), "away-ownership-unproved");
  const { phase, attempts, stopOwner, ...owner } = parse(recordPath);
  const { home, cwd, branch, lease, config, episode, posture, ...enrollment } = owner;
  required(phase === "away" && whole(attempts, 1, 3) && stopOwner === undefined && present(".afk") &&
    !present(".supervision-host") && !present(".afk-return-catchup") && !present(".afk-service-handover"),
    "away-ownership-unproved");
  required(enrollment.version === 1 && enrollment.backend === binding.backend && home === binding.home &&
    cwd === home && config === realpathSync(configDir) && /^[0-9a-f-]{36}$/.test(episode) && string(posture) &&
    enrollment.environment === binding.environmentId && enrollment.project === binding.projectId &&
    enrollment.thread === binding.threadId && enrollment.logicalId === binding.role &&
    enrollment.generation === binding.generation && (binding.branch === null || branch === binding.branch),
    "away-ownership-unproved");
  const configured = optional(() => parse(path.join(config, "t3-away-service.json")));
  required(configured && string(configured.cwd) &&
    isDeepStrictEqual({ ...configured, cwd: realpathSync(configured.cwd) }, { ...enrollment, cwd }),
    "away-ownership-unproved");
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
  required(branch === git("symbolic-ref", "--quiet", "--short", "HEAD") &&
    lease === git("rev-parse", "--absolute-git-dir"), "away-ownership-unproved");
  for (const suffix of [".frozen", ".frozen-msg", ".frozen-service"]) {
    required(!present(`.subsuper-escalations${suffix}`), "away-delivery-pending");
  }
  const rebind = state.away;
  const rebound = rebind?.owner?.episode === episode;
  required(!rebound || isDeepStrictEqual(rebind.owner, owner), "away-ownership-unproved");
  required(state.current.instanceId === (rebound ? rebind.instance : enrollment.instance), "away-ownership-unproved");
  return owner;
}

const unchanged = (before, after) => before.latestRunId === after.latestRunId &&
  before.status === after.status && before.itemCount === after.itemCount;
const messageFor = (id, runId) =>
  `Firstmate plan failover continuation ${id}\nResume only the unfinished replay-safe work from run ${runId}. Preserve completed work. Stop if the remaining scope or its effects are uncertain.`;

function recordResult(state, save, reason, outcome = "blocked") {
  const first = !state.incident;
  state.incident = { id: state.incident?.id ?? randomUUID(), reason };
  save();
  return { outcome, reason, incident: state.incident.id, newIncident: first };
}

async function tick(session, gate, config, state, save, assertWriter, readAway) {
  const { binding, lanes } = config;
  const blocked = (reason) => recordResult(state, save, reason);
  const finish = (outcome) => {
    if (state.incident) {
      state.incident = null;
      save();
    }
    return { outcome };
  };
  required(gate.environmentId === binding.environmentId, "environment-drift");
  const read = (options) => snapshot(session, binding, options);
  const checkProject = async () => {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const out = await session.call("t3_project_list", { limit: 100, ...(cursor !== undefined ? { cursor } : {}) });
      required(Array.isArray(out?.projects), "project-unreadable");
      if (out.projects.some((project) => project.id === binding.projectId)) return verifyProject(out, binding);
      if (out.nextCursor == null) break;
      cursor = out.nextCursor;
    }
    required(false, "project-drift");
  };
  const confirmConfigure = (current) => {
    const attempt = state.pending;
    if (!current.safe || !same(current.checkpoint.selection, attempt.target) ||
        !unchanged(attempt.checkpoint, current.checkpoint)) return blocked("configure-unconfirmed");
    assertWriter();
    const owner = readAway();
    required(owner === null || isDeepStrictEqual(owner, attempt.away), "away-ownership-unproved");
    state.away = owner === null ? null : { owner, instance: attempt.target.instanceId };
    state.current = attempt.target;
    state.lastReceipt = { id: attempt.id, phase: "configure", evidence: "readback" };
    state.pending = attempt.resume ? { ...attempt, phase: "ready" } : null;
    save();
    return finish("configured");
  };
  await checkProject();
  const p = state.pending;
  let current = await read({ activity: p?.phase === "send", since: p?.checkpoint.itemCount });

  if (p?.phase === "send") {
    const matches = current.items?.filter?.((item) => item.type === "user_message" &&
      item.text === p.message);
    if (current.archived || matches?.length !== 1) return blocked("continuation-unconfirmed");
    state.lastReceipt = { id: p.id, phase: "send", evidence: "activity" };
    state.pending = null;
    save();
    return finish("continuation-reconciled");
  }

  if (p?.phase === "configure") return confirmConfigure(current);
  if (state.held) return finish("held");
  if (!same(state.current, current.checkpoint.selection)) return blocked("selection-drift");
  if (p && !unchanged(p.checkpoint, current.checkpoint)) {
    state.pending = null;
    save();
    return blocked("checkpoint-changed");
  }
  if (current.busy && !p) return { outcome: "deferred" };
  if (!current.safe) return blocked("checkpoint-held");
  const decision = await policy(config, current.checkpoint);
  const currentLane = lanes.find((lane) => same(lane.selection, state.current));
  required(currentLane, "selection-not-allowed");

  const verifyBeforeWrite = async (lane, sourceLane, sourceQuota) => {
    await checkProject();
    const checked = await read();
    required(checked.safe && checked.checkpoint.key === current.checkpoint.key, "checkpoint-changed");
    decision.assertFresh();
    required(decision.quota(lane.id) === "available" && decision.quota(sourceLane.id) === sourceQuota, "quota-unknown");
    assertWriter();
    return readAway();
  };

  if (p?.phase === "ready") {
    if (config.mode !== "apply") return finish("continuation-disabled");
    if (!config.allowContinuation) {
      state.pending = null;
      save();
      return finish("continuation-disabled");
    }
    if (!decision.replaySafe || !["failed", "interrupted", "cancelled", "rolled_back"].includes(current.checkpoint.status)) {
      return blocked("continuation-checkpoint-held");
    }
    state.resumes = state.resumes.filter((at) => now() - at < config.budgetWindowSeconds);
    if (state.resumes.length >= config.resumeBudget || state.lastResumeRunId === current.checkpoint.latestRunId) {
      state.pending = null;
      save();
      return blocked("resume-budget");
    }
    validateLane(await session.call("orchestrator_capabilities", {}), currentLane);
    await verifyBeforeWrite(currentLane, currentLane, "available");
    state.resumes.push(now());
    state.lastResumeRunId = current.checkpoint.latestRunId;
    const message = messageFor(p.id, current.checkpoint.latestRunId);
    state.pending = { ...p, phase: "send", message };
    save();
    assertWriter();
    try {
      const reply = await session.call("t3_thread_send", {
        threadId: binding.threadId, mode: "queue", clientRequestId: p.id, message,
      });
      required(reply?.threadId === binding.threadId && ["started", "queued"].includes(reply.delivery) &&
        string(reply.runId) && string(reply.messageId), "continuation-unconfirmed");
      state.lastReceipt = { id: p.id, phase: "send", runId: reply.runId, messageId: reply.messageId };
      state.pending = null;
      save();
      return finish("continuation-accepted");
    } catch {
      return blocked("continuation-unconfirmed");
    }
  }

  const currentQuota = decision.quota(currentLane.id);
  if (currentQuota === "unknown") return blocked("quota-unknown");
  const candidates = currentQuota === "exhausted" ? lanes.filter((lane) => lane.id !== currentLane.id)
    : config.returnToPreferred ? lanes.slice(0, lanes.indexOf(currentLane)) : [];
  const eligible = candidates.filter((lane) => decision.quota(lane.id) === "available");
  if (!eligible.length) return currentQuota === "available" ? finish("healthy") : blocked("no-eligible-lane");
  const recent = state.switches.at(-1);
  if (recent !== undefined && now() - recent < config.cooldownSeconds) return { outcome: "cooldown" };
  state.switches = state.switches.filter((at) => now() - at < config.budgetWindowSeconds);
  if (state.switches.length >= config.switchBudget) return blocked("switch-budget");
  const caps = await session.call("orchestrator_capabilities", {});
  const target = eligible.find((lane) => {
    try {
      validateLane(caps, lane);
      return true;
    } catch {
      return false;
    }
  });
  if (!target) return blocked("lane-unavailable");
  if (config.mode === "report") return { ...finish("would-switch"), lane: target.id };
  const away = await verifyBeforeWrite(target, currentLane, currentQuota);

  state.switches.push(now());
  state.pending = {
    id: randomUUID(), phase: "configure", source: current.checkpoint.selection, target: target.selection,
    checkpoint: current.checkpoint, away,
    resume: config.allowContinuation === true && currentQuota === "exhausted" && decision.replaySafe &&
      ["failed", "interrupted", "cancelled", "rolled_back"].includes(current.checkpoint.status),
  };
  save();
  assertWriter();
  try {
    await session.call("t3_thread_configure", { threadId: binding.threadId, modelSelection: target.selection });
    current = await read();
  } catch (error) {
    if (error.code === "unauthorized") return blocked("credential-rejected");
    return blocked("configure-unconfirmed");
  }
  return confirmConfigure(current);
}

async function main([verb, ...args]) {
  if (verb === "--help") {
    return { usage: "fm-plan-failover.mjs tick|status|hold|resume (uses config/t3-plan-failover.json)" };
  }
  required(["tick", "status", "hold", "resume"].includes(verb) && !args.length, "invalid-command");
  const root = path.dirname(bin);
  const home = realpathSync(process.env.FM_HOME || process.env.FM_ROOT_OVERRIDE || root);
  const configDir = process.env.FM_CONFIG_OVERRIDE || path.join(home, "config");
  const configFile = path.join(configDir, "t3-plan-failover.json");
  const source = optional(() => readFileSync(configFile, "utf8"));
  if (source === null) return { outcome: "disabled" };
  const config = configOf(JSON.parse(source), home);
  const dir = process.env.FM_STATE_OVERRIDE || path.join(home, "state");
  const file = path.join(dir, "plan-failover.json");
  if (verb === "status") {
    const state = journal(file, config);
    return { outcome: state.held ? "held" : "enabled", mode: config.mode, pending: state.pending?.phase ?? null,
      incident: state.incident, receipt: state.lastReceipt ?? null };
  }
  const awayDir = verb === "tick" ? path.join(home, "state") : "";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (awayDir) mkdirSync(awayDir, { recursive: true, mode: 0o700 });
  return lock(dir, config.binding.role, awayDir, async (assertOwner) => {
    const state = journal(file, config);
    const save = () => {
      assertOwner();
      persist(file, state);
    };
    if (verb === "hold" || verb === "resume") {
      state.held = verb === "hold";
      save();
      return { outcome: state.held ? "held" : "resumed" };
    }
    if (state.held && !["configure", "send"].includes(state.pending?.phase)) return { outcome: "held" };
    const token = tokenPath(configDir);
    try {
      const credential = readCredential(token);
      const assertWriter = () => {
        assertOwner();
        required(readFileSync(configFile, "utf8") === source, "configuration-changed");
        const checked = readCredential(token);
        required(checked.access_token === credential.access_token && checked.origin === credential.origin &&
          checked.environment_id === credential.environment_id, "credential-changed");
      };
      const session = new McpSession(credential.origin, credential.access_token, 5000);
      try {
        const readAway = () => awayOwner(awayDir, dir, configDir, config.binding, state);
        return await tick(session, await gate(session, credential), config, state, save, assertWriter, readAway);
      } finally {
        await session.close();
      }
    } catch (error) {
      const reason = error.reason ?? (/credential|unauthorized/.test(error.code ?? "") ? "credential-rejected" : "observation-unavailable");
      return recordResult(state, save, reason);
    }
  });
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  console.log(JSON.stringify({ outcome: "error", reason: error.reason ?? "local-state-unreadable" }));
  process.exitCode = 2;
}
