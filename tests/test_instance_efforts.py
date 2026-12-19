from pathlib import Path
import tempfile
from datetime import datetime, timezone
import unittest

from tests._isolation import isolate_module, run_cli
from tests._orch_test_support import orch
import orch_escalation

setUpModule = isolate_module
ROOT = Path(__file__).resolve().parents[1]
ORCH = ROOT / 'skills/agent-orchestration/scripts/orch.py'


class InstanceEffortsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / 'assets.yaml'
        self.catalog = self.root / 'catalog.yaml'
        self.catalog.write_text('models:\n  - id: engine-a\n    family: family-a\n    rating: rated\n    cost: normal\n    scores: {low: 25, medium: 35, high: 45, xhigh: 80}\n  - id: other-model\n    family: other\n    rating: rated\n    cost: normal\n    scores: {high: 65}\n')

    def cli(self, *args):
        return run_cli(ORCH, *args, '--assets', str(self.assets), '--catalog', str(self.catalog),
                       '--now', '2026-11-20T21:00:00Z', cwd=self.root, capture_output=True, text=True)

    def test_reviewer_and_implementer_restrict_effort(self):
        self.assets.write_text('providers: [{id: pool-a, policy: spend-first, efforts: [LOW, Medium, high]}, {id: pool-b}]\n')
        for role in ('implementer', 'reviewer'):
            with self.subTest(role=role):
                result = self.cli('select', '--role', role, *(['--implementer', 'engine-a'] if role == 'reviewer' else []), '--complexity', 'hard', '--risk', 'medium', '--available', 'pool-a:engine-a,pool-b:other-model')
                self.assertIn('pool-b/other-model @ high', result.stdout)
                self.assertNotIn('pool-a/engine-a @ xhigh', result.stdout)

    def test_default_and_skip(self):
        self.assets.write_text('providers: [{id: pool-a}]\n')
        result = self.cli('select', '--role', 'reviewer', '--implementer', 'other-model', '--complexity', 'frontier', '--risk', 'high', '--available', 'pool-a:engine-a')
        self.assertIn('action: dispatch', result.stdout)
        self.assets.write_text('providers: [{id: pool-a, efforts: [low]}]\n')
        result = self.cli('select', '--role', 'reviewer', '--implementer', 'other-model', '--complexity', 'frontier', '--risk', 'high', '--available', 'pool-a:engine-a')
        self.assertNotIn('action: dispatch', result.stdout)

    def test_full_list_preserves_below_tier_proceed(self):
        self.catalog.write_text(self.catalog.read_text().replace('scores: {high: 65}', 'scores: {high: 45}'))
        base = ('preferences: {below_tier: proceed}\nproviders:\n'
                '  - id: pool-a\n'
                '  - id: pool-b\n    status: exhausted\n    exhausted_until: 2026-11-21T21:00:00Z\n')
        args = ('select', '--complexity', 'frontier', '--risk', 'medium', '--available', 'pool-a:other-model,pool-b:engine-a', '--full')
        self.assets.write_text(base)
        original = self.cli(*args)
        self.assets.write_text(base.replace('  - id: pool-a\n', '  - id: pool-a\n    efforts: [none, low, medium, high, xhigh, max, ultra]\n'))
        declared = self.cli(*args)
        self.assertEqual(original.returncode, declared.returncode)
        self.assertEqual(original.stdout, declared.stdout)
        self.assertIn('below_tier=proceed', original.stdout)

    def test_effort_hint_for_absent_and_existing_settings(self):
        args = ('dispatch-check', '--ref', 'item', '--provider', 'pool-a', '--model', 'engine-a', '--service-tier', 'default')
        for declaration in ('', ', efforts: [low, medium, high, xhigh]'):
            self.assets.write_text('providers: [{id: pool-a' + declaration + '}]\n')
            result = self.cli(*args, '--expected', 'pool-a:engine-a@xhigh', '--effort', 'high')
            self.assertIn('providers[pool-a].model_efforts[engine-a]: [low, medium, high]', result.stdout)
            self.assertIn('adjust the list to what the harness accepts', result.stdout)
            self.assertNotIn('redispatch', result.stdout)
            reverse = self.cli(*args, '--expected', 'pool-a:engine-a@high', '--effort', 'xhigh')
            self.assertIn('redispatch', reverse.stdout)
            self.assertNotIn('adjust the list', reverse.stdout)
        self.assets.write_text('providers: [{id: pool-a, efforts: [low, medium, high, xhigh], groups: [{name: g, models: [engine-a]}]}]\n')
        single = self.cli(*args, '--expected', 'pool-a:engine-a@xhigh', '--effort', 'high')
        self.assertIn('providers[pool-a].efforts: [low, medium, high]', single.stdout)
        self.assertIn('adjust the list to what the harness accepts', single.stdout)

    def test_reviewer_implementer_baseline_respects_instance(self):
        self.catalog.write_text(self.catalog.read_text().replace('high: 45', 'high: 65'))
        self.assets.write_text('providers: [{id: pool-a, efforts: [low, medium]}, {id: pool-b}]\n')
        result = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-a:other-model', '--complexity', 'hard', '--risk', 'medium', '--available', 'pool-b:engine-a')
        self.assertIn('pool-b/engine-a @ high', result.stdout)
        self.assertNotIn('@ xhigh', result.stdout)

    def test_emergency_escalation_respects_offered_efforts(self):
        catalog = {'models': [{'id': 'engine-a', 'family': 'family-a', 'cost': 'normal',
                               'rating': 'rated', 'scores': {'high': 50, 'max': 90}}]}
        now = datetime(2026, 11, 20, tzinfo=timezone.utc)
        available = ['pool-a:engine-a']
        with_max = {'providers': [{'id': 'pool-a', 'efforts': ['HIGH', 'MAX']}]}
        without_max = {'providers': [{'id': 'pool-a', 'efforts': ['high']}]}
        current = ('pool-a', 'engine-a', 'high')
        model = catalog["models"][0]
        self.assertEqual(orch_escalation._emergency_higher(orch, catalog, with_max, now, current, model, 50, available),
                         ('pool-a:engine-a@max', 'engine-a@max'))
        self.assertIsNone(orch_escalation._emergency_higher(orch, catalog, without_max, now, current, model, 50, available))

    def test_orchestrator_ladder_excludes_unoffered_rungs(self):
        self.assets.write_text("preferences: {orchestrator: {ladder: [pool-a:engine-a@high, pool-a:engine-a@medium]}}\nproviders: [{id: pool-a, efforts: [low, medium]}]\n")
        result = self.cli("select", "--role", "orchestrator", "--coordination", "0", "--available", "pool-a:engine-a", "--full")
        self.assertNotIn("pool-a/engine-a @ high", result.stdout)
        self.assertIn("medium", result.stdout)

    def test_mismatch_names_edit_and_validation(self):
        self.assets.write_text('providers: [{id: pool-a, efforts: [low, medium, high], groups: [{name: g, models: [engine-a]}]}]\n')
        result = self.cli('dispatch-check', '--ref', 'item', '--expected', 'pool-a:engine-a@xhigh', '--provider', 'pool-a', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(result.returncode, 3, result.stdout)
        self.assertIn('providers[pool-a].efforts', result.stdout)
        self.assertNotIn('redispatch', result.stdout)
        self.assets.write_text('providers: [{id: pool-a, efforts: [bad]}]\n')
        result = self.cli('check')
        self.assertIn("['bad']", result.stdout)
        self.assertIn('set efforts to a non-empty list', result.stdout)
        self.assets.write_text('providers: [{id: pool-a, efforts: [HIGH, high]}]\n')
        self.assertIn('set efforts to a non-empty list', self.cli('check').stdout)


class PerModelEffortsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / 'assets.yaml'
        self.catalog = self.root / 'catalog.yaml'
        self.ledger = self.root / 'ledger.jsonl'
        self.catalog.write_text(
            'index_versions:\n'
            '  aa-v5: {name: AA, url: https://example.invalid, retrieved: 2026-11-20}\n'
            'models:\n'
            '  - id: engine-a\n'
            '    name: Engine A\n'
            '    aliases: [engine.alpha, vendor-a/engine-a]\n'
            '    family: family-a\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: cheap\n'
            '    scores: {low: 25, medium: 35, high: 45, xhigh: 85}\n'
            '  - id: engine-b\n'
            '    name: Engine B\n'
            '    family: family-b\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: normal\n'
            '    scores: {low: 25, medium: 40, high: 52, xhigh: 80}\n'
            '  - id: engine-c\n'
            '    name: Engine C\n'
            '    family: family-c\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: expensive\n'
            '    scores: {low: 30, high: 45, xhigh: 45}\n'
        )

    def cli(self, *args):
        extra = ('--ledger', str(self.ledger)) if args and args[0] != 'check' else ()
        return run_cli(
            ORCH, *args, '--assets', str(self.assets), '--catalog', str(self.catalog),
            *extra, '--now', '2026-11-20T21:00:00Z',
            cwd=self.root, capture_output=True, text=True,
        )

    def test_precedence_per_model_over_instance_over_catalog(self):
        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    efforts: [low, medium, high]\n'
            '    model_efforts:\n'
            '      engine-a: [low, medium]\n'
            '      engine-b: [low, medium, high, xhigh]\n'
        )
        t4 = self.cli('select', '--complexity', 'hard', '--risk', 'high',
                      '--available', 'pool-m:engine-a,pool-m:engine-b')
        self.assertEqual(t4.returncode, 0, t4.stdout + t4.stderr)
        self.assertIn('pool-m/engine-b @ xhigh', t4.stdout)

        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    efforts: [low, medium]\n'
            '    model_efforts:\n'
            '      engine-a: [low, medium, high, xhigh]\n'
        )
        t3 = self.cli('select', '--complexity', 'hard', '--risk', 'medium',
                      '--available', 'pool-m:engine-a,pool-m:engine-b')
        self.assertEqual(t3.returncode, 0, t3.stdout + t3.stderr)
        self.assertIn('pool-m/engine-a @ xhigh', t3.stdout)
        self.assertNotIn('pool-m/engine-b @ high', t3.stdout)

    def test_alias_and_catalog_normalization_matching(self):
        for key in ('engine.alpha', 'Engine A', 'vendor-a/engine-a'):
            with self.subTest(key=key):
                self.assets.write_text(
                    'providers:\n'
                    '  - id: pool-m\n'
                    '    model_efforts:\n'
                    f'      {key}: [LOW, medium, high]\n'
                )
                res = self.cli('select', '--complexity', 'hard', '--risk', 'medium',
                               '--available', 'pool-m:engine-a,pool-m:engine-b')
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertIn('pool-m/engine-b @ high', res.stdout)
                self.assertNotIn('engine-a @ xhigh', res.stdout)

    def test_below_tier_skip_applies_only_to_restricted_model(self):
        self.assets.write_text(
            'preferences: {below_tier: proceed}\n'
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      engine-a: [low, medium, high]\n'
            '  - id: pool-ex\n'
            '    status: exhausted\n'
            '    exhausted_until: 2026-11-21T21:00:00Z\n'
        )
        res = self.cli('select', '--complexity', 'frontier', '--risk', 'medium',
                       '--available', 'pool-m:engine-a,pool-m:engine-c,pool-ex:engine-b', '--full')
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('pool-m/engine-c @ high', res.stdout)
        self.assertNotIn('pool-m/engine-a', res.stdout)
        self.assertIn('below_tier=proceed', res.stdout)

    def test_multi_model_dispatch_check_hint_targets_model_efforts(self):
        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    efforts: [low, medium, high, xhigh]\n'
            '    groups:\n'
            '      - name: Group A\n'
            '        models: [engine-a]\n'
            '      - name: Group B\n'
            '        models: [engine-b]\n'
        )
        res = self.cli('dispatch-check', '--ref', 'item', '--expected', 'pool-m:engine-a@xhigh',
                       '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(res.returncode, 3, res.stdout)
        self.assertIn('providers[pool-m].model_efforts[engine-a]: [low, medium, high]', res.stdout)
        self.assertNotIn('providers[pool-m].efforts', res.stdout)

        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      Engine A: [low, medium, high, xhigh]\n'
        )
        res_alias = self.cli('dispatch-check', '--ref', 'item', '--expected', 'pool-m:engine-a@xhigh',
                             '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(res_alias.returncode, 3, res_alias.stdout)
        self.assertIn('providers[pool-m].model_efforts[Engine A]: [low, medium, high]', res_alias.stdout)

        self.assets.write_text('providers: [{id: pool-m}]\n')
        sel = self.cli('select', '--ref', 'item-r', '--run-id', 'sel-multi', '--complexity', 'hard',
                       '--risk', 'high', '--available', 'pool-m:engine-a,pool-m:engine-b')
        self.assertEqual(sel.returncode, 0, sel.stdout + sel.stderr)
        res_rec = self.cli('dispatch-check', '--ref', 'item-r', '--selection', 'sel-multi',
                           '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(res_rec.returncode, 3, res_rec.stdout)
        self.assertIn('providers[pool-m].model_efforts[engine-a]: [low, medium, high]', res_rec.stdout)

    def test_defer_escalate_reviewer_orchestrator_and_quota(self):
        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      engine-a: [low, medium, high]\n'
            '      engine-b: [low, medium, high, xhigh]\n'
        )
        defer_ok = self.cli('defer', '--ref', 'd1', '--complexity', 'hard', '--risk', 'high',
                            '--available', 'pool-m:engine-a,pool-m:engine-b')
        self.assertEqual(defer_ok.returncode, 5, defer_ok.stdout)
        defer_hold = self.cli('defer', '--ref', 'd2', '--complexity', 'hard', '--risk', 'high',
                              '--available', 'pool-m:engine-a')
        self.assertEqual(defer_hold.returncode, 0, defer_hold.stdout)
        self.assertIn('no tier match', defer_hold.stdout)

        esc = self.cli('escalate', '--role', 'implementer', '--cause', 'rework', '--ref', 'e1',
                       '--complexity', 'hard', '--risk', 'medium', '--current', 'pool-m:engine-a@high',
                       '--available', 'pool-m:engine-a,pool-m:engine-b')
        self.assertEqual(esc.returncode, 0, esc.stdout + esc.stderr)
        self.assertIn('pool-m/engine-b @ high', esc.stdout)
        self.assertNotIn('engine-a @ xhigh', esc.stdout)

        rev = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-m:engine-a',
                       '--complexity', 'hard', '--risk', 'medium', '--available', 'pool-m:engine-b')
        self.assertEqual(rev.returncode, 0, rev.stdout + rev.stderr)
        self.assertIn('pool-m/engine-b @ high', rev.stdout)

        orch_phase = self.cli('select', '--role', 'orchestrator', '--coordination', '0',
                              '--phase', 'review', '--current', 'pool-m:engine-a@medium',
                              '--available', 'pool-m:engine-a')
        self.assertEqual(orch_phase.returncode, 0, orch_phase.stdout + orch_phase.stderr)
        self.assertIn('pool-m/engine-a @ high', orch_phase.stdout)

        now = datetime(2026, 11, 20, tzinfo=timezone.utc)
        catalog = orch.load_catalog_with_local(str(self.catalog), str(self.assets))
        assets = orch._assets_at(str(self.assets))
        self.assertEqual(orch.find_usable_in_available(catalog=catalog, assets=assets, now=now, need='T4',
                                                       available=['pool-m:engine-a']), [])
        self.assertEqual(orch.find_usable_in_available(catalog=catalog, assets=assets, now=now, need='T4',
                                                       available=['pool-m:engine-b']), ['pool-m'])

    def test_validation_and_warnings(self):
        for bad_yaml, expected in (
            ('providers: [{id: pool-m, model_efforts: [low]}]\n', 'providers[pool-m].model_efforts'),
            ('providers: [{id: pool-m, model_efforts: {engine-a: [bad]}}]\n', 'providers[pool-m].model_efforts[engine-a]'),
            ('providers: [{id: pool-m, model_efforts: {engine-a: [HIGH, high]}}]\n', 'set efforts to a non-empty list'),
            ('providers: [{id: pool-m, model_efforts: {engine-a: []}}]\n', 'set efforts to a non-empty list'),
            ('providers: [{id: pool-m, model_efforts: {engine-a: null}}]\n', 'set efforts to a non-empty list'),
        ):
            with self.subTest(bad_yaml=bad_yaml):
                self.assets.write_text(bad_yaml)
                res = self.cli('check')
                self.assertEqual(res.returncode, 1, res.stdout)
                self.assertIn(expected, res.stdout)

        self.assets.write_text('providers: [{id: pool-m, model_efforts: {unknown-model: [low]}}]\n')
        warn_unknown = self.cli('check')
        self.assertEqual(warn_unknown.returncode, 0, warn_unknown.stdout)
        self.assertIn('matches no catalog model', warn_unknown.stdout)

        self.assets.write_text('providers: [{id: pool-m, model_efforts: {engine-a: [low], Engine A: [low, medium]}}]\n')
        warn_dup = self.cli('check')
        self.assertEqual(warn_dup.returncode, 0, warn_dup.stdout)
        self.assertIn('multiple entries', warn_dup.stdout)

    def test_dispatch_check_defaults_to_model_efforts_and_single_candidate_receipt(self):
        self.assets.write_text('providers: [{id: pool-m, policy: spend-first}]\n')
        plain = self.cli('dispatch-check', '--ref', 'item', '--expected', 'pool-m:engine-a@xhigh',
                         '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(plain.returncode, 3, plain.stdout)
        self.assertIn('providers[pool-m].model_efforts[engine-a]: [low, medium, high]', plain.stdout)
        self.assertNotIn('providers[pool-m].efforts', plain.stdout)

        sel = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-m:engine-b',
                       '--complexity', 'hard', '--risk', 'high', '--ref', 'r1', '--run-id', 'rr1',
                       '--repo', 'example/repo', '--available', 'pool-m:engine-a,pool-m:engine-c')
        self.assertEqual(sel.returncode, 0, sel.stdout + sel.stderr)
        res = self.cli('dispatch-check', '--ref', 'r1', '--selection', 'rr1',
                       '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(res.returncode, 3, res.stdout)
        self.assertIn('providers[pool-m].model_efforts[engine-a]: [low, medium, high]', res.stdout)
        self.assertNotIn('providers[pool-m].efforts', res.stdout)

    def test_dispatch_check_intersects_per_model_list_and_avoids_snapshot_loop(self):
        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      engine-a: [low, high, xhigh]\n'
            '      engine-b: [low]\n'
        )
        res = self.cli('dispatch-check', '--ref', 'm14', '--expected', 'pool-m:engine-a@xhigh',
                       '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(res.returncode, 3, res.stdout)
        self.assertIn('providers[pool-m].model_efforts[engine-a]: [low, high]', res.stdout)

        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      engine-a-20261101: [low, medium, high]\n'
        )
        sel = self.cli('select', '--complexity', 'hard', '--risk', 'high', '--available', 'pool-m:engine-a')
        self.assertIn('pool-m/engine-a @ xhigh', sel.stdout)
        dc = self.cli('dispatch-check', '--ref', 'snap', '--expected', 'pool-m:engine-a@xhigh',
                      '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(dc.returncode, 3, dc.stdout)
        self.assertIn('set providers[pool-m].model_efforts[engine-a]: [low, medium, high]', dc.stdout)
        self.assertNotIn('engine-a-20261101', dc.stdout)

        self.assets.write_text(
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      engine-a: [low, medium, high]\n'
        )
        already = self.cli('dispatch-check', '--ref', 'same', '--expected', 'pool-m:engine-a@xhigh',
                           '--provider', 'pool-m', '--model', 'engine-a', '--effort', 'high', '--service-tier', 'default')
        self.assertEqual(already.returncode, 3, already.stdout)
        self.assertIn('is already [low, medium, high]', already.stdout)

    def test_exact_catalog_id_wins_and_ambiguous_aliases_are_skipped(self):
        assets_mod = orch._assets
        catalog = {
            'models': [
                {'id': 'engine-a', 'name': 'Engine A', 'aliases': ['engine.alpha', 'shared-alias'],
                 'family': 'family-a', 'rating': 'rated', 'cost': 'cheap', 'scores': {'low': 25, 'high': 60}},
                {'id': 'engine-b', 'name': 'Engine B', 'aliases': ['shared-alias'],
                 'family': 'family-b', 'rating': 'rated', 'cost': 'normal', 'scores': {'low': 25, 'high': 60}},
            ]
        }
        resolve = orch._catalog_model_resolver(catalog)
        pool_dup = {'id': 'pool-m', 'model_efforts': {'engine.alpha': ['low', 'medium'], 'engine-a': ['low']}}
        m_a = catalog['models'][0]
        m_b = catalog['models'][1]
        self.assertEqual(assets_mod.model_efforts_entry(pool_dup, mid='engine.alpha', model_obj=m_a, resolve=resolve), ('engine-a', ['low']))
        self.assertEqual(assets_mod.model_efforts_entry(pool_dup, mid=None, model_obj=m_a, resolve=resolve), ('engine-a', ['low']))

        pool_amb = {'id': 'pool-m', 'model_efforts': {'shared-alias': ['low']}}
        self.assertEqual(assets_mod.model_efforts_entry(pool_amb, mid='shared-alias', model_obj=m_a, resolve=resolve), (None, None))
        self.assertEqual(assets_mod.model_efforts_entry(pool_amb, mid='engine-a', model_obj=m_a, resolve=resolve), (None, None))
        self.assertEqual(assets_mod.model_efforts_entry(pool_amb, mid='engine-b', model_obj=m_b, resolve=resolve), (None, None))

        pool_pfx = {'id': 'pool-m', 'model_efforts': {'pool-m:engine-a': ['low']}}
        self.assertEqual(assets_mod.model_efforts_entry(pool_pfx, mid=None, model_obj=m_a, catalog=catalog), ('pool-m:engine-a', ['low']))

    def test_reviewer_launch_orchestrator_escalate_exhaust_and_quota_call_sites(self):
        cat_text = (
            'index_versions:\n'
            '  aa-v5: {name: AA, url: https://example.invalid, retrieved: 2026-11-20}\n'
            'models:\n'
            '  - id: engine-a\n'
            '    name: Engine A\n'
            '    family: family-a\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: normal\n'
            '    scores: {low: 25, medium: 35, high: 55, xhigh: 85}\n'
            '  - id: engine-b\n'
            '    name: Engine B\n'
            '    family: family-b\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: normal\n'
            '    scores: {low: 25, medium: 40, high: 55, xhigh: 85}\n'
            '  - id: unscored-e\n'
            '    name: Unscored E\n'
            '    family: family-c\n'
            '    rating: unrated\n'
            '    cost: emergency\n'
        )
        self.catalog.write_text(cat_text)
        brief = self.root / 'brief.md'
        brief.write_text('Review the change.\n')
        spec = self.root / 'rev.launch.yaml'
        spec.write_text(
            'role: reviewer\n'
            'brief: brief.md\n'
            'implementer: pool-m:engine-a\n'
            'rubric: {size: 2, uncertainty: 1, deps: 1, consequences: 2, verification: 0, coordination: 0}\n'
            'available: [pool-b:engine-b, pool-ex:engine-b]\n'
        )
        self.assets.write_text(
            'preferences: {below_tier: proceed}\n'
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      unprefixed-other: [low]\n'
            '      custom/engine-a: [low, medium]\n'
            '  - id: pool-b\n'
            '    effort_key: effort\n'
            '  - id: pool-ex\n'
            '    status: exhausted\n'
            '    exhausted_until: 2026-11-21T21:00:00Z\n'
        )
        rev_capped = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-m:engine-a',
                              '--complexity', 'hard', '--risk', 'high', '--available', 'pool-b:engine-b,pool-ex:engine-b')
        self.assertEqual(rev_capped.returncode, 0, rev_capped.stdout + rev_capped.stderr)
        launch_capped = self.cli('launch', str(spec), '--no-probe')
        self.assertEqual(launch_capped.returncode, 0, launch_capped.stdout + launch_capped.stderr)

        cat_low = cat_text.replace(
            '    scores: {low: 25, medium: 40, high: 55, xhigh: 85}\n',
            '    scores: {low: 25, medium: 40, high: 45, xhigh: 45}\n'
            '  - id: engine-r\n'
            '    name: Engine R\n'
            '    family: family-r\n'
            '    rating: rated\n'
            '    source: aa-v5\n'
            '    cost: normal\n'
            '    scores: {high: 70}\n',
        )
        self.catalog.write_text(cat_low)
        spec.write_text(
            'role: reviewer\n'
            'brief: brief.md\n'
            'implementer: pool-m:engine-a\n'
            'rubric: {size: 2, uncertainty: 1, deps: 1, consequences: 2, verification: 0, coordination: 0}\n'
            'available: [pool-b:engine-b, pool-ex:engine-r]\n'
        )
        self.assets.write_text(
            'preferences: {below_tier: proceed}\n'
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      custom/engine-a: [low, medium]\n'
            '  - id: pool-b\n'
            '    effort_key: effort\n'
            '  - id: pool-ex\n'
            '    status: exhausted\n'
            '    exhausted_until: 2026-11-21T21:00:00Z\n'
        )
        rev_below = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-m:engine-a',
                             '--complexity', 'hard', '--risk', 'high', '--available', 'pool-b:engine-b,pool-ex:engine-r')
        self.assertEqual(rev_below.returncode, 4, rev_below.stdout)
        self.assertIn('hold the review until', rev_below.stdout)
        launch_below = self.cli('launch', str(spec), '--no-probe')
        self.assertEqual(launch_below.returncode, 3, launch_below.stdout)
        self.assertIn('launch only resolves a dispatchable model', launch_below.stdout)

        self.assets.write_text(
            'preferences: {below_tier: proceed}\n'
            'providers: [{id: pool-m}, {id: pool-b, effort_key: effort}, {id: pool-ex, status: exhausted, exhausted_until: 2026-11-21T21:00:00Z}]\n'
        )
        rev_not_below = self.cli('select', '--role', 'reviewer', '--implementer', 'pool-m:engine-a',
                                 '--complexity', 'hard', '--risk', 'high', '--available', 'pool-b:engine-b,pool-ex:engine-r')
        self.assertEqual(rev_not_below.returncode, 0, rev_not_below.stdout)
        self.assertIn('dispatch reviewer pool-b/engine-b', rev_not_below.stdout)
        launch_not_below = self.cli('launch', str(spec), '--no-probe')
        self.assertEqual(launch_not_below.returncode, 0, launch_not_below.stdout)
        self.assertIn('pool-b:engine-b@high', launch_not_below.stdout)

        self.catalog.write_text(cat_text)
        self.assets.write_text(
            'preferences: {orchestrator: {phase_effort: on}}\n'
            'providers:\n'
            '  - id: pool-m\n'
            '    model_efforts:\n'
            '      custom/engine-a: [low, medium]\n'
        )
        orch_capped = self.cli('select', '--role', 'orchestrator', '--coordination', '0',
                               '--phase', 'review', '--current', 'pool-m:engine-a@medium',
                               '--available', 'pool-m:engine-a')
        self.assertEqual(orch_capped.returncode, 0, orch_capped.stdout + orch_capped.stderr)
        self.assertIn('phase effort: review -> pool-m/engine-a @ medium', orch_capped.stdout)

        now = datetime(2026, 11, 20, tzinfo=timezone.utc)
        catalog = orch.load_catalog_with_local(str(self.catalog), str(self.assets))
        unscored = catalog['models'][2]
        m_a = catalog['models'][0]
        self.assertIsNone(orch_escalation._emergency_higher(
            orch, catalog, {'providers': [{'id': 'pool-m', 'model_efforts': {'unscored-e': ['low', 'medium']}}]},
            now, ('pool-m', 'engine-a', 'medium'), m_a, 35, ['pool-m:unscored-e'],
        ))
        self.assertEqual(
            orch_escalation._emergency_higher(
                orch, catalog, {'providers': [{'id': 'pool-m', 'model_efforts': {'engine-a': ['low']}}]},
                now, ('pool-m', 'engine-a', 'low'), m_a, 25, ['pool-m:unscored-e'],
            ),
            ('pool-m:unscored-e@<effort>', unscored['id']),
        )

        grouped = {
            'providers': [{
                'id': 'pool-m',
                'model_efforts': {'engine-a': ['low', 'medium', 'high'], 'engine-b': ['low', 'medium', 'high', 'xhigh']},
                'groups': [{'name': 'Group A', 'models': ['engine-a'], 'window': '7d'},
                           {'name': 'Group B', 'models': ['engine-b'], 'window': '7d'}],
            }]
        }
        self.assertEqual(orch.find_usable_in_assets(catalog, grouped, now, 'provider:pool-m/Group A/T4'), [])
        self.assertEqual(orch.find_usable_in_assets(catalog, grouped, now, 'provider:pool-m/Group B/T4'), ['pool-m (Group B)'])

        exhausted = {
            'providers': [{
                'id': 'pool-m',
                'status': 'exhausted',
                'exhausted_until': '2026-11-21T21:00:00Z',
                'model_efforts': {'engine-a': ['low', 'medium', 'high'], 'engine-b': ['low', 'medium', 'high', 'xhigh']},
            }]
        }
        self.assertEqual(orch._earliest_need_reset(catalog, exhausted, now, 'T4', ['pool-m:engine-a']), (False, None))
        self.assertTrue(orch._earliest_need_reset(catalog, exhausted, now, 'T4', ['pool-m:engine-b'])[0])
        self.assertEqual(orch.classify_unmet_preference(catalog, exhausted, ['pool-m:engine-a'], 'T4', 57, now)[0], 'not-offered')
        self.assertEqual(orch.classify_unmet_preference(catalog, exhausted, ['pool-m:engine-b'], 'T4', 57, now)[0], 'exhausted')
        self.assertFalse(orch.exhausted_tier_candidates(catalog, exhausted, ['pool-m:engine-a'], 'T4', 57, now)[0])
        self.assertTrue(orch.exhausted_tier_candidates(catalog, exhausted, ['pool-m:engine-b'], 'T4', 57, now)[0])
