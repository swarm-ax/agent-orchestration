"""Persistence boundaries for rotated ledger summaries."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module


class SelectionCacheSplitTest(unittest.TestCase):
    def test_append_only_writes_active_and_preserves_shadow_evidence(self):
        read = orch._sibling_module("orch_selection_history").ranking_rows
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "ledger.jsonl"
            archive = Path(f"{path}.archive-0000000000000001")
            row = {"event": "complete", "outcome": "ok", "details": "a\u2028b\u2029c\u0085" * 100}
            line = json.dumps(row, ensure_ascii=False) + "\r\n"
            archive.write_bytes(line.encode() * 10)
            path.write_bytes(line.encode())
            read(orch, str(path))
            sidecar = Path(f"{path}.archives.selection-cache.json")
            self.assertLess(sidecar.stat().st_size, archive.stat().st_size)
            with path.open("ab") as stream:
                stream.write(line.encode())
            with patch.object(orch, "_atomic_text", wraps=orch._atomic_text) as writes:
                read(orch, str(path))
                self.assertEqual([call.args[0] for call in writes.call_args_list], [f"{path}.selection-cache.json"])
            expected = tuple(enumerate([row] * 12))
            self.assertEqual(read(orch, str(path)).shadow_rows, expected)
            active = Path(f"{path}.selection-cache.json")
            damaged = json.loads(active.read_text())
            damaged["active"]["shadow_rows"] = "!!!!"
            active.write_text(json.dumps(damaged))
            self.assertEqual(read(orch, str(path)).shadow_rows, expected)
            sidecar.write_text("{")
            self.assertEqual(read(orch, str(path)).shadow_rows, expected)
            self.assertIn(str(archive.resolve()), json.loads(sidecar.read_text())["archives"])
