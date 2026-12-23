"""The advisory file lock of the release tools.

Same behaviour as `_file_lock` in skills/agent-orchestration/scripts/orch_ledger.py on Linux and macOS,
kept here so the release tools do not import the skill's scripts; tests/test_repo_lock.py holds the two
to the same answers while both exist.
"""

from contextlib import contextmanager
import errno
import fcntl
import os


@contextmanager
def file_lock(path, *, blocking=True):
    """Hold an exclusive lock on `path`; yield None (blocking) or True, or False when another process holds it."""
    # A process exit releases the OS lock, including when an atomic replace fails.
    while True:
        with open(path, "a+b") as lock:
            try:
                mode = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
                fcntl.flock(lock.fileno(), mode)
            except OSError as exc:
                if blocking or exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                yield False
                return
            # A closed tick can retire the POSIX lock while a caller is waiting on its inode.
            try:
                if not os.path.samestat(os.fstat(lock.fileno()), os.stat(path)):
                    continue
            except FileNotFoundError:
                continue
            yield None if blocking else True
            return
