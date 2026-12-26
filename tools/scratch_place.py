"""Mirror of the engine's scratch-place.ts; tests/fixtures/scratch-placement.json tests both."""

import math
import os
import re

GIB = 2**30
MIB = 2**20
RAM_ROOT = "/run/agent-test-tmp"
SHARED_MEMORY = "/dev/shm"


class ScratchError(Exception):
    """No root can take the scratch folder."""


def _bytes(env, name, fallback):
    setting = env.get(name, "")
    if not setting:
        return fallback
    if re.fullmatch(r"0*[1-9][0-9]{0,14}", setting) is None:
        raise ScratchError(f"error: {name} must be a positive number of bytes; "
                           f"action: unset it or set a whole number, for example {name}={fallback}")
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


def _find_root(estimate, small, *, env, in_ram, usable, free, memory, prune):
    """Return the first root with room outside AO_TEST_TMPDIR."""
    room = max(2 * GIB, 2 * estimate)

    def has_room(root):
        return (free(root) or 0) >= room

    def is_calm():
        share, full = memory()
        return share < 0.7 and full < 10

    inherited = env.get("TMPDIR")
    own = [os.path.abspath(inherited)] if inherited else []
    first = next(filter(usable, [*own, *filter(in_ram, _ram_roots(env))]), None)
    if first is not None and small and in_ram(first):
        if not has_room(first) or not is_calm():
            prune()
        if has_room(first) and is_calm():
            return first
    checked = list(dict.fromkeys([*own, "/var/tmp", "/tmp"]))
    disks = [root for root in checked if usable(root) and not in_ram(root)]
    # The first disk is left for the next one only if its dead folders do not free the room.
    if not any(map(has_room, disks[:1])):
        prune()
    disk = next(filter(has_room, disks), None)
    if disk is not None:
        return disk
    nothing_else = not inherited and first is None and not disks
    if nothing_else and small and usable(SHARED_MEMORY) and in_ram(SHARED_MEMORY) and has_room(SHARED_MEMORY):
        return SHARED_MEMORY
    states = ", ".join(f"{root}: " + ("not usable" if not usable(root) else "in RAM" if in_ram(root)
                                      else f"{(free(root) or 0) // MIB} MiB free") for root in checked)
    needed = f"{math.ceil(room / MIB)} MiB free"
    raise ScratchError(f"error: no folder on disk has the {needed} that scratch needs ({states}); "
                       f"action: free space there or run again with AO_TEST_TMPDIR=<folder on disk with {needed}>")


def place_scratch(estimate, *, env, mounts, real, free, memory, prune):
    """Choose the root by the rules of the engine's `placeScratch`; `free` returns None for an unusable path."""
    disk_cap = _bytes(env, "AO_SCRATCH_MAX_BYTES", 8 * GIB)
    ram_cap = min(2 * GIB, disk_cap)
    ram_max = min(_bytes(env, "AO_SCRATCH_RAM_MAX_BYTES", GIB // 2), ram_cap)

    def in_ram(root):
        return _mount_of(mounts, real(root))[0]

    def usable(root):
        return _mount_of(mounts, real(root))[1] and free(root) is not None

    fixed = env.get("AO_TEST_TMPDIR")
    root = os.path.abspath(fixed) if fixed else None
    needs = f"error: scratch needs {math.ceil(estimate / MIB)} MiB, more than the limit of"
    if estimate > disk_cap:
        raise ScratchError(f"{needs} {disk_cap // MIB} MiB; "
                           f"action: reduce the work or set AO_SCRATCH_MAX_BYTES={math.ceil(estimate)} or more")
    if root is not None and estimate > ram_cap and in_ram(root):
        raise ScratchError(f"{needs} 2048 MiB in RAM; action: unset AO_TEST_TMPDIR or set it to a folder on disk")
    return root or _find_root(estimate, estimate <= ram_max, env=env, in_ram=in_ram, usable=usable, free=free,
                              memory=memory, prune=prune)
