import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from tools import npm_stage, npm_publish
from tools.npm_bootstrap import NpmCommand


class StageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.assets = self.root / 'assets'
        self.assets.mkdir()
        manifest = json.loads((npm_stage.ROOT / 'engine/npm/packages.json').read_text())
        self.packages = [manifest['wrapper'], *manifest['platforms']]
        self.names = [p['name'].split('/')[1] for p in self.packages[1:]]
        for name in self.names:
            path = self.assets / name
            path.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n')
            path.chmod(0o755)
        self.out = self.root / 'out'

    def test_stage_and_pack(self):
        npm_stage.stage(self.assets, self.out)
        for name in self.names:
            staged = self.out / 'platforms' / name / 'bin/orch'
            self.assertEqual(staged.read_bytes(), (self.assets / name).read_bytes())
            self.assertEqual(staged.stat().st_mode & 0o777, 0o755)
        if not shutil.which('npm'):
            self.skipTest('npm unavailable')
        folder = self.root / 'pack'
        folder.mkdir()
        npm = NpmCommand(['npm'], 'https://registry.npmjs.org/', self.packages)
        batch = npm_publish.pack(npm, self.packages, {'repository': 'example/repo'}, folder, False,
                                 root=self.out, version='1.0.0', retry=['retry'])
        npm_publish.check_assets(batch, self.packages, self.assets, ['retry'])

    def test_invalid_assets(self):
        path = self.assets / self.names[0]
        for kind in ('missing', 'symlink', 'mode'):
            with self.subTest(kind=kind):
                data = path.read_bytes()
                path.unlink()
                if kind == 'symlink':
                    path.symlink_to(self.assets / self.names[1])
                elif kind == 'mode':
                    path.write_bytes(data)
                    path.chmod(0o644)
                with self.assertRaises(ValueError):
                    npm_stage.stage(self.assets, self.out)
                path.unlink(missing_ok=True)
                path.write_bytes(data)
                path.chmod(0o755)

    @unittest.skipUnless(shutil.which('node'), 'node unavailable')
    def test_launcher(self):
        npm_stage.stage(self.assets, self.out)
        target = subprocess.check_output(['node', '-p', "process.platform+'-'+process.arch+(process.platform==='linux'?(process.report.getReport().header.glibcVersionRuntime?'-gnu':'-musl'):'')"], text=True).strip()
        name = 'agent-orchestration-' + target
        if name not in self.names:
            self.skipTest('unsupported test host')
        package = self.out / 'node_modules/@swarm-ax' / name / 'bin'
        package.mkdir(parents=True)
        shutil.copy2(self.assets / name, package / 'orch')
        result = subprocess.run(['node', str(self.out / 'bin/orch'), 'hello', 'two words'], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout), (7, 'hello\ntwo words\n'))
        (package / 'orch').unlink()
        result = subprocess.run(['node', str(self.out / 'bin/orch')], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Missing optional package', result.stderr)

    @unittest.skipUnless(shutil.which('node'), 'node unavailable')
    def test_launcher_through_symlink(self):
        target = subprocess.check_output(['node', '-p', "process.platform+'-'+process.arch+(process.platform==='linux'?(process.report.getReport().header.glibcVersionRuntime?'-gnu':'-musl'):'')"], text=True).strip()
        name = 'agent-orchestration-' + target
        if name not in self.names:
            self.skipTest('unsupported test host')
        wrapper = self.root / 'lib/node_modules/@swarm-ax/agent-orchestration'
        (wrapper / 'bin').mkdir(parents=True)
        shutil.copy2(npm_stage.ROOT / 'engine/npm/bin/orch', wrapper / 'bin/orch')
        platform = wrapper / 'node_modules/@swarm-ax' / name
        (platform / 'bin').mkdir(parents=True)
        (platform / 'package.json').write_text('{}')
        shutil.copy2(self.assets / name, platform / 'bin/orch')
        link = self.root / 'bin/orch'
        link.parent.mkdir()
        link.symlink_to('../lib/node_modules/@swarm-ax/agent-orchestration/bin/orch')
        result = subprocess.run([str(link), 'hello', 'two words'], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout), (7, 'hello\ntwo words\n'), result.stderr)
        script = "Object.defineProperty(process,'platform',{value:'win32'}); require(process.argv[1])"
        result = subprocess.run(['node', '-e', script, str(link)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Unsupported platform', result.stderr)

    @unittest.skipUnless(shutil.which('node'), 'node unavailable')
    def test_unsupported(self):
        script = "Object.defineProperty(process,'platform',{value:'win32'}); require(process.argv[1])"
        result = subprocess.run(['node', '-e', script, str(npm_stage.ROOT / 'engine/npm/bin/orch')], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Unsupported platform', result.stderr)
