"""Private temporary storage for maintainer commands and test fixtures."""

from contextlib import contextmanager
import os
import shutil
import signal
import tempfile
import threading


FAST_TEMP_ROOT = "/run/agent-test-tmp"
SHM_ROOT = "/dev/shm"


def _private_test_scratch():
    for root in (os.getenv("AO_TEST_TMPDIR"), FAST_TEMP_ROOT, SHM_ROOT):
        if not root:
            continue
        try:
            if root == SHM_ROOT:
                if shutil.disk_usage(root).free < 2**30:
                    continue
                if hasattr(os, "ST_NOEXEC") and os.statvfs(root).f_flag & os.ST_NOEXEC:
                    continue
            return tempfile.TemporaryDirectory(prefix="ao-test-", dir=root)
        except OSError:
            continue


def _exit_on_sigterm(signum, _frame):
    raise SystemExit(128 + signum)


@contextmanager
def test_scratch():
    """Honor TMPDIR even after tempfile caches a root, or prefer local RAM."""
    previous_tmpdir = os.environ.get("TMPDIR")
    previous = tempfile.tempdir
    if previous_tmpdir:
        tempfile.tempdir = None
        try:
            yield
        finally:
            tempfile.tempdir = previous
        return

    scratch = _private_test_scratch()
    if scratch is None:
        yield
        return

    restore_sigterm = (threading.current_thread() is threading.main_thread()
                       and signal.getsignal(signal.SIGTERM) is signal.SIG_DFL)
    with scratch as path:
        try:
            if restore_sigterm:
                signal.signal(signal.SIGTERM, _exit_on_sigterm)
            tempfile.tempdir = path
            os.environ["TMPDIR"] = path
            yield
        finally:
            if previous_tmpdir is None:
                os.environ.pop("TMPDIR", None)
            else:
                os.environ["TMPDIR"] = previous_tmpdir
            tempfile.tempdir = previous
            if restore_sigterm:
                signal.signal(signal.SIGTERM, signal.SIG_DFL)
