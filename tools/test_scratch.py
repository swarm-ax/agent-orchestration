"""Private temporary storage for maintainer commands and test fixtures."""

from contextlib import contextmanager, suppress
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time

from .cgroup_memory import cgroup_memory, read_text
from .scratch_place import ScratchError, place_scratch

OWNER_LOCK = ".owner.lock.sqlite"
PRUNE_LOCK = ".prune.lock.sqlite"
SCRATCH_ROOT_ENV = ("TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR")
MANAGED_ENV = "AO_SCRATCH_MANAGED_DIR"
SCRATCH_ENV_VARS = (*SCRATCH_ROOT_ENV, MANAGED_ENV)
SHARED_ROOTS = ("/run/agent-test-tmp", "/var/tmp", "/tmp", "/dev/shm")
PRUNE_INTERVAL_SECONDS = 60
UNLOCKED_AGE_SECONDS = 6 * 60 * 60
ATTEMPTS = 50
WATCHER_SECONDS = 10
REMOVE = r'find "$0" -user "$(id -u)" -type d ! -perm -700 -exec chmod u+rwx {} \; ; rm -rf -- "$0"'


def is_own(path, is_kind):
    info = os.lstat(path)
    return is_kind(info.st_mode) and info.st_uid == os.getuid()


def try_lock(path, *, create=True):
    """Lock as the engine's `tryLock` does; match the text of a busy error because `sqlite_errorcode` needs Python 3.11."""
    if create:
        with suppress(FileExistsError):
            os.close(os.open(path, os.O_CREAT | os.O_EXCL, 0o600))
    if not is_own(path, stat.S_ISREG):
        raise PermissionError(f"{path} is not a file of this user")
    # SQLite does not lock a file that it can only read. A hard link shares its mode with another file.
    if os.lstat(path).st_nlink == 1:
        os.chmod(path, 0o600)
    if create:
        db = sqlite3.connect(path, timeout=0, isolation_level=None, check_same_thread=False)
    else:
        uri = f"{Path(os.path.abspath(path)).as_uri()}?mode=rw"
        db = sqlite3.connect(uri, uri=True, timeout=0, isolation_level=None, check_same_thread=False)
    try:
        db.execute("BEGIN IMMEDIATE")
        return db
    except sqlite3.Error as error:
        db.close()
        if str(error) == "database is locked":
            return None
        raise


def _user_folder(root):
    """Return this user's scratch folder in `root`, unless it is missing, a link or another user's."""
    path = Path(root) / f"ao-scratch-{os.getuid()}"
    return path if os.path.lexists(path) and is_own(path, stat.S_ISDIR) else None


def _create_user_folder(root):
    path = Path(root) / f"ao-scratch-{os.getuid()}"
    if not os.path.lexists(path):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if _user_folder(root) is None:
        raise PermissionError(f"{path} is not a folder of this user; set AO_TEST_TMPDIR to another folder")
    path.chmod(0o700)
    return path


def _remove(path):
    subprocess.run(["/bin/sh", "-c", REMOVE, str(path)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, check=False)


def _watcher(path):
    """Start a detached shell that removes `path` once this process ends, however it ends."""
    script = f'read -r line; test -d "$0" || exit 0; {REMOVE}'
    return subprocess.Popen(["/bin/sh", "-c", script, str(path)], cwd="/", start_new_session=True,
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _end_watcher(shell, path, owner):
    if os.getpid() != owner:
        return  # A forked child leaves the folder to its owner.
    try:
        with suppress(OSError):  # The shell still removes the folder; only a folder that stays is an error.
            _remove(path)
    finally:
        try:
            # A forked child may hold the pipe open, so the shell also gets the line that it waits for.
            shell.communicate(b"\n", timeout=WATCHER_SECONDS)
        except subprocess.TimeoutExpired:  # A stopped shell never ends by itself.
            shell.kill()
            shell.wait()
    if os.path.lexists(path):
        raise OSError(f"{path} could not be removed; delete it by hand")


@contextmanager
def _watched(path):
    """Remove `path` when the block ends, or when this process ends, however it ends."""
    owner, shell = os.getpid(), _watcher(path)
    try:
        yield
    except BaseException:
        with suppress(OSError):  # The first error matters more.
            _end_watcher(shell, path, owner)
        raise
    _end_watcher(shell, path, owner)


def _prune_entry(path, now):
    info = path.lstat()
    shut = is_own(path, stat.S_ISDIR) and info.st_mode & 0o700 != 0o700
    # The owner lock of a closed folder cannot be read. A folder that stays gets its mode back, and
    # the caller ignores that a removed one is gone.
    if shut:
        path.chmod(stat.S_IMODE(info.st_mode) | 0o700)
    try:
        _remove_dead(path, info, now)
    finally:
        if shut:
            path.chmod(stat.S_IMODE(info.st_mode))


def _remove_dead(path, info, now):
    owner = path / OWNER_LOCK
    locked = stat.S_ISDIR(info.st_mode) and os.path.lexists(owner) and stat.S_ISREG(owner.lstat().st_mode)
    if not locked and now - info.st_mtime <= UNLOCKED_AGE_SECONDS:
        return
    lock = try_lock(owner) if locked else None
    if locked and lock is None:
        return
    try:
        dead = path if path.name.startswith(".dead-") else path.with_name(f".dead-{path.name}")
        path.rename(dead)
        _remove(dead)
    finally:
        if lock is not None:
            lock.close()


def _prune_root(root, force, now):
    folder = _user_folder(root)
    if folder is None:
        return
    gate = folder / PRUNE_LOCK
    last = gate.lstat().st_mtime if os.path.lexists(gate) else 0
    if not force and abs(now - last) < PRUNE_INTERVAL_SECONDS:
        return
    lock = try_lock(gate)
    if lock is None:
        return
    try:
        os.utime(gate, (now, now))
        for path in list(folder.iterdir()):
            with suppress(OSError, sqlite3.Error):
                _prune_entry(path, now)
    finally:
        lock.close()


def prune_scratch(roots, *, force=False, now=None):
    """Remove the scratch folders of dead processes by the rules of the engine's `pruneScratch`."""
    for root in dict.fromkeys(map(str, roots)):
        with suppress(OSError, sqlite3.Error):
            _prune_root(root, force, time.time() if now is None else now)


def _free_bytes(root):
    try:
        return shutil.disk_usage(root).free if os.access(root, os.W_OK | os.X_OK) else None
    except OSError:
        return None


def _root_for(estimated_bytes):
    """Return the root for a new folder on this host."""
    inherited = [os.environ["TMPDIR"]] if os.environ.get("TMPDIR") else []
    return place_scratch(estimated_bytes, env=os.environ, mounts=read_text(Path("/proc/self/mounts")),
                         real=os.path.realpath, free=_free_bytes, memory=cgroup_memory,
                         prune=lambda: prune_scratch([*inherited, *SHARED_ROOTS], force=True))


def _managed_root():
    """Return the root of new files if a parent process manages it."""
    managed, root = os.environ.get("AO_SCRATCH_MANAGED_DIR"), os.environ.get("AO_TEST_TMPDIR") or os.environ.get("TMPDIR")
    if not managed or not root:
        return None
    root = os.path.abspath(root)
    return root if f"{root}/".startswith(f"{os.path.abspath(managed)}/") else None


@contextmanager
def scratch_dir(prefix, root):
    """Yield a private folder in `root` that disappears with this process, even after SIGKILL."""
    folder = _create_user_folder(root)
    # An explicit AO_TEST_TMPDIR also keeps the pruner inside that root.
    prune_scratch([root] if os.environ.get("AO_TEST_TMPDIR") else [root, *SHARED_ROOTS])
    for _attempt in range(ATTEMPTS):
        lock = None
        path = Path(tempfile.mkdtemp(prefix=prefix, dir=folder))
        with _watched(path):
            try:
                try:
                    lock = try_lock(path / OWNER_LOCK)
                except (OSError, sqlite3.Error):
                    if path.exists():
                        raise
                owned = lock is not None and (path / OWNER_LOCK).exists()
                if owned:
                    yield str(path)
            except BaseException:
                if lock is not None:
                    with suppress(sqlite3.Error):  # The first error matters more.
                        lock.close()
                raise
            if lock is not None:
                lock.close()
            if owned:
                return
    raise RuntimeError(
        f"{folder}: another process took {ATTEMPTS} new folders in a row; "
        "set AO_TEST_TMPDIR to another folder"
    )


def _exit_on_sigterm(signum, _frame):
    raise SystemExit(128 + signum)


@contextmanager
def _exported(path, *names):
    """Point tempfile and the variables at `path` until the block ends."""
    previous, saved = tempfile.tempdir, {name: os.environ.get(name) for name in names}
    try:
        tempfile.tempdir = path
        os.environ.update(dict.fromkeys(names, path))
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        tempfile.tempdir = previous


def _has_live_owner(folder):
    owner = Path(folder) / OWNER_LOCK
    try:
        if not (os.path.lexists(owner) and stat.S_ISREG(owner.lstat().st_mode)):
            return False
        lock = try_lock(owner, create=False)
        if lock is None:
            return True
        lock.close()
        return False
    except (OSError, sqlite3.Error):
        return False


@contextmanager
def test_scratch(estimated_bytes=0):
    """Point TMPDIR, TMP, TEMP, AO_TEST_TMPDIR and tempfile at a private folder; reuse the parent's."""
    if managed := _managed_root():
        managed_dir = os.path.abspath(os.environ[MANAGED_ENV])
        if not _has_live_owner(managed_dir):
            raise SystemExit(
                f"error: {managed_dir} has no live owner; "
                f"action: unset {MANAGED_ENV}, AO_TEST_TMPDIR, TMPDIR, TMP and TEMP, then run again"
            )
        os.makedirs(managed, exist_ok=True)
        with _exported(managed, *SCRATCH_ROOT_ENV):
            yield
        return
    try:
        root = _root_for(estimated_bytes)
    except ScratchError as error:
        raise SystemExit(str(error)) from None

    restore_sigterm = (threading.current_thread() is threading.main_thread()
                       and signal.getsignal(signal.SIGTERM) is signal.SIG_DFL)
    with scratch_dir("ao-test-", root) as path, _exported(path, *SCRATCH_ENV_VARS):
        try:
            if restore_sigterm:
                signal.signal(signal.SIGTERM, _exit_on_sigterm)
            yield
        finally:
            if restore_sigterm:
                signal.signal(signal.SIGTERM, signal.SIG_DFL)
