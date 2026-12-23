"""Neutral fixture for merge-commit branch update tests: the receipt template and MergeFixture."""

from functools import lru_cache
from io import BytesIO
import os
from pathlib import Path
import subprocess
import tempfile
from zipfile import ZipFile

from tests.test_land_receipts import ReceiptFixture


@lru_cache(maxsize=8)
def _receipt_template(fixture_type, _path_env, _orch_bin):
    """Snapshot one seed per fixture type, Git PATH and orchestration engine.

    Each restored ledger rebuilds its locks and stat-based caches locally.
    """
    fixture = fixture_type()
    try:
        extra = fixture._build_template()
        archive = BytesIO()
        with ZipFile(archive, "w") as template:
            for path in sorted(fixture.root.rglob("*")):
                if not path.name.endswith((".lock", ".lock.sqlite")) and not path.name.endswith("-cache.json"):
                    template.write(path, path.relative_to(fixture.root))
        return archive.getvalue(), fixture.base, fixture.head, extra
    finally:
        fixture.doCleanups()


def restore_template(fixture, fixture_type):
    archive, fixture.base, fixture.head, extra = _receipt_template(
        fixture_type, os.environ.get("PATH", ""), os.environ.get("ORCH_BIN") or "",
    )
    fixture._init_workspace(Path(fixture.enterContext(tempfile.TemporaryDirectory())))
    with ZipFile(BytesIO(archive)) as template:
        template.extractall(fixture.root)
    fixture.range = ["--base", fixture.base, "--head", fixture.head]
    return extra


class MergeFixture(ReceiptFixture):
    def setUp(self):
        restore_template(self, MergeFixture)

    def _build_template(self):
        super().setUp()
        self.review_limit(12)

    def merge_update(self, conflict, *, old_head=None, old_base=None, evil=False, scope=True, upstream="b-main"):
        old_head = old_head or self.head
        self.git("checkout", "-q", "--detach", old_base or self.base)
        target = self.checkout / ("index.txt" if conflict else f"upstream-{old_base or self.base}.txt")
        target.write_text(upstream + "\n", encoding="utf-8")
        self.git("add", target.name)
        self.git("commit", "-qm", "upstream update")
        new_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", new_base)
        self.git("checkout", "-q", "--detach", old_head)
        merge = subprocess.run(["git", "-C", str(self.checkout), "merge", "--no-ff", "--no-commit", new_base],
                               env=self.env, capture_output=True, text=True)
        self.assertEqual(merge.returncode, 1 if conflict else 0, merge.stdout + merge.stderr)
        if conflict:
            (self.checkout / "index.txt").write_text("EVIL\n", encoding="utf-8")
            self.git("add", "index.txt")
        if evil:
            (self.checkout / "review-check.txt").write_text("checked during merge\n")
            self.git("add", "review-check.txt")
        self.git("commit", "-qm", "merge upstream")
        head = self.git("rev-parse", "HEAD")
        self.range = ["--base", new_base, "--head", head]
        if scope:
            self.cli("scope", "--repo", str(self.checkout), "--base", new_base, "--ref", self.ref,
                     "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        return old_head, new_base, head
