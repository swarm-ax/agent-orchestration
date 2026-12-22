"""Opt-in operator turn for a shared resource: tokenized TTL lease, explicit refusal, audited break.

The OS lock covers only one read-modify-replace of the lease file; it is never held while the caller works.
"""

from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
import hashlib
import hmac
import json
import os
import re
import secrets
import stat

DEFAULT_TTL, MAX_TTL = 900, 86400
_RESOURCE = re.compile(r"[A-Za-z0-9._:/-]{1,128}")
_RETRY = "orch.py operator-turn status --resource {} and retry after expires_at"
_TOKEN_MAX = 256
_TOKEN = re.compile(r"[A-Za-z0-9_-]{1,256}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_BREAK = "orch.py operator-turn break --resource {} --reason TEXT --actor NAME (audited)"


class Usage(Exception):
    """Invalid invocation: exit 1."""


class Refused(Exception):
    """Lease refusal: exit 3, nothing was changed."""

    def __init__(self, message, action):
        super().__init__(message)
        self.action = action


def _turn_text(name, value, required=True):
    if value is None and not required:
        return None
    if (not isinstance(value, str) or not value.strip() or not value.isprintable()
            or len(value) > 200):
        raise Usage(f"--{name} must be one printable line of at most 200 characters")
    return value


def _turn_digest(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _paths(core, a):
    resource = a.resource
    if not isinstance(resource, str) or not _RESOURCE.fullmatch(resource) or ".." in resource:
        raise Usage("--resource must match [A-Za-z0-9._:/-]{1,128} without '..'")
    assets = core._opt_str(a, "assets") or core.def_assets()
    root = a.state_dir or os.path.join(os.path.dirname(os.path.abspath(assets)), "operator-turns")
    stem = os.path.join(root, hashlib.sha256(resource.encode("utf-8")).hexdigest()[:32])
    return resource, stem + ".json", stem + ".audit.jsonl"


def _token_from_file(path):
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise OSError
            raw = os.read(fd, _TOKEN_MAX + 1)
        finally:
            os.close(fd)
        if len(raw) > _TOKEN_MAX:
            raise ValueError
        return raw.decode("utf-8").strip()
    except (OSError, ValueError):  # UnicodeDecodeError is a ValueError
        raise Usage(f"--token-file must be a regular file of at most {_TOKEN_MAX} bytes holding the acquire token") from None


def _turn_token(a):
    if a.token is not None and a.token_file is not None:
        raise Usage("pass either --token or --token-file, not both")
    token = _token_from_file(a.token_file) if a.token_file is not None else a.token
    if not isinstance(token, str) or not _TOKEN.fullmatch(token):
        raise Usage("pass the acquire token (letters, digits, '-' and '_') with --token-file FILE or --token TOKEN")
    return token


def _turn_ttl(a):
    ttl = DEFAULT_TTL if a.ttl_seconds is None else a.ttl_seconds
    if type(ttl) is not int or not 1 <= ttl <= MAX_TTL:
        raise Usage(f"--ttl-seconds must be 1..{MAX_TTL}")
    return ttl


def _read(path, resource, strict=True):
    try:
        with open(path, encoding="utf-8") as fh:
            lease = json.load(fh)
        if not all(isinstance(lease.get(k), str) and lease[k].isprintable() for k in ("owner", "operation", "acquired_at", "expires_at")):
            raise ValueError
        fingerprint = lease.get("fingerprint")
        if not isinstance(lease.get("token_sha256"), str) or not _DIGEST.fullmatch(lease["token_sha256"]) or not (
                fingerprint is None or isinstance(fingerprint, str) and fingerprint.isprintable()):
            raise ValueError
        expiry = _expires(lease)
        if expiry.tzinfo is None:
            raise ValueError
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        if not strict:
            return {"unreadable": True}
        raise Refused("lease file is unreadable", _BREAK.format(resource)) from None
    return lease


def _expires(lease):
    return datetime.fromisoformat(lease["expires_at"])


def _turn_view(lease, now):
    keys = ("owner", "operation", "acquired_at", "expires_at", "fingerprint")
    return {**{k: lease.get(k) for k in keys}, "expired": _expires(lease) <= now} if "owner" in lease else dict(lease)


def _audit(path, event, resource, now, lease=None, **extra):
    lease = lease or {}
    row = {"ts": now.isoformat(timespec="seconds"), "event": event, "resource": resource,
           **{k: lease.get(k) for k in ("owner", "operation", "acquired_at", "expires_at", "fingerprint")}, **extra}
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, sort_keys=True) + "\n")


@contextmanager
def _turn_locked(core, state):
    os.makedirs(os.path.dirname(state), mode=0o700, exist_ok=True)
    path = state + ".lock.sqlite"
    with ExitStack() as held:
        try:
            held.enter_context(core._sqlite_lock(path))
        except OSError:
            raise Refused("turn lock is busy or not a private file",
                          f"retry the command; if it repeats, keep {core._shown(path, 160)} a regular file with mode 0600") from None
        yield


def _turn_write(core, state, lease):
    core._atomic_text(state, json.dumps(lease, sort_keys=True) + "\n", mode=0o600)


def _holder(lease, token, now, resource, fingerprint=None):
    """Return the drift flag for the current holder, or refuse."""
    if lease is None:
        raise Refused("not held", f"orch.py operator-turn acquire --resource {resource} --owner NAME --operation TEXT")
    if not hmac.compare_digest(_turn_digest(token), lease["token_sha256"]):
        raise Refused("token does not match the current holder",
                      "use the token from your acquire, or wait for " + _RETRY.format(resource))
    if _expires(lease) <= now:
        raise Refused(f"lease expired at {lease['expires_at']}", "acquire again with orch.py operator-turn acquire "
                      f"--resource {resource} --owner NAME --operation TEXT")
    return fingerprint is not None and fingerprint != lease.get("fingerprint")


def _status(core, a, now, resource, state, audit):
    lease = _read(state, resource)
    if lease is None:
        return {"state": "free"}, f"orch.py operator-turn acquire --resource {resource} --owner NAME --operation TEXT"
    view = _turn_view(lease, now)
    return {"state": "held", **view}, (_RETRY if not view["expired"] else "acquire to take over the expired lease").format(resource)


def _acquire(core, a, now, resource, state, audit):
    owner, operation = _turn_text("owner", a.owner), _turn_text("operation", a.operation)
    fingerprint, ttl = _turn_text("fingerprint", a.fingerprint, False), _turn_ttl(a)
    if getattr(a, "idempotency_key", None) is not None:
        raise Usage("acquire prints the token once; run it without --idempotency-key (receipts would store it)")
    with _turn_locked(core, state):
        lease = _read(state, resource)
        if lease is not None and _expires(lease) > now:
            raise Refused(f"held by {core._shown(lease['owner'])} for {core._shown(lease['operation'])} until {lease['expires_at']}",
                          _RETRY.format(resource) + "; if the holder is gone: " + _BREAK.format(resource))
        token = secrets.token_urlsafe(24)
        new = {"owner": owner, "operation": operation, "fingerprint": fingerprint, "token_sha256": _turn_digest(token),
               "acquired_at": now.isoformat(timespec="seconds"),
               "expires_at": (now + timedelta(seconds=ttl)).isoformat(timespec="seconds")}
        _turn_write(core, state, new)
        if lease is not None:
            _audit(audit, "expired-recovered", resource, now, lease, recovered_by=owner)
        _audit(audit, "acquire", resource, now, new, ttl_seconds=ttl)
    return {"state": "held", **_turn_view(new, now), "token": token}, \
        f"keep the token private; run work, then orch.py operator-turn release --resource {resource} --token-file FILE"


def _renew(core, a, now, resource, state, audit):
    token, ttl = _turn_token(a), _turn_ttl(a)
    with _turn_locked(core, state):
        lease = _read(state, resource)
        _holder(lease, token, now, resource)
        lease["expires_at"] = (now + timedelta(seconds=ttl)).isoformat(timespec="seconds")
        _turn_write(core, state, lease)
        _audit(audit, "renew", resource, now, lease, ttl_seconds=ttl)
    return {"state": "held", **_turn_view(lease, now)}, f"continue the work, then release with orch.py operator-turn release --resource {resource}"


def _verify(core, a, now, resource, state, audit):
    fingerprint = _turn_text("fingerprint", a.fingerprint, False)
    lease = _read(state, resource)
    if _holder(lease, _turn_token(a), now, resource, fingerprint):
        raise Refused(f"drift: fingerprint {core._shown(fingerprint)!r} differs from acquire {core._shown(lease.get('fingerprint') or '')!r}",
                      "re-inspect the resource, then release with --outcome aborted or break with a reason")
    return {"state": "held", **_turn_view(lease, now), "verified": True}, "proceed with the next change"


def _release(core, a, now, resource, state, audit):
    token, fingerprint = _turn_token(a), _turn_text("fingerprint", a.fingerprint, False)
    with _turn_locked(core, state):
        lease = _read(state, resource)
        drift = _holder(lease, token, now, resource, fingerprint)
        _audit(audit, "release", resource, now, lease, outcome=a.outcome, drift=drift, released_fingerprint=fingerprint)
        os.unlink(state)
    note = "; fingerprint drifted since acquire (recorded)" if drift else ""
    return {"state": "free", "outcome": a.outcome, "drift": drift}, "turn released" + note


def _break(core, a, now, resource, state, audit):
    reason, actor = _turn_text("reason", a.reason), _turn_text("actor", a.actor, False) or "unspecified"
    with _turn_locked(core, state):
        lease = _read(state, resource, strict=False)
        if lease is None:
            return {"state": "free"}, "nothing to break; acquire when ready"
        _audit(audit, "break", resource, now, lease, reason=reason, actor=actor)
        os.unlink(state)
    return {"state": "free", "broken": _turn_view(lease, now)}, "turn broken and audited; the previous holder's token is now invalid"


_OPS = {"status": _status, "acquire": _acquire, "renew": _renew, "verify": _verify, "release": _release, "break": _break}


def operator_turn_cmd(core, a):
    core._begin(a)
    try:
        resource, state, audit = _paths(core, a)
        result, action = _OPS[a.verb](core, a, core.get_now(a.now), resource, state, audit)
    except Usage as exc:
        print(f"error: {exc}")
        core._action("fix the arguments; run orch.py operator-turn --help")
        return 1
    except Refused as exc:
        print(f"refused: {exc}")
        core._action(exc.action)
        return 3
    if a.json:
        print(json.dumps({**result, "decision": "action: " + action}, sort_keys=True))
        return 0
    for key, value in result.items():
        print(f"{key}: {json.dumps(value) if isinstance(value, dict) else core._shown(value) if isinstance(value, str) else value}")
    core._action(action)
    return 0
