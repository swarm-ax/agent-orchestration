"""Mirror of the engine's scratch-place.ts; tests/fixtures/scratch-placement.json tests both."""

import math
import os
import re

GIB = 2**30
RAM_ROOT = "/run/agent-test-tmp"
SHARED_MEMORY = "/dev/shm"


class ScratchError(Exception):
    """No root can take the scratch folder."""


def _bytes(env, name, fallback):
    setting = env.get(name, "")
    if not setting:
        return fallback
    if re.fullmatch(r"0*[1-9][0-9]{0,14}", setting) is None:
        raise ScratchError(f"{name} must be a positive number of bytes")
    return int(setting)


def _mount_of(mounts, path):
    """Return (in RAM, executable) of the last mount on the deepest mount point that holds `path`."""
    deepest, ram, executable = 0, False, True
    for line in mounts.split("\n"):
        _, field, kind, options = (line.split(" ") + [""] * 4)[:4]
        point = re.sub(r"\\([0-7]{3})", lambda code: chr(int(code[1], 8)), field)
        if len(point) < deepest or not f"{path}/".startswith(point if point == "/" else f"{point}/"):
            continue
        deepest, ram, executable = len(point), kind == "tmpfs", "noexec" not in options.split(",")
    return ram, executable


def _ram_roots(env):
    """`/dev/shm` counts only on GitHub-hosted runners: CI and GITHUB_ACTIONS are also set elsewhere."""
    return (RAM_ROOT, SHARED_MEMORY) if env.get("RUNNER_ENVIRONMENT") == "github-hosted" else (RAM_ROOT,)


def _find_root(room, small, *, env, in_ram, usable, free, memory, prune):
    """Return the first root with room outside AO_TEST_TMPDIR, or the list of disks that lack it."""
    def has_room(root):
        return (free(root) or 0) >= room

    def is_calm():
        share, raw, full = memory()
        return share < 0.7 and raw < 0.75 and full < 10

    inherited = env.get("TMPDIR")
    own = [os.path.abspath(inherited)] if inherited else []
    first = next(filter(usable, [*own, *filter(in_ram, _ram_roots(env))]), None)
    if first is not None and small and in_ram(first):
        if not has_room(first) or not is_calm():
            prune()
        if has_room(first) and is_calm():
            return first
    disks = [root for root in (*own, "/var/tmp", "/tmp") if usable(root) and not in_ram(root)]
    if not any(map(has_room, disks)):
        prune()
    disk = next(filter(has_room, disks), None)
    if disk is not None:
        return disk
    nothing_else = not inherited and first is None and not disks
    if nothing_else and small and usable(SHARED_MEMORY) and in_ram(SHARED_MEMORY) and has_room(SHARED_MEMORY):
        return SHARED_MEMORY
    return disks


def place_scratch(estimate, *, env, mounts, real, free, memory, prune):
    """Choose the root by the rules of the engine's `placeScratch`; `free` returns None for an unusable path."""
    caps = {ram: _bytes(env, "AO_SCRATCH_MAX_BYTES", (2 if ram else 8) * GIB) for ram in (True, False)}
    ram_max = min(_bytes(env, "AO_SCRATCH_RAM_MAX_BYTES", GIB // 2), caps[True])
    room = max(2 * GIB, 2 * estimate)

    def in_ram(root):
        return _mount_of(mounts, real(root))[0]

    def usable(root):
        return _mount_of(mounts, real(root))[1] and free(root) is not None

    fixed = env.get("AO_TEST_TMPDIR")
    root = os.path.abspath(fixed) if fixed else None
    limit = caps[root is not None and in_ram(root)]
    needs = f"scratch needs {math.ceil(estimate / 2**20)} MiB"
    if estimate > limit:
        raise ScratchError(f"error: {needs}, more than the limit of {limit // 2**20} MiB; "
                           "action: reduce the work or raise AO_SCRATCH_MAX_BYTES")
    if root is not None:
        return root
    found = _find_root(room, estimate <= ram_max, env=env, in_ram=in_ram, usable=usable, free=free,
                       memory=memory, prune=prune)
    if isinstance(found, str):
        return found
    checked = ", ".join(found) or "none that can be written"
    raise ScratchError(f"error: {needs} and no folder on disk has {math.ceil(room / 2**20)} MiB free (checked {checked}); "
                       "action: free space there or set AO_TEST_TMPDIR to a folder with room")
