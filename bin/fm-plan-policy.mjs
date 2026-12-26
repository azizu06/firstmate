import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import { optionProblem } from "./fm-t3-mcp.mjs";

const exec = promisify(execFile);
export const whole = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
export const string = (value) => typeof value === "string" && value.length > 0;
const label = (value) => string(value) && /^[A-Za-z0-9_-]+$/.test(value);

export function required(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { reason: code });
}

export function selection(value) {
  if (!string(value?.instanceId) || !string(value?.model) || !Array.isArray(value.options ?? [])) return null;
  const options = value.options ?? [];
  if (!options.every((o) => string(o?.id) && ["string", "boolean", "number"].includes(typeof o.value)) ||
      new Set(options.map((o) => o.id)).size !== options.length) return null;
  return {
    instanceId: value.instanceId,
    model: value.model,
    options: options.map(({ id, value }) => ({ id, value })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function configOf(raw, home) {
  const { binding, lanes, policyCommand, mode } = raw;
  required(raw.version === 1 && ["report", "apply"].includes(mode), "invalid-config");
  required(binding?.backend === "t3code" && label(binding.role) && binding.home === home &&
    ["environmentId", "projectId", "threadId", "runtimeMode", "interactionMode"].every((key) => string(binding[key])) &&
    whole(binding.generation, 1) && (binding.branch === null || string(binding.branch)), "invalid-binding");
  required(Array.isArray(lanes) && lanes.length >= 2 && lanes.length <= 32 &&
    lanes.every((lane) => label(lane?.id) && string(lane.driverKind) && selection(lane.selection)) &&
    new Set(lanes.map((lane) => lane.id)).size === lanes.length &&
    new Set(lanes.map((lane) => JSON.stringify(selection(lane.selection)))).size === lanes.length &&
    lanes.some((lane) => lane.id === raw.initialLane), "invalid-lanes");
  required(Array.isArray(policyCommand) && policyCommand.length > 0 && policyCommand.every(string) &&
    isAbsolute(policyCommand[0]), "invalid-policy-command");
  for (const key of ["allowContinuation", "returnToPreferred"]) {
    required(raw[key] === undefined || typeof raw[key] === "boolean", "invalid-config");
  }
  const limits = {
    maxAgeSeconds: raw.maxAgeSeconds ?? 120,
    cooldownSeconds: raw.cooldownSeconds ?? 300,
    budgetWindowSeconds: raw.budgetWindowSeconds ?? 3600,
    switchBudget: raw.switchBudget ?? 2,
    resumeBudget: raw.resumeBudget ?? 1,
  };
  required(whole(limits.maxAgeSeconds, 1, 3600) && whole(limits.cooldownSeconds, 1, 86400) &&
    whole(limits.budgetWindowSeconds, limits.cooldownSeconds, 604800) &&
    whole(limits.switchBudget, 1, 100) && whole(limits.resumeBudget, 0, 100), "invalid-budget");
  return { ...raw, ...limits, binding: {
    backend: binding.backend, role: binding.role, home, generation: binding.generation,
    environmentId: binding.environmentId, projectId: binding.projectId, threadId: binding.threadId,
    branch: binding.branch, runtimeMode: binding.runtimeMode, interactionMode: binding.interactionMode,
  }, lanes: lanes.map(({ id, driverKind, selection: model }) => ({ id, driverKind, selection: selection(model) })) };
}

export function verifyProject(out, binding) {
  const projects = out?.projects?.filter?.((project) => project.id === binding.projectId && !project.deletedAt);
  required(projects?.length === 1 && realpathSync(projects[0].workspaceRoot) === binding.home, "project-drift");
}

export function validateLane(caps, lane) {
  const providers = caps?.providers?.filter?.((p) => p.providerInstanceId === lane.selection.instanceId);
  const provider = providers?.length === 1 ? providers[0] : null;
  const models = provider?.models?.filter?.((m) => m.id === lane.selection.model);
  const constraints = provider?.constraints ?? [];
  required(provider?.driverKind === lane.driverKind && Array.isArray(constraints) && !constraints.length &&
    models?.length === 1 && lane.selection.options.every((o) => !optionProblem(models[0], o)), "lane-unavailable");
}

export async function policy(config, checkpoint) {
  const [command, ...args] = config.policyCommand;
  let answer;
  try {
    const child = exec(command, args, { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 65536 });
    child.child.stdin.on("error", () => {});
    child.child.stdin.end(JSON.stringify({ version: 1, binding: config.binding, lanes: config.lanes, checkpoint }));
    answer = JSON.parse((await child).stdout);
  } catch {
    required(false, "policy-unreadable");
  }
  required(answer?.version === 1 && answer.checkpoint === checkpoint.key &&
    whole(answer.observedAt) && fresh(config, answer.observedAt), "checkpoint-policy-stale");
  required(answer.safe === true, "policy-hold");
  required(Array.isArray(answer.quota) && answer.quota.length <= config.lanes.length, "ambiguous-quota");
  const samples = new Map();
  for (const row of answer.quota) {
    required(config.lanes.some((lane) => lane.id === row?.lane) && !samples.has(row.lane) &&
      ["available", "exhausted", "unknown"].includes(row.status) && typeof row.included === "boolean" &&
      whole(row.observedAt), "ambiguous-quota");
    samples.set(row.lane, row);
  }
  return {
    quota: (lane) => {
      const sample = samples.get(lane);
      return sample?.included === true && fresh(config, sample.observedAt) ? sample.status : "unknown";
    },
    assertFresh: () => required(fresh(config, answer.observedAt), "checkpoint-policy-stale"),
    replaySafe: string(checkpoint.latestRunId) && answer.replaySafeRunId === checkpoint.latestRunId,
  };
}

function fresh(config, at) {
  const now = Math.floor(Date.now() / 1000);
  return at <= now && now - at <= config.maxAgeSeconds;
}
