import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const terminal = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const finished = new Set(["continued", "replaced", "stopped"]);
const heldStatus = new Set(["done", "ready", "needs-decision", "blocked", "paused", "captain-held", "external-wait", "waiting-external"]);
const classifyLib = fileURLToPath(new URL("./fm-classify-lib.sh", import.meta.url));
const own = (value, key) => Object.hasOwn(value, key);
const settings = ({ runtimeMode, interactionMode }) => ({ runtimeMode, interactionMode });
const selection = ({ instanceId, model, options }) => ({
  instanceId, model, options: [...(options ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
});

function readOptional(file) {
  try {
    if (!lstatSync(file).isFile()) throw new Error("recovery record must be a regular file");
    return readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function atomicWrite(file, bytes) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    const dir = openSync(path.dirname(file), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    try { unlinkSync(tmp); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}

function command(bin, args, cwd) {
  return execFileSync(bin, args, { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
}

function ownerIdentity(pid) {
  if (!/^[1-9][0-9]*$/.test(pid)) return null;
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" || !fields[19] ? null : `proc-starttime=${fields[19]}`;
  }
  const state = command("ps", ["-p", pid, "-o", "state="]).trim();
  if (!state || state.startsWith("Z")) return null;
  return execFileSync("ps", ["-p", pid, "-o", "lstart="], {
    encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
  }).trim() || null;
}

function readLease(binding, root) {
  const { worktree, projectRoot, task, branch } = binding;
  const git = (dir, ...args) => command("git", ["-C", dir, ...args]);
  if (worktree === projectRoot ||
      realpathSync(git(worktree, "rev-parse", "--show-toplevel").trim()) !== worktree ||
      git(worktree, "branch", "--show-current").trim() !== branch ||
      realpathSync(path.resolve(worktree, git(worktree, "rev-parse", "--git-common-dir").trim())) !==
      realpathSync(path.resolve(projectRoot, git(projectRoot, "rev-parse", "--git-common-dir").trim()))) return null;
  const rows = JSON.parse(command("treehouse", [...(root ? ["--root", root] : []), "status", "--json"], projectRoot));
  const matches = rows.filter((row) => row.path === worktree);
  if (matches.length !== 1 || matches[0].status !== "leased" || matches[0].lease_holder !== task) return null;
  return { holder: task, id: matches[0].lease_id ?? matches[0].created_at ?? null };
}

function detached({ worktree, tasktmp }) {
  const rows = command("lsof", ["-a", "-d", "cwd", "-Fpn"]).split("\n");
  if (!rows.some((row) => row.startsWith("n/"))) return false;
  return !rows.some((row) => [worktree, tasktmp].filter(Boolean).some((dir) => row === `n${dir}` || row.startsWith(`n${dir}/`)));
}

function readMeta(bytes) {
  const fields = ["backend", "t3_thread_id", "t3_project_id", "worktree", "project", "branch", "tasktmp",
    "harness", "kind", "spawn_gen", "t3_binding_generation", "t3_recovery_tx", "t3_environment_id"];
  const entries = bytes.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    .filter(([key]) => fields.includes(key));
  if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("duplicate T3 binding field");
  return Object.fromEntries(entries);
}

export async function recover(flags, api) {
  const { session, cred, gate, Refusal, liveProjects, optionProblem, driverKind, isGptModel, withStandardSpeed, waitRun, readTail, copyGroup } = api;
  const { action, meta, home, task } = flags;
  if (!/^[A-Za-z0-9._-]+$/.test(task) || path.basename(meta) !== `${task}.meta`) throw new Refusal("invalid_binding", "invalid task metadata path");
  const timeout = Math.min(30_000, Math.max(500, Number(flags["timeout-ms"]) || 5000));
  const journal = `${meta.slice(0, -5)}.t3-recovery.json`;
  const metaBytes = readOptional(meta);
  const statusFile = `${meta.slice(0, -5)}.status`;
  const statusBytes = action === "recover" ? readOptional(statusFile) : null;
  let expectedMetaBytes = metaBytes;
  if (!metaBytes) throw new Refusal("binding_missing", "the task record is missing");
  const record = readMeta(metaBytes);
  const inspect = action === "inspect";
  const original = JSON.parse(readOptional(journal) ?? "null");
  let tx = original;
  const typed = (outcome, extra = {}) => ({ ok: true, outcome, phase: tx?.phase ?? null, ...extra });
  const hold = (code) => {
    throw new Refusal(code, `T3 recovery held (${code}); inspect the task's T3 recovery record before further action`, 7,
      { phase: tx?.phase ?? null, transaction: tx?.id ?? null, candidate: tx?.candidate ?? null });
  };
  const requireOwner = () => {
    let identity;
    try { identity = ownerIdentity(flags.owner); } catch { hold("owner_lost"); }
    if (!identity) hold("owner_lost");
    for (const lock of [flags.lock, flags["meta-lock"], flags["writer-lock"]]) {
      if (readOptional(lock + "/pid")?.trim() !== flags.owner ||
          readOptional(lock + "/pid-start")?.trim() !== identity) hold("owner_changed");
    }
  };
  const write = (phase, extra = {}) => {
    requireOwner();
    tx = { ...tx, ...extra, phase };
    atomicWrite(journal, JSON.stringify(tx) + "\n");
  };
  const binding = {
    home: realpathSync(home), task, backend: record.backend, origin: session.origin, environment: gate.environmentId,
    project: record.t3_project_id, projectRoot: realpathSync(record.project), thread: record.t3_thread_id,
    worktree: realpathSync(record.worktree), tasktmp: record.tasktmp || null, harness: record.harness,
    generation: Number(record.t3_binding_generation ?? 0), spawnGeneration: record.spawn_gen ?? null,
    branch: record.branch || command("git", ["branch", "--show-current"], record.worktree).trim(),
  };
  if (binding.backend !== "t3code" || !binding.project || !binding.thread || !binding.branch ||
      !Number.isSafeInteger(binding.generation) || binding.generation < 0 ||
      (record.t3_environment_id && record.t3_environment_id !== binding.environment)) hold("binding_mismatch");
  const physicalLease = () => {
    try { return readLease(binding, flags["treehouse-root"]); } catch { return null; }
  };
  binding.lease = physicalLease();
  if (!binding.lease) hold("lease_unverified");
  if (tx && tx.version !== 1) hold("journal_version");
  const continuedAcrossCommit = tx?.candidate === binding.thread && record.t3_recovery_tx === tx.id &&
    binding.generation === tx.binding.generation + 1;
  if (tx) {
    const expected = continuedAcrossCommit ? { ...tx.binding, thread: tx.candidate, generation: tx.binding.generation + 1 } : tx.binding;
    if (!isDeepStrictEqual(binding, expected)) hold("binding_changed");
  }

  const verifyProject = async () => {
    const project = (await liveProjects(session)).find((row) => row.id === binding.project);
    if (!project || realpathSync(project.workspaceRoot) !== binding.projectRoot) hold("project_changed");
  };
  const observe = async (threadId, expected) => {
    const out = await session.call("t3_thread_read", { threadId, limit: 1, runLimit: 1 });
    const t = out?.thread;
    if (!t || t.threadId !== threadId || t.projectId !== binding.project ||
        !t.worktreePath || realpathSync(t.worktreePath) !== binding.worktree || t.branch !== binding.branch ||
        t.parentThreadId || t.relationshipToParent ||
        !Number.isSafeInteger(t.pendingRequestCount) || !own(t, "activeRunId")) hold("thread_binding_unverified");
    const config = await session.call("t3_thread_configure", { threadId });
    if (config.threadId !== threadId || t.runtimeMode !== config.runtimeMode ||
        (t.interactionMode !== undefined && t.interactionMode !== config.interactionMode) ||
        !config.modelSelection?.model || config.modelSelection.instanceId !== t.providerInstanceId ||
        (t.model !== undefined && t.model !== config.modelSelection.model) ||
        !config.runtimeMode || !config.interactionMode) hold("configuration_unverified");
    if (expected && (!isDeepStrictEqual(settings(config), settings(expected)) ||
        !isDeepStrictEqual(selection(config.modelSelection), selection(expected.modelSelection)))) hold("configuration_drift");
    return { t, config, latest: out.recentRuns?.[0] ?? null };
  };
  const archived = (t) => t.archived === true || Boolean(t.archivedAt);
  const settled = ({ t, latest }) => t.activeRunId === null &&
    (latest ? terminal.has(latest.status) : t.status === "idle") &&
    (!t.latestRunId || t.latestRunId === latest?.runId);
  const clear = ({ t }) => t.pendingRequestCount === 0 && !t.queuedRunCount && !t.queuedMessageCount &&
    !t.blockedOnThreadWait && !t.readOnly && (t.pendingBackgroundTasks == null ||
      (Array.isArray(t.pendingBackgroundTasks) && t.pendingBackgroundTasks.length === 0)) &&
    !t.activeGoal && (!t.goalStatus || t.goalStatus === "complete") && !t.goal &&
    !t.openChildCount && !t.activeChildCount;
  const verifyChildren = async (threadId) => {
    const cursors = new Set();
    let cursor;
    do {
      const page = await session.call("t3_thread_list", { projectId: binding.project, includeSubagents: true, limit: 100,
        ...(cursor === undefined ? {} : { cursor }) });
      if (!Array.isArray(page.threads) || !own(page, "nextCursor")) hold("child_inventory_unverified");
      if (page.threads.some((thread) => thread.parentThreadId === threadId &&
          thread.relationshipToParent === "subagent" && !terminal.has(thread.status) && thread.archived !== true)) hold("child_work_open");
      cursor = page.nextCursor;
      if (cursors.has(cursor) || cursors.size >= 100) hold("child_inventory_unverified");
      cursors.add(cursor);
    } while (cursor !== null);
  };
  const proveDetached = () => {
    try { return detached(binding); } catch { return false; }
  };
  const checkLocalStatus = () => {
    if (action !== "recover") return;
    const verb = command("bash", ["-c", '. "$1"; status_line_verb "$(status_current_line "$2" "$3")"',
      "bash", classifyLib, statusFile, record.kind]).trim();
    if (heldStatus.has(verb)) hold("local_status_held");
    if (readOptional(statusFile) !== statusBytes) hold("local_status_changed");
  };
  const assertCurrent = () => {
    requireOwner();
    if (readOptional(meta) !== expectedMetaBytes) hold("metadata_changed");
    if (!isDeepStrictEqual(physicalLease(), binding.lease)) hold("lease_changed");
    checkLocalStatus();
    requireOwner();
  };
  const provenance = hash(cred.access_token);
  const mutate = async (tool, args) => {
    assertCurrent();
    try {
      return await session.call(tool, args);
    } catch {
      hold(`${tx.phase.replace(/_pending$/, "")}_unconfirmed`);
    }
  };

  await verifyProject();
  let current;
  try {
    current = await observe(binding.thread);
  } catch (err) {
    if (api.isNotFound(err)) hold("thread_absent");
    throw err;
  }
  if (inspect) {
    return typed("observed", { binding, archived: archived(current.t), status: current.t.status,
      activeRun: current.t.activeRunId, latestRun: current.latest?.runId ?? null,
      pendingRequests: current.t.pendingRequestCount, selection: current.config.modelSelection, ...settings(current.config),
      transaction: tx?.id ?? null, candidate: tx?.candidate ?? null });
  }
  requireOwner();
  if (!["exit", "relaunch", "recover"].includes(action)) hold("invalid_action");
  if (readOptional(`${meta.slice(0, -5)}.backlog-close`) !== null) hold("backlog_close_pending");
  await verifyChildren(binding.thread);
  const driver = driverKind(binding.harness);
  const devinGptRecovery = binding.harness === "devin" && action !== "exit" && isGptModel(current.config.modelSelection.model);
  if ((!["claude", "codex"].includes(binding.harness) && !devinGptRecovery) ||
      !["scout", "ship"].includes(record.kind)) hold("unsupported_recovery_binding");

  if (tx && !finished.has(tx.phase) && tx.action !== action) hold("transaction_in_progress");
  if (action === "recover" && tx && finished.has(tx.phase)) return typed("budget_exhausted");
  if (action === "exit" && tx?.phase === "stopped") return typed("stopped");
  const scope = flags["message-file"] ? readOptional(flags["message-file"]) : null;
  const checkpointDigest = scope === null ? null : hash(scope);
  if (action === "relaunch" && tx?.phase === "replaced" && tx.checkpointDigest === checkpointDigest) {
    return typed("replaced", { thread: binding.thread });
  }

  if (!tx || finished.has(tx.phase)) {
    if (!clear(current)) hold("blocked_work");
    const { config, latest, t } = current;
    let desired = config;
    let policy = null;
    if (action === "recover") {
      if (archived(t) || !settled(current) || !latest) return typed("no_action");
      policy = JSON.parse(readOptional(flags.policy) ?? "null");
      if (policy?.action === "report") {
        if (latest.status !== "completed" || policy.reportMissing !== true) return typed("no_action");
      } else {
        if (latest.status !== "failed") return typed("no_action");
        if (policy?.replaySafe !== true || record.kind !== "scout" ||
            t.linkedPullRequest || t.openPullRequestCount) hold("replay_unapproved");
        if (!["continue", "switch", "replace"].includes(policy.action)) hold("policy_invalid");
      }
      if (policy.run !== latest.runId || policy.goalClear !== true) hold("replay_unapproved");
      checkLocalStatus();
      if (policy.action === "replace") {
        if (!flags["allow-replace"]) hold("replacement_disabled");
        if (policy.continuationUnavailable !== true) hold("continuation_available");
      }
      if (policy.action === "switch") {
        if (!flags["allow-switch"] || policy.quota !== "included" || policy.eligible !== true ||
            !Number.isFinite(policy.expiresAt) || policy.expiresAt <= Date.now() ||
            policy.expiresAt > Date.now() + 15 * 60_000 || !policy.selection) hold("quota_unverified");
        if (devinGptRecovery && !isGptModel(policy.selection.model)) hold("selection_unavailable");
        desired = { ...config, modelSelection: policy.selection };
      }
    }
    // Keep the observed selection intact for pre-mutation readback of legacy tasks.
    if (action !== "exit") desired = { ...desired, modelSelection: withStandardSpeed(desired.modelSelection, driver) };
    const selectionChanged = !isDeepStrictEqual(selection(config.modelSelection), selection(desired.modelSelection));
    if (policy?.action === "switch" && !selectionChanged) hold("selection_unchanged");
    const replace = action === "relaunch" || policy?.action === "replace";
    if (replace && (config.runtimeMode !== "full-access" || config.interactionMode !== "default")) hold("replacement_modes_unsupported");
    if (replace || selectionChanged || devinGptRecovery) {
      const caps = await session.call("orchestrator_capabilities", {});
      const sel = selection(desired.modelSelection);
      const provider = caps.providers?.find((p) => p.providerInstanceId === sel.instanceId && p.driverKind === driver);
      const model = provider?.models?.find((m) => m.id === sel.model);
      if (!model || provider.constraints?.length || sel.options.some((o) => optionProblem(model, o))) hold("selection_unavailable");
    }
    if (t.activeRunId && t.activeRunId !== latest?.runId) hold("active_run_unverified");
    if (!t.activeRunId && !settled(current)) hold("run_unverified");
    const id = randomUUID();
    let message = null;
    if (action !== "exit") {
      if (replace) {
        const checkpoint = policy?.checkpoint ?? scope;
        const brief = readOptional(flags["brief-file"]);
        if (!brief || typeof checkpoint !== "string" || !checkpoint.trim()) hold("checkpoint_required");
        message = `Firstmate recovery ${id}\nUse the original brief as historical context. Only the remaining scope in the checkpoint is authorized.\n\n${brief}\nChecked progress and authorized remaining scope\n${checkpoint}`;
      } else if (policy?.action === "report") {
        message = `Firstmate recovery ${id}\nReport only the already checked outcome through the normal parent channel. If the evidence is incomplete, report what is missing. Leave the task work and external effects untouched.`;
      } else {
        message = `Firstmate recovery ${id}\nReconcile durable task evidence before continuing the approved replay-safe work. Use the existing inbox and report through the normal parent channel.`;
      }
    }
    const history = tx ? [...(tx.history ?? []), {
      id: tx.id, thread: tx.binding.thread, candidate: tx.candidate ?? null, outcome: tx.phase, receipt: tx.receipt ?? null,
    }] : [];
    tx = { version: 1, id, action, binding, metaDigest: hash(metaBytes), config, desired, replace,
      latestRun: latest?.runId ?? null, activeRun: t.activeRunId, message, checkpointDigest,
      digest: message === null ? null : hash(message), provenance, history,
      quotaExpiry: policy?.action === "switch" ? policy.expiresAt : null,
      itemCount: current.t.itemCount,
      checkpoint: {
        head: command("git", ["rev-parse", "HEAD"], binding.worktree).trim(),
        worktreeDigest: hash(command("git", ["status", "--porcelain=v1", "-z"], binding.worktree)),
      },
    };
    write("checkpoint");
  } else if (!continuedAcrossCommit && tx.metaDigest !== hash(metaBytes)) {
    hold("metadata_changed");
  }

  const old = tx.binding.thread;
  const requireStandardSpeed = () => {
    const desired = tx.desired.modelSelection;
    if (!isDeepStrictEqual(selection(desired), selection(withStandardSpeed(desired, driver)))) hold("standard_speed_required");
  };
  if (action === "exit" || tx.replace) {
    if (tx.replace && !["launch_pending", "candidate", "send_pending"].includes(tx.phase)) requireStandardSpeed();
    if (tx.phase === "checkpoint" && tx.activeRun) {
      const snap = await observe(old, tx.config);
      if (!clear(snap) || snap.latest?.runId !== tx.activeRun) hold("run_changed");
      if (snap.t.activeRunId === tx.activeRun) {
        if (!gate.exactInterrupt) hold("exact_interrupt_unsupported");
        write("interrupt_pending");
        const result = await mutate("t3_thread_interrupt", { threadId: old, runId: tx.activeRun, clientRequestId: tx.id });
        if (result?.runId !== tx.activeRun) hold("interrupt_unconfirmed");
      } else if (!settled(snap)) {
        hold("run_changed");
      }
    }
    if (["checkpoint", "interrupt_pending"].includes(tx.phase)) {
      if (tx.phase === "interrupt_pending") {
        const run = await waitRun(session, old, tx.activeRun, timeout);
        if (run?.runId !== tx.activeRun || run.timedOut || !terminal.has(run.status)) hold("interrupt_unconfirmed");
      }
      const snap = await observe(old, tx.config);
      if (!clear(snap) || !settled(snap) || (snap.latest?.runId ?? null) !== tx.latestRun) hold("run_changed");
      if (!archived(snap.t)) {
        write("archive_pending");
        await mutate("t3_thread_organize", { threadId: old, action: "archive" });
      }
    }
    if (["checkpoint", "interrupt_pending", "archive_pending", "archived"].includes(tx.phase)) {
      const snap = await observe(old, tx.config);
      if (!clear(snap) || !archived(snap.t) || !settled(snap) || (snap.latest?.runId ?? null) !== tx.latestRun) hold("archive_unconfirmed");
      write("archived");
      const deadline = Date.now() + timeout;
      while (!proveDetached()) {
        if (Date.now() >= deadline) hold("provider_attached");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!tx.replace) {
        write("stopped");
        return typed("stopped");
      }
      await verifyProject();
      const proof = await observe(old, tx.config);
      if (!clear(proof) || !archived(proof.t) || !settled(proof) ||
          (proof.latest?.runId ?? null) !== tx.latestRun || !proveDetached()) hold("archive_unconfirmed");
      write("launch_pending");
      const out = await mutate("t3_thread_launch", {
        projectId: binding.project, title: `fm-${task}`, modelSelection: tx.desired.modelSelection,
        ...(gate.launchRequestId ? { clientRequestId: tx.id } : {}),
        ...settings(tx.desired), workspaceStrategy: { type: "existing_worktree", worktreePath: binding.worktree, branch: binding.branch },
      });
      if (typeof out?.threadId !== "string" || !/^[0-9A-Za-z:_-]+$/.test(out.threadId) || out.threadId === old) hold("launch_unconfirmed");
      write("candidate", { candidate: out.threadId });
    }
    if (tx.phase === "launch_pending") hold("launch_unconfirmed");
    if (tx.phase === "candidate") {
      const fresh = await observe(tx.candidate, tx.desired);
      if (!settled(fresh) || !clear(fresh) || archived(fresh.t) || fresh.latest) hold("candidate_not_idle");
      if (!proveDetached()) hold("provider_attached");
      assertCurrent();
      if (!continuedAcrossCommit) {
        if (current.t.group) {
          await copyGroup({ ...fresh.t, threadId: tx.candidate }, current.t.group);
          assertCurrent();
        }
        const update = {
          t3_thread_id: tx.candidate, t3_binding_generation: String(binding.generation + 1),
          t3_environment_id: binding.environment, t3_recovery_tx: tx.id,
        };
        const lines = metaBytes.split("\n").filter((line) => !own(update, line.split("=")[0]));
        expectedMetaBytes = Object.entries(update).map(([key, value]) => `${key}=${value}\n`).join("") + lines.join("\n");
        atomicWrite(meta, expectedMetaBytes);
      }
      write("ready");
    }
  } else if (!isDeepStrictEqual(selection(tx.config.modelSelection), selection(tx.desired.modelSelection))) {
    if (tx.phase === "checkpoint") {
      requireStandardSpeed();
      if (tx.quotaExpiry && tx.quotaExpiry <= Date.now()) hold("quota_expired");
      const snap = await observe(old, tx.config);
      if (!clear(snap) || !settled(snap) || archived(snap.t) || snap.latest?.runId !== tx.latestRun) hold("run_changed");
      write("configure_pending");
      await mutate("t3_thread_configure", { threadId: old, modelSelection: tx.desired.modelSelection });
    }
    if (tx.phase === "configure_pending") {
      const snap = await observe(old, tx.desired);
      if (!clear(snap) || !settled(snap) || archived(snap.t) || snap.latest?.runId !== tx.latestRun) hold("run_changed");
      write("ready");
    }
  } else if (tx.phase === "checkpoint") {
    write("ready");
  }

  const target = tx.candidate ?? old;
  if (tx.phase === "send_pending") {
    const { t } = await observe(target, tx.desired);
    const { items } = await readTail(session, target, t.itemCount ?? 0, 100);
    const marker = `Firstmate recovery ${tx.id}\n`;
    const hits = items.filter((item) => item.type === "user_message" && item.text?.startsWith(marker) &&
      item.sourceThreadId === target && item.creationSource === "mcp" && item.messageId && item.runId);
    if (hits.length !== 1) hold("send_unconfirmed");
    const [{ messageId, runId }] = hits;
    write(tx.replace ? "replaced" : "continued", { receipt: { messageId, runId } });
  }
  if (tx.phase === "ready") {
    requireStandardSpeed();
    checkLocalStatus();
    await verifyChildren(target);
    const snap = await observe(target, tx.desired);
    if (!clear(snap) || !settled(snap) || archived(snap.t) ||
        (snap.latest?.runId ?? null) !== (tx.replace ? null : tx.latestRun)) hold("run_changed");
    if (tx.replace && !proveDetached()) hold("provider_attached");
    if (!tx.replace && snap.t.itemCount !== tx.itemCount) hold("activity_changed");
    if (tx.digest !== hash(tx.message)) hold("payload_changed");
    if (tx.quotaExpiry && tx.quotaExpiry <= Date.now()) hold("quota_expired");
    write("send_pending", { sendProvenance: provenance });
    const out = await mutate("t3_thread_send", { threadId: target, message: tx.message, mode: "auto", clientRequestId: tx.id });
    if (out?.threadId !== target || !out.messageId || !out.runId || out.delivery !== "started") hold("send_unconfirmed");
    write(tx.replace ? "replaced" : "continued", { receipt: { messageId: out.messageId, runId: out.runId } });
  }
  if (!finished.has(tx.phase)) hold("unexpected_phase");
  return typed(tx.phase, { thread: target, receipt: tx.receipt ?? null });
}
