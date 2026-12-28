export const SERVER = String.raw`
import base64, ctypes, gc, json, os, select, signal, sys, tempfile, threading, time, traceback, types
from importlib import util

MAX_OUTPUT = 1024 * 1024
PR_SET_PDEATHSIG = 1
TERM_GRACE = 2.0
orch, bridge = sys.argv[1:]
scripts = os.path.dirname(orch)
core_path = os.path.join(scripts, "orch_core.py")
started = dict(os.environ)
real_spec, real_module = util.spec_from_file_location, util.module_from_spec
libc = ctypes.CDLL(None)


def load(name, path):
    spec = real_spec(name, path)
    module = real_module(spec)
    spec.loader.exec_module(module)
    return module


load("bridge", bridge)._reuse_catalog_lookups()
core = load("orch_core", core_path)
for file in sorted(os.listdir(scripts)):
    if file.startswith("orch_") and file.endswith(".py") and file != "orch_core.py":
        try:
            core._sibling_module(file[:-3])
        except ImportError:
            pass
with open(orch, "rb") as source:
    launcher = compile(source.read(), orch, "exec")
preloaded = types.SimpleNamespace(
    loader=types.SimpleNamespace(exec_module=lambda module: None), cached=None)


def spec_once(name, path, *args, **options):
    if (name, path) != ("orch_core", core_path):
        return real_spec(name, path, *args, **options)
    util.spec_from_file_location = real_spec
    return preloaded


def module_once(spec):
    if spec is not preloaded:
        return real_module(spec)
    util.module_from_spec = real_module
    return core


def run(request, out, err, inherited, parent):
    os.setpgrp()
    libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL)
    if os.getppid() != parent:
        os._exit(137)
    for fd in inherited:
        os.close(fd)
    read, write = os.pipe()
    os.close(write)
    for source, target in ((read, 0), (out, 1), (err, 2)):
        os.dup2(source, target)
        os.close(source)
    os.environ.clear()
    os.environ.update(started)
    os.environ.update(request["env"])
    if "LC_CTYPE" in started:
        os.environ["LC_CTYPE"] = started["LC_CTYPE"]
    time.tzset()
    tempfile.tempdir = None
    os.umask(request["umask"])
    os.chdir(request["cwd"])
    sys.argv = [orch, *request["argv"]]
    if not request["isolated"]:
        sys.path.insert(0, scripts)
    util.spec_from_file_location, util.module_from_spec = spec_once, module_once
    main = types.ModuleType("__main__")
    main.__file__ = orch
    sys.modules["__main__"] = main
    try:
        exec(launcher, main.__dict__)
    except Exception as error:
        traceback.print_exception(type(error), error, error.__traceback__.tb_next)
        sys.exit(1)
    sys.exit(0)


def kill_group(pid):
    for kill in (os.killpg, os.kill):
        try:
            kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def send(data, child=0):
    try:
        while data:
            data = data[os.write(protocol, data):]
    except BrokenPipeError:
        if child:
            kill_group(child)
        os._exit(1)


def supervise(pid, handle, pipes, timeout):
    poller = select.poll()
    output = {fd: bytearray() for fd in pipes}
    for fd in (0, handle, *pipes):
        poller.register(fd, select.POLLIN)
    deadline = None if timeout is None else time.monotonic() + timeout
    waiting = {handle, *pipes}
    while waiting:
        left = None if deadline is None else min(max(deadline - time.monotonic(), 0), 60) * 1000
        for fd, _ in poller.poll(left):
            if fd == 0:
                kill_group(pid)
                os._exit(1)
            chunk = b"" if fd == handle else os.read(fd, 65536)
            if chunk:
                output[fd] += chunk
            else:
                poller.unregister(fd)
                waiting.discard(fd)
        if sum(map(len, output.values())) > MAX_OUTPUT:
            return "ENOBUFS", handle not in waiting, output
        if waiting and deadline is not None and time.monotonic() >= deadline:
            return "ETIMEDOUT", handle not in waiting, output
    return None, True, output


def linger(pid, handle):
    poller = select.poll()
    poller.register(0, select.POLLIN)
    poller.register(handle, select.POLLIN)
    if any(fd == 0 for fd, _ in poller.poll(TERM_GRACE * 1000)):
        kill_group(pid)
        os._exit(1)


gc.freeze()
protocol = os.dup(1)
os.dup2(2, 1)
assert threading.active_count() == 1
send(b"ready\n")
for line in sys.stdin.buffer:
    request = json.loads(line)
    out, out_end = os.pipe()
    err, err_end = os.pipe()
    parent = os.getpid()
    pid = os.fork()
    if pid == 0:
        run(request, out_end, err_end, (protocol, out, err), parent)
    os.close(out_end)
    os.close(err_end)
    try:
        os.setpgid(pid, pid)
    except OSError:
        pass
    handle = os.pidfd_open(pid)
    send(b"child %d\n" % pid, pid)
    failure, exited, output = supervise(pid, handle, (out, err), request["timeout"])
    graceful = failure == "ETIMEDOUT" and not exited
    if graceful:
        os.kill(pid, signal.SIGTERM)
    elif failure:
        kill_group(pid)
    os.close(out)
    os.close(err)
    if graceful:
        linger(pid, handle)
        kill_group(pid)
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    os.close(handle)
    reply = {"status": status, "failure": failure, "exited": exited}
    for name, fd in (("out", out), ("err", err)):
        reply[name] = base64.b64encode(output[fd]).decode("ascii")
    send(json.dumps(reply).encode("ascii") + b"\n")
`;
