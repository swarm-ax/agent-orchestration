"""Dispatch reservation transitions and worker binding under the retro ledger lock."""

from dataclasses import dataclass
from datetime import datetime, timedelta
import os
from pathlib import Path
from typing import Literal

State = Literal["unreserved", "reserved", "confirmed", "released", "expired"]
Event = Literal["reserve", "confirm", "release", "expire"]
_TRANSITIONS: dict[State, dict[Event, State | None]] = {
    "unreserved": {"reserve": "reserved", "confirm": None, "release": None, "expire": None},
    "reserved": {"reserve": "reserved", "confirm": "confirmed", "release": "released", "expire": "expired"},
    "confirmed": {"reserve": "confirmed", "confirm": "confirmed", "release": "released", "expire": None},
    "released": {"reserve": None, "confirm": None, "release": "released", "expire": None},
    "expired": {"reserve": None, "confirm": None, "release": None, "expire": "expired"},
}
DAY = timedelta(days=1)
DEFAULT_HOURS = 2


@dataclass(frozen=True)
class IllegalTransition:
    state: State
    event: Event


def transition(state: State, event: Event) -> State | IllegalTransition:
    target = _TRANSITIONS[state][event]
    return IllegalTransition(state, event) if target is None else target


def cause(core, a):
    explicit = core._opt_str(a, "signature")
    markers = core._sibling_module("orch_item_refs")._SIGNATURE_MARKER
    valid = core._sibling_module("orch_friction_signal").valid_signature
    if explicit is not None:
        if not valid(explicit):
            raise ValueError("pass a valid kind:source:reason with --signature")
        return explicit
    if a.issue_body:
        body = Path(a.issue_body).read_text(encoding="utf-8-sig")
        signatures = {value for value in markers.findall(body) if valid(value)}
        if len(signatures) > 1:
            raise ValueError("choose the cause being fixed with --signature kind:source:reason")
        return next(iter(signatures), None)
    return None


def reservation_key(row):
    return ("signature", row["signature"]) if row.get("signature") else ("ref", row["ref"])


def snapshot(core, events, now):
    """Project the latest generation for each cause and expire elapsed reservations."""
    latest = {}
    for row in events:
        if row.get("reservation_state") and (stamp := core._ts(row)) and stamp <= now:
            latest[reservation_key(row)] = row
    for identity, row in latest.items():
        if row["reservation_state"] == "reserved" and now >= core._ts({"ts": row["expires_at"]}):
            latest[identity] = {**row, "reservation_state": transition("reserved", "expire")}
    return latest


def active(core, row, now):
    return row["reservation_state"] == "reserved" or (
        row["reservation_state"] == "confirmed" and now - core._ts(row) < DAY
    )


def usage(core, events, latest, now):
    recent = {}
    for row in events:
        if row["event"] == "dispatch" and "reservation_state" not in row:
            stamp = core._ts(row)
            if stamp and now - DAY < stamp <= now:
                identity = "ref", row["ref"]
                recent[identity] = max(stamp, recent.get(identity, stamp))
    for identity, row in latest.items():
        if row["event"] == "dispatch" and row["reservation_state"] == "confirmed" and active(core, row, now):
            recent[identity] = core._ts(row)
    return recent


def updated(row, event, now):
    target = transition(row["reservation_state"], event)
    if isinstance(target, IllegalTransition):
        return target
    return {**{name: value for name, value in row.items() if name != "idempotency_key"},
            "reservation_state": target, "ts": now.isoformat(timespec="seconds")}


def reserve(entry, signature, claim, now, hours):
    remaining = datetime.max.replace(tzinfo=now.tzinfo) - now
    expires = now + min(remaining, timedelta(hours=hours))
    return {**entry, "signature": signature, "claim": claim,
            "reservation_state": transition("unreserved", "reserve"),
            "expires_at": expires.isoformat(timespec="seconds")}


class PreparedRows:
    """One read, before the locks, of every row that a receipt lookup or its confirmation can use."""

    def __init__(self):
        self.rows, self.revision, self.before, self.end = [], None, None, None

    def read(self, core, path, run_id):
        """Return the rows of this selection, as the receipt lookup reads them.

        Rows appended during the read belong to the tail that `entries` reads.
        """
        events = core._sibling_module("orch_retro").RETRO_DISPATCH_EVENTS
        store = core._ledger.backend(path)
        self.before = revision = self._manifest(store)
        active = revision[0][-1][1]
        size = offset = 0
        last = -1
        if active and not store.ordered():
            size = active[2]

        def lines():
            nonlocal offset, last
            for pos, item in enumerate(store.lines()):
                if offset < size and item[0] == store.path:
                    offset += len(item[2]) if item[2].isascii() else len(item[2].encode("utf-8"))
                    last = pos
                    if offset == size and item[2].endswith("\n"):
                        self.end = (*active[:2], size, item[2].encode("utf-8"))
                yield item

        rows = [(pos, row) for pos, row in core._ledger._decode_lines(lines(), True, False)
                if row.get("event") in events or core._runs.same(row.get("run_id"), run_id)]
        self.rows = [(pos, row) for pos, row in rows if pos <= last] if self.end else rows
        self.revision = revision if self._manifest(store) == revision else None
        return [row for _, row in rows if core._runs.same(row.get("run_id"), run_id)]

    @staticmethod
    def _manifest(store):
        return store.stream_revision(store.path), store.stream_revision(store.usage)

    def entries(self, core, path):
        """Add the appended rows. Read the whole ledger when the tail does not prove what changed."""
        store = core._ledger.backend(path)
        if self.revision is not None and self._manifest(store) == self.revision:
            return self.rows
        if self.end and not store.ordered() and (tail := self._tail(store)) is not None:
            start = self.rows[-1][0] + 1 if self.rows else 0
            lines = ((store.path, number, line) for number, line in enumerate(tail.split("\n")[:-1], 1))
            return self.rows + [(start + pos, row) for pos, row in core._ledger._decode_lines(lines, True, False)]
        return store.iter_entries(strict=True)

    def _tail(self, store, limit=262144):
        """Return the text after the read, across at most one rotation, or None without proof of continuity.

        The proof needs a nonempty active file at both ends, the same older archives, and the last line read
        still in place at the end of the old file.
        """
        *old, _ = self.before[0]
        *archives, (_, active) = store.stream_revision(store.path)
        if not active or not active[2] or archives[:len(old)] != old or len(archives) > len(old) + 1:
            return None
        device, inode, offset, last = self.end
        tail = b""
        for name in (*(name for name, _ in archives[len(old):]), store.path):
            with open(name, "rb") as stream:
                info = os.fstat(stream.fileno())
                start = 0
                if last:
                    start = offset
                    stream.seek(offset - len(last))
                    if (info.st_dev, info.st_ino) != (device, inode) or stream.read(len(last)) != last:
                        return None
                    last = b""
                if not 0 <= info.st_size - start <= limit - len(tail):
                    return None
                part = stream.read(info.st_size - start)
            if (part and not part.endswith(b"\n")) or b"\r" in part:
                return None
            tail += part
        return tail.decode("utf-8")


def _confirmation(core, a, assets, path, receipt, ref, now, prepared=None):
    retro = core._sibling_module("orch_retro")
    aliases = core._repo_aliases(assets)
    repo = core._repo_key(receipt["repo"])
    repo = aliases.get(repo, repo)
    receipt_pos = -1
    entries = []
    for pos, row in prepared.entries(core, path) if prepared else core._ledger.backend(path).iter_entries(strict=True):
        event = row.get("event")
        if event in ("select", "select-receipt") and core._runs.same(row.get("run_id"), receipt["run_id"]):
            if event == "select":
                return None
            receipt_pos = pos
        if row.get("repo") == repo and event in retro.RETRO_DISPATCH_EVENTS:
            entries.append((pos, row))
    events = retro._retro_events(core, path, repo, entries=entries)
    latest = snapshot(core, events, now)
    ref_key = core._clean_ref(ref)
    candidates = [row for row in latest.values() if row["ref"] == ref_key]
    if candidates:
        row = context = max(candidates, key=lambda row: (active(core, row, now), core._ts(row)))
    else:
        context = next((row for row in reversed(events)
                        if row["ref"] == ref_key and (stamp := core._ts(row)) and stamp <= now
                        and (row.get("reservation_state") or row["event"] == "dispatch-hold")), None)
        if context is None:
            return None
        row = latest.get(reservation_key(context))
    flags = ("--signature", context["signature"]) if context.get("signature") else ()
    if context.get("claim"):
        flags += ("--claim", context["claim"])
    if context.get("owner_approved"):
        flags += ("--owner-approved", context["owner_approved"])
    retry = core._orch_command(a, "retro-check", "--repo", repo, "--dispatch", ref, *flags,
                               preserve=("repo_dir", "assets", "ledger"))
    if row is None:
        raise ValueError(f"hold dispatch; run {retry} to obtain a reservation, then select a fresh receipt")
    if row["ref"] == ref_key and row["reservation_state"] == "confirmed":
        return None
    if row["ref"] != ref_key and active(core, row, now):
        raise ValueError(f"hold dispatch; {row['ref']} owns this cause; run {retry} after its reservation ends")
    if row["ref"] != ref_key or not active(core, row, now):
        raise ValueError(f"hold dispatch; run {retry} to renew the reservation, then select a fresh receipt")
    reservation_pos = next(pos for pos, entry in entries if entry is row)
    if receipt_pos < reservation_pos:
        next_command = core._orch_command(
            a, "select", "--role", "implementer", "--run-id", "auto", "--repo", repo, "--ref", ref,
            "--complexity", receipt["complexity"], "--risk", receipt["risk"], "--available", "@available-models.txt",
            preserve=("repo_dir", "assets", "catalog", "ledger"))
        raise ValueError(f"hold dispatch; save current model offers in available-models.txt and run {next_command}")
    if row["event"] == "dispatch":
        policy = retro._retro_policy(core, a, repo, aliases, dispatch=True, check_settings=True)
        if policy is None:
            raise ValueError(f"hold dispatch; fix retro policy and run {retry}")
        cap = retro._retro_options(core, assets, policy)["cap"]
        recent = usage(core, events, latest, now)
        if len(recent) >= cap:
            until = retro._retro_cap_until(recent, cap)
            raise ValueError(f"hold dispatch; run {retry} after {until}")
    return {**updated(row, "confirm", now), "selection": receipt["run_id"]}


def bind_retro_dispatch(core, a, assets, path, receipt, ref, now, check, append, *, prepared=None):
    """Write confirmation as the receipt's companion, under the same admission lock."""
    if receipt["role"] != "implementer" or check[0] == "mismatch":
        return append(None)
    retro = core._sibling_module("orch_retro")
    with retro._retro_lock(core, path):
        if core._opt_str(a, "now") is None:
            now = core.get_now()
        return append(_confirmation(core, a, assets, path, receipt, ref, now, prepared))
