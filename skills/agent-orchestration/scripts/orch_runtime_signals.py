"""Fold runtime evidence into active advisory signals."""
from datetime import datetime, timedelta
import math
import re
import shlex

COMPACT_LINE_MAX = 350
_BEARER_VALUE = re.compile(r"(?i)\b(bearer)(\s+|[:=]\s*)(?:\"(?:\\.|[^\"\\])*\"?|'(?:\\.|[^'\\])*'?|\S+)")
_REL_PATHISH = re.compile(
    r"(?<![\w.-])(?:"
    r"[^\s,;'\"()<>]+/[^\s,;'\"()<>]+/[^\s,;'\"()<>]+"
    r"|(?i:home|users|var|tmp|etc|opt|usr|srv|root|private|mnt|media|proc|sys|dev)/[^\s,;'\"()<>]+"
    r"|[A-Za-z0-9_.-]+/(?:\.[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+(?:\.[A-Za-z]{1,8})+(?=$|[\s,;'\"()<>:!?]|\.(?:$|[\s,;'\"()<>:!?])))"
    r")"
)


def _printable_text(text):
    return "".join(c if c.isprintable() else "?" for c in str(text))


def _path_basename(match):
    return re.split(r"[\\/]", match.group(0).rstrip("/\\"))[-1] or "<path>"


def _scrub_runtime_text(core, text, *, cap_note):
    ledger = core._ledger
    raw = str(text)
    one = " ".join(_BEARER_VALUE.sub(r"\1\2<redacted>", raw).split())
    out = ledger._PROMPTISH.sub("<prompt redacted>", one)
    out = ledger.redact_secret_values(out)
    out = ledger._SECRETISH.sub("<redacted>", out)
    out = ledger._PATHISH.sub(_path_basename, out)
    out = _REL_PATHISH.sub(_path_basename, out)
    if cap_note and len(out) > ledger.NOTE_MAX:
        out = out[: ledger.NOTE_MAX - 1] + "…"
    return _printable_text(out), out != " ".join(raw.split())


def _clean_runtime_evidence(core, text):
    return _scrub_runtime_text(core, text, cap_note=True)


def _has_sensitive_runtime_value(core, value):
    ledger = core._ledger
    return (
        bool(ledger._PROMPTISH.search(value))
        or ledger.redact_secret_values(value) != value
        or bool(_BEARER_VALUE.search(value))
        or bool(ledger._PATHISH.search(value))
        or bool(_REL_PATHISH.search(value))
    )


def _single_line_arg(arg):
    if arg.isprintable():
        return shlex.quote(arg)
    escapes = {"\\": "\\\\", "'": "\\'", "\n": "\\n", "\r": "\\r"}
    parts = []
    for ch in arg:
        if ch in escapes:
            parts.append(escapes[ch])
        elif ch.isprintable():
            parts.append(ch)
        else:
            parts.extend(f"\\x{byte:02x}" for byte in ch.encode("utf-8", "surrogateescape"))
    return "$'" + "".join(parts) + "'"


def _review_runtime_command(core, args, ledger):
    harness = ["--harness", current] if (current := core._opt_str(args, "current_harness")) else []
    if all(part.isprintable() for part in (*harness, ledger)):
        return core._orch_command(args, "runtime-evidence", "--ledger", ledger)
    return " ".join(_single_line_arg(part) for part in ("orch.py", *harness, "runtime-evidence", "--ledger", ledger))


def _review_runtime_line(core, args, ledger, prefix):
    line = prefix + _review_runtime_command(core, args, ledger)
    if core._FULL or len(line) <= COMPACT_LINE_MAX:
        return line
    short = prefix + "orch.py runtime-evidence --full (pass --ledger)"
    return short if len(short) <= COMPACT_LINE_MAX else core._shown(short, COMPACT_LINE_MAX)


def _format_runtime_lines(core, rows, fields, limits):
    full = core._FULL
    lines = []
    for row in rows:
        parts = []
        for field, limit in zip(fields, limits, strict=True):
            if field == "kind":
                value = _printable_text(row[field])
            else:
                value, _ = _scrub_runtime_text(core, row[field], cap_note=False)
            parts.append(value if full else core._shown(value, limit))
        line = "advisory: " + " | ".join(parts)
        if not full and len(line) > COMPACT_LINE_MAX:
            line = core._shown(line, COMPACT_LINE_MAX)
        lines.append(line)
    return core._capped(lines)


def signals(rows, now):
    seen, counts, found, buckets = set(), {}, [], {}
    for row in rows:
        if any(not isinstance(row.get(k), str) or not row[k].strip()
               for k in ('id', 'kind', 'version', 'target', 'evidence')):
            continue
        identity = (row['kind'], row['id'])
        if identity in seen:
            continue
        seen.add(identity)
        kind = row['kind']
        key = (row['target'], 'upgrade' if kind.startswith('upgrade-') else 'slice')
        hit = False
        if kind in ('upgrade-failed', 'slice-missed'):
            counts[key] = counts.get(key, 0) + 1
            hit = counts[key] >= 2
        elif kind in ('upgrade-success', 'slice-success'):
            counts[key] = 0
            failure = 'upgrade-failed' if kind == 'upgrade-success' else 'slice-missed'
            for index in buckets.pop((failure, row['target']), ()):
                found[index] = None
        elif kind in ('compiler-gap', 'primary-outage'):
            raw_since = row.get('since')
            if isinstance(raw_since, str):
                try:
                    since = datetime.fromisoformat(raw_since.replace('Z', '+00:00'))
                    hit = since.tzinfo is not None and now - since > timedelta(days=30 if kind == 'compiler-gap' else 1)
                except (ValueError, OverflowError):
                    pass
        elif kind == 'native-build':
            seconds = row.get('seconds')
            if type(seconds) in (int, float):
                try:
                    hit = math.isfinite(seconds) and seconds > 30
                except (OverflowError, TypeError, ValueError):
                    pass
        elif kind in ('target-missing', 'npm-need'):
            hit = True
        if hit:
            if kind in ('upgrade-failed', 'slice-missed'):
                buckets.setdefault((kind, row['target']), []).append(len(found))
            found.append(row)
    return [item for item in found if item is not None]


def report_runtime_signals(core, args, ledger, rows):
    active = signals(rows, core.get_now(core._opt_str(args, "now")))
    if active:
        for line in _format_runtime_lines(core, active, ("kind", "version", "target"), (20, 100, 100)):
            print(line)
        print(_review_runtime_line(core, args, ledger, "advisory: runtime evidence needs review; run "))
