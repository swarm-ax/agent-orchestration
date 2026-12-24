"""A changed engine.txt row must pin the attested asset of its engine-v<version> release."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tools import engine_pin_check as check
from tools.repo_common import Report
from tools.repo_engine_release import TARGETS

setUpModule = isolate_module
PIN = "skills/agent-orchestration/scripts/engine.txt"
WORKFLOW = "acme/widgets/.github/workflows/engine-release.yml"


def binary(version, target):
    return f"engine {version} {target}\n".encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pins(version, **overrides):
    return "".join(f"{version} {t} {overrides.get(t) or digest(binary(version, t))}\n" for t in TARGETS)


class EnginePinCheck(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.git("init", "-q")
        self.write("README", "x\n")
        self.write(PIN, pins("1.0.0"))
        self.base = self.commit()
        self.tag_commit = "c" * 40
        self.tags = {"engine-v1.0.0": "a" * 40, "engine-v1.0.1": self.tag_commit}
        self.annotated = {}
        self.starts, self.hang = [], False
        self.served = {t: binary("1.0.1", t) for t in TARGETS}
        self.download_results = {}
        self.attest_result = (0, "")
        self.network, self.git_calls, self.now = [], [], 0.0
        patches = (mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "acme/widgets"}),
                   mock.patch("time.monotonic", lambda: self.now),
                   mock.patch("time.sleep", self.sleep))
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def sleep(self, seconds):
        self.now += seconds

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
                               *args], cwd=self.root, capture_output=True, text=True, check=True).stdout

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "fixture")
        return self.git("rev-parse", "HEAD").strip()

    def run_command(self, argv, cwd, timeout=None):
        if argv[0] != "git" or argv[1] == "ls-remote":
            self.starts.append((self.now, timeout))
        if argv[1:3] == ["release", "download"] and self.hang:
            self.now += timeout
            if self.hang == "fail":
                self.network.append(argv)
                return 124, f"gh timed out after {timeout} seconds"
        if argv[:2] == ["git", "ls-remote"]:
            self.network.append(argv)
            tag = argv[-2].removeprefix("refs/tags/")
            if tag in self.annotated:
                return 0, f"{self.annotated[tag]}\trefs/tags/{tag}\n{self.tags[tag]}\trefs/tags/{tag}^{{}}\n"
            return 0, f"{self.tags[tag]}\trefs/tags/{tag}\n" if tag in self.tags else ""
        if argv[0] == "git":
            self.git_calls.append(argv)
            result = subprocess.run(argv, cwd=cwd, capture_output=True, text=True)
            return result.returncode, result.stdout + result.stderr
        self.network.append(argv)
        if argv[1:3] == ["release", "download"]:
            target = argv[argv.index("--pattern") + 1].removeprefix("agent-orchestration-")
            queued = self.download_results.get(target)
            result = (queued.pop(0) if len(queued) > 1 else queued[0]) if queued else (0, "")
            if result[0]:
                return result
            Path(argv[argv.index("--dir") + 1], "agent-orchestration-" + target).write_bytes(self.served[target])
            return 0, ""
        if argv[1:3] == ["attestation", "verify"]:
            return self.attest_result
        self.fail(argv)

    def check(self, base=None, **kwargs):
        report = Report()
        check.check_engine_pins(str(self.root), report, base or self.base, self.run_command, **kwargs)
        return report

    def calls(self, kind, target=None):
        return [argv for argv in self.network if argv[1:3] == kind
                and (target is None or "agent-orchestration-" + target in " ".join(argv))]

    def test_changed_rows_pass_when_digest_and_attestation_match(self):
        self.write(PIN, pins("1.0.1"))
        report = self.check()
        self.assertEqual(report.lines, [])
        self.assertEqual(len(self.calls(["release", "download"])), len(TARGETS))
        verify = self.calls(["attestation", "verify"])
        self.assertEqual(len(verify), len(TARGETS))
        for flag, value in (("--repo", "acme/widgets"), ("--signer-workflow", WORKFLOW),
                            ("--source-ref", "refs/tags/engine-v1.0.1"), ("--source-digest", self.tag_commit)):
            self.assertEqual(verify[0][verify[0].index(flag) + 1], value)

    def test_annotated_tag_attests_against_its_commit(self):
        self.annotated["engine-v1.0.1"] = "e" * 40
        self.write(PIN, pins("1.0.1"))
        self.assertEqual(self.check().lines, [])
        verify = self.calls(["attestation", "verify"])[0]
        self.assertEqual(verify[verify.index("--source-digest") + 1], self.tag_commit)

    def test_wrong_digest_names_row_expected_actual_and_rerun_without_retry(self):
        wrong = "f" * 64
        self.write(PIN, pins("1.0.1", **{"linux-x64-musl": wrong}))
        errors = self.check().errors
        self.assertEqual(len(errors), 1)
        actual = digest(self.served["linux-x64-musl"])
        for part in ("engine-pins:", "1.0.1 linux-x64-musl " + wrong, actual, "rerun python3 tools/repo.py check --base"):
            self.assertIn(part, errors[0])
        self.assertEqual(len(self.calls(["release", "download"], "linux-x64-musl")), 1)
        self.assertEqual(self.now, 0)
        self.assertEqual(len(self.calls(["release", "download"])), len(TARGETS))

    def test_failed_attestation_is_an_error_and_not_retried(self):
        self.write(PIN, pins("1.0.1"))
        self.attest_result = (1, "no matching attestations found")
        errors = self.check().errors
        self.assertEqual(len(errors), len(TARGETS))
        self.assertIn("no matching attestations found", errors[0])
        self.assertEqual(len(self.calls(["attestation", "verify"])), len(TARGETS))
        self.assertEqual(self.now, 0)

    def test_bad_gateway_twice_then_success_passes(self):
        self.write(PIN, pins("1.0.1"))
        self.download_results["darwin-arm64"] = [(1, "HTTP 502: Bad Gateway"), (1, "HTTP 502: Bad Gateway"), (0, "")]
        report = self.check()
        self.assertEqual(report.lines, [])
        self.assertEqual(len(self.calls(["release", "download"], "darwin-arm64")), 3)

    def test_bad_gateway_until_the_deadline_is_an_error(self):
        self.write(PIN, pins("1.0.1"))
        self.download_results["darwin-arm64"] = [(1, "HTTP 502: Bad Gateway")]
        errors = self.check().errors
        self.assertEqual(len(errors), 1)
        self.assertIn("gave up at the deadline", errors[0])
        self.assertIn("1.0.1 darwin-arm64", errors[0])
        self.assertGreaterEqual(self.now, check.WAIT_SECONDS)

    def test_missing_release_is_an_error_with_the_action(self):
        self.write(PIN, pins("1.0.1"))
        for target in TARGETS:
            self.download_results[target] = [(1, "release not found")]
        errors = self.check().errors
        self.assertEqual(len(errors), len(TARGETS))
        self.assertIn("publish engine-v1.0.1 with .github/workflows/engine-release.yml", errors[0])
        self.assertIn("rerun python3 tools/repo.py check --base", errors[0])

    def test_missing_tag_is_an_error_without_downloads(self):
        self.write(PIN, pins("1.0.1"))
        del self.tags["engine-v1.0.1"]
        errors = self.check().errors
        self.assertEqual(len(errors), 1)
        self.assertIn("engine-v1.0.1 is not on origin", errors[0])
        self.assertEqual(self.calls(["release", "download"]), [])

    def test_unchanged_engine_txt_makes_no_network_call_and_prints_nothing(self):
        self.write("README", "changed\n")
        with mock.patch("builtins.print") as printed:
            report = self.check()
        self.assertEqual(report.lines, [])
        self.assertEqual(self.network, [])
        printed.assert_not_called()
        self.assertTrue(all(argv[1] in ("merge-base", "show") for argv in self.git_calls), self.git_calls)

    def test_new_engine_txt_checks_every_row(self):
        self.git("rm", "-q", PIN)
        self.base = self.commit()
        self.write(PIN, pins("1.0.1"))
        report = self.check()
        self.assertEqual(report.lines, [])
        self.assertEqual(len(self.calls(["release", "download"])), len(TARGETS))

    def test_repository_without_engine_txt_checks_nothing(self):
        self.git("rm", "-q", PIN)
        self.base = self.commit()
        self.assertEqual(self.check().lines, [])
        self.assertEqual(self.network, [])

    def test_deleted_engine_txt_must_be_restored(self):
        (self.root / PIN).unlink()
        errors = self.check().errors
        self.assertEqual(len(errors), 1)
        self.assertIn(f"engine.txt must exist; action: restore it with git checkout {self.base} -- {PIN}", errors[0])
        self.assertEqual(self.network, [])

    def test_launcher_and_installer_format_is_required_without_network(self):
        rows = pins("1.0.0")
        first = rows.splitlines()[0]
        cases = {
            "crlf": (rows.replace("\n", "\r\n"), "line 1"),
            "no final newline": (rows[:-1], "the last line has no newline"),
            "tab": (rows.replace(first, first.replace(" ", "\t", 1)), "line 1"),
            "two spaces": (rows.replace(first, first.replace(" ", "  ", 1)), "line 1"),
            "uppercase digest": (rows.replace(first, first.upper().replace("LINUX-X64-GNU", "linux-x64-gnu")), "line 1"),
            "empty line": (rows + "\n", "line 6"),
        }
        for name, (text, where) in cases.items():
            with self.subTest(name):
                (self.root / PIN).write_bytes(text.encode())
                errors = self.check().errors
                self.assertEqual(len(errors), 1, errors)
                self.assertIn(where, errors[0])
                self.assertIn("'<version> <target> <sha256>'", errors[0])
                self.assertEqual(self.network, [])

    def test_no_call_starts_after_the_deadline_and_none_outlives_it(self):
        self.write(PIN, pins("1.0.1"))
        self.hang = "fail"
        errors = self.check(wait_seconds=5).errors
        self.assertEqual(len(errors), len(TARGETS))
        self.assertLessEqual(self.now, 5)
        for started, timeout in self.starts:
            self.assertLess(started, 5)
            self.assertLessEqual(started + timeout, 5)
        self.assertIn("not checked, the deadline passed", errors[-1])

    def test_no_step_of_a_row_starts_at_the_deadline(self):
        self.write(PIN, pins("1.0.1"))
        self.hang = "succeed"
        errors = self.check(wait_seconds=5).errors
        self.assertIn("not started: the deadline passed", errors[0])
        self.assertEqual(self.calls(["attestation", "verify"]), [])

    def test_only_the_changed_row_is_downloaded(self):
        self.tags["engine-v1.0.0"] = self.tag_commit
        self.served["linux-arm64-gnu"] = b"rebuilt\n"
        self.write(PIN, pins("1.0.0", **{"linux-arm64-gnu": digest(b"rebuilt\n")}))
        report = self.check()
        self.assertEqual(report.lines, [])
        downloads = self.calls(["release", "download"])
        self.assertEqual(len(downloads), 1)
        self.assertIn("agent-orchestration-linux-arm64-gnu", downloads[0])
        self.assertIn("engine-v1.0.0", downloads[0])

    def test_merge_group_compares_against_the_group_base(self):
        self.write(PIN, pins("1.0.1"))
        group_base = self.commit()
        self.write("README", "queued change\n")
        self.commit()
        self.assertEqual(self.check(group_base).lines, [])
        self.assertEqual(self.network, [])
        self.assertEqual(self.check(self.base).lines, [])
        self.assertEqual(len(self.calls(["release", "download"])), len(TARGETS))


    def test_branch_behind_a_new_pin_on_the_base_checks_nothing(self):
        branch = self.git("rev-parse", "HEAD").strip()
        self.write(PIN, pins("1.0.1"))
        main = self.commit()
        self.git("checkout", "-q", branch)
        self.write("README", "pr change\n")
        self.commit()
        self.assertEqual(self.check(main).lines, [])
        self.assertEqual(self.network, [])


if __name__ == "__main__":
    unittest.main()
