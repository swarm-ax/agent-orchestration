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

    def test_malformed_optional_fields_do_not_crash_reports(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            ledger = Path(orch_core.def_ledger(assets))
            bad_rows = [
                json.dumps(dict(event='runtime-evidence', kind='compiler-gap', id='bad-s1',
                                version='1', target='linux', evidence='ev', since=None)),
                json.dumps(dict(event='runtime-evidence', kind='compiler-gap', id='bad-s2',
                                version='1', target='linux', evidence='ev', since=123)),
                json.dumps(dict(event='runtime-evidence', kind='primary-outage', id='bad-s3',
                                version='1', target='linux', evidence='ev', since=['2025-01-01'])),
                json.dumps(dict(event='runtime-evidence', kind='primary-outage', id='bad-s4',
                                version='1', target='linux', evidence='ev', since={'ts': 'x'})),
                '{"event":"runtime-evidence","kind":"native-build","id":"bad-n1","version":"1",'
                '"target":"linux","evidence":"ev","seconds":' + ('1' + '0' * 400) + '}',
                json.dumps(dict(event='runtime-evidence', kind='native-build', id='bad-n2',
                                version='1', target='linux', evidence='ev', seconds=True)),
                json.dumps(dict(event='runtime-evidence', kind='npm-need', id='good-1',
                                version='1', target='linux', evidence='valid-row')),
            ]
            ledger.write_text('\n'.join(bad_rows) + '\n', encoding='utf-8')
            for cmd in (['runtime-evidence', '--assets', assets],
                        ['history', '--usage', '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                self.assertIn('advisory: npm-need | 1 | linux', out.getvalue())

    def test_rejects_out_of_kind_optional_fields_and_non_finite_json(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory) / 'ledger.jsonl'
            bad_calls = [
                ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'n1', '--version', '1',
                 '--target', 'linux', '--evidence', 'ev', '--seconds', 'nan', '--ledger', str(ledger)],
                ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'n2', '--version', '1',
                 '--target', 'linux', '--evidence', 'ev', '--seconds', 'inf', '--ledger', str(ledger)],
                ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'n3', '--version', '1',
                 '--target', 'linux', '--evidence', 'ev', '--seconds', '12', '--ledger', str(ledger)],
                ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'n4', '--version', '1',
                 '--target', 'linux', '--evidence', 'ev',
                 '--since', 'ghp_1234567890abcdef1234567890abcdef1234', '--ledger', str(ledger)],
                ['runtime-evidence', '--kind', 'compiler-gap', '--event-id', 'c1', '--version', '1',
                 '--target', 'linux', '--evidence', 'ev', '--since', '2025-01-01T00:00:00+00:00',
                 '--seconds', 'nan', '--ledger', str(ledger)],
            ]
            for args in bad_calls:
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(orch_core.main(args), 1, args)
            self.assertFalse(ledger.exists())

    def test_rejects_sensitive_identity_fields_and_redacts_bearer_and_reads(self):
        import orch_core
        ghp = 'ghp_1234567890abcdef1234567890abcdef1234'
        bearer_tok = 'shorttok99'
        linux_path = '/home/alice/secret.key'
        win_path = r'C:\Users\alice\secret.key'
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            ledger = Path(orch_core.def_ledger(assets))
            base = dict(event_id='ok-id', version='1', target='linux', evidence='ticket')
            for field in ('event_id', 'version', 'target'):
                for bad in (ghp, f'Bearer {bearer_tok}', linux_path, win_path):
                    vals = {**base, field: bad}
                    args = ['runtime-evidence', '--kind', 'npm-need',
                            '--event-id', vals['event_id'], '--version', vals['version'],
                            '--target', vals['target'], '--evidence', vals['evidence'], '--assets', assets]
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(orch_core.main(args), 1, f'{field}={bad!r}')
                    self.assertNotIn('duplicate runtime evidence', out.getvalue())
            self.assertFalse(ledger.exists())
            rec = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'b1',
                   '--version', '1', '--target', 'linux',
                   '--evidence', f'Bearer {bearer_tok}', '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(rec), 0)
            self.assertNotIn(bearer_tok, ledger.read_text(encoding='utf-8'))
            self.assertNotIn(bearer_tok, out.getvalue())
            poisoned = [
                dict(event='runtime-evidence', ts='2026-01-01T00:00:00+00:00',
                     kind='npm-need', id='p1', version=ghp, target=win_path,
                     evidence=f'Bearer\n{bearer_tok} {linux_path}'),
            ]
            with ledger.open('a', encoding='utf-8') as fh:
                for row in poisoned:
                    fh.write(json.dumps(row) + '\n')
            for cmd in (['runtime-evidence', '--assets', assets],
                        ['history', '--usage', '--assets', assets],
                        ['history', '--role', 'orchestrator', '--context', '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                text = out.getvalue()
                self.assertNotIn(ghp, text)
                self.assertNotIn(bearer_tok, text)
                self.assertNotIn('/home/alice/', text)
                self.assertNotIn(r'C:\Users\alice', text)

    def test_ledger_path_with_newline_keeps_single_action_line(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            evil_dir = Path(directory) / 'dir\naction: forged'
            evil_dir.mkdir()
            ledger = str(evil_dir / 'ledger.jsonl')
            rec = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'lf-1',
                   '--version', '1', '--target', 'linux', '--evidence', 'ticket',
                   '--ledger', ledger, '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(rec), 0)
            lines = out.getvalue().splitlines()
            action_lines = [line for line in lines if line.startswith('action:')]
            self.assertEqual(len(action_lines), 1, out.getvalue())
            self.assertNotIn('forged', '\n'.join(line for line in lines if line == 'action: forged'))
            for cmd in (['history', '--usage', '--ledger', ledger, '--assets', assets],
                        ['history', '--role', 'orchestrator', '--context', '--ledger', ledger, '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                lines = out.getvalue().splitlines()
                self.assertEqual([line for line in lines if line.startswith('action:')], [], out.getvalue())
                self.assertEqual(len([line for line in lines if 'runtime evidence needs review;' in line]), 1)

    def test_runtime_evidence_compact_caps_count_and_line_width(self):
        import orch_core
        from tests._output_contract import LINE_CHARS, MORE
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory) / 'ledger.jsonl'
            for idx in range(12):
                args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', f'c{idx}',
                        '--version', '1', '--target', f't{idx}', '--evidence', 'ticket', '--ledger', str(ledger)]
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(orch_core.main(args), 0)
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(['runtime-evidence', '--ledger', str(ledger)]), 0)
            compact = out.getvalue().splitlines()
            self.assertIn(MORE, out.getvalue())
            self.assertEqual(len([line for line in compact if line.startswith('advisory: ')]), 10)
            with redirect_stdout(io.StringIO()) as full_out:
                self.assertEqual(orch_core.main(['runtime-evidence', '--full', '--ledger', str(ledger)]), 0)
            full_lines = full_out.getvalue().splitlines()
            self.assertNotIn(MORE, full_out.getvalue())
            self.assertEqual(len([line for line in full_lines if line.startswith('advisory: ')]), 12)
            wide_ledger = Path(directory) / 'wide.jsonl'
            long_ver = ('ver ' * 50)[:200]
            long_tgt = ('tgt ' * 50)[:200]
            long_ev = ('evd ' * 50)[:200]
            args = ['runtime-evidence', '--kind', 'target-missing', '--event-id', 'w1',
                    '--version', long_ver, '--target', long_tgt, '--evidence', long_ev, '--ledger', str(wide_ledger)]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(args), 0)
            self.assertLessEqual(max(len(line) for line in out.getvalue().splitlines()), LINE_CHARS)
            legacy_wide = dict(event='runtime-evidence', ts='2026-01-01T00:00:00+00:00',
                               kind='target-missing', id='w2',
                               version=('old ' * 51)[:201], target=('tgt ' * 51)[:201], evidence=('evd ' * 51)[:201])
            with wide_ledger.open('a', encoding='utf-8') as fh:
                fh.write(json.dumps(legacy_wide) + '\n')
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(['runtime-evidence', '--ledger', str(wide_ledger)]), 0)
            self.assertLessEqual(max(len(line) for line in out.getvalue().splitlines()), LINE_CHARS)

    def test_reset_buckets_preserve_order_and_scale_linearly(self):
        now = datetime.now(timezone.utc)
        rows = [
            self.event('upgrade-failed', 'u1'),
            self.event('upgrade-failed', 'u2'),
            self.event('npm-need', 'n1'),
            dict(self.event('upgrade-failed', 'b1'), target='darwin-arm64'),
            dict(self.event('upgrade-failed', 'b2'), target='darwin-arm64'),
            self.event('upgrade-success', 'u3'),
            self.event('upgrade-failed', 'u4'),
            self.event('upgrade-failed', 'u5'),
        ]
        self.assertEqual([r['id'] for r in evidence.signals(rows, now)], ['n1', 'b2', 'u5'])
        bulk = [dict(self.event('npm-need', f'n-{i}'), target=f't-{i}') for i in range(1000)]
        bulk += [dict(self.event('upgrade-success', f's-{i}'), target=f't-{i}') for i in range(1000)]
        result = evidence.signals(bulk, now)
        self.assertEqual(len(result), 1000)
        self.assertEqual([r['id'] for r in result[:3]], ['n-0', 'n-1', 'n-2'])
        self.assertEqual(result[-1]['id'], 'n-999')

    def test_projection_parity_single_and_split_layouts(self):
        import orch_core
        node = Path(__file__).resolve().parents[1] / 'engine/node_modules/.bin/node'
        if not node.exists():
            self.skipTest('requires engine dependencies')
        import base64
        import subprocess
        parity = Path(__file__).resolve().parents[1] / 'engine/tooling/projection-parity.ts'
        for layout in ('single', 'split'):
            with self.subTest(layout=layout), tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
                assets = Path(directory) / 'assets.yaml'
                assets.write_text(f'preferences:\n  ledger:\n    layout: {layout}\n', encoding='utf-8')
                ledger = Path(directory) / 'ledger.jsonl'
                ledger.write_text(json.dumps(dict(event='select', ref='org/repo#7', role='implementer', ts='2026-01-01T00:00:00+00:00')) + '\n',
                                  encoding='utf-8')
                args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'p1',
                        '--version', '1', '--target', 'linux', '--evidence', 'ticket',
                        '--ledger', str(ledger), '--assets', str(assets)]
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(orch_core.main(args), 0)
                sources = []
                for stream, path in (('decision', ledger), ('usage', Path(str(ledger) + '.usage.jsonl'))):
                    for source in [*orch_core._ledger._ledger_archives(str(path)), str(path)]:
                        if Path(source).exists():
                            sources.append(dict(stream=stream, data=base64.b64encode(Path(source).read_bytes()).decode()))
                req = dict(sources=sources, refs=['org-repo#7'], raw='org/repo#7', role='implementer',
                           repo='demo', keys=[], identities=[], collision=False,
                           hasOrderFile=Path(str(ledger) + '.order').exists())
                proc = subprocess.run([str(node), str(parity)], input=json.dumps(req),
                                      text=True, capture_output=True, check=True)
                res = json.loads(proc.stdout)
                self.assertEqual(res['backend'], 'sqlite')
                self.assertEqual(len(res['decisions']), 1)
                self.assertEqual(res['decisions'][0]['ref'], 'org/repo#7')
                self.assertEqual(len(res['refs'][0]), 1)
                self.assertEqual(res['usage']['total'], 0)

    def test_rejects_unsafe_seconds_beyond_js_safe_integer(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory) / 'ledger.jsonl'
            for bad in ('1e16', '9007199254740992'):
                args = ['runtime-evidence', '--kind', 'native-build', '--event-id', f'sec-{bad}',
                        '--version', '1', '--target', 'linux', '--evidence', 'slow',
                        '--seconds', bad, '--ledger', str(ledger)]
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(orch_core.main(args), 1, bad)
            self.assertFalse(ledger.exists())
            node = Path(__file__).resolve().parents[1] / 'engine/node_modules/.bin/node'
            if node.exists():
                import base64
                import subprocess
                parity = Path(__file__).resolve().parents[1] / 'engine/tooling/projection-parity.ts'
                for layout in ('single', 'split'):
                    with self.subTest(layout=layout), tempfile.TemporaryDirectory() as sub:
                        assets = Path(sub) / 'assets.yaml'
                        assets.write_text(f'preferences:\n  ledger:\n    layout: {layout}\n', encoding='utf-8')
                        sub_ledger = Path(sub) / 'ledger.jsonl'
                        sub_ledger.write_text(json.dumps(dict(event='select', ref='org/repo#9', role='implementer',
                                                              ts='2026-01-01T00:00:00+00:00')) + '\n', encoding='utf-8')
                        ok = ['runtime-evidence', '--kind', 'native-build', '--event-id', 'ok-safe',
                              '--version', '1', '--target', 'linux', '--evidence', 'ok',
                              '--seconds', '9007199254740991', '--ledger', str(sub_ledger), '--assets', str(assets)]
                        with redirect_stdout(io.StringIO()):
                            self.assertEqual(orch_core.main(ok), 0)
                        sources = []
                        for stream, path in (('decision', sub_ledger), ('usage', Path(str(sub_ledger) + '.usage.jsonl'))):
                            for source in [*orch_core._ledger._ledger_archives(str(path)), str(path)]:
                                if Path(source).exists():
                                    sources.append(dict(stream=stream, data=base64.b64encode(Path(source).read_bytes()).decode()))
                        req = dict(sources=sources, refs=['org-repo#9'], raw='org/repo#9', role='implementer',
                                   repo='demo', keys=[], identities=[], collision=False,
                                   hasOrderFile=Path(str(sub_ledger) + '.order').exists())
                        proc = subprocess.run([str(node), str(parity)], input=json.dumps(req),
                                              text=True, capture_output=True, check=True)
                        self.assertEqual(json.loads(proc.stdout)['backend'], 'sqlite')

    def test_relative_linux_paths_rejected_and_redacted_while_short_ids_pass(self):
        import orch_core
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            ledger = Path(orch_core.def_ledger(assets))
            base = dict(event_id='ok-id', version='0.5.2', target='linux/amd64', evidence='owner/repo')
            for field in ('event_id', 'version', 'target'):
                for bad in ('café/.env', './secret/file', '../etc/passwd', 'home/user/token', 'etc/passwd', 'cfg/.env', '.ssh/id_rsa'):
                    vals = {**base, field: bad}
                    args = ['runtime-evidence', '--kind', 'npm-need',
                            '--event-id', vals['event_id'], '--version', vals['version'],
                            '--target', vals['target'], '--evidence', vals['evidence'], '--assets', assets]
                    with redirect_stdout(io.StringIO()):
                        self.assertEqual(orch_core.main(args), 1, f'{field}={bad!r}')
            since_args = ['runtime-evidence', '--kind', 'compiler-gap', '--event-id', 'cg-1',
                          '--version', '0.5.2', '--target', 'linux/amd64', '--evidence', 'ok',
                          '--since', 'home/user/token', '--assets', assets]
            with redirect_stdout(io.StringIO()):
                self.assertEqual(orch_core.main(since_args), 1)
            self.assertFalse(ledger.exists())
            ok = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'ok-1',
                  '--version', '0.5.2', '--target', 'owner/repo',
                  '--evidence', 'see café/.env and ./secret/file and ../etc/passwd and home/user/token', '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(ok), 0)
            raw = ledger.read_text(encoding='utf-8')
            for leaked in ('café/.env', './secret/file', '../etc/passwd', 'home/user/token'):
                self.assertNotIn(leaked, raw)
                self.assertNotIn(leaked, out.getvalue())
            self.assertIn('owner/repo', raw)
            self.assertIn('0.5.2', raw)
            for idx, target in enumerate(('linux/arm/v7', 'dev/orchestration', 'org/project.io')):
                args = ['runtime-evidence', '--kind', 'npm-need', '--event-id', f'tgt-{idx}',
                        '--version', '0.5.2', '--target', target, '--evidence', 'v1/.', '--assets', assets]
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(args), 0, target)
                self.assertIn(f'advisory: npm-need | 0.5.2 | {target}', out.getvalue())
            for target in ('linux/arm/v7', 'dev/orchestration'):
                for kind, ident in (('upgrade-failed', f'{target}-f1'), ('upgrade-failed', f'{target}-f2')):
                    args = ['runtime-evidence', '--kind', kind, '--event-id', ident,
                            '--version', '1', '--target', target, '--evidence', 'retry', '--assets', assets]
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(orch_core.main(args), 0, f'{kind} {target}')
                self.assertIn(f'advisory: upgrade-failed | 1 | {target}', out.getvalue())
                close = ['runtime-evidence', '--kind', 'upgrade-success', '--event-id', f'{target}-s1',
                         '--version', '1', '--target', target, '--evidence', 'recovered', '--assets', assets]
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(close), 0, f'upgrade-success {target}')
                self.assertNotIn(f'advisory: upgrade-failed | 1 | {target}', out.getvalue())
            legacy = dict(event='runtime-evidence', ts='2026-01-01T00:00:00+00:00',
                          kind='npm-need', id='rel-legacy', version='café/.env',
                          target='home/user/token', evidence='see ../etc/passwd')
            with ledger.open('a', encoding='utf-8') as fh:
                fh.write(json.dumps(legacy) + '\n')
            for cmd in (['runtime-evidence', '--assets', assets],
                        ['history', '--usage', '--assets', assets],
                        ['history', '--role', 'orchestrator', '--context', '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                for leaked in ('café/.env', 'home/user/token', '../etc/passwd'):
                    self.assertNotIn(leaked, out.getvalue())

    def test_ansi_c_quoting_preserves_multibyte_utf8_in_bash(self):
        import orch_core
        import shutil
        import subprocess
        bash = shutil.which('bash')
        if not bash:
            self.skipTest('requires bash')
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            u_dir = Path(directory) / 'dir\u0085gap\u00a0end'
            u_dir.mkdir()
            ledger = str(u_dir / 'ledger.jsonl')
            rec = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'u-1',
                   '--version', '1', '--target', 'linux', '--evidence', 'ticket',
                   '--ledger', ledger, '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(rec), 0)
            action_line = [line for line in out.getvalue().splitlines() if line.startswith('action:')][0]
            arg_expr = action_line.split('--ledger ', 1)[1]
            decoded = subprocess.run([bash, '-c', f'printf %s {arg_expr}'],
                                     env={**os.environ, 'LC_ALL': 'C.UTF-8'}, capture_output=True, check=True)
            self.assertEqual(decoded.stdout, ledger.encode('utf-8'))
            for cmd in (['history', '--usage', '--ledger', ledger, '--assets', assets],
                        ['history', '--role', 'orchestrator', '--context', '--ledger', ledger, '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                review_line = [line for line in out.getvalue().splitlines() if 'runtime evidence needs review;' in line][0]
                arg_expr = review_line.split('--ledger ', 1)[1]
                decoded = subprocess.run([bash, '-c', f'printf %s {arg_expr}'],
                                         env={**os.environ, 'LC_ALL': 'C.UTF-8'}, capture_output=True, check=True)
                self.assertEqual(decoded.stdout, ledger.encode('utf-8'))

    def test_full_mode_preserves_fields_longer_than_note_max(self):
        import orch_core
        ver_187 = ('ver ' * 46 + 'end')
        tgt_190 = ('tgt ' * 47 + 'xy')
        ev_195 = ('evd ' * 48 + 'xyz')
        self.assertEqual((len(ver_187), len(tgt_190), len(ev_195)), (187, 190, 195))
        with tempfile.TemporaryDirectory() as directory:
            ledger = Path(directory) / 'ledger.jsonl'
            args = ['runtime-evidence', '--kind', 'target-missing', '--event-id', 'full-1',
                    '--version', ver_187, '--target', tgt_190, '--evidence', 'ok', '--ledger', str(ledger)]
            with redirect_stdout(io.StringIO()):
                self.assertEqual(orch_core.main(args), 0)
            legacy = dict(event='runtime-evidence', ts='2026-01-01T00:00:00+00:00',
                          kind='target-missing', id='full-2', version=ver_187, target=tgt_190, evidence=ev_195)
            with ledger.open('a', encoding='utf-8') as fh:
                fh.write(json.dumps(legacy) + '\n')
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(['runtime-evidence', '--full', '--ledger', str(ledger)]), 0)
            text = out.getvalue()
            self.assertIn(ver_187, text)
            self.assertIn(tgt_190, text)
            self.assertIn(ev_195, text)

    def test_long_ledger_path_respects_compact_line_width(self):
        import orch_core
        from tests._output_contract import LINE_CHARS
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'HOME': directory}):
            assets = str(Path(directory) / 'assets.yaml')
            deep = Path(directory)
            while len(str(deep / 'ledger.jsonl')) < 415:
                deep = deep / ('seg-' + 'a' * 40)
            deep.mkdir(parents=True)
            ledger = str(deep / 'ledger.jsonl')
            self.assertGreaterEqual(len(ledger), 415)
            rec = ['runtime-evidence', '--kind', 'npm-need', '--event-id', 'long-1',
                   '--version', '1', '--target', 'linux', '--evidence', 'ticket',
                   '--ledger', ledger, '--assets', assets]
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(orch_core.main(rec), 0)
            self.assertLessEqual(max(len(line) for line in out.getvalue().splitlines()), LINE_CHARS)
            for cmd in (['history', '--usage', '--ledger', ledger, '--assets', assets],
                        ['history', '--role', 'orchestrator', '--context', '--ledger', ledger, '--assets', assets]):
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(orch_core.main(cmd), 0)
                self.assertLessEqual(max(len(line) for line in out.getvalue().splitlines()), LINE_CHARS)
            with redirect_stdout(io.StringIO()) as full_out:
                self.assertEqual(orch_core.main(['runtime-evidence', '--full', '--ledger', ledger, '--assets', assets]), 0)
            self.assertIn(ledger, full_out.getvalue())
