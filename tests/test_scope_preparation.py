"""Ledger changes around `scope`, beyond the cases of `test_ledger_continuity`.

`test_control_*` already passes when the whole command runs under the reviews lock. It guards the decision and the effects.
Every other test needs the preparation outside that lock.
"""

from functools import partial
from itertools import islice

from tests._isolation import isolate_module
from tests._ledger_race_fixture import LedgerRaceFixture

setUpModule = isolate_module


class ScopePreparation(LedgerRaceFixture):
    def setUp(self):
        super().setUp()
        self.command()
        self.set_relevant(self.ledger.read_bytes())

    def command(self, model="engine-a", rc=0):
        return self.cli("scope", "--repo", str(self.checkout), *self.range, "--ref", self.ref,
                        "--author", f"pool-a:{model}@high", "--author-role", "orchestrator",
                        "--now", "2026-11-20T21:00:00Z", rc=rc)

    def assert_rewrite_found(self, phase, change):
        if phase == "write":
            self.hold(write=change)
            return
        self.assertIn("original effective author", self.fresh("engine-z", rc=1, **{phase: change}))
        self.assertEqual(self.files(), self.inputs)

    def test_control_stable_inputs(self):
        for model, rc in (("engine-a", 0), ("engine-z", 1)):
            with self.subTest(model=model):
                self.fresh(model, rc=rc)
                self.assertEqual(self.ledger.read_bytes(), self.relevant)
        with self.subTest("no ledger"):
            self.ledger.unlink()
            self.fresh()
            self.assertEqual(self.ledger.read_bytes(), self.relevant)

    def test_control_rewrite_while_waiting_or_before_the_write(self):
        for phase in ("wait", "write"):
            for name, files, change in self.rewrites():
                with self.subTest(phase=phase, name=name):
                    self.restore(files)
                    self.assert_rewrite_found(phase, change)

    def assert_same_stamps_rewrites(self, phases, names):
        for phase in phases:
            for name, files, change in islice(self.rewrites(), 3):
                if name in names:
                    with self.subTest(phase=phase, name=name):
                        self.restore(files)
                        with self.same_stamps(next(iter(files))):
                            self.assert_rewrite_found(phase, change)

    def test_control_rewrite_with_the_same_stamps(self):
        self.assert_same_stamps_rewrites(["wait"], ["active", "archive", "rotated"])
        self.assert_same_stamps_rewrites(["write"], ["rotated"])

    def test_control_torn_row_while_waiting(self):
        self.ledger.write_bytes(self.filler)
        self.assertIn("repair malformed", self.fresh(rc=3, wait=partial(self.append, self.relevant[:40])))

    def test_control_rotation_finished_before_the_next_read(self):
        self.fresh("engine-z", rc=1, before=partial(self.ledger.rename, self.archive),
                   after=partial(self.ledger.write_bytes, self.filler))

    def test_control_guard_pins_range_policy_and_head(self):
        explicit = self.range
        for kind, options, mutate in (
            ("range", ["--base", "origin/main", "--head", self.head],
             partial(self.git, "update-ref", "refs/remotes/origin/main", self.head)),
            ("policy", explicit, partial(self.policy.write_text, "- Repo-name: another\n")),
            ("head", ["--base", self.base], partial(self.git, "commit", "--allow-empty", "-qm", "advance")),
        ):
            with self.subTest(kind=kind):
                self.ledger.write_bytes(self.filler)
                self.range, policy = options, self.policy.read_bytes()
                try:
                    self.hold(write=mutate)
                finally:
                    self.policy.write_bytes(policy)
                    self.git("update-ref", "refs/remotes/origin/main", self.base)

    def test_control_tip_that_moves_the_merge_base_after_the_projection_holds(self):
        self.range[1] = "origin/main"
        self.ledger.write_bytes(self.filler)
        self.hold(after=partial(self.git, "update-ref", self.main, self.head))

    def test_control_relevant_row_before_the_write_holds(self):
        self.ledger.write_bytes(self.filler)
        self.hold(write=partial(self.append, self.relevant))

    def test_projection_and_previous_receipt_share_one_unlocked_read(self):
        for model, rc in (("engine-a", 0), ("engine-z", 1)):
            with self.subTest(model=model):
                self.ledger.write_bytes(self.filler + self.relevant)
                self.fresh(model, rc=rc)
                self.assertEqual(self.decodes, [False])
                self.assert_scans(False)

    def test_unrelated_activity_keeps_the_read(self):
        # "window": the archives are listed and the active file is not read yet.
        for phase in ("window", "read", "write"):
            for kind in ("append", "rotate", "both"):
                with self.subTest(phase=phase, kind=kind):
                    window = phase == "window"
                    self.restore({self.archive: self.filler, self.ledger: b'{"event":"gate"}\n'} if window
                                 else {self.ledger: self.filler})

                    def change(kind=kind):
                        if kind != "rotate":
                            self.foreign()
                        if kind != "append":
                            self.rotate(b'{"event":"dispatch-check","repo":"example","ref":"PR-901"}\n')

                    self.fresh(**{"read" if window else phase: change})
                    self.assert_scans(False)
                    self.assertEqual(self.decodes, [False])

    def test_later_duplicate_of_a_row_read_in_the_window_is_new(self):
        self.restore({self.archive: self.filler, self.ledger: self.relevant})
        self.fresh(read=self.foreign, wait=self.foreign)
        self.assert_scans(False, True)

    def test_receipt_after_the_projection_decides(self):
        """Under one lock, the command refuses both authors as drift."""
        for model, rc in (("engine-a", 0), ("engine-z", 1)):
            with self.subTest(model=model):
                self.ledger.write_bytes(self.filler)
                self.fresh(model, rc=rc, after=partial(self.append, self.relevant))
                self.assertEqual(self.ledger.read_bytes(), self.filler + self.relevant)
                self.assert_scans(False, False)

    def test_rewrite_during_or_after_the_read_reports_the_final_author(self):
        """Under one lock, the command refuses these as drift instead of reporting the final state."""
        for phase in ("read", "after"):
            for name, files, change in self.rewrites():
                with self.subTest(phase=phase, name=name):
                    self.restore(files)
                    self.assert_rewrite_found(phase, change)

    def test_rewrite_with_the_same_stamps_is_found(self):
        """Under one lock, metadata alone accepts these. Only the consumed bytes reveal the change."""
        self.assert_same_stamps_rewrites(["read", "after", "write"], ["active", "archive"])

    def test_rotated_rewrite_with_the_same_stamps_reports_the_final_author(self):
        """Under one lock, the command refuses these as drift instead of reporting the final state."""
        self.assert_same_stamps_rewrites(["read", "after"], ["rotated"])

    def test_unproved_continuity_discards_the_read(self):
        def replace():
            staged = self.root / "new"
            staged.write_bytes(self.relevant)
            staged.replace(self.ledger)

        for phase, repeat_locked in (("after", False), ("wait", True)):
            for name, change in (
                ("gap", self.archive.unlink), ("replace", replace),
                ("truncate", partial(self.ledger.write_bytes, b"")),
                ("order", partial(self.order.write_bytes, b"M")),
                ("rewrite", partial(self.rewrite, self.archive)),
            ):
                with self.subTest(phase=phase, name=name):
                    self.restore({self.ledger: self.relevant, self.archive: self.filler}
                                 | ({self.order: b"S"} if name == "order" else {}))
                    self.fresh(**{phase: change})
                    self.assert_scans(False, repeat_locked)

    def test_rotation_in_progress_repeats_the_read(self):
        self.fresh("engine-z", rc=1, after=partial(self.ledger.rename, self.archive),
                   repeat=partial(self.ledger.write_bytes, self.filler))
        self.assert_scans(False, False)

    def test_missing_active_file_holds(self):
        """A new command ignores the archives here (#3561). The prepared read must not turn that into a second receipt."""
        for phase, scans in (("after", (False, False)), ("wait", (False, True))):
            with self.subTest(phase=phase):
                self.restore({self.ledger: self.relevant})
                self.hold(**{phase: partial(self.ledger.rename, self.archive)})
                # A later preparation may stop before it projects.
                self.assertIn(tuple(self.scans), (scans, scans[:1]))

    def test_one_repeat_outside_the_lock_then_unrelated_activity(self):
        self.ledger.write_bytes(self.filler)
        self.fresh(after=partial(self.foreign, self.ref), wait=self.foreign, write=self.foreign)
        self.assert_scans(False, False)

    def test_second_relevant_change_holds_without_writing(self):
        for first, second, scans in (("after", "again", (False, False)),
                                     ("after", "write", (False, False)), ("wait", "inside", (False, True)),
                                     ("wait", "write", (False, True))):
            with self.subTest(first=first, second=second):
                self.restore({self.ledger: self.filler})
                self.hold(**{first: partial(self.foreign, self.ref), second: partial(self.append, self.relevant)})
                self.assert_scans(*scans)

    def test_change_before_the_write_holds_without_a_repeat(self):
        def twice():
            self.rotate()
            self.rotate()

        for name, change in (("relevant", partial(self.append, self.relevant)), ("two rotations", twice),
                             ("rewrite", partial(self.rewrite, self.ledger))):
            with self.subTest(name=name):
                self.restore({self.ledger: self.filler})
                self.hold(write=change)
                self.assert_scans(False)

    def test_guard_pins_the_effective_author(self):
        self.ledger.write_bytes(self.filler)
        catalog = self.root / "catalog.local.yaml"
        self.hold(write=partial(catalog.write_text, "models: [{id: engine-a, family: changed}]\n"))

    def test_tip_and_ledger_share_one_repeat(self):
        """The receipt uses the merge-base. A tip that keeps it is irrelevant, alone or with a ledger change."""
        relevant = partial(self.foreign, self.ref)

        def both():
            self.advance_tip()
            relevant()

        self.range[1] = "origin/main"
        for name, actions, scans in (
            ("tip after", {"after": self.advance_tip}, (False,)), ("tip waiting", {"wait": self.advance_tip}, (False,)),
            ("tip before the write", {"write": self.advance_tip}, (False,)),
            ("tip, ledger", {"after": self.advance_tip, "wait": relevant}, (False, True)),
            ("ledger, tip", {"after": relevant, "wait": self.advance_tip}, (False, False)),
            ("both after", {"after": both}, (False, False)),
        ):
            with self.subTest(name):
                self.git("update-ref", self.main, self.base)
                self.restore({self.ledger: self.filler})
                self.fresh(**actions)
                self.assert_scans(*scans)

    def test_tip_that_moves_the_merge_base_holds(self):
        """The effective range is pinned, so this never repeats, before or after a ledger change."""
        move = partial(self.git, "update-ref", self.main, self.head)
        relevant = partial(self.foreign, self.ref)

        def both():
            relevant()
            move()

        self.range[1] = "origin/main"
        for name, actions in (("waiting", {"wait": move}),
                              ("ledger, tip", {"after": relevant, "wait": move}), ("both waiting", {"wait": both})):
            with self.subTest(name):
                self.git("update-ref", self.main, self.base)
                self.restore({self.ledger: self.filler})
                self.hold(**actions)
