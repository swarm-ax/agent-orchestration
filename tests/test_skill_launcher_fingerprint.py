"""The opt-in lookup of the engine by the signed identity of the skill folder."""

import hashlib
import os
import re
import shutil
import subprocess
import sys
import time
import unittest

from tests import test_skill_launcher as base

SOURCE_HASH = "5" * 64
MARKERS = ("b" * 16, "0a" * 8)
SELF_CHECK = f"""[ "$1" != --self-check ] || {{ echo '{{"schema":2,"source_hash":"{SOURCE_HASH}"}}'; exit 0; }}\n"""


def row(payload, target=base.TARGET, source=SOURCE_HASH, **change):
    """The line of engine-resolver.mjs for the bytes of an asset."""
    data = payload if isinstance(payload, bytes) else payload.encode()
    sha = change.get("sha", hashlib.sha256(data).hexdigest())
    return f"1.2.3 {target} {sha} {source} {change.get('size', len(data))}"


def recorded(rows):
    return "".join(line.rpartition(" ")[0] + "\n" for line in rows.splitlines())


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
        self.rows = row(self.signed.read_bytes())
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

    def test_background_publishes_the_identity_after_verification_and_calls_stay_offline(self):
        script = self.signed.read_text().replace("echo '{", '[ ! -e "$RECORD" ] || exit 1\n' + "echo '{")
        self.signed.write_text(script)
        rows = row(self.signed.read_bytes())
        self.env.update(AO_ENGINE_FINGERPRINT="require", ROWS=rows, RECORD=str(self.record))
        result = self.run_orch("install", "--background")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
        self.assertEqual(self.record.read_text(), recorded(rows))
        for entry in (None, self.bundled):
            call = self.run_orch("probe", entry=entry, ANSWER="4")
            self.assertEqual((call.returncode, call.stdout, call.stderr), (0, "signed probe\n", ""))
        self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (1, 1))

    def test_background_failure_keeps_the_identity_and_backs_off(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="require").returncode, 0)
        before = self.record.read_bytes()
        [marker] = self.cache.rglob("orch.verified")
        marker.rename(self.root / "saved-marker")
        self.env["AO_ENGINE_FINGERPRINT"] = "require"
        result = self.run_orch("install", "--background", ROWS=row("bad"))
        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "", ""))
        self.assertEqual(self.record.read_bytes(), before)
        [retry] = self.cache.rglob(".retry")
        next_attempt, *failure = retry.read_text().split()
        self.assertGreater(int(next_attempt), time.time())
        self.assertEqual(failure, ["1", "sha_mismatch"])
        for pattern in (".orch.*", "orch.tmp.*", ".install"):
            self.assertEqual(list(self.cache.rglob(pattern)), [])
        again = self.run_orch("install", "--background")
        self.assertEqual((again.returncode, again.stdout, again.stderr), (0, "", ""))
        self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (2, 2))
        self.assertEqual(self.record.read_bytes(), before)

    def test_wait_joins_an_in_flight_signed_install(self):
        (self.skill / "scripts/orch.py").unlink()
        (self.skill / "scripts/engine.txt").unlink()
        self.write(
            "curl",
            'echo fetch >> "$HOME/log"\n'
            'while [ ! -f "$HOME/release-download" ]; do /bin/sleep 0.05; done\n'
            'cat "$SIGNED"\n',
        )
        self.write("sleep", 'touch "$HOME/waiting"\nexec /bin/sleep "$@"\n')
        env = self.env | {"AO_ENGINE_FINGERPRINT": "require", "AO_ENGINE_WAIT_SECONDS": "10"}
        release = self.root / "release-download"

        def start(*args):
            return subprocess.Popen(
                [*self.shell, self.bundled, *args], env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )

        def wait_for(ready):
            deadline = time.monotonic() + 5
            while not ready() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(ready())

        with start("install", "--background") as installer:
            try:
                wait_for(lambda: bool(self.lines("log")))
                with start("probe", "a b") as waiter:
                    try:
                        wait_for((self.root / "waiting").exists)
                        self.assertFalse(self.record.exists())
                    finally:
                        release.touch()
                    self.assertEqual(waiter.communicate(timeout=10), ("signed probe a b\n", ""))
                    self.assertEqual(waiter.returncode, 0)
            finally:
                release.touch()
            self.assertEqual(installer.communicate(timeout=5), ("", ""))
            self.assertEqual((len(self.lines("asked")), len(self.lines("log"))), (1, 1))

    def test_the_default_uses_engine_txt_and_asks_nothing(self):
        for value in ({}, {"AO_ENGINE_FINGERPRINT": ""}, {"AO_ENGINE_FINGERPRINT": "0"}):
            with self.subTest(value=value):
                shutil.rmtree(self.cache, ignore_errors=True)
                (self.root / "log").unlink(missing_ok=True)
                result = self.run_orch("install", **value)
                self.assert_engine_txt(result)
                self.assertEqual(result.stderr, "")
                self.assertEqual(self.lines("asked"), [])
                self.record.write_text(recorded(self.rows))
                answer = self.run_orch("probe", entry=self.bundled, **value).stdout
                self.assertTrue(answer.endswith("|probe\n"), answer)

    def test_the_resolver_prefers_an_absolute_node_override_outside_path(self):
        override = self.root / "custom node"
        (self.bin / "node").rename(override)
        self.write("node", "echo v16.20.2\n")
        result = self.run_orch(
            "install", AO_ENGINE_FINGERPRINT="require", AO_NODE=str(override), NODE_VERSION="v18.0.0"
        )
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertTrue(self.record.is_file())
        self.assertEqual(self.lines("asked"), [f"{self.resolver} {self.skill} {self.identity}"])

    def test_node_missing(self):
        (self.bin / "node").unlink()
        tools = self.root / "tools without node"
        tools.mkdir()
        for directory in ("/usr/bin", "/bin"):
            for path in base.Path(directory).iterdir():
                if path.name != "node" and not os.path.lexists(tools / path.name):
                    (tools / path.name).symlink_to(path)
        self.assert_resolver_needs_node("node_missing", "none", PATH=f"{self.bin}:{tools}")

    def test_node_too_old(self):
        self.assert_resolver_needs_node("node_too_old", "v16.20.2", NODE_VERSION="v16.20.2")

    def assert_resolver_needs_node(self, reason, version, **env):
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="require", **env)
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertIn(
            f"{reason}: Node 18+ is required to verify the signed engine on first install (found: {version})",
            result.stderr,
        )
        self.assertIn("AO_NODE=/path/to/node", result.stderr)
        self.assertIn("references/no-python.md", result.stderr)
        self.assertEqual((result.stderr.count("action:"), self.lines("asked"), self.lines("log")), (1, [], []))
        self.assertFalse(self.record.exists())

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
            "old node": {"NODE_VERSION": "v16.20.2"},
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

    def test_a_verified_engine_can_be_reinstalled_with_old_node(self):
        env = {"AO_ENGINE_FINGERPRINT": "require"}
        self.assertEqual(self.run_orch("install", **env).returncode, 0)
        result = self.run_orch("install", NODE_VERSION="v16.20.2", **env)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertIn("already installed", result.stdout)
        self.assertEqual(len(self.lines("log")), 1)
        self.assertEqual(len(self.lines("asked")), 1)

    def test_a_refused_or_malformed_answer_installs_nothing(self):
        version, target, sha, source, size = self.rows.split()
        cases = {
            "refused": {"ANSWER": "1"},
            "crashed": {"ANSWER": "139"},
            "empty": {"ROWS": ""},
            "another host": {"ROWS": f"{version} linux-other {sha} {source} {size}"},
            "no source": {"ROWS": f"{version} {target} {sha}"},
            "short sha": {"ROWS": f"{version} {target} {sha[1:]} {source} {size}"},
            "path": {"ROWS": f"../x {target} {sha} {source} {size}"},
            "no size": {"ROWS": f"{version} {target} {sha} {source}"},
            "size of zero": {"ROWS": f"{version} {target} {sha} {source} 0"},
            "size of text": {"ROWS": f"{version} {target} {sha} {source} 1x"},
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
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=row(self.signed.read_bytes()))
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
                rows = row(pinned)
                result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual(self.record.read_bytes(), before)
                self.assertEqual(self.signed_probe(), "signed probe\n")
        self.assertEqual(list(self.cache.glob("orch.tmp.*")), [])
        self.signed.write_text(other)
        rows = row(other)
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows).returncode, 0)
        self.assertEqual(self.record.read_text(), recorded(rows))
        self.assertEqual(self.signed_probe(), "other probe\n")

    def test_a_cached_binary_must_match_the_sources_of_the_answer(self):
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        before = self.record.read_bytes()
        rows = row(self.signed.read_bytes(), source="6" * 64)
        result = self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=rows)
        self.assertEqual(result.returncode, 1)
        self.assertIn("built from other sources", result.stderr)
        self.assertEqual(self.record.read_bytes(), before)
        self.assertEqual(self.signed_probe(), "signed probe\n")
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1").returncode, 0)
        self.assertEqual(len(self.lines("log")), 1)

    def test_a_cached_binary_whose_self_check_fails_is_refused(self):
        self.signed.write_text(self.signed.read_text() + '[ ! -e "$HOME/broken" ]\n')
        first = row(self.signed.read_bytes())
        self.assertEqual(self.run_orch("install", AO_ENGINE_FINGERPRINT="1", ROWS=first).returncode, 0)
        before = self.record.read_bytes()
        (self.root / "broken").touch()
        rows = f"{first}\n{row('other', target='linux-other')}"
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

        bad_constructs = (
            (re.compile(r"\b(?:mapfile|readarray)\b"), "mapfile/readarray"),
            (re.compile(r"\bdeclare\s+-[aA]\b"), "declare -A/-a"),
            (re.compile(r"\$\{[^}]*(?:,,|\^\^)"), "case modification expansion"),
            (re.compile(r"(?<!\|)\|&(?!&)"), "|& pipe"),
        )

        def find_bash32_issues(name: str, text: str) -> list[str]:
            issues: list[str] = []
            # Stack of enclosing scopes: (kind, saved_in_double) for "cmd" | "sub" | "arith".
            stack: list[tuple[str, bool]] = []
            # Stack of active `case` states: dict(in_pat=bool, seen_in=bool, has_lparen=bool)
            cases: list[dict[str, object]] = []
            i = 0
            n = len(text)
            line = 1
            in_single = False
            in_double = False
            at_line_start = True

            while i < n:
                ch = text[i]
                if ch == "\n":
                    line += 1
                    at_line_start = True
                    i += 1
                    continue
                if in_single:
                    if ch == "'":
                        in_single = False
                    i += 1
                    continue
                if ch == "\\" and i + 1 < n:
                    if text[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                if in_double:
                    if ch == '"':
                        in_double = False
                        i += 1
                        continue
                    if ch == "$" and i + 1 < n and text[i + 1] == "(":
                        if i + 2 < n and text[i + 2] == "(":
                            stack.append(("arith", True))
                            in_double = False
                            i += 3
                        else:
                            stack.append(("cmd", True))
                            in_double = False
                            i += 2
                        continue
                    i += 1
                    continue
                if ch == "'":
                    in_single = True
                    at_line_start = False
                    i += 1
                    continue
                if ch == '"':
                    in_double = True
                    at_line_start = False
                    i += 1
                    continue
                if ch == "#" and (at_line_start or text[i - 1] in (" ", "\t", ";", "|", "&", "(")):
                    while i < n and text[i] != "\n":
                        i += 1
                    continue
                if ch == "$" and i + 1 < n and text[i + 1] == "(":
                    if i + 2 < n and text[i + 2] == "(":
                        stack.append(("arith", False))
                        i += 3
                    else:
                        stack.append(("cmd", False))
                        i += 2
                    at_line_start = False
                    continue
                if ch == ";" and i + 1 < n and text[i + 1] == ";":
                    i += 2
                    if cases and cases[-1]["seen_in"]:
                        cases[-1]["in_pat"] = True
                    at_line_start = False
                    continue
                if ch == "(":
                    if cases and cases[-1]["in_pat"]:
                        # Parenthesized case pattern `(*...)` — handled when closing `)` arrives.
                        cases[-1]["has_lparen"] = True
                        i += 1
                        continue
                    stack.append(("sub", False))
                    at_line_start = False
                    i += 1
                    continue
                if ch == ")":
                    if cases and cases[-1]["in_pat"]:
                        if not cases[-1]["has_lparen"] and any(k == "cmd" for k, _ in stack):
                            issues.append(f"{name}:{line}: unparenthesized case pattern inside $(...)")
                        cases[-1]["in_pat"] = False
                        cases[-1]["has_lparen"] = False
                        i += 1
                        continue
                    if stack:
                        kind, saved_double = stack.pop()
                        if kind == "arith" and i + 1 < n and text[i + 1] == ")":
                            in_double = saved_double
                            i += 2
                            at_line_start = False
                            continue
                        in_double = saved_double
                    at_line_start = False
                    i += 1
                    continue
                if ch.isalpha() or ch == "_":
                    start = i
                    while i < n and (text[i].isalnum() or text[i] == "_"):
                        i += 1
                    word = text[start:i]
                    prev = text[start - 1] if start > 0 else " "
                    is_kw = prev in (" ", "\t", "\n", ";", "(", "{", "|", "&")
                    # Ignore `word` inside arithmetic expressions.
                    if is_kw and word == "case" and not (stack and stack[-1][0] == "arith"):
                        cases.append({"seen_in": False, "in_pat": False, "has_lparen": False})
                    elif is_kw and word == "in" and cases and not cases[-1]["seen_in"]:
                        cases[-1]["seen_in"] = True
                        cases[-1]["in_pat"] = True
                    elif is_kw and word == "esac" and cases:
                        cases.pop()
                    at_line_start = False
                    continue
                if ch not in (" ", "\t"):
                    at_line_start = False
                i += 1

            for lineno, row in enumerate(text.splitlines(), 1):
                if row.lstrip().startswith("#"):
                    continue
                for pat, label in bad_constructs:
                    if pat.search(row):
                        issues.append(f"{name}:{lineno}: bash 4+ {label}: {row.strip()}")
            return issues

        # Self-tests for the exact bash 3.2 cases bash 3.2.57 rejects.
        bad_samples = (
            ("inline", "id=$(case $x in a) echo b ;; esac)\n"),
            ("multiline", "id=$(\n  case $x in\n    a) echo b ;;\n  esac\n)\n"),
            ("second-arm", "id=$(\n  case $x in\n    (a) echo 1 ;;\n    b) echo 2 ;;\n  esac\n)\n"),
            ("after-paren-case", "id=$(\n  case $x in (*[!0-9a-f]*) continue ;; esac\n  case $y in foo) echo bad ;; esac\n)\n"),
            ("after-subshell", "id=$(\n  (echo ok)\n  case $y in foo) echo bad ;; esac\n)\n"),
            ("after-quoted-arith", 'id=$(\n  x="$((1+1))"\n  case $y in foo) echo bad ;; esac\n)\n'),
        )
        for label, sample in bad_samples:
            with self.subTest(sample=label):
                self.assertTrue(find_bash32_issues(label, sample), f"missed bash 3.2 bug in {label}")
        good_samples = (
            ("paren-inline", "id=$(case $x in (a) echo b ;; (c) echo d ;; esac)\n"),
            ("outside-cmd", "case $x in a) echo b ;; esac\n"),
        )
        for label, sample in good_samples:
            with self.subTest(sample=label):
                self.assertEqual(find_bash32_issues(label, sample), [])

        scripts = self.skill / "scripts"
        for name in ("orch", "orch-launcher.sh"):
            path = scripts / name
            with self.subTest(script=name):
                check = subprocess.run(["sh", "-n", str(path)], capture_output=True, text=True)
                self.assertEqual(check.returncode, 0, check.stderr)
                self.assertEqual(find_bash32_issues(name, path.read_text(encoding="utf-8")), [])


class SignedNodeBundle(unittest.TestCase):
    """The Node bundle of the signed answer, from an installed skill with no engine in it."""

    write = SignedEngine.write
    run_orch = SignedEngine.run_orch
    lines = SignedEngine.lines

    def setUp(self):
        SignedEngine.setUp(self)
        installed = self.root / "installed skill"
        self.skill.rename(installed)
        shutil.rmtree(self.checkout)
        self.skill, scripts = installed, installed / "scripts"
        self.entry = scripts / "orch"
        (scripts / "engine.txt").unlink()
        (scripts / "orch.py").unlink()
        self.bundle = self.root / "node bundle"
        self.bundle.write_text(SELF_CHECK + 'echo "bundle $_AO_NODE_REASON $*"\n')
        self.write(
            "node",
            '[ "$1" != --version ] || { echo "${NODE_VERSION:-v26.15.0}"; exit 0; }\n'
            'case $1 in *.mjs) ;; *) echo "not a module: $1" >&2; exit 1 ;; esac\n'
            'case $1 in */engine-resolver.mjs) ;; *) exec /bin/sh "$@" ;; esac\n'
            '[ "${ANSWER:-0}" = 0 ] || exit "$ANSWER"\nprintf "%s\\n" "$ROWS"\n',
        )
        self.write(
            "curl",
            'for url; do :; done\necho "$url" >> "$HOME/log"\nfile=$SIGNED\n'
            'case $url in */agent-orchestration-node.mjs) file=$BUNDLE ;; esac\n'
            'if [ "${CUT:-}" = "${url##*-}" ]; then head -c 9 "$file"; exit 56; fi\ncat "$file"\n',
        )
        self.native_row = self.rows
        self.env |= {
            "BUNDLE": str(self.bundle),
            "ROWS": self.answer(row(self.bundle.read_bytes(), "node-bundle")),
            "AO_ENGINE_FINGERPRINT": "require",
        }

    def answer(self, bundle_row):
        return f"{self.native_row}\n{bundle_row}"

    def orch(self, *args, **env):
        return self.run_orch(*args, entry=self.entry, **env)

    def assert_clean(self):
        """No engine, download or record; the empty folders and the last outcome may stay."""
        left = {path.name for path in self.cache.rglob("*") if not path.is_dir()}
        self.assertLessEqual(left, {"native.health.json"})

    def without_native(self):
        for name in ("busybox", "uname"):
            self.write(name, '[ "$1" != uname ] || shift\ncase $1 in -*) echo Linux riscv64 ;; *) exec "$@" ;; esac\n')

    def test_install_verifies_the_bundle_and_calls_run_it_offline(self):
        for name, shell in base.SHELLS.items():
            with self.subTest(shell=name):
                self.shell = shell
                shutil.rmtree(self.cache, ignore_errors=True)
                (self.root / "log").unlink(missing_ok=True)
                result = self.orch("install")
                self.assertEqual((result.returncode, result.stderr), (0, ""))
                release = f"https://mirror.invalid/engine-src-{SOURCE_HASH}/agent-orchestration-"
                self.assertEqual(self.lines("log"), [f"{release}{base.TARGET}", f"{release}node.mjs"])
                self.assertEqual(self.record.read_text(), recorded(self.env["ROWS"]))
                offline = {"AO_OFFLINE": "1", "ANSWER": "4"}
                self.assertEqual(self.orch("probe", **offline).stdout, "signed probe\n")
                call = self.orch("probe", "a b", AO_NATIVE="0", **offline)
                self.assertEqual((call.returncode, call.stdout), (0, "bundle disabled probe a b\n"), call.stderr)
                again = self.orch("install", ANSWER="4")
                self.assertEqual((again.returncode, len(self.lines("log"))), (0, 2), again.stderr)
                self.assertIn("already installed", again.stdout)
                [native] = self.cache.rglob("orch")
                native.unlink()
                self.assertEqual(self.orch("probe", **offline).stdout, "bundle absent probe\n")
                [bundle] = self.cache.rglob("orch.mjs")
                bundle.write_text("echo planted\n")
                self.assertNotIn("planted", self.orch("probe", **offline).stdout)

    def test_a_refused_bundle_leaves_no_file_or_record(self):
        good = self.bundle.read_text()
        sources = good.replace(SOURCE_HASH, "6" * 64)
        broken = "exit 1\n" + good
        cases = {
            "digest": (good + "# tampered\n", row(good, "node-bundle"), "SHA-256 mismatch"),
            "size": (good, row(good, "node-bundle", size=len(good) + 1), "SHA-256 mismatch"),
            "sources": (sources, row(sources, "node-bundle"), "built from other sources"),
            "self-check": (broken, row(broken, "node-bundle"), "engine self-check failed"),
            "no row": (good, "", "names no Node bundle"),
        }
        self.assertEqual(self.orch("install").returncode, 0)
        before = self.record.read_bytes()
        for name, (served, bundle_row, message) in cases.items():
            with self.subTest(name):
                self.bundle.write_text(served)
                empty = self.root / name
                result = self.orch("install", ROWS=self.answer(bundle_row), AO_BIN_CACHE_DIR=str(empty))
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual(list(empty.glob("identity-*")), [])
                self.assertEqual([p for p in empty.rglob("*") if "mjs" in p.name or ".orch." in p.name], [])
                self.orch("install", ROWS=self.answer(bundle_row))
                self.assertEqual(self.record.read_bytes(), before)
                self.assertEqual(self.orch("probe", AO_NATIVE="0").stdout, "bundle disabled probe\n")

    def test_a_first_install_without_network_names_the_next_step_and_leaves_nothing(self):
        action = f'connect to the network and rerun the install. Run sh "{self.entry}" install'
        for value in ("1", "require"):
            with self.subTest(value):
                result = self.orch("install", ANSWER="4", AO_ENGINE_FINGERPRINT=value)
                self.assertEqual((result.returncode, result.stdout), (1, ""))
                self.assertIn(action, result.stderr)
                self.assertEqual((result.stderr.count("action:"), self.lines("log")), (1, []))
                self.assertFalse(self.cache.exists())
        result = self.orch("install", CUT=base.TARGET.rpartition("-")[2])
        self.assertEqual(result.returncode, 1)
        self.assertIn(action, result.stderr)
        self.assert_clean()
        self.assertEqual(self.orch("install").returncode, 0)
        shutil.rmtree(self.cache)
        result = self.orch("install", CUT="node.mjs")
        self.assertEqual(result.returncode, 1)
        self.assertIn(action, result.stderr)
        self.assertFalse(self.record.exists())
        self.assertEqual([p for p in self.cache.rglob("*") if "mjs" in p.name or ".orch." in p.name], [])

    def test_no_network_uses_engine_txt_only_under_the_optional_setting(self):
        (self.skill / "scripts/engine.txt").write_text(f"{self.native_row.rsplit(' ', 2)[0]}\n")
        result = self.orch("install", ANSWER="4", AO_ENGINE_FINGERPRINT="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("using engine.txt", result.stderr)
        self.assertFalse(self.record.exists())

    def test_a_host_without_a_binary_installs_and_runs_only_the_bundle(self):
        self.without_native()
        result = self.orch("install")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertEqual([url.rpartition("/")[2] for url in self.lines("log")], ["agent-orchestration-node.mjs"])
        self.assertEqual(self.orch("probe", AO_OFFLINE="1").stdout, "bundle unsupported probe\n")
        self.assertEqual(self.orch("install", ANSWER="4").returncode, 0)
        shutil.rmtree(self.cache)
        for code, value, status in (("3", "1", 0), ("3", "require", 1), ("4", "1", 1), ("4", "require", 1)):
            with self.subTest(code=code, value=value):
                result = self.orch("install", ANSWER=code, AO_ENGINE_FINGERPRINT=value)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertFalse(self.cache.exists())

    def test_an_older_node_installs_the_binary_alone(self):
        result = self.orch("install", NODE_VERSION="v24.0.0")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertEqual((len(self.lines("log")), list(self.cache.rglob("orch.mjs"))), (1, []))
        self.assertEqual(self.orch("probe", NODE_VERSION="v24.0.0").stdout, "signed probe\n")

    @unittest.skipUnless(sys.platform.startswith("linux"), "the shims translate GNU stat")
    def test_every_published_host_installs_and_runs_its_own_engine(self):
        """The commands of each host: Linux by `uname`, macOS with BSD stat and wc and no sha256sum."""
        tools = self.root / "mac tools"
        tools.mkdir()
        for path in (path for folder in ("/usr/bin", "/bin") for path in base.Path(folder).iterdir()):
            if path.name not in ("busybox", "sha256sum") and not os.path.lexists(tools / path.name):
                (tools / path.name).symlink_to(path)
        hosts = {
            "Linux x86_64": ("linux-x64-musl", ".cache"),
            "Linux aarch64": ("linux-arm64-musl", ".cache"),
            "Linux arm64": ("linux-arm64-musl", ".cache"),
            "Darwin arm64": ("darwin-arm64", "Library/Caches"),
        }
        path = self.env["PATH"]
        for system, (target, caches) in hosts.items():
            for shell, argv in base.SHELLS.items():
                if shell == "busybox":  # it answers `uname` itself
                    continue
                with self.subTest(system=system, shell=shell):
                    self.shell = argv
                    self.write("uname", f"echo {system}\n")
                    (self.bin / "busybox").unlink(missing_ok=True)
                    if system.startswith("Darwin"):
                        path = f"{self.bin}:{tools}"
                        self.write(
                            "stat",
                            '[ "$1" = -f ] || { echo "stat: illegal option" >&2; exit 1; }\n'
                            "format=$(printf %s \"$2\" | sed 's/%z/%s/;s/%Lp/%a/;s/%Fm/%.9Y/;s/%Fc/%.9Z/')\n"
                            'shift 2\nexec /usr/bin/stat -c "$format" "$@"\n',
                        )
                        self.write("wc", 'printf "%8d\\n" "$(/usr/bin/wc "$@")"\n')
                    else:
                        self.write("busybox", f'[ "$1" != uname ] || {{ echo {system}; exit; }}\nexec "$@"\n')
                    cache = self.root / caches / "agent-orchestration"
                    shutil.rmtree(cache, ignore_errors=True)
                    (self.root / "log").unlink(missing_ok=True)
                    rows = "\n".join(
                        [row("other", "linux-x64-gnu"), row(self.signed.read_bytes(), target),
                         row(self.bundle.read_bytes(), "node-bundle")]
                    )
                    env = {"ROWS": rows, "PATH": path, "AO_BIN_CACHE_DIR": ""}
                    result = self.orch("install", **env)
                    self.assertEqual((result.returncode, result.stderr), (0, ""))
                    self.assertEqual(
                        [url.partition("agent-orchestration-")[2] for url in self.lines("log")], [target, "node.mjs"]
                    )
                    self.assertTrue((cache / "bin" / self.record.name).is_file())
                    env["AO_OFFLINE"] = "1"
                    self.assertEqual(self.orch("probe", **env).stdout, "signed probe\n")
                    self.assertEqual(self.orch("probe", AO_NATIVE="0", **env).stdout, "bundle disabled probe\n")

    def test_bash_3_2_can_read_the_launcher(self):
        """The sh of macOS ends `$(` at the first unbalanced `)`, also at the one of a case pattern."""
        for name in ("orch", "orch-launcher.sh"):
            text = (base.SKILL / "scripts" / name).read_text()
            for found in re.finditer(r"\$\((?!\()", text):
                depth, end = 1, found.end()
                tokens = re.compile(r"""'[^']*'|"(?:\\.|[^"\\])*"|(?<=\s)#[^\n]*|\\.|[()]""", re.S)
                while depth:
                    token = tokens.search(text, end)
                    end = token.end()
                    depth += {"(": 1, ")": -1}.get(token[0], 0)
                body = text[found.end() : end - 1]
                checked = subprocess.run(["sh", "-n"], input=body, capture_output=True, text=True)
                self.assertEqual(checked.returncode, 0, f"{name}: {body}\n{checked.stderr}")


if __name__ == "__main__":
    unittest.main()
