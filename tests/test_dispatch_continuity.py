"""Ledger changes around `dispatch-check`, as an ordinary review and with `--final-review`.

`dispatch-check` moves its preparation in its own change, after `scope`. Until then, only `test_control_*` passes.
"""

from functools import partial
from itertools import islice
import json

from tests._isolation import isolate_module
from tests._ledger_race_fixture import LedgerRaceFixture

setUpModule = isolate_module
NOW = ("--now", "2026-11-20T21:00:00Z")


class DispatchContinuity(LedgerRaceFixture):
    def setUp(self):
        super().setUp()
        self.review_limit(1)
        self.scope()
        self.common = ("--repo-dir", str(self.checkout), "--ref", self.ref)
        self.start = self.ledger.read_bytes()

    def modes(self):
        """Yield each mode with the rows of another worker that won the same selection or final review."""
        for final in (False, True):
            self.restore({self.ledger: self.start})
            self.options = ("--final-review", *self.range) if final else ()
            self.selection = "pick"
            if final:
                self.record("ordinary", self.head, result="findings")
                self.cli("review-round", "--cap", *self.common, *self.range)
                self.select("other")
            self.select("pick")
            self.history = self.ledger.read_bytes()
            self.selection = "other" if final else "pick"
            self.command("winner")
            rows = self.ledger.read_bytes()
            self.assertTrue(rows.startswith(self.history))
            self.set_relevant(rows[len(self.history):])
            self.selection = "pick"
            self.lost = 3 if final else 1
            yield "final" if final else "ordinary"

    def select(self, name):
        self.cli("select", "--role", "reviewer", *self.common, "--run-id", name, "--implementer", "engine-a",
                 "--complexity", "hard", "--risk", "high", "--available", "pool-b:engine-b", *self.options, *NOW)

    def command(self, run="worker", rc=0):
        observed = self.root / "observed.json"
        observed.write_text(json.dumps(dict(run=run, provider="pool-b", model="engine-b", effort="high",
                                            service_tier="default")))
        return self.cli("dispatch-check", *self.common, "--selection", self.selection, "--observed", str(observed),
                        *self.options, *NOW, rc=rc)

    def test_control_stable_inputs(self):
        for mode in self.modes():
            with self.subTest(mode=mode):
                self.restore({self.ledger: self.history + self.filler})
                self.fresh()
                self.restore({self.ledger: self.history + self.relevant})
                self.fresh(rc=self.lost)

    def test_control_rewrite_never_admits_a_second_worker(self):
        for mode in self.modes():
            for phase in ("after", "wait", "write"):
                for name, files, change in self.rewrites(self.history):
                    if (mode, phase, name) == ("final", "wait", "archive"):
                        continue  # test_archive_rewrite_while_a_final_review_waits
                    with self.subTest(mode=mode, phase=phase, name=name):
                        self.restore(files)
                        if phase == "write":
                            self.hold(write=change)
                        else:
                            # A binding lost while waiting has its own message.
                            self.fresh(rc=self.lost, same_output=False, **{phase: change})

    def test_archive_rewrite_while_a_final_review_waits(self):
        """The history cache knows an archive by its size, inode and modification time, so it returns the old rows."""
        *_, _mode = self.modes()
        _, files, change = next(islice(self.rewrites(self.history), 1, None))
        self.restore(files)
        self.fresh(rc=self.lost, wait=change)

    def test_unrelated_activity_keeps_the_read(self):
        for mode in self.modes():
            for phase in ("after", "wait", "write"):
                for name, change in (("append", self.foreign), ("rotate", self.rotate)):
                    with self.subTest(mode=mode, phase=phase, name=name):
                        self.restore({self.ledger: self.history + self.filler})
                        self.fresh(**{phase: change})
                        self.assert_scans(False)

    def test_second_change_of_tip_or_ledger_holds_an_ordinary_review(self):
        """It infers its plan from the tip, so both changes matter. This needs the tip rule of #3573."""
        next(self.modes())
        relevant = partial(self.foreign, self.ref)
        for name, actions in (("tip, ledger", {"after": self.advance_tip, "again": relevant}),
                              ("ledger, tip", {"after": relevant, "again": self.advance_tip})):
            with self.subTest(name):
                self.git("update-ref", self.main, self.base)
                self.restore({self.ledger: self.history + self.filler})
                self.hold(**actions)
                self.assert_scans(False, False)

    def test_control_tip_then_ledger_in_a_final_review(self):
        self.assert_final_review((False, True), after=self.advance_tip, wait=partial(self.foreign, self.ref))

    def test_ledger_then_tip_in_a_final_review(self):
        self.assert_final_review((False, False), after=partial(self.foreign, self.ref), wait=self.advance_tip)

    def assert_final_review(self, scans, **actions):
        """It names its range, so the tip does not matter and does not spend the repeat."""
        *_, _mode = self.modes()
        self.restore({self.ledger: self.history + self.filler})
        self.fresh(**actions)
        self.assert_scans(*scans)
