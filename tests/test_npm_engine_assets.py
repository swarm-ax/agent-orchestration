"""The npm publish job takes only engine binaries whose attestation names the engine tag and its commit."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from tests._isolation import isolate_module
from tools import npm_engine_assets as assets, repo_engine_release

setUpModule = isolate_module
NODE_ASSET = "agent-orchestration-node.mjs"
PIN = "skills/agent-orchestration/scripts/engine.txt"
BINARIES = {name: f"binary {name}\n".encode() for name in assets.ASSETS}
DIGESTS = {name: hashlib.sha256(data).hexdigest() for name, data in BINARIES.items()}


def pins(version):
    return "".join(f"{version} {name.removeprefix('agent-orchestration-')} {DIGESTS[name]}\n" for name in assets.ASSETS)


class EngineAssets(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.write("engine/a", "one")
        self.write(PIN, pins("1.0.0"))
        self.git("tag", "engine-v1.0.0", self.commit())
        self.commit_sha = self.git("rev-parse", "HEAD").strip()
        self.timeouts = []
        self.releases = None  # by tag: whether it is a draft and the assets it lacks; None serves every tag complete
        self.calls, self.published, self.trusted, self.engine_txt = [], True, True, pins("1.0.0")
        self.served, self.listed = dict(BINARIES), dict(DIGESTS)  # the bytes gh downloads, the digests GitHub lists

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=self.repo,
                              capture_output=True, text=True, check=True).stdout

    def write(self, path, text):
        (self.repo / path).parent.mkdir(parents=True, exist_ok=True)
        (self.repo / path).write_text(text)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "fixture")
        return self.git("rev-parse", "HEAD").strip()

    def command(self, argv, cwd, timeout=None):
        self.timeouts.append(timeout)
        if argv[0] == "git":
            result = subprocess.run(argv, cwd=cwd, capture_output=True, text=True)
            return result.returncode, result.stdout + result.stderr
        self.calls.append(argv)
        if argv[1:3] == ["release", "view"]:
            if not self.published:
                return 1, "release not found"
            if self.releases is not None and argv[3] not in self.releases:
                return 1, "release not found"
            draft, missing = (self.releases or {}).get(argv[3], (False, ()))
            names = [name for name in (*assets.ASSETS, "engine.txt", NODE_ASSET) if name not in missing]
            return 0, json.dumps({"isDraft": draft, "assets": [
                {"name": name, "digest": "sha256:" + self.listed.get(name, "0" * 64)} for name in names]})
        if argv[1:3] == ["release", "download"]:
            for name, data in {**self.served, "engine.txt": self.engine_txt.encode()}.items():
                (Path(argv[argv.index("--dir") + 1]) / name).write_bytes(data)
            return 0, ""
        if argv[1:3] == ["attestation", "verify"]:
            return (0, "") if self.trusted else (1, "no matching attestation")
        self.fail(argv)

    def fetch(self, **kwargs):
        out = self.root / "out"
        assets.fetch(self.repo, self.command, "acme/widgets", "engine-v1.0.0", self.commit_sha, out, **kwargs)
        return out

    def test_every_binary_and_engine_txt_is_verified_against_the_tag_and_its_commit(self):
        out = self.fetch()
        verified = [call for call in self.calls if call[1:3] == ["attestation", "verify"]]
        self.assertEqual([Path(call[3]).name for call in verified], [*assets.ASSETS, "engine.txt"])
        for call in verified:
            self.assertEqual(call[call.index("--source-ref") + 1], "refs/tags/engine-v1.0.0")
            self.assertEqual(call[call.index("--source-digest") + 1], self.commit_sha)
            self.assertEqual(call[call.index("--signer-workflow") + 1],
                             "acme/widgets/.github/workflows/engine-release.yml")
        self.assertEqual({path.name: path.read_bytes() for path in out.iterdir()}, BINARIES)
        self.assertEqual({path.stat().st_mode & 0o7777 for path in out.iterdir()}, {0o755})

    def test_an_unattested_file_stops_before_anything_is_staged(self):
        self.trusted = False
        now, sleeps = [0.0], []

        def sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds

        with mock.patch.object(assets.time, "monotonic", lambda: now[0]), mock.patch.object(assets.time, "sleep", sleep), \
                self.assertRaisesRegex(ValueError, "attestation verify failed|gave up"):
            self.fetch(wait_seconds=600)
        self.assertEqual(sleeps, [], "a rejected attestation was retried")
        self.assertEqual(sum(call[1:3] == ["attestation", "verify"] for call in self.calls), 1)
        self.assertFalse((self.root / "out").exists())

    def test_a_downloaded_binary_that_differs_from_the_attested_engine_txt_is_refused(self):
        name = "agent-orchestration-darwin-arm64"
        self.served[name] = b"tampered\n"  # GitHub's listing and engine.txt still agree with each other
        with self.assertRaisesRegex(ValueError, "darwin-arm64 differs"):
            self.fetch()

    def test_a_github_digest_that_differs_from_the_attested_engine_txt_is_refused(self):
        self.listed["agent-orchestration-darwin-arm64"] = "f" * 64  # the bytes and engine.txt still agree
        with self.assertRaisesRegex(ValueError, "darwin-arm64 differs"):
            self.fetch()

    def test_an_engine_txt_of_another_version_is_refused(self):
        self.engine_txt = pins("1.0.1")
        with self.assertRaisesRegex(ValueError, "names 1.0.1, not engine-v1.0.0"):
            self.fetch()

    def test_an_unpublished_release_is_waited_for_then_refused(self):
        self.published = False
        with self.assertRaisesRegex(ValueError, "no complete asset set"):
            self.fetch()

    def test_a_transient_query_or_download_failure_is_retried_within_the_deadline(self):
        real, failures = self.command, {"release view": 1, "release download": 1}

        def flaky(argv, cwd, timeout=None):
            key = " ".join(argv[1:3])
            if failures.get(key):
                failures[key] -= 1
                if key == "release download":  # gh leaves what it fetched before the failure, then refuses to overwrite it
                    (Path(argv[argv.index("--dir") + 1]) / assets.ASSETS[0]).write_bytes(b"partial")
                return 1, "HTTP 502"
            if key == "release download":
                for name in {**BINARIES, "engine.txt": 0}:
                    self.assertFalse((Path(argv[argv.index("--dir") + 1]) / name).exists(), f"{name} left over")
            return real(argv, cwd, timeout)

        self.command = flaky
        sleeps = []
        with mock.patch.object(assets.time, "sleep", sleeps.append):
            self.assertEqual({path.name for path in self.fetch(wait_seconds=600).iterdir()}, set(BINARIES))
        self.assertEqual(failures, {"release view": 0, "release download": 0})
        self.assertEqual(len(sleeps), 2)

    def test_every_wait_is_cut_to_the_time_left_and_the_deadline_is_final(self):
        self.published = False
        now, sleeps = [100.0], []

        def sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds

        with mock.patch.object(assets.time, "monotonic", lambda: now[0]), mock.patch.object(assets.time, "sleep", sleep):
            with self.assertRaisesRegex(ValueError, "gave up at the deadline"):
                self.fetch(wait_seconds=65)
        self.assertEqual(sleeps, [30, 30, 5])
        self.assertEqual([call[1:3] for call in self.calls].count(["release", "view"]), 3, "a query started at the deadline")
        # each command may run only as long as the time left (65, 35, then the 10 s floor), never the first allowance again
        self.assertEqual(self.timeouts, [65, 35, 10])

    def test_the_command_prints_only_the_engine_tag_on_stdout(self):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err), mock.patch.object(assets, "sh", self.command):
            self.assertEqual(assets.main(["--repo", "acme/widgets", "--release-tag", "v1.0.0",
                                          "--out", str(self.root / "out")], self.repo), 0)
        self.assertEqual(out.getvalue(), "engine-v1.0.0\n")
        self.assertIn("verified engine-v1.0.0", err.getvalue())

    def test_the_tag_must_have_been_built_from_the_engine_tree_of_this_release(self):
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.0", "acme/widgets"), ("engine-v1.0.0", self.commit_sha))
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.1", "acme/widgets"), ("engine-v1.0.0", self.commit_sha))
        self.git("tag", "engine-v1.0.1", self.commit_sha)
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.1", "acme/widgets")[0], "engine-v1.0.1")
        self.write("engine/a", "two")
        self.commit()
        with self.assertRaisesRegex(ValueError, "no engine-v1.0.2 or engine-v1.0.0 tag"):
            assets.engine_tag(self.repo, self.command, "1.0.2", "acme/widgets")
        (self.repo / PIN).unlink()
        self.git("tag", "engine-v1.0.2", self.commit())
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.2", "acme/widgets")[0], "engine-v1.0.2")
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.10", "acme/widgets")[0], "engine-v1.0.2")
        self.write("engine/a", "three")
        self.commit()
        with self.assertRaisesRegex(ValueError, "no engine-v1.0.3 tag or complete older engine release"):
            assets.engine_tag(self.repo, self.command, "1.0.3", "acme/widgets")

    def without_pin(self, *versions):
        """Drop engine.txt and tag the same engine/ tree with each version."""
        (self.repo / PIN).unlink()
        commit = self.commit()
        for version in versions:
            self.git("tag", "engine-v" + version, commit)

    def test_without_engine_txt_a_missing_draft_or_incomplete_release_is_skipped_as_in_the_release_plan(self):
        self.without_pin("1.0.9", "1.0.10")
        self.git("init", "-q", "--bare", str(self.root / "remote"))
        self.git("remote", "add", "origin", str(self.root / "remote"))
        self.git("push", "-q", "origin", "--tags")
        whole = (False, ())
        cases = {"no release": None, "draft": (True, ())}
        cases |= {"without " + name: (False, (name,)) for name in (assets.ASSETS[0], "engine.txt", NODE_ASSET)}
        for name, newest in cases.items():
            with self.subTest(name):
                self.releases = {"engine-v1.0.9": whole} | ({"engine-v1.0.10": newest} if newest else {})
                tag = assets.engine_tag(self.repo, self.command, "1.0.11", "acme/widgets")[0]
                self.assertEqual(tag, "engine-v1.0.9")
                planned = repo_engine_release.published_engine(self.repo, self.command, "acme/widgets", "1.0.11")
                self.assertEqual("engine-v" + planned[0], tag)
        self.releases = {"engine-v1.0.9": whole, "engine-v1.0.10": whole}
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.11", "acme/widgets")[0], "engine-v1.0.10")
        self.releases = {}
        with self.assertRaisesRegex(ValueError, "no engine-v1.0.11 tag or complete older engine release"):
            assets.engine_tag(self.repo, self.command, "1.0.11", "acme/widgets")

    def test_without_engine_txt_an_older_release_of_this_tree_is_found_behind_another_tree(self):
        self.without_pin("1.0.9")
        self.write("engine/a", "two")
        self.git("tag", "engine-v1.0.10", self.commit())
        self.write("engine/a", "one")
        self.commit()
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.11", "acme/widgets")[0], "engine-v1.0.9")

    def test_the_tag_of_this_version_is_chosen_before_its_release_is_published(self):
        self.without_pin("1.0.9", "1.0.10")
        self.releases = {"engine-v1.0.9": (False, ())}
        self.assertEqual(assets.engine_tag(self.repo, self.command, "1.0.10", "acme/widgets")[0], "engine-v1.0.10")
        self.assertEqual(self.calls, [])

    def test_a_failed_query_for_an_older_release_is_retried_and_never_skips_it(self):
        self.without_pin("1.0.9", "1.0.10")
        real, failures = self.command, [1]

        def flaky(argv, cwd, timeout=None):
            if argv[0] == "gh" and failures:
                failures.pop()
                return 1, "HTTP 502"
            return real(argv, cwd, timeout)

        with mock.patch.object(assets.time, "sleep") as sleep:
            deadline = assets.time.monotonic() + 600
            self.assertEqual(assets.engine_tag(self.repo, flaky, "1.0.11", "acme/widgets", deadline)[0], "engine-v1.0.10")
        self.assertEqual(sleep.call_count, 1)
        failures.append(1)
        with self.assertRaisesRegex(ValueError, "HTTP 502"):
            assets.engine_tag(self.repo, flaky, "1.0.11", "acme/widgets")


if __name__ == "__main__":
    unittest.main()
