"""The reviews lock: one SQLite lock file per ledger, shared with the engine and waited for as `flock` was."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from tests._isolation import PROCESS_HANG_TIMEOUT, isolate_module
from tests._landing_adapter_fixture import LandingAdapterFixture
from tests._landing_lock_holder import run_while_held
from tests._orch_test_support import orch, run_cli
from tests.test_land_receipts import ReceiptFixture
from tests.test_landing_lock_paths import LIMIT, deep, exact

setUpModule = isolate_module
SCRIPTS = Path(orch.__file__).parent
SUFFIX = ".reviews.lock.sqlite"
# The sites that took `<realpath(ledger)>.reviews.lock` with `flock` (#617 B5); each now waits through `reviews_lock`,
# and `orch_landing_base` names the lock for its two `bounded_file_lock` sites and for `reviews_lock` itself.
SITES = {"orch_dispatch_check.py": 1, "orch_dispatch_select.py": 1, "orch_landing_base.py": 3, "orch_landing_check.py": 1,
         "orch_review_cap.py": 3, "orch_review_rounds.py": 1, "orch_scope.py": 1}


class ReviewsLockPaths(unittest.TestCase):
    def setUp(self):
        self.base = orch._sibling_module("orch_landing_base")
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.root)

    def assert_lockable(self, lock):
        self.assertLessEqual(len(os.fsencode(lock)), LIMIT)
        with orch._sqlite_lock(lock):
            self.assertEqual(os.stat(lock).st_mode & 0o777, 0o600)

    def hashed(self, ledger):
        return f"reviews.{sha256(os.fsencode(os.path.realpath(ledger))).hexdigest()}.lock.sqlite"

    def test_the_lock_is_the_real_ledger_path_with_its_suffix(self):
        ledger = os.path.join(self.root, "ledger.jsonl")
        os.symlink(self.root, os.path.join(self.root, "link"))
        for path in (ledger, os.path.join(self.root, "link", "ledger.jsonl"), os.path.join(self.root, ".", "ledger.jsonl")):
            self.assertEqual(self.base.reviews_lock_path(path), ledger + SUFFIX)
        self.assert_lockable(ledger + SUFFIX)

    def test_a_name_whose_journal_passes_255_bytes_takes_a_hashed_name_beside_the_ledger(self):
        for size, beside in ((227, True), (228, False)):  # flock's `.reviews.lock` fit up to 242
            with self.subTest(name=size):
                ledger = os.path.join(self.root, "l" * size)
                lock = self.base.reviews_lock_path(ledger)
                self.assertEqual(lock, ledger + SUFFIX if beside else os.path.join(self.root, self.hashed(ledger)))
                self.assert_lockable(lock)

    def test_a_lock_path_of_504_bytes_stays_and_one_of_505_moves_to_the_nearest_ancestor(self):
        for size, beside in ((LIMIT, True), (LIMIT + 1, False)):
            with self.subTest(bytes=size):
                directory = exact(os.path.join(self.root, str(size)), size - len(SUFFIX) - len("/ledger.jsonl"))
                ledger = os.path.join(directory, "ledger.jsonl")
                lock = self.base.reviews_lock_path(ledger)
                if beside:
                    self.assertEqual(lock, ledger + SUFFIX)
                else:
                    self.assertEqual(os.path.basename(lock), self.hashed(ledger))
                    self.assertTrue(ledger.startswith(os.path.dirname(lock) + os.sep), lock)
                    child = ledger[: ledger.index(os.sep, len(os.path.dirname(lock)) + 1)]
                    self.assertGreater(len(os.fsencode(os.path.join(child, os.path.basename(lock)))), LIMIT)
                self.assert_lockable(lock)

    def test_ledgers_that_share_the_ancestor_never_share_a_lock(self):
        shared = deep(self.root, LIMIT - 61 - 85)  # a hashed lock fits here, not one level below
        ledgers = []
        for part in "ab":
            directory = shared / (part * 60) / (part * 60)
            directory.mkdir(parents=True)
            ledgers.append(str(directory / "ledger.jsonl"))
        locks = [self.base.reviews_lock_path(ledger) for ledger in ledgers]
        self.assertEqual([os.path.dirname(lock) for lock in locks], [str(shared)] * 2)
        target = self.base.target_lock_path(os.path.join(shared, "ledger.jsonl"), "forge.example/team/example#7")
        self.assertEqual(len({*locks, target, os.path.join(shared, "ledger.jsonl") + SUFFIX}), 4)
        for lock in locks:
            self.assert_lockable(lock)


class ReviewsLockSites(unittest.TestCase):
    def test_every_site_waits_for_the_named_sqlite_lock_and_none_names_the_flock_file(self):
        named, waiting = {}, {}
        for path in sorted(SCRIPTS.glob("*.py")):
            text = path.read_text(encoding="utf-8")
            if count := len(re.findall(r"""["']\.reviews\.lock""", text)):
                named[path.name] = count
            if count := len(re.findall(r"(?<!def )\b_?reviews_lock(?:_path)?\(", text)):
                waiting[path.name] = count
        self.assertEqual(named, {"orch_landing_base.py": 1}, "only reviews_lock_path spells the lock name")
        self.assertEqual(waiting, SITES)


class ReviewsLockWaits(ReceiptFixture):
    def commands(self):
        """`scope`, `review-round` and `land-check` on this fixture, with the exit and action each has without the lock."""
        return (("scope", 1, "restore access to the implementation ledger",
                 ("--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                  "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")),
                ("review-round", 1, "restore ledger access before recording the review round",
                 ("--repo-dir", str(self.checkout), "--ref", self.ref, "--run-id", "r1", "--result", "clean",
                  "--evidence", "checks:green", "--implementer", "engine-a", "--reviewer", "pool-b:engine-b@high", *self.range)),
                ("land-check", 3, "hold landing; restore access to the review ledger",
                 ("--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", *self.range)))

    def rows(self, event):
        lines = self.ledger.read_text().splitlines() if self.ledger.exists() else []
        return [row for row in map(json.loads, lines) if row.get("event") == event]

    def test_scope_review_round_and_land_check_wait_past_the_lock_timeout_as_flock_did(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(str(self.ledger))
        for (command, _, _, args), event in zip(self.commands(), ("implementation", "review-round", None)):
            with self.subTest(command=command):
                unwritten = (lambda event=event: self.assertEqual(self.rows(event), [])) if event else (lambda: None)
                rc, out = run_while_held(self, lock, *args, command=command, held=unwritten)
                self.assertEqual(rc, 0, out)
                if event:
                    self.assertEqual(len(self.rows(event)), 1)
        self.assertEqual(os.stat(lock).st_mode & 0o777, 0o600)
        self.assertFalse(os.path.exists(os.path.realpath(self.ledger) + ".reviews.lock"))

    def test_an_unusable_lock_file_keeps_each_command_s_action_without_a_traceback(self):
        os.makedirs(orch._sibling_module("orch_landing_base").reviews_lock_path(str(self.ledger)))
        for command, rc, action, args in self.commands():
            with self.subTest(command=command):
                result = self.cli_runner(SCRIPTS / "orch.py", command, *args, "--catalog", str(self.catalog),
                                         cwd=self.root, env=self.env, capture_output=True, text=True)
                self.assertEqual(result.returncode, rc, result.stdout + result.stderr)
                self.assertIn(f"action: {action}", result.stdout)
                self.assertNotIn("Traceback", result.stdout + result.stderr)


class ReviewsLockCeiling(ReviewsLockWaits):
    """A wait with no deadline ends at a ceiling; an explicit deadline keeps its own `TimeoutError`."""

    test_scope_review_round_and_land_check_wait_past_the_lock_timeout_as_flock_did = None
    test_an_unusable_lock_file_keeps_each_command_s_action_without_a_traceback = None

    def test_without_a_deadline_the_ceiling_raises_unusable_and_frees_the_target_lock(self):
        base = orch._sibling_module("orch_landing_base")
        lock, target = base.reviews_lock_path(str(self.ledger)), base.target_lock_path(str(self.ledger), "t")
        sleep, limit = time.sleep, time.monotonic() + 10

        def bounded_sleep(seconds):
            self.assertLess(time.monotonic(), limit, "the wait has no ceiling")
            sleep(seconds)

        with orch._sqlite_lock(lock), mock.patch.dict(os.environ, {"AO_REVIEWS_LOCK_TIMEOUT_MS": "200"}), \
                mock.patch.object(base.time, "sleep", bounded_sleep):
            with self.assertRaises(base.LandingLockUnusable) as raised:
                with base.bounded_file_lock(orch, target):
                    with base.reviews_lock(orch, str(self.ledger)):
                        self.fail("entered a held lock")
            self.assertNotIsInstance(raised.exception, TimeoutError)
            self.assertIn("stayed busy", str(raised.exception))
            with orch._sqlite_lock(target, blocking=False) as free:
                self.assertIsNot(free, False)
            with self.assertRaises(TimeoutError):
                with base.reviews_lock(orch, str(self.ledger), time.monotonic() + 0.4):
                    self.fail("entered a held lock")

    @contextmanager
    def busy_lock_on_a_fake_clock(self, base):
        """Every attempt finds the lock busy and only sleeping moves time; yields the sleeps."""
        now, sleeps = [1000.0], []

        def sleep(seconds):
            self.assertLess(sum(sleeps), 120, "the wait has no ceiling")
            sleeps.append(seconds)
            now[0] += seconds

        @contextmanager
        def busy(path, *, blocking=True):
            yield False

        with mock.patch.object(base, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=sleep)), \
                mock.patch.object(orch, "_sqlite_lock", busy):
            yield sleeps

    def test_the_wait_backs_off_from_10_to_100_ms_with_25_percent_jitter(self):
        base = orch._sibling_module("orch_landing_base")
        with mock.patch.dict(os.environ, {"AO_REVIEWS_LOCK_TIMEOUT_MS": "2000"}), \
                self.busy_lock_on_a_fake_clock(base) as sleeps, self.assertRaises(base.LandingLockUnusable):
            with base.reviews_lock(orch, str(self.ledger)):
                self.fail("entered a held lock")
        for index, seconds in enumerate(sleeps[:-1]):  # the last sleep is cut to what remains
            nominal = min(0.01 * 2 ** index, 0.1)
            self.assertGreaterEqual(seconds, nominal * 0.75 - 1e-9, (index, sleeps))
            self.assertLessEqual(seconds, nominal * 1.25 + 1e-9, (index, sleeps))
        self.assertGreater(len(set(sleeps[4:-1])), 1, "no jitter")

    def test_only_a_positive_ascii_integer_overrides_the_ceiling(self):
        base = orch._sibling_module("orch_landing_base")
        cases = [(raw, 60) for raw in ("", " ", "abc", "1.5", "60s", "0", "-1", "-100", "+100", "\u0662\u0660\u0660")]
        for raw, ceiling in [*cases, ("250", 0.25), (" 250 ", 0.25)]:
            with self.subTest(raw=raw), mock.patch.dict(os.environ, {"AO_REVIEWS_LOCK_TIMEOUT_MS": raw}):
                with base.reviews_lock(orch, str(self.ledger)):
                    pass
                with self.busy_lock_on_a_fake_clock(base) as sleeps:
                    with self.assertRaises(base.LandingLockUnusable):
                        with base.reviews_lock(orch, str(self.ledger)):
                            self.fail("entered a held lock")
                    self.assertAlmostEqual(sum(sleeps), ceiling)
                    sleeps.clear()
                    with self.assertRaises(TimeoutError):
                        with base.reviews_lock(orch, str(self.ledger), base.time.monotonic() + 0.5):
                            self.fail("entered a held lock")
                    self.assertAlmostEqual(sum(sleeps), 0.5)

    def test_review_round_and_land_check_hold_with_one_action_and_no_row_at_the_ceiling(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(str(self.ledger))
        env = {**self.env, "AO_REVIEWS_LOCK_TIMEOUT_MS": "300"}
        for command, rc, _, args in self.commands()[1:]:
            with self.subTest(command=command), orch._sqlite_lock(lock):
                result = run_cli(SCRIPTS / "orch.py", command, *args, "--catalog", str(self.catalog),
                                 cwd=self.root, env=env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
                self.assertEqual(result.returncode, rc, result.stdout + result.stderr)
                actions = [line for line in result.stdout.splitlines() if "stayed busy" in line]
                self.assertEqual(len(actions), 1, result.stdout)
                self.assertIn("action: ", actions[0])
                self.assertNotIn("Traceback", result.stdout + result.stderr)
                self.assertEqual(self.rows("review-round"), [])

    def test_two_writers_waiting_on_the_lock_each_add_their_row(self):
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(str(self.ledger))
        _, _, _, args = self.commands()[1]
        argv = [list(args), [("r2" if arg == "r1" else arg) for arg in args]]
        with ThreadPoolExecutor(max_workers=2) as pool, orch._sqlite_lock(lock):
            runs = [pool.submit(run_cli, SCRIPTS / "orch.py", "review-round", *each, "--catalog", str(self.catalog),
                                cwd=self.root, env=self.env, capture_output=True, text=True, timeout=PROCESS_HANG_TIMEOUT)
                    for each in argv]
            time.sleep(1)
            self.assertFalse(any(run.done() for run in runs))
            self.assertEqual(self.rows("review-round"), [])
        for run in runs:
            self.assertEqual(run.result().returncode, 0, run.result().stdout + run.result().stderr)
        self.assertEqual(sorted(row["run_id"] for row in self.rows("review-round")), ["r1", "r2"])


class ReviewsLockWaitChecks(LandingAdapterFixture, unittest.TestCase):
    def test_one_call_wait_checks_holds_when_its_budget_ends_while_the_reviews_lock_is_held(self):
        (self.root / "status-enabled").write_text("1\n")
        self.set_forge(merge_queue=True)
        lock = orch._sibling_module("orch_landing_base").reviews_lock_path(str(self.ledger))
        env = {**self.env, "AO_WAIT_CHECKS_BASE_SECONDS": "0.05", "AO_WAIT_CHECKS_MAX_SECONDS": "0.05",
               # Wide enough for the adapter calls before the lock on a loaded host, far below the 60 s lock ceiling.
               "AO_WAIT_CHECKS_BUDGET_SECONDS": "5"}
        args = ("--repo", str(self.checkout), "--ref", self.ref, "--risk", "high", "--adapter", str(self.adapter),
                "--target", self.ref, "--operation", "merge", "--wait-checks", "--catalog", str(self.catalog))
        with orch._sqlite_lock(lock):
            start = time.monotonic()
            result = run_cli(SCRIPTS / "orch.py", "land-check", *args, cwd=self.root, env=env, capture_output=True,
                             text=True, timeout=PROCESS_HANG_TIMEOUT)
            elapsed = time.monotonic() - start
        self.assertEqual(result.returncode, 3, result.stdout + result.stderr)
        self.assertIn("held: wait-checks budget expired", result.stdout)
        self.assertNotIn("Traceback", result.stdout + result.stderr)
        self.assertGreaterEqual(elapsed, 5, "the hold came before the budget ended")
        self.assertLess(elapsed, 30, f"the reviews lock outlived the --wait-checks budget: {elapsed:.2f}s")
        operations = self.operations()
        self.assertIn("read", operations, "the budget ended before the landing was prepared")
        self.assertNotIn("merge", operations)

if __name__ == "__main__":
    unittest.main()
