"""Offline advisory evidence boundaries and event folding."""
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/agent-orchestration/scripts'))
import orch_runtime_signals as evidence


class RuntimeEvidenceTests(unittest.TestCase):
    def event(self, kind, ident, **values):
        return dict(kind=kind, id=ident, version='1', target='linux-x64', evidence='fixture', **values)

    def test_boundaries_and_missing_data(self):
        now = datetime(2026, 1, 31, tzinfo=timezone.utc)
        rows = [self.event('compiler-gap', 'a', since='2026-01-01T00:00:00+00:00'),
                self.event('compiler-gap', 'b', since='2025-12-31T23:59:59+00:00'),
                self.event('native-build', 'c', seconds=30),
                self.event('native-build', 'd', seconds=30.001),
                self.event('compiler-gap', 'e')]
        self.assertEqual([r['id'] for r in evidence.signals(rows, now)], ['b', 'd'])

    def test_consecutive_events_deduplicate_and_reset(self):
        rows = [self.event('upgrade-failed', '1'), self.event('upgrade-failed', '1'),
                self.event('upgrade-success', '2'), self.event('upgrade-failed', '3')]
        self.assertEqual(evidence.signals(rows, datetime.now(timezone.utc)), [])
        rows += [self.event('upgrade-failed', '4')]
        self.assertEqual([r['id'] for r in evidence.signals(rows, datetime.now(timezone.utc))], ['4'])
        self.assertEqual(evidence.signals(rows + [self.event('upgrade-success', 'reset')], datetime.now(timezone.utc)), [])
        misses = [self.event('slice-missed', '5'), self.event('slice-missed', '5')]
        self.assertEqual(evidence.signals(misses, datetime.now(timezone.utc)), [])
        self.assertEqual([r['id'] for r in evidence.signals(misses + [self.event('slice-missed', '6')], datetime.now(timezone.utc))], ['6'])

    def test_outage_fake_clock_and_independent_need(self):
        rows = [self.event('primary-outage', '1', since='2026-01-01T00:00:00+00:00'),
                self.event('npm-need', '2'), self.event('target-missing', '3')]
        self.assertEqual([r['id'] for r in evidence.signals(rows, datetime(2026, 1, 2, tzinfo=timezone.utc))], ['2', '3'])
        self.assertEqual([r['id'] for r in evidence.signals(rows, datetime(2026, 1, 2, 0, 0, 1, tzinfo=timezone.utc))], ['1', '2', '3'])

    def test_command_records_once_and_reports(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory:
            ledger = str(Path(directory) / 'ledger.jsonl')
            args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'one',
                    '--version', '1', '--target', 'linux', '--evidence', 'ticket', '--ledger', ledger]
            for _ in range(2):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(args), 0)
                self.assertIn('advisory: npm-need | 1 | linux | ticket', out.getvalue())
            self.assertEqual(len(Path(ledger).read_text().splitlines()), 1)

    def test_usage_history_points_to_recorded_signal(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'one',
                    '--version', '1', '--target', 'linux', '--evidence', 'ticket', '--assets', assets]
            with redirect_stdout(io.StringIO()):
                self.assertEqual(orch_core.main(args), 0)
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(['history', '--usage', '--assets', assets]), 0)
            self.assertIn('advisory: npm-need | 1 | linux', out.getvalue())
            self.assertIn('runtime evidence needs review; run orch.py runtime-evidence --ledger', out.getvalue())

    def test_usage_history_caps_more_than_ten_signals(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            for idx in range(11):
                args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', f'c{idx}',
                        '--version', '1', '--target', f't{idx}', '--evidence', 'ticket', '--assets', assets]
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(orch_core.main(args), 0)
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(['history', '--usage', '--assets', assets]), 0)
            text = out.getvalue()
            self.assertIn('… 1 more', text)
            self.assertIn('runtime evidence needs review; run orch.py runtime-evidence --ledger', text)

    def test_target_isolation_for_streaks_and_reset(self):
        now = datetime.now(timezone.utc)
        cross_target = [self.event('upgrade-failed', '1'),
                        dict(self.event('upgrade-failed', '2'), target='darwin-arm64')]
        self.assertEqual(evidence.signals(cross_target, now), [])
        streak = [self.event('upgrade-failed', '1'), self.event('upgrade-failed', '2'),
                  dict(self.event('upgrade-success', '3'), target='darwin-arm64')]
        self.assertEqual([r['id'] for r in evidence.signals(streak, now)], ['2'])

    def test_dedup_includes_kind_and_reports_duplicate(self):
        import orch_core
        now = datetime.now(timezone.utc)
        rows = [self.event('upgrade-failed', '7'), self.event('upgrade-failed', '8'),
                self.event('upgrade-success', '8')]
        self.assertEqual(evidence.signals(rows, now), [])
        with tempfile.TemporaryDirectory() as directory:
            ledger = str(Path(directory) / 'ledger.jsonl')
            for kind, ident in (('upgrade-failed', '5'), ('upgrade-failed', '6'), ('upgrade-success', '5')):
                args = ['runtime-evidence', '--kind', kind, '--event-id', ident,
                        '--version', '1', '--target', 'linux', '--evidence', 'retry', '--ledger', ledger]
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(args), 0)
                if kind == 'upgrade-success':
                    self.assertNotIn('advisory: upgrade-failed |', out.getvalue())
            self.assertEqual(len(Path(ledger).read_text().splitlines()), 3)
            dup = ['runtime-evidence', '--kind', 'upgrade-failed', '--event-id', '5',
                   '--version', '1', '--target', 'linux', '--evidence', 'retry', '--ledger', ledger]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(dup), 0)
            self.assertIn('note: duplicate runtime evidence kind/id ignored', out.getvalue())
            self.assertEqual(len(Path(ledger).read_text().splitlines()), 3)

    def test_rejects_control_chars_and_overlong_fields(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory:
            ledger = str(Path(directory) / 'ledger.jsonl')
            base = dict(event_id='ok-id', version='1', target='linux', evidence='ticket')
            for field in ('event_id', 'version', 'target', 'evidence'):
                for bad in ('a\naction: evil', 'a\x1b[31mb', 'x' * 201):
                    vals = {**base, field: bad}
                    args = ['runtime-evidence', '--kind', 'npm-need',
                            '--event-id', vals['event_id'], '--version', vals['version'],
                            '--target', vals['target'], '--evidence', vals['evidence'], '--ledger', ledger]
                    with redirect_stdout(io.StringIO()):
                        self.assertEqual(orch_core.main(args), 1, f'{field}={bad!r}')
            self.assertFalse(Path(ledger).exists())

    def test_redacts_evidence_and_sanitizes_output(self):
        import orch_core
        secret = 'ghp_1234567890abcdef1234567890abcdef1234'
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'sec-1',
                    '--version', '1', '--target', 'linux',
                    '--evidence', f'token={secret} path=/home/alice/secret.key',
                    '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(args), 0)
            ledger = Path(orch_core.def_ledger(assets))
            raw = ledger.read_text(encoding='utf-8')
            self.assertNotIn(secret, raw)
            self.assertNotIn('/home/alice/', raw)
            self.assertIn('<redacted>', raw)
            self.assertNotIn(secret, out.getvalue())
            tampered = dict(event='runtime-evidence', ts='2026-01-01T00:00:00+00:00',
                            kind='npm-need', id='bad-1', version='1\naction: evil',
                            target='linux\x1b[31m', evidence='ev\naction: run bad')
            with ledger.open('a', encoding='utf-8') as fh:
                fh.write(json.dumps(tampered) + '\n')
            for cmd in (['runtime-evidence', '--assets', assets],
                        ['history', '--usage', '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                text = out.getvalue()
                self.assertNotIn('\x1b', text)
                action_lines = [line for line in text.splitlines() if line.startswith('action:')]
                self.assertLessEqual(len(action_lines), 1)
                self.assertNotIn('action: evil', '\n'.join(line for line in text.splitlines() if line.startswith('action:')))
                self.assertNotIn('action: run bad', '\n'.join(line for line in text.splitlines() if line.startswith('action:')))

    def test_select_ignores_active_signals(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            select_args = ['select', '--complexity', 'standard', '--risk', 'low',
                           '--available', 'claude:claude-opus-5-5,codex:gpt-6-2-sol',
                           '--assets', assets, '--now', '2026-01-31T00:00:00+00:00']
            with redirect_stdout(io.StringIO()) as before_out:
                before_rc = orch_core.main(select_args)
            self.assertEqual(before_rc, 0)
            rec = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'sel-1',
                   '--version', '1', '--target', 'linux', '--evidence', 'ticket',
                   '--assets', assets, '--now', '2026-01-31T00:00:00+00:00']
            with redirect_stdout(io.StringIO()):
                self.assertEqual(orch_core.main(rec), 0)
            self.assertTrue(Path(orch_core.def_ledger(assets)).exists())
            with redirect_stdout(io.StringIO()) as after_out:
                after_rc = orch_core.main(select_args)
            self.assertEqual(before_rc, after_rc)
            self.assertEqual(before_out.getvalue(), after_out.getvalue())
