#!/usr/bin/env python3
"""Prepare and promote a checked pair of Firstmate and T3 source revisions."""
import argparse
import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

FORKS = ("firstmate", "t3")
FIRSTMATE_TESTS = (
    "tests/fm-t3-mcp.test.sh",
    "tests/fm-backend-t3code.test.sh",
    "tests/fm-update.test.sh",
    "tests/fm-documentation-audiences.test.sh",
)


class Refusal(Exception):
    pass


def read_json(path):
    return json.loads(path.read_text())


def atomic_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(data, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def absolute_path(value):
    path = Path(value)
    if not path.is_absolute():
        raise Refusal(f"expected an absolute path: {path}")
    return path.resolve()


def validate_recipe(recipe):
    if not isinstance(recipe, dict):
        raise Refusal("recipe must be a JSON object")
    for name in FORKS:
        fork = recipe[name]
        fork["source"] = str(absolute_path(fork["source"]))
        for key in ("commit", "base"):
            if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", fork[key]):
                raise Refusal(f"{name}.{key} must be a full Git commit id")
        ref = fork["ref"]
        if not ref.startswith(("refs/heads/", "refs/tags/")) or ":" in ref or "*" in ref:
            raise Refusal(f"{name}.ref must name one upstream branch or tag")
        upstream = fork["upstream"]
        if not Path(upstream).is_absolute():
            url = urlsplit(upstream)
            if (url.scheme != "https" or not url.hostname or url.username is not None
                    or url.query or url.fragment):
                raise Refusal(f"{name}.upstream must be a local path or HTTPS URL without credentials")
    for key in ("t3_check", "compatibility_check"):
        gate = absolute_path(recipe[key])
        if not gate.is_file() or not os.access(gate, os.X_OK):
            raise Refusal(f"{key} must be an executable file: {gate}")
        recipe[key] = str(gate)


@contextmanager
def lock(workspace):
    with (workspace / "lock").open("a") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refusal("another operation holds the workspace lock") from error
        yield


class Run:
    def __init__(self, workspace, temporary_root):
        self.workspace = workspace
        self.directory = Path(tempfile.mkdtemp(prefix="run-", dir=workspace))
        self.candidate = self.directory / "candidate"
        self.candidate.mkdir()
        self.stages = []
        home = temporary_root / "home"
        home.mkdir()
        temp = temporary_root / "tmp"
        temp.mkdir()
        self.env = {
            "HOME": str(home), "TMPDIR": str(temp),
            "PATH": os.environ.get("PATH", os.defpath),
            "XDG_CONFIG_HOME": str(home / ".config"), "XDG_DATA_HOME": str(home / ".local/share"),
            "XDG_CACHE_HOME": str(home / ".cache"), "XDG_STATE_HOME": str(home / ".local/state"),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true",
            "GIT_COMMITTER_NAME": "Fork Upkeep", "GIT_COMMITTER_EMAIL": "fork-upkeep@localhost",
            "FM_LIVE": "0", "FM_T3CODE_LIVE_E2E": "0", "FM_T3CODE_PR_TOOLS_LIVE": "0",
        }

    def command(self, stage, cwd, *args, capture=False, timeout=900):
        log = self.directory / f"{len(self.stages) + 1:02d}-{stage}.log"
        entry = {"stage": stage, "command": list(args), "log": str(log)}
        self.stages.append(entry)
        with log.open("wb") as output:
            process = subprocess.Popen(
                args, cwd=cwd, env=self.env, stdin=subprocess.DEVNULL,
                stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
            )
            try:
                entry["exit"] = process.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt):
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                raise Refusal(f"{stage} interrupted or exceeded {timeout}s. See {log}") from None
        if entry["exit"]:
            raise Refusal(f"{stage} exited {entry['exit']}. See {log}")
        return log.read_text(errors="replace").strip() if capture else None

    def git(self, cwd, stage, *args):
        return self.command(stage, cwd, "git", "-c", "core.hooksPath=/dev/null", *args, capture=True)

    def prepare(self, name, source, commit, base, upstream=None, ref=None):
        target = self.candidate / name
        self.git(self.candidate, f"{name}-copy", "clone", "--no-local", "--no-checkout", "--", source, str(target))
        self.git(target, f"{name}-remove-origin", "remote", "remove", "origin")
        self.git(target, f"{name}-checkout", "checkout", "--detach", commit)
        self.git(target, f"{name}-base", "merge-base", "--is-ancestor", base, commit)
        if upstream is not None:
            self.git(target, f"{name}-fetch", "fetch", "--no-tags", "--", upstream, ref)
            fetched = self.git(target, f"{name}-tip", "rev-parse", "--verify", "FETCH_HEAD^{commit}")
            self.git(target, f"{name}-upstream-ancestry", "merge-base", "--is-ancestor", base, fetched)
            if base != fetched:
                self.git(target, f"{name}-rebase", "rebase", "--rebase-merges", "--onto", fetched, base)
                base = fetched
        return {"commit": self.git(target, f"{name}-head", "rev-parse", "HEAD"), "base": base}

    def verify(self, record):
        for name in FORKS:
            candidate = self.workspace / record["directory"] / name
            expected = record[name]["commit"]
            actual = self.git(candidate, f"{name}-verify-head", "rev-parse", "HEAD")
            status = self.git(candidate, f"{name}-verify-tree", "status", "--porcelain", "--untracked-files=all")
            if actual != expected or status:
                raise Refusal(f"{name} copy differs from recorded commit {expected}")


def operate(action, workspace, recipe_path, run, report):
    state_file = workspace / "state.json"
    if action == "init":
        recipe = read_json(recipe_path)
        validate_recipe(recipe)
        state = {"recipe": recipe, "current": None, "previous": None}
    else:
        state = read_json(state_file)
        recipe = state["recipe"]
        report["current"] = state["current"]
        run.verify(state["current"])
    if action == "undo":
        previous = state["previous"]
        if previous is None:
            raise Refusal("no previous pair to restore")
        run.verify(previous)
        rolled_back = {name: state["current"][name]["base"] for name in FORKS}
        atomic_json(state_file, {
            **state, "current": previous, "previous": None, "rolled_back": rolled_back,
        })
        return "restored", previous

    candidate = {"directory": str(run.candidate.relative_to(workspace))}
    for name in FORKS:
        fork = recipe[name]
        if action == "init":
            candidate[name] = run.prepare(name, fork["source"], fork["commit"], fork["base"])
        else:
            working = state["current"]
            source = workspace / working["directory"] / name
            candidate[name] = run.prepare(
                name, str(source), working[name]["commit"], working[name]["base"],
                fork["upstream"], fork["ref"],
            )
        report.setdefault("candidate", {})[name] = candidate[name]
    if action == "update":
        upstream_pair = {name: candidate[name]["base"] for name in FORKS}
        if upstream_pair == state.get("rolled_back"):
            report["reason"] = "upstream tips match the rolled-back pair"
            return "held", state["current"]
        if all(candidate[name] == state["current"][name] for name in FORKS):
            return "current", state["current"]
        firstmate = run.candidate / "firstmate"
        output = run.command(
            "firstmate-suite", firstmate, "bash", str(firstmate / "bin/fm-test-run.sh"),
            "--jobs", "1", *FIRSTMATE_TESTS, capture=True,
        )
        summaries = [line for line in output.splitlines() if line.startswith("FM_TEST_SUMMARY ")]
        expected = f"FM_TEST_SUMMARY total={len(FIRSTMATE_TESTS)} failed=0 skipped_gate=0 "
        if len(summaries) != 1 or not summaries[0].startswith(expected):
            raise Refusal(f"firstmate-suite did not confirm all suites ran. See {run.stages[-1]['log']}")
        run.command("t3-suite", run.candidate / "t3", recipe["t3_check"], str(run.candidate))
        run.command("compatibility", run.candidate, recipe["compatibility_check"], str(run.candidate))
    run.verify(candidate)
    atomic_json(state_file, {
        **state, "current": candidate, "previous": state["current"], "rolled_back": None,
    })
    return ("initialized" if action == "init" else "promoted"), candidate


def run_once(action, workspace, recipe_path=None):
    report = {"action": action, "workspace": str(workspace)}
    try:
        if action == "init":
            workspace.mkdir(mode=0o700)
        elif not (workspace / "state.json").is_file():
            raise Refusal("workspace must first be initialized with a baseline pair")
        with lock(workspace), tempfile.TemporaryDirectory(prefix="fm-upkeep-") as temp:
            run = Run(workspace, Path(temp))
            report.update(stages=run.stages, report=str(run.directory / "report.json"))
            try:
                report["status"], report["current"] = operate(
                    action, workspace, recipe_path, run, report
                )
            except (Refusal, OSError, ValueError, KeyError, TypeError) as error:
                report.update(status="refused", error=str(error))
            finally:
                if report.get("status") not in ("promoted", "initialized"):
                    try:
                        shutil.rmtree(run.candidate)
                    except OSError as error:
                        report["cleanup_error"] = str(error)
                try:
                    atomic_json(Path(report["report"]), report)
                except OSError as error:
                    report["receipt_error"] = str(error)
    except (Refusal, OSError) as error:
        report.update(status="refused", error=str(error))
    return report


def watch(workspace, interval):
    stopping = False

    def request_stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    while not stopping:
        print(json.dumps(run_once("update", workspace)), flush=True)
        for _ in range(interval):
            if stopping:
                break
            time.sleep(1)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "update", "undo", "watch"))
    parser.add_argument("workspace", type=Path)
    parser.add_argument("recipe", type=Path, nargs="?", help="baseline recipe for init")
    parser.add_argument(
        "--interval-seconds", type=int,
        help="positive delay between checks, required for foreground watch",
    )
    args = parser.parse_args()
    if (args.action == "init") != (args.recipe is not None):
        parser.error("supply a recipe only for init")
    workspace = args.workspace.resolve()
    if args.action == "watch":
        if args.interval_seconds is None or args.interval_seconds < 1:
            parser.error("watch requires a positive --interval-seconds")
        if not (workspace / "state.json").is_file():
            parser.error("watch requires an initialized workspace")
        return watch(workspace, args.interval_seconds)
    if args.interval_seconds is not None:
        parser.error("--interval-seconds is only supported by watch")
    report = run_once(args.action, workspace, args.recipe)
    print(json.dumps(report, indent=2))
    return int(report["status"] == "refused")


if __name__ == "__main__":
    raise SystemExit(main())
