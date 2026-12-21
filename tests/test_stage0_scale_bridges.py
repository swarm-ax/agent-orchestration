"""Regression tests for Stage 0 Python scale bridges (Part of #1139)."""

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from tests._isolation import isolate_module
from tests._orch_test_support import _write, orch

import orch_decisions
import orch_item_refs
import orch_quota_probes
import orch_selection_history

setUpModule = isolate_module


def _codex_event(ts_dt, used_percent, reset_dt, window_minutes=300):
    return json.dumps({
        "timestamp": ts_dt.isoformat(),
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "primary": {
                    "used_percent": used_percent,
                    "resets_at": reset_dt.timestamp(),
                    "window_minutes": window_minutes,
                }
            },
        },
    })


def _noise_line(size=200):
    return json.dumps({"payload": {"type": "message", "text": "x" * size}})


class TestBridge1ProbeCodexTailSeek(unittest.TestCase):
    def _day_dir(self, home, dt):
        d = os.path.join(home, "sessions", f"{dt.year:04d}", f"{dt.month:02d}", f"{dt.day:02d}")
        os.makedirs(d, exist_ok=True)
        return d

    def test_skips_older_files_past_mtime_cutoff(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        reset = now + timedelta(hours=2)
        with tempfile.TemporaryDirectory() as home:
            day = self._day_dir(home, now)
            newest = os.path.join(day, "rollout-newest.jsonl")
            older = os.path.join(day, "rollout-older.jsonl")
            _write(newest, _codex_event(now - timedelta(minutes=2), 42, reset) + "\n")
            _write(older, _codex_event(now - timedelta(minutes=10), 11, reset) + "\n")
            os.utime(newest, (now.timestamp(), now.timestamp()))
            old_ts = (now - timedelta(minutes=10)).timestamp()
            os.utime(older, (old_ts, old_ts))

            opened = []
            real_open = open

            def tracking_open(path, *args, **kwargs):
                if os.path.basename(str(path)).startswith("rollout-"):
                    opened.append(os.path.basename(str(path)))
                return real_open(path, *args, **kwargs)

            with mock.patch("builtins.open", side_effect=tracking_open):
                sample, err = orch_quota_probes.probe_codex(orch, {"codex_home": home}, now)

            self.assertIsNone(err)
            self.assertEqual(sample["used_percent"], 42)
            self.assertEqual(opened, ["rollout-newest.jsonl"])

    def test_line_split_across_64k_boundary(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        reset = now + timedelta(hours=2)
        with tempfile.TemporaryDirectory() as home:
            day = self._day_dir(home, now)
            path = os.path.join(day, "rollout-boundary.jsonl")
            event = _codex_event(now - timedelta(minutes=1), 67, reset) + "\n"
            # Place trailing noise so the event straddles the 65536-byte offset from EOF.
            tail = (_noise_line(500) + "\n") * 120
            self.assertGreater(len(tail), 64000)
            self.assertLess(len(tail), 65536)
            _write(path, _noise_line(200) + "\n" + event + tail)

            sample, err = orch_quota_probes.probe_codex(orch, {"codex_home": home}, now)
            self.assertIsNone(err)
            self.assertEqual(sample["used_percent"], 67)

    def test_event_before_final_64k_chunk(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        reset = now + timedelta(hours=2)
        with tempfile.TemporaryDirectory() as home:
            day = self._day_dir(home, now)
            path = os.path.join(day, "rollout-deep.jsonl")
            event = _codex_event(now - timedelta(minutes=5), 33, reset) + "\n"
            tail = (_noise_line(1000) + "\n") * 80  # > 80 KB of trailing noise
            _write(path, event + tail)

            sample, err = orch_quota_probes.probe_codex(orch, {"codex_home": home}, now)
            self.assertIsNone(err)
            self.assertEqual(sample["used_percent"], 33)

    def test_empty_and_expired_cases(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as home:
            day = self._day_dir(home, now)
            empty = os.path.join(day, "rollout-empty.jsonl")
            _write(empty, _noise_line(100) + "\n")
            sample, err = orch_quota_probes.probe_codex(orch, {"codex_home": home}, now)
            self.assertIsNone(sample)
            self.assertIn("no active rate-limit window", err)

            expired = os.path.join(day, "rollout-expired.jsonl")
            _write(expired, _codex_event(now - timedelta(hours=2), 99, now - timedelta(minutes=5)) + "\n")
            os.utime(expired, (now.timestamp(), now.timestamp()))
            sample, err = orch_quota_probes.probe_codex(orch, {"codex_home": home}, now)
            self.assertIsNone(err)
            self.assertEqual(sample, {"used_percent": 0, "window": "reset", "resets_at": None})


class TestBridge2ForgeStatesLockRelease(unittest.TestCase):
    def test_lock_released_during_lookup_and_merges_concurrent_repo(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        options = {"forge_cache_ttl_seconds": 300, "forge_batch_size": 25, "forge_timeout_seconds": 15}
        with tempfile.TemporaryDirectory() as tmp:
            ap = os.path.join(tmp, "assets.yaml")
            _write(ap, "")
            cache_path = os.path.join(tmp, ".forge-states.json")
            lock_path = cache_path + ".lock"
            initial = {
                "org/repo-a": {"1": {"state": "open", "ts": (now - timedelta(hours=2)).isoformat()}},
            }
            _write(cache_path, json.dumps(initial) + "\n")

            lock_acquired_during_lookup = []

            def fake_lookup(core, wanted, opts, cache, ts, daemon=False):
                with core._file_lock(lock_path, blocking=False) as acquired:
                    lock_acquired_during_lookup.append(acquired)
                    # Simulate another process writing org/repo-b while we fetch org/repo-a.
                    concurrent = dict(orch_item_refs._read_forge_cache(core, cache_path))
                    concurrent["org/repo-b"] = {"99": {"state": "merged", "ts": ts.isoformat()}}
                    core._atomic_text(cache_path, json.dumps(concurrent) + "\n")
                updated = {
                    **cache,
                    "org/repo-a": {"1": {"state": "closed", "ts": ts.isoformat()}},
                }
                return {("org/repo-a", 1): "closed"}, updated

            with mock.patch.object(orch_item_refs, "_forge_lookup", side_effect=fake_lookup):
                states = orch_item_refs._forge_states(orch, {"org/repo-a": {1}}, options, ap, now)

            self.assertEqual(lock_acquired_during_lookup, [True])
            self.assertEqual(states, {("org/repo-a", 1): "closed"})
            with open(cache_path, encoding="utf-8") as fh:
                saved = json.load(fh)
            self.assertEqual(saved["org/repo-a"]["1"]["state"], "closed")
            self.assertEqual(saved["org/repo-b"]["99"]["state"], "merged")

    def test_preserves_fresher_entry_for_same_repo_item(self):
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        fresher = now + timedelta(seconds=30)
        options = {"forge_cache_ttl_seconds": 300, "forge_batch_size": 25, "forge_timeout_seconds": 15}
        with tempfile.TemporaryDirectory() as tmp:
            ap = os.path.join(tmp, "assets.yaml")
            _write(ap, "")
            cache_path = os.path.join(tmp, ".forge-states.json")
            _write(cache_path, "{}\n")

            def fake_lookup(core, wanted, opts, cache, ts, daemon=False):
                concurrent = {"org/repo-a": {"1": {"state": "merged", "ts": fresher.isoformat()}}}
                core._atomic_text(cache_path, json.dumps(concurrent) + "\n")
                updated = {"org/repo-a": {"1": {"state": "open", "ts": ts.isoformat()}}}
                return {("org/repo-a", 1): "open"}, updated

            with mock.patch.object(orch_item_refs, "_forge_lookup", side_effect=fake_lookup):
                orch_item_refs._forge_states(orch, {"org/repo-a": {1}}, options, ap, now)

            with open(cache_path, encoding="utf-8") as fh:
                saved = json.load(fh)
            self.assertEqual(saved["org/repo-a"]["1"]["state"], "merged")
            self.assertEqual(saved["org/repo-a"]["1"]["ts"], fresher.isoformat())

    def test_observer_cache_rejects_symlinks_and_stale_entries_and_preserves_ts(self):
        from datetime import timedelta
        now = datetime(2026, 5, 1, 12, 0, tzinfo=timezone.utc)
        observed = (now - timedelta(seconds=50)).isoformat()
        options = {"forge_cache_ttl_seconds": 60, "forge_batch_size": 25, "forge_timeout_seconds": 5}
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "observer.json")
            link = os.path.join(tmp, "observer-link.json")
            payload = {
                "org/repo-a": {
                    "1": {"state": "open", "ts": observed},
                    "2": {"state": "merged", "ts": observed, "stale": True},
                }
            }
            _write(target, json.dumps(payload) + "\n")
            os.symlink(target, link)

            with mock.patch.dict(os.environ, {"AO_FORGE_OBSERVER_CACHE": link}, clear=False):
                self.assertEqual(
                    orch_item_refs._observer_cache_states(orch, {"org/repo-a": {1, 2}}, {}, options, now),
                    {},
                )

            if hasattr(os, "mkfifo") and hasattr(os, "O_NONBLOCK"):
                fifo = os.path.join(tmp, "observer.fifo")
                os.mkfifo(fifo)
                with mock.patch.dict(os.environ, {"AO_FORGE_OBSERVER_CACHE": fifo}, clear=False):
                    self.assertEqual(
                        orch_item_refs._observer_cache_states(orch, {"org/repo-a": {1, 2}}, {}, options, now),
                        {},
                    )

            # Multibyte UTF-8 file exceeding 8 MiB in bytes (under 8M chars) must be rejected.
            big = os.path.join(tmp, "big.json")
            with open(big, "wb") as fh:
                fh.write("é".encode("utf-8") * (4 * 1024 * 1024 + 1))
            with mock.patch.dict(os.environ, {"AO_FORGE_OBSERVER_CACHE": big}, clear=False):
                self.assertEqual(
                    orch_item_refs._observer_cache_states(orch, {"org/repo-a": {1}}, {}, options, now),
                    {},
                )

            with mock.patch.dict(os.environ, {"AO_FORGE_OBSERVER_CACHE": target}, clear=False):
                hits = orch_item_refs._observer_cache_states(orch, {"org/repo-a": {1, 2}}, {}, options, now)
                self.assertEqual(hits, {("org/repo-a", 1): {"state": "open", "ts": observed}})
                states, updated = orch_item_refs._forge_lookup(
                    orch,
                    {"org/repo-a": {1}},
                    options,
                    {},
                    now,
                    fetch=orch_item_refs._github_states,
                )
                self.assertEqual(states, {("org/repo-a", 1): "open"})
                self.assertEqual(updated["org/repo-a"]["1"]["ts"], observed)
                # 15 seconds later, the 50s-old snapshot is 65s old and expired against 60s TTL.
                later = now + timedelta(seconds=15)
                self.assertIsNone(orch_item_refs._fresh_forge_state(orch, updated["org/repo-a"]["1"], later, 60))


class TestBridge4DecisionRowsStatCache(unittest.TestCase):
    def setUp(self):
        orch_decisions._DECISION_PLAN_CACHE.clear()

    def tearDown(self):
        orch_decisions._DECISION_PLAN_CACHE.clear()

    def test_skips_unchanged_non_plan_and_reparses_on_change(self):
        options = {"forge_batch_size": 25, "default_repo": "org/repo"}
        with tempfile.TemporaryDirectory() as pdir:
            note = os.path.join(pdir, "notes.md")
            _write(note, "# Just notes\n\nNo current state table here.\n")

            real_read_plan = orch._read_plan
            calls = []

            def counting_read_plan(path):
                calls.append(os.path.basename(path))
                return real_read_plan(path)

            with mock.patch.object(orch, "_read_plan", side_effect=counting_read_plan):
                orch_decisions._decision_rows(orch, pdir, options)
                self.assertEqual(calls, ["notes.md"])

                # Unchanged non-plan: must NOT re-open.
                calls.clear()
                orch_decisions._decision_rows(orch, pdir, options)
                self.assertEqual(calls, [])

                # mtime_ns change: must re-parse.
                st = os.stat(note)
                os.utime(note, ns=(st.st_atime_ns, st.st_mtime_ns + 10_000_000))
                orch_decisions._decision_rows(orch, pdir, options)
                self.assertEqual(calls, ["notes.md"])

                # size change + now contains a plan table: must re-parse and index it.
                calls.clear()
                _write(
                    note,
                    "## Current state\n"
                    "- Owner thread: owner-a\n"
                    "| ID | Item | State | Needs owner | PR / issue | Decisions |\n"
                    "| --- | --- | --- | --- | --- | --- |\n"
                    "| A1 | Thing | active | no | org/repo#42 | |\n",
                )
                index = orch_decisions._decision_rows(orch, pdir, options)
                self.assertEqual(calls, ["notes.md"])
                self.assertIn(("org/repo", 42), index)


class TestBridge3CacheReadHitNoRewrite(unittest.TestCase):
    def _row(self, ref, event="select"):
        return json.dumps({
            "event": event,
            "repo": "org/repo",
            "ref": ref,
            "role": "implementer",
            "provider": "codex",
            "model": "gpt-6-2-sol",
            "effort": "low",
            "ts": "2026-06-15T12:00:00Z",
        }) + "\n"

    def test_pure_read_hits_do_not_rewrite_selection_or_backlog_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = os.path.join(tmp, "ledger.jsonl")
            _write(ledger, self._row("item-1"))

            for backlog, suffix in ((False, ".selection-cache.json"), (True, ".backlog-cache.json")):
                with self.subTest(backlog=backlog):
                    cache_path = ledger + suffix
                    rows_first = orch_selection_history.ranking_rows(orch, ledger, backlog=backlog)
                    self.assertEqual(len(rows_first), 1)
                    stat_before = os.stat(cache_path)

                    with mock.patch.object(orch, "_atomic_text", side_effect=AssertionError("unexpected cache rewrite")):
                        for _ in range(5):
                            rows_hit = orch_selection_history.ranking_rows(orch, ledger, backlog=backlog)
                            self.assertEqual(len(rows_hit), 1)

                    stat_after = os.stat(cache_path)
                    self.assertEqual(stat_after.st_ino, stat_before.st_ino)
                    self.assertEqual(stat_after.st_mtime_ns, stat_before.st_mtime_ns)

    def test_trailing_partial_line_read_hit_does_not_rewrite_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = os.path.join(tmp, "ledger.jsonl")
            partial = json.dumps({"event": "select", "repo": "org/repo", "ref": "item-2", "role": "implementer"})
            _write(ledger, self._row("item-1") + partial)
            cache_path = ledger + ".selection-cache.json"

            rows_first = orch_selection_history.ranking_rows(orch, ledger)
            self.assertEqual(len(rows_first), 2)
            stat_before = os.stat(cache_path)

            with mock.patch.object(orch, "_atomic_text", side_effect=AssertionError("unexpected cache rewrite")):
                rows_hit = orch_selection_history.ranking_rows(orch, ledger)
                self.assertEqual(len(rows_hit), 2)

            stat_after = os.stat(cache_path)
            self.assertEqual(stat_after.st_ino, stat_before.st_ino)
            self.assertEqual(stat_after.st_mtime_ns, stat_before.st_mtime_ns)

    def test_append_and_verify_max_age_update_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = os.path.join(tmp, "ledger.jsonl")
            _write(ledger, self._row("item-1"))
            cache_path = ledger + ".selection-cache.json"

            orch_selection_history.ranking_rows(orch, ledger)
            initial_mtime = os.stat(cache_path).st_mtime_ns

            with open(ledger, "a", encoding="utf-8") as fh:
                fh.write(self._row("item-2"))
            rows_appended = orch_selection_history.ranking_rows(orch, ledger)
            self.assertEqual(len(rows_appended), 2)
            appended_stat = os.stat(cache_path)
            self.assertGreaterEqual(appended_stat.st_mtime_ns, initial_mtime)

            with open(cache_path, encoding="utf-8") as fh:
                saved = json.load(fh)
            verified_at = saved["active"]["verified_at_ns"]

            expired_now = verified_at + orch_selection_history._VERIFY_MAX_AGE_NS + 1
            real_atomic = orch._atomic_text
            writes = []

            def track_write(*args, **kwargs):
                writes.append(args[0])
                return real_atomic(*args, **kwargs)

            with (
                mock.patch.object(orch_selection_history, "time_ns", return_value=expired_now),
                mock.patch.object(orch, "_atomic_text", side_effect=track_write),
            ):
                rows_reverified = orch_selection_history.ranking_rows(orch, ledger)
                self.assertEqual(len(rows_reverified), 2)
                self.assertEqual(writes, [cache_path])

                writes.clear()
                rows_hit = orch_selection_history.ranking_rows(orch, ledger)
                self.assertEqual(len(rows_hit), 2)
                self.assertEqual(writes, [])


if __name__ == "__main__":
    unittest.main()
