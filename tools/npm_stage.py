"""Stage release executables for npm packing."""
import argparse
import json
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]


def has_symlink(path):
    return any(part.is_symlink() for part in (path, *path.absolute().parents))


def stage(assets, out):
    manifest = json.loads((ROOT / 'engine/npm/packages.json').read_text())
    names = [p['name'].split('/')[1] for p in manifest['platforms']]
    if has_symlink(assets) or not assets.is_dir():
        raise ValueError('provide a non-symlink assets directory')
    if {p.name for p in assets.iterdir()} != set(names):
        raise ValueError('provide exactly the five listed release assets')
    for name in names:
        asset = assets / name
        if asset.is_symlink() or not asset.is_file() or asset.stat().st_mode & 0o7777 != 0o755:
            raise ValueError(f'{name} must be a regular executable with mode 0755')
    if has_symlink(out) or out.exists():
        raise ValueError('choose a new output directory')
    out.mkdir(parents=True)
    launcher = out / 'bin/orch'
    launcher.parent.mkdir()
    shutil.copy2(ROOT / 'engine/npm/bin/orch', launcher)
    for name in names:
        dest = out / 'platforms' / name / 'bin/orch'
        dest.parent.mkdir(parents=True)
        shutil.copy2(assets / name, dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    try:
        stage(args.assets, args.out)
    except (OSError, ValueError) as error:
        print(f'action: correct assets or choose a new output directory | {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
