"""The opt-in lookup of the engine by the signed identity of the skill folder."""

import hashlib
import os
import shutil
import subprocess
import unittest

from tests import test_skill_launcher as base

SOURCE_HASH = "5" * 64
MARKERS = ("b" * 16, "0a" * 8)


class SignedEngine(unittest.TestCase):
    def setUp(self):
        base.Launcher.setUp(self)
        self.checkout = self.root / "checkout"
        skill = self.checkout / "skills/agent-orchestration"
        (self.checkout / "bin").mkdir(parents=True)
        shutil.copyfile(base.ROOT / "bin/orch", self.checkout / "bin/orch")
        (skill / "engine-changes").mkdir(parents=True)
        shutil.copytree(self.scripts, skill / "scripts")
        (skill / "SKILL.md").write_text('---\nmetadata:\n  version: "1.2.3"\n---\n  version: "9.9.9"\n')
        for name in MARKERS:
            (skill / "engine-changes" / name).touch()
        (skill / "engine-changes/README.md").touch()
        (skill / "engine-changes" / ("c" * 16)).write_text("not empty")
        text = "".join(f"{line}\n" for line in ("1.2.3", *sorted(MARKERS)))
        self.identity = hashlib.sha256(text.encode()).hexdigest()
        self.skill = skill
        self.bundled = skill / "scripts/orch"

        self.signed = self.root / "signed"
        self.signed.write_text(
            f"""#!/bin/sh
[ "$1" = --self-check ] || {{ echo "signed $*"; exit 0; }}
echo '{{"schema":2,"source_hash":"{SOURCE_HASH}"}}'
"""
        )
        sha = hashlib.sha256(self.signed.read_bytes()).hexdigest()
        self.rows = f"1.2.3 {base.TARGET} {sha} {SOURCE_HASH}"
        self.record = self.cache / f"identity-{self.identity}"
        self.resolver = skill / "scripts/engine-resolver.mjs"
        self.write(
            "node",
            '[ "$1" != --version ] || { echo "${NODE_VERSION:-v24.0.0}"; exit 0; }\n'
            'echo "$*" >> "$HOME/asked"\nprintf "%s\\n" "$ROWS"\nexit "${ANSWER:-0}"\n',
        )
        self.write(
            "curl",
            'for url; do :; done\necho "$url" >> "$HOME/log"\n'
            'case $url in */engine-src-*) cat "$SIGNED" ;; *) cat "$PAYLOAD" ;; esac\n',
        )
        self.env |= {"SIGNED": str(self.signed), "ROWS": self.rows}

    def write(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)

    def run_orch(self, *args, entry=None, **env):
        return subprocess.run(
            [*self.shell, entry or self.checkout / "bin/orch", *args],
            env=self.env | env,
            cwd=self.root,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def lines(self, name):
        path = self.root / name
        return path.read_text().splitlines() if path.exists() else []

    def assert_engine_txt(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.lines("log"),
            [f"https://mirror.invalid/engine-v1.2.3/agent-orchestration-{base.TARGET}"],
        )
        self.assertTrue(self.final.exists())
        self.assertFalse(self.record.exists())

    def test_the_default_uses_engine_txt_and_asks_nothing(self):
        for value in ({}, {"AO_ENGINE_FINGERPRINT": ""}, {"AO_ENGINE_FINGERPRINT": "0"}):
            with self.subTest(value=value):
                shutil.rmtree(self.cache, ignore_errors=True)
                (self.root / "log").unlink(missing_ok=True)
                result = self.run_orch("install", **value)
                self.assert_engine_txt(result)
                self.assertEqual(result.stderr, "")
                self.assertEqual(self.lines("asked"), [])
                self.record.write_text(self.rows + "\n")
                answer = self.run_orch("probe", entry=self.bundled, **value).stdout
                self.assertTrue(answer.endswith("|probe\n"), answer)

    def test_the_opt_in_installs_and_runs_the_signed_engine_in_every_shell(self):
        for name, shell in base.SHELLS.items():
            with self.subTest(shell=name):
                self.shell = shell
                shutil.rmtree(self.cache, ignore_errors=True)
                for log in ("log", "asked"):
                    (self.root / log).unlink(missing_ok=True)
                result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.lines("asked"), [f"{self.resolver} {self.skill} {self.identity}"])
                self.assertEqual(
                    self.lines("log"),
                    [f"https://mirror.invalid/engine-src-{SOURCE_HASH}/agent-orchestration-{base.TARGET}"],
                )
                for entry in (None, self.bundled):
                    call = self.run_orch("probe", "a b", entry=entry, AO_ENGINE_FINGERPRINT="1")
                    self.assertEqual((call.returncode, call.stdout), (0, "signed probe a b\n"), call.stderr)
                self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (1, 1))

    def test_an_installed_skill_without_a_checkout_asks_its_own_resolver(self):
        installed = self.root / "installed skill"
        self.skill.rename(installed)
        shutil.rmtree(self.checkout)
        entry = installed / "scripts/orch"
        result = self.run_orch("install", entry=entry, AO_ENGINE_FINGERPRINT="require")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.lines("asked"), [f"{installed}/scripts/engine-resolver.mjs {installed} {self.identity}"]
        )
        call = self.run_orch("probe", entry=entry, AO_ENGINE_FINGERPRINT="1")
        self.assertEqual((call.returncode, call.stdout), (0, "signed probe\n"), call.stderr)

    def test_the_shipped_resolver_is_the_pinned_build(self):
        shipped = (base.SKILL / "scripts/engine-resolver.mjs").read_bytes()
        pin = (base.ROOT / "engine/src/installer/engine-resolver.sha256").read_text()
        action = "action: run node tooling/build-resolver-bundle.ts in engine/ and commit both files"
        self.assertEqual(hashlib.sha256(shipped).hexdigest() + "\n", pin, action)

    def test_no_answer_falls_back_to_engine_txt_unless_required(self):
        cases = {
            "no answer": {"ANSWER": "3"},
            "old node": {"NODE_VERSION": "v22.1.0"},
            "no resolver": {},
        }
        for name, change in cases.items():
            with self.subTest(name):
                if name == "no resolver":
                    self.resolver.unlink()
                shutil.rmtree(self.cache, ignore_errors=True)
                (self.root / "log").unlink(missing_ok=True)
                required = self.run_orch("install", AO_ENGINE_FINGERPRINT="require", **change)
                self.assertEqual(required.returncode, 1)
                self.assertEqual(required.stderr.count("action:"), 1, required.stderr)
                self.assertEqual(self.lines("log"), [])
                result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", **change)
                self.assert_engine_txt(result)
                self.assertIn("using engine.txt", result.stderr)

    def test_a_refused_or_malformed_answer_installs_nothing(self):
        version, target, sha, source = self.rows.split()
        cases = {
            "refused": {"ANSWER": "1"},
            "crashed": {"ANSWER": "139"},
            "empty": {"ROWS": ""},
            "another host": {"ROWS": f"{version} linux-other {sha} {source}"},
            "no source": {"ROWS": f"{version} {target} {sha}"},
            "short sha": {"ROWS": f"{version} {target} {sha[1:]} {source}"},
            "path": {"ROWS": f"../x {target} {sha} {source}"},
            "extra field": {"ROWS": f"{self.rows} x"},
        }
        for name, change in cases.items():
            with self.subTest(name):
                result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", **change)
                self.assertEqual(result.returncode, 1)
                self.assertIn("rejected", result.stderr)
                self.assertEqual(self.lines("log"), [])
                self.assertFalse(self.cache.exists())

    def test_a_binary_of_other_bytes_or_sources_is_never_installed(self):
        original = self.signed.read_text()
        self.signed.write_text(original + "# tampered\n")
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn("SHA-256 mismatch", result.stderr)
        self.signed.write_text(original.replace(SOURCE_HASH, "6" * 64))
        sha = hashlib.sha256(self.signed.read_bytes()).hexdigest()
        result = self.run_orch(
            "install", AO_ENGINE_FINGERPRINT="1", ROWS=f"1.2.3 {base.TARGET} {sha} {SOURCE_HASH}"
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("built from other sources", result.stderr)
        self.assertEqual(list(self.cache.rglob("orch")), [])

    def signed_probe(self):
        return self.run_orch("probe", entry=self.bundled, AO_ENGINE_FINGERPRINT="1").stdout

    def test_a_failed_install_keeps_the_record_and_the_engine_before_it(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        before = self.record.read_bytes()
        original = self.signed.read_text()
        other = original.replace("signed $*", "other $*")
        sources = other.replace(SOURCE_HASH, "6" * 64)
        broken = other.replace("echo '{", "exit 1; echo '{")
        cases = {
            "download": (None, other, "download failed"),
            "digest": (other + "# tampered\n", other, "SHA-256 mismatch"),
            "self-check": (broken, broken, "engine self-check failed"),
            "sources": (sources, sources, "built from other sources"),
        }
        for name, (served, pinned, message) in cases.items():
            with self.subTest(name):
                if served is None:
                    self.signed.unlink()
                else:
                    self.signed.write_text(served)
                sha = hashlib.sha256(pinned.encode()).hexdigest()
                rows = f"1.2.3 {base.TARGET} {sha} {SOURCE_HASH}"
                result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual(self.record.read_bytes(), before)
                self.assertEqual(self.signed_probe(), "signed probe\n")
        self.assertEqual(list(self.cache.glob("orch.tmp.*")), [])
        self.signed.write_text(other)
        sha = hashlib.sha256(other.encode()).hexdigest()
        rows = f"1.2.3 {base.TARGET} {sha} {SOURCE_HASH}"
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows).returncode, 0)
        self.assertEqual(self.record.read_text(), rows + "\n")
        self.assertEqual(self.signed_probe(), "other probe\n")

    def test_a_cached_binary_must_match_the_sources_of_the_answer(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        before = self.record.read_bytes()
        rows = self.rows.replace(SOURCE_HASH, "6" * 64)
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows)
        self.assertEqual(result.returncode, 1)
        self.assertIn("built from other sources", result.stderr)
        self.assertEqual(self.record.read_bytes(), before)
        self.assertEqual(self.signed_probe(), "signed probe\n")
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        self.assertEqual(len(self.lines("log")), 1)

    def test_a_cached_binary_whose_self_check_fails_is_refused(self):
        self.signed.write_text(self.signed.read_text() + '[ ! -e "$HOME/broken" ]\n')
        sha = hashlib.sha256(self.signed.read_bytes()).hexdigest()
        first = f"1.2.3 {base.TARGET} {sha} {SOURCE_HASH}"
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=first).returncode, 0)
        before = self.record.read_bytes()
        (self.root / "broken").touch()
        rows = f"{first}\n1.2.3 linux-other {sha} {SOURCE_HASH}"
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows)
        self.assertEqual(result.returncode, 1)
        self.assertIn("engine self-check failed", result.stderr)
        self.assertEqual(self.record.read_bytes(), before)

    def test_a_host_without_a_build_fails_only_when_required(self):
        self.write("busybox", 'if [ "$1" = uname ]; then echo Darwin x86_64; else exec "$@"; fi\n')
        for entry in (None, self.bundled):
            for value, code in (("", 0), ("0", 0), ("1", 0), ("require", 1)):
                with self.subTest(entry=entry, value=value):
                    result = self.run_orch("install", entry=entry, AO_ENGINE_FINGERPRINT=value)
                    self.assertEqual(result.returncode, code, result.stderr)
                    self.assertIn("no engine build for Darwin x86_64", result.stderr)
                    self.assertEqual(result.stderr.count("action:"), code)
                    self.assertEqual((self.lines("asked"), self.lines("log")), ([], []))

    def test_a_record_that_no_longer_applies_leaves_the_choice_to_engine_txt(self):
        self.assertEqual(self.run_orch("install").returncode, 0)
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        good = self.record.read_text()

        def answer():
            return self.run_orch("probe", entry=self.bundled, AO_ENGINE_FINGERPRINT="1").stdout

        self.assertEqual(answer(), "signed probe\n")
        self.record.write_text("broken\n")
        self.assertTrue(answer().endswith("|probe\n"))
        self.record.write_text(good)
        self.assertEqual(answer(), "signed probe\n")
        elsewhere = self.root / "elsewhere"
        os.replace(self.record, elsewhere)
        self.record.symlink_to(elsewhere)
        self.assertTrue(answer().endswith("|probe\n"))
        self.record.unlink()
        os.replace(elsewhere, self.record)
        (self.skill / "engine-changes" / ("d" * 16)).touch()
        self.assertTrue(answer().endswith("|probe\n"))

    def test_launcher_scripts_avoid_bash32_incompatibilities(self):
        import re

        scripts = self.skill / "scripts"
        # Detect unparenthesized `case ... in <pat>)` inside `$(...)` (breaks bash 3.2)
        # and common bash 4+ constructs in launcher entry scripts.
        bad_constructs = (
            (re.compile(r"\b(?:mapfile|readarray)\b"), "mapfile/readarray"),
            (re.compile(r"\bdeclare\s+-A\b"), "declare -A"),
            (re.compile(r"\$\{[^}]*(?:,,|\^\^)"), "case modification expansion"),
            (re.compile(r"(?<!\|)\|&(?!&)"), "|& pipe"),
        )
        for name in ("orch", "orch-launcher.sh"):
            path = scripts / name
            text = path.read_text(encoding="utf-8")
            with self.subTest(script=name):
                check = subprocess.run(["sh", "-n", str(path)], capture_output=True, text=True)
                self.assertEqual(check.returncode, 0, check.stderr)
                depth = 0
                in_single = False
                for lineno, line in enumerate(text.splitlines(), 1):
                    stripped = line.lstrip()
                    if stripped.startswith("#"):
                        continue
                    if depth > 0 and re.search(r"\bcase\b.*\bin\s+[^(\s]", line):
                        self.fail(f"{name}:{lineno}: unparenthesized case pattern inside $(...): {line.strip()}")
                    for pat, label in bad_constructs:
                        if pat.search(line):
                            self.fail(f"{name}:{lineno}: bash 4+ {label}: {line.strip()}")
                    i = 0
                    while i < len(line):
                        ch = line[i]
                        if ch == "'" and (i == 0 or line[i - 1] != "\\"):
                            in_single = not in_single
                        elif not in_single and ch == "#" and (i == 0 or line[i - 1].isspace()):
                            break
                        elif not in_single and ch == "$" and i + 1 < len(line) and line[i + 1] == "(":
                            depth += 1
                            i += 1
                        elif not in_single and ch == ")" and depth > 0:
                            depth -= 1
                        i += 1


if __name__ == "__main__":
    unittest.main()
