"""Exercise the upkeep CLI using two forks of temporary Git repositories."""
import json
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

CLI = Path(__file__).resolve().parents[1] / "bin/fm-fork-upkeep.py"


def git(path, *args):
    return subprocess.check_output(["git", "-C", path, *args], stderr=subprocess.PIPE, text=True).strip()


class ForkUpkeepTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.workspace = self.root / "upkeep"
        self.recipe = self.root / "recipe.json"
        self.t3_gate = self.executable(self.root / "t3-suite", 'test -f "$1/t3/local"')
        self.pair_gate = self.executable(
            self.root / "pair-check", 'test -f "$1/firstmate/local" && test -f "$1/t3/local"'
        )
        self.inputs = {"t3_check": str(self.t3_gate), "compatibility_check": str(self.pair_gate)}
        for name in ("firstmate", "t3"):
            upstream = self.root / f"{name}-upstream"
            upstream.mkdir()
            git(upstream, "init", "-b", "main")
            base = self.commit(upstream, "shared", "base\n")
            if name == "firstmate":
                (upstream / "bin").mkdir()
                self.executable(
                    upstream / "bin/fm-test-run.sh",
                    'test "$FM_LIVE" = 0 && test -f local\n'
                    'echo "FM_TEST_SUMMARY total=4 failed=0 skipped_gate=0 duration_ms=1"',
                )
                base = self.commit(upstream, "baseline", "baseline\n")
            fork = self.root / f"{name}-fork"
            git(self.root, "clone", str(upstream), str(fork))
            head = self.commit(fork, "local", f"{name} patch\n")
            self.inputs[name] = {
                "source": str(fork), "commit": head, "base": base,
                "upstream": str(upstream), "ref": "refs/heads/main",
            }
        self.recipe.write_text(json.dumps(self.inputs))
        self.assertEqual(self.invoke("init", self.recipe)["status"], "initialized")

    def executable(self, path, script):
        path.write_text("#!/bin/sh\nset -eu\n" + script + "\n")
        path.chmod(0o700)
        return path

    def commit(self, path, file, contents):
        (path / file).write_text(contents)
        git(path, "add", ".")
        git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "-m", file)
        return git(path, "rev-parse", "HEAD")

    def invoke(self, action, *args, code=0):
        run = subprocess.run(
            ["python3", CLI, action, self.workspace, *args], capture_output=True, text=True, check=False
        )
        self.assertEqual(run.returncode, code, run.stdout + run.stderr)
        return json.loads(run.stdout)

    def state(self):
        return json.loads((self.workspace / "state.json").read_text())

    def advance(self, name, file="shared"):
        return self.commit(self.root / f"{name}-upstream", file, "upstream candidate\n")

    def test_promotes_both_patches_and_undo_restores_the_pair(self):
        original = self.state()["current"]
        upstream = {name: self.advance(name) for name in ("firstmate", "t3")}
        result = self.invoke("update")
        self.assertEqual(result["status"], "promoted")
        current = self.state()["current"]
        for name, upstream_commit in upstream.items():
            candidate = self.workspace / current["directory"] / name
            self.assertEqual(git(candidate, "rev-parse", "HEAD^"), upstream_commit)
            self.assertEqual((candidate / "local").read_text(), f"{name} patch\n")
            self.assertEqual(git(Path(self.inputs[name]["source"]), "rev-parse", "HEAD"), self.inputs[name]["commit"])
        self.assertEqual(self.invoke("update")["status"], "current")
        self.assertEqual(self.invoke("undo")["status"], "restored")
        self.assertEqual(self.state()["current"], original)
        self.assertEqual(self.invoke("update")["status"], "held")
        self.assertEqual(self.state()["current"], original)
        self.advance("t3", file="next")
        self.assertEqual(self.invoke("update")["status"], "promoted")

    def test_watch_promotes_new_pair_and_honors_undo_until_upstream_moves(self):
        original = self.state()["current"]
        reject = self.root / "reject-t3"
        self.executable(self.t3_gate, 'test ! -e "$(dirname "$0")/reject-t3"')
        receipts = self.root / "watch.jsonl"
        with receipts.open("wb") as output, subprocess.Popen(
            ["python3", CLI, "watch", self.workspace, "--interval-seconds", "1"],
            stdout=output, stderr=subprocess.STDOUT,
        ) as watcher:
            try:
                self.wait_for_receipt(watcher, receipts, "current")
                reject.touch()
                tip = self.advance("t3")
                refusal = self.wait_for_receipt(watcher, receipts, "refused")
                self.assertIn("t3-suite exited 1", refusal["error"])
                self.assertEqual(self.state()["current"], original)
                reject.unlink()
                promotion = self.wait_for_receipt(watcher, receipts, "promoted")
                self.assertEqual(promotion["current"]["firstmate"], original["firstmate"])
                self.assertEqual(promotion["current"]["t3"]["base"], tip)
                self.assertEqual(self.invoke("undo")["current"], original)
                held = self.wait_for_receipt(watcher, receipts, "held")
                self.assertEqual(held["current"], original)
                self.assertEqual(self.state()["current"], original)
            finally:
                if watcher.poll() is None:
                    watcher.terminate()
                    try:
                        watcher.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        watcher.kill()
                        raise
            self.assertEqual(watcher.returncode, 0, receipts.read_text())

    def wait_for_receipt(self, watcher, receipts, status):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            self.assertIsNone(watcher.poll(), receipts.read_text())
            for line in receipts.read_text().splitlines(keepends=True):
                if line.endswith("\n"):
                    report = json.loads(line)
                    if report["status"] == status:
                        return report
            time.sleep(0.05)
        self.fail(f"no {status} receipt:\n{receipts.read_text()}")

    def assert_refused(self, stage, diagnostic):
        prior = (self.workspace / "state.json").read_bytes()
        result = self.invoke("update", code=1)
        self.assertEqual(result["status"], "refused")
        self.assertEqual((self.workspace / "state.json").read_bytes(), prior)
        self.assertEqual(result["current"], json.loads(prior)["current"])
        self.assertEqual(result, json.loads(Path(result["report"]).read_text()))
        self.assertEqual(result["stages"][-1]["stage"], stage)
        self.assertIn(diagnostic, Path(result["stages"][-1]["log"]).read_text())
        self.assertFalse((Path(result["report"]).parent / "candidate").exists())

    def test_t3_rebase_conflict_preserves_both_current_copies(self):
        self.advance("firstmate")
        self.advance("t3", file="local")
        self.assert_refused("t3-rebase", "CONFLICT")

    def test_a_fetch_failure_leaves_the_current_pair_intact(self):
        self.advance("firstmate")
        (self.root / "t3-upstream").rename(self.root / "t3-offline")
        self.assert_refused("t3-fetch", "does not appear to be a git repository")

    def test_refuses_rewritten_upstream_history(self):
        upstream = self.root / "firstmate-upstream"
        git(upstream, "reset", "--hard", "HEAD^")
        self.advance("firstmate")
        self.assert_refused("firstmate-upstream-ancestry", "")

    def test_failed_firstmate_suite_blocks_t3_and_pair_checks(self):
        upstream = self.root / "firstmate-upstream"
        self.commit(upstream, "bin/fm-test-run.sh", "echo 'fixture Firstmate test failure'; exit 9\n")
        self.assert_refused("firstmate-suite", "fixture Firstmate test failure")

    def test_firstmate_zero_exit_without_suite_receipt_is_refused(self):
        upstream = self.root / "firstmate-upstream"
        self.commit(upstream, "bin/fm-test-run.sh", "echo 'fixture skipped the suites'\n")
        self.assert_refused("firstmate-suite", "fixture skipped the suites")

    def test_failed_t3_suite_blocks_compatibility(self):
        self.advance("t3")
        self.executable(self.t3_gate, "echo 'fixture T3 suite regression'; exit 9")
        self.assert_refused("t3-suite", "fixture T3 suite regression")

    def test_failed_pair_check_cannot_promote_despite_passing_suites(self):
        self.advance("t3")
        self.executable(self.pair_gate, "echo 'fixture missing T3 tool'; exit 7")
        self.assert_refused("compatibility", "fixture missing T3 tool")

    def test_gate_cannot_promote_a_modified_tracked_tree(self):
        self.advance("t3")
        self.executable(self.pair_gate, 'echo changed > "$1/t3/local"')
        self.assert_refused("t3-verify-tree", " M local")

    def test_undo_refuses_without_a_previous_promotion(self):
        original = self.state()
        result = self.invoke("undo", code=1)
        self.assertIn("no previous pair to restore", result["error"])
        self.assertEqual(self.state(), original)


if __name__ == "__main__":
    unittest.main()
