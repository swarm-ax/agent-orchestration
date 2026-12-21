"""Cross-project re-homing for misattributed external='unverified' bare PR-N rows."""

import re
import shlex
from urllib.parse import urlsplit


_LOCAL_KEYS = frozenset(("version", "kind", "namespace", "local_id", "external"))
_BARE_PR = re.compile(r"PR-[1-9][0-9]*", re.I)


def is_external_unverified(core, row):
    """True only for local bare PR-N rows explicitly marked external='unverified'."""
    fact = row.get("ref_identity")
    if not isinstance(fact, dict) or type(fact.get("version")) is not int or fact["version"] != 1:
        return False
    if fact.get("kind") != "local" or fact.get("external") != "unverified":
        return False
    if set(fact) - _LOCAL_KEYS:
        return False
    namespace, local_id = fact.get("namespace"), fact.get("local_id")
    if not (isinstance(namespace, str) and namespace and isinstance(local_id, str) and _BARE_PR.fullmatch(local_id)):
        return False
    raw_ref = row.get("ref")
    if not (isinstance(raw_ref, str) and _BARE_PR.fullmatch(raw_ref) and raw_ref.lower() == local_id.lower()):
        return False
    decoded = core._refs._decode(core, row)
    return bool(decoded and decoded[0] == "claim" and decoded[1] == namespace and decoded[2] == local_id)


def _has_fetch_proof(fact, repo):
    proof = fact.get("proof") if isinstance(fact, dict) else None
    return isinstance(proof, dict) and proof.get("fetch") == repo


def _fact_route(fact):
    proof = fact.get("proof") if isinstance(fact, dict) else None
    route = proof.get("route") if isinstance(proof, dict) else None
    return route if isinstance(route, str) and route else None


def _rehome_label(corr_mod, key, route, raw=""):
    kind, repo, item = key
    if not route or (repo.startswith("github.com/") and kind == "pr"):
        return corr_mod.label(repo, item, kind)
    scheme = "http" if repo.partition("/")[0].endswith(":443") else "https"
    parsed_path = ""
    if isinstance(raw, str) and "://" in raw:
        try:
            parsed_path = urlsplit(raw.strip()).path
        except ValueError:
            parsed_path = ""
    sep = "/-/" if route == "merge_requests" or f"/-/{route}/" in parsed_path.lower() else "/"
    return f"{scheme}://{repo}{sep}{route}/{item}"


def can_rehome(core, corr, row, key, event_repo, rehome_from, aliases, *, fact=None):
    """Fail closed unless row is unattributed external='unverified' and target is fetch-proven in another project."""
    if not (isinstance(event_repo, str) and event_repo.strip()
            and isinstance(rehome_from, str) and rehome_from.strip()):
        return False
    if not key or not isinstance(key, tuple) or len(key) != 3 or key[0] != "pr":
        return False
    if fact is not None and not _has_fetch_proof(fact, key[1]):
        return False
    if not is_external_unverified(core, row):
        return False
    row_repo = row.get("repo")
    if not isinstance(row_repo, str) or not row_repo.strip():
        return False
    alias_map = aliases or {}
    alias_row = core._alias_repo(row_repo, alias_map)
    alias_ns = core._alias_repo(row["ref_identity"]["namespace"], alias_map)
    alias_from = core._alias_repo(rehome_from, alias_map)
    alias_to = core._alias_repo(event_repo, alias_map)
    if not (alias_row and alias_ns == alias_row and alias_from == alias_row and alias_to and alias_to != alias_row):
        return False
    info = corr._inspect_row(core, row)
    if info["exact_repos"] or info["repo_claims"] or info["flats"]:
        return False
    return corr._validate_target(core, row, key, scope=None)[0]


def _check_prior_rehome(core, prior, row_digest, key, from_repo, to_repo, route, aliases, command):
    if row_digest not in prior:
        return "valid"
    existing = prior.rehomes.get(row_digest)
    if prior[row_digest] != key or not existing:
        raise ValueError("conflicting correction; inspect the original evidence with " + command + " --dry-run")
    ex_from, ex_to, ex_route = existing
    alias_map = aliases or {}
    if (core._alias_repo(ex_from, alias_map) != core._alias_repo(from_repo, alias_map)
            or core._alias_repo(ex_to, alias_map) != core._alias_repo(to_repo, alias_map)
            or (ex_route and route and ex_route != route)):
        raise ValueError("conflicting correction; inspect the original evidence with " + command + " --dry-run")
    return "already recorded"


def resolve_bindings(core, corr, corrections, matches, aliases=None):
    """Resolve corrections stream, enforcing strict fail-closed rules for cross-project re-homes."""
    alias_map = aliases or {}
    requested, routes, scopes, froms, first = {}, {}, {}, {}, {}
    has_rehome, mixed, fetch_ok, bad_from, bad_to = set(), set(), {}, set(), set()
    for item in corrections:
        pos, key, fact, event_repo = item[:4]
        rehome_from = item[4] if len(item) > 4 else None
        first.setdefault(key, pos)
        answer = corr.proven(core, fact)
        requested.setdefault(key, set()).add(answer)
        if route := _fact_route(fact):
            routes.setdefault(key, set()).add(route)
        if event_repo is not None:
            scopes.setdefault(key, set()).add(event_repo)
        if rehome_from is not None:
            has_rehome.add(key)
            if not (isinstance(event_repo, str) and event_repo.strip()):
                bad_to.add(key)
            if not (isinstance(rehome_from, str) and rehome_from.strip()):
                bad_from.add(key)
            else:
                froms.setdefault(key, set()).add(rehome_from)
            fetch_ok[key] = fetch_ok.get(key, True) and bool(answer and _has_fetch_proof(fact, answer[1]))
    for item in corrections:
        key = item[1]
        rehome_from = item[4] if len(item) > 4 else None
        if key in has_rehome and rehome_from is None:
            mixed.add(key)
    found, hints, rehomes = {}, set(), {}
    for key, rows in matches.items():
        if key not in requested or not rows:
            continue
        choices = requested[key]
        answer = next(iter(choices)) if len(choices) == 1 else None
        pos, row = rows[0]
        row_scopes = scopes.get(key)
        valid = False
        if key in has_rehome:
            row_froms = froms.get(key)
            row_routes = routes.get(key, set())
            if (len(rows) == 1 and pos < first[key] and corr.uncertain(core, row)
                    and answer is not None and key not in mixed and fetch_ok.get(key)
                    and key not in bad_from and key not in bad_to
                    and len(row_routes) <= 1 and row_scopes and row_froms):
                to_aliases = {core._alias_repo(s, alias_map) for s in row_scopes if isinstance(s, str) and s.strip()}
                from_aliases = {core._alias_repo(f, alias_map) for f in row_froms if isinstance(f, str) and f.strip()}
                if all(isinstance(s, str) and s.strip() for s in row_scopes) and len(to_aliases) == 1 and len(from_aliases) == 1:
                    to_repo = next(iter(sorted(row_scopes)))
                    from_repo = next(iter(sorted(row_froms)))
                    if can_rehome(core, corr, row, answer, to_repo, from_repo, alias_map):
                        valid = True
                        rehomes[key] = (from_repo, to_repo, next(iter(row_routes), None))
        else:
            scope_ok = (all(bool(s) and corr.compatible(core, row, answer, (s, alias_map)) for s in row_scopes)
                        if row_scopes else corr.compatible(core, row, answer))
            valid = len(rows) == 1 and pos < first[key] and corr.uncertain(core, row) and scope_ok
        found[key] = answer if valid else None
        hints.add(corr._hint(row))
    return corr.Bindings(found, hints - {None}, rehomes)


def _validate_rehome(core, corr, entries, row_digest, key, scope, command, change):
    matches = [row for _, row in entries if corr.digest(row) == row_digest]
    if len(matches) != 1 or not corr.uncertain(core, matches[0]):
        raise ValueError("select one uncertain row with " + command + " --dry-run")
    row = matches[0]
    if not can_rehome(core, corr, row, key, scope[0], row.get("repo"), scope[1], fact=change.fact):
        if corr._inspect_row(core, row)["nonnumeric"] or corr._target_nonnumeric(core, change):
            raise ValueError("unsupported nonnumeric item ID; inspect with " + command + " --dry-run")
        if is_external_unverified(core, row):
            raise ValueError("choose a matching fetch-proven item with " + command + " --dry-run")
        raise ValueError("the row belongs to another project; run orch.py correct-identity "
                         "--repo-dir <its checkout> --dry-run")
    prior = corr.bindings(core, entries, aliases=scope[1])
    state = _check_prior_rehome(core, prior, row_digest, key, row["repo"], scope[0],
                                _fact_route(change.fact), scope[1], command)
    return state, row


def maybe_correct(core, corr, path, a, change, entries, key, verified, scope, command):
    """Handle cross-project re-homing of external='unverified' rows; return None for normal corrections."""
    if not a.digest or not a.ref:
        return None
    matches = [row for _, row in entries if corr.digest(row) == a.digest]
    if len(matches) != 1 or not corr.uncertain(core, matches[0]):
        return None
    row = matches[0]
    if key is None:
        if is_external_unverified(core, row) and not corr._target_nonnumeric(core, change):
            raise ValueError("choose a matching fetch-proven item with " + command
                             + " --dry-run; if it belongs to another repository, rerun with --repo-dir <its checkout>")
        return None
    if core._alias_repo(row.get("repo"), scope[1]) == scope[0]:
        return None
    state, row = _validate_rehome(core, corr, entries, a.digest, key, scope, command, change)
    target_label = _rehome_label(corr, key, _fact_route(change.fact), change.raw)
    proposal = f"{command} --digest {a.digest} --ref {shlex.quote(target_label)}"
    if not core._ledger_writes().may_write(a):
        print(f"rehome: {a.digest} repo={corr._printable(row.get('repo'))} "
              f"ref={corr._printable(corr.shown_ref(core, row))} -> "
              f"repo={corr._printable(scope[0])} ref={corr._printable(target_label)}")
        core._action(f"rehome {state}; {proposal}")
        return 0
    store = core._ledger.backend(path)
    stamp = core.get_now(core._opt_str(a, "now")).isoformat(timespec="seconds")

    def prepare():
        fresh = list(store.iter_decisions())
        cur_state, cur_row = _validate_rehome(core, corr, fresh, a.digest, key, scope, command, change)
        if cur_state == "already recorded":
            return [], ("already recorded", cur_row)
        event = dict(event=corr.EVENT, repo=scope[0], row_digest=a.digest,
                     identity=change.fact, rehome_from=cur_row["repo"], ts=stamp)
        return [event], ("recorded", cur_row)

    outcome, _ = store.commit(False, prepare, scan=True, decisions_only=True, invalidates=None)
    loaded = corr.load_bindings(core, path, aliases=scope[1])
    if loaded.get(a.digest) != key or a.digest not in loaded.rehomes:
        raise ValueError("unresolved correction; inspect the bindings with " + command + " --dry-run")
    core._action("rehome recorded" if outcome == "recorded" else "rehome already recorded")
    return 0


def apply_scope_rehome(core, corr_mod, row, corrected_key, corrections, digest, aliases):
    """Project a validated cross-project re-home onto an in-memory ScopeEntry without mutating history."""
    rehomes = getattr(corrections, "rehomes", None)
    meta = rehomes.get(digest) if rehomes else None
    if not meta:
        return None
    from_repo, to_repo, route = meta
    if not can_rehome(core, corr_mod, row, corrected_key, to_repo, from_repo, aliases):
        return None
    domain, location, item_id = corrected_key
    host, repo_path = location.split("/", 1)
    proof = {"fetch": location}
    if route:
        proof["route"] = route
    rehome_fact = dict(version=1, authority=host, repo_path=repo_path, kind=domain, item_id=item_id, proof=proof)
    rehome_ref = _rehome_label(corr_mod, corrected_key, route)
    source = dict(row, repo=to_repo, ref=rehome_ref, ref_identity=rehome_fact)
    return source, to_repo, rehome_ref, location, from_repo
