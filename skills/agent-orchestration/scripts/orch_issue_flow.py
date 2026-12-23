"""Collect and render repository issue flow for the board.

The executable adapter reads one JSON request with operation, repo, since,
and until. It returns a JSON list of all open issues and issues created or
closed in the window. Each unique issue has state (open or closed),
created_at, closed_at, and optional body and labels (a list of names).
Timestamps include offsets.
"""

from collections import Counter, defaultdict
from contextlib import suppress
from datetime import date, datetime, time, timedelta, timezone
import json
import os
import re
import shlex
import subprocess

_CACHE_KEY = "_board_issue_flow"
_FAILURE_BACKOFF_SECONDS = 60
_PRIORITY_LABEL = re.compile(r"(?:priority[\s:/_-]+)?(p[0-3])", re.I)
_GITHUB_ISSUE_FLOW_QUERY = (
    "query($owner: String!, $name: String!, $search: String!, $endCursor: String) { "
    "repository(owner: $owner, name: $name) { openIssues: issues(states: OPEN) { totalCount } } "
    "search(type: ISSUE_ADVANCED, query: $search, first: 100, after: $endCursor) { "
    "issueCount pageInfo { hasNextPage endCursor } nodes { __typename ... on Issue { "
    "number state createdAt closedAt body labels(first: 100) { nodes { name } } } } } }"
)


def repository(core, value):
    if not isinstance(value, str):
        return None
    if slug := core._forge_repo(value):
        return f"github.com/{slug}"
    if item := core.ForgeItem.parse(f"{value}#1"):
        if all(part not in (".", "..") for part in item.repo.split("/")):
            return item.policy_key[0]
    return None


def _repositories(core, a, records, options):
    if explicit := core._opt_str(a, "forge_repo") or core._opt_str(a, "board_repo"):
        return {repository(core, explicit)} - {None}
    aliases = {"repo": "repo", "forge repo": "repo", "repository": "repo"}
    default = repository(core, options["default_repo"])
    repos = set()
    for plan, snapshot in records.values():
        fields = core._plan_fields(plan["plain"][:plan["span"][1]], aliases) if plan["span"] else {}
        values = fields.get("repo", [])
        from_plan = repository(core, values[-1].strip("`")) if values else None
        repos.add(from_plan or repository(core, snapshot.get("repo")) or default)
    if not repos and default:
        repos.add(default)
    if not (repos - {None}) and a.repo:
        forge = core._sibling_module("orch_forge")
        remotes = dict(forge.fetch_repositories(core, a.repo))
        if upstream := remotes.get("upstream") or remotes.get("origin"):
            repos.add(repository(core, upstream))
    return repos - {None}


def _github_command(repo, since):
    host, _, slug = repo.partition("/")
    if host == "github.com" and slug.count("/") == 1:
        owner, name = slug.split("/")
        search = f"repo:{slug} is:issue (is:open OR updated:>={since.date().isoformat()})"
        return ["gh", "api", "graphql", "--hostname", host, "--paginate",
                "-f", f"query={_GITHUB_ISSUE_FLOW_QUERY}", "-f", f"owner={owner}", "-f", f"name={name}",
                "-f", f"search={search}"]
    return None


def _github_issue_pages(output):
    decoder = json.JSONDecoder()
    issues, more, open_total = {}, True, None
    while output := output.lstrip():
        page, end = decoder.raw_decode(output)
        output = output[end:]
        if not more or page.get("errors"):
            return None
        data = page["data"]
        search = data["search"]
        if not 0 <= search["issueCount"] <= 1000:
            return None
        more = search["pageInfo"]["hasNextPage"]
        open_total = data["repository"]["openIssues"]["totalCount"]
        for node in search["nodes"]:
            if node["__typename"] == "Issue":
                labels = node.get("labels", {}).get("nodes", [])
                issues[node["number"]] = {
                    "created_at": node["createdAt"], "closed_at": node.get("closedAt"),
                    "state": node["state"].lower(), "body": node.get("body"),
                    "labels": [label["name"] for label in labels],
                }
    if more or open_total != sum(issue["state"] == "open" for issue in issues.values()):
        return None
    return issues.values()


def _fetch(repo, adapter, since, now, timeout):
    command = [adapter] if adapter else _github_command(repo, since)
    if not command:
        return None
    request = {"operation": "issue-flow", "repo": repo, "since": since.isoformat(), "until": now.isoformat()}
    stdin = {"input": json.dumps(request)} if adapter else {"stdin": subprocess.DEVNULL}
    response = subprocess.run(command, **stdin, text=True, capture_output=True, timeout=timeout, check=True,
                              env={**os.environ, "GH_PROMPT_DISABLED": "1"})
    if adapter:
        payload = json.loads(response.stdout)
        return payload if isinstance(payload, list) else None
    try:
        return _github_issue_pages(response.stdout)
    except (AttributeError, KeyError, TypeError, ValueError):
        return None


def _priority(fields, node):
    if priority := fields(node.get("body")).get("priority"):
        return priority.upper()
    labels = node.get("labels", [])
    if not isinstance(labels, list):
        return None
    priorities = {match[1].upper() for label in labels if isinstance(label, str)
                  and (match := _PRIORITY_LABEL.fullmatch(label.strip()))}
    return next(iter(priorities)) if len(priorities) == 1 else None


def _summarize_issue_flow(core, issues, now):
    if issues is None:
        return None
    fields = core._sibling_module("orch_backlog").issue_fields
    counts, by_priority, net_per_day = Counter(), defaultdict(Counter), Counter()
    cutoff = now - timedelta(days=7)
    for node in issues:
        node = core._map(node)
        created = core._ts({"ts": node.get("created_at")}, require_offset=True)
        closed = core._ts({"ts": node.get("closed_at")}, require_offset=True)
        state = node.get("state")
        if not created or state not in ("open", "closed") or (state == "closed" and (not closed or closed < created)):
            return None
        if created > now:
            continue
        priority = _priority(fields, node)
        events = {"opened": created, "closed": closed if state == "closed" else None}
        for event, stamp in events.items():
            if stamp and stamp <= now:
                net_per_day[stamp.astimezone(timezone.utc).date()] += 1 if event == "opened" else -1
                if stamp >= cutoff:
                    counts[event] += 1
                    if priority:
                        by_priority[priority][event] += 1
        if state == "open" or closed > now:
            counts["open"] += 1
            if priority:
                by_priority[priority]["open"] += 1
    streak = 0
    today = now.date().toordinal()
    while today - streak > 1 and net_per_day[date.fromordinal(today - streak - 1)] > 0:
        streak += 1
    return {"totals": counts, "priorities": by_priority, "streak": streak}


def _save(core, forge, path, repo, entry):
    with suppress(OSError):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with core._file_lock(path + ".lock"), core._sqlite_lock(path + ".lock.sqlite", blocking=False) as held:
            latest = forge._read_forge_cache(core, path)
            flows = dict(core._map(latest.get(_CACHE_KEY)))
            cached_at = core._ts(core._map(flows.get(repo)), require_offset=True)
            if held and (not cached_at or cached_at <= core._ts(entry, require_offset=True)):
                flows[repo] = entry
                latest[_CACHE_KEY] = flows
                core._atomic_text(path, json.dumps(latest) + "\n")


def _observation(core, forge, path, repo, cached, a, now, options, since, days):
    stamp = core._ts(cached, require_offset=True)
    ttl = options["forge_cache_ttl_seconds"]
    summary = cached.get("summary")
    coverage = cached.get("days")
    if (stamp and 0 <= (now - stamp).total_seconds() < ttl and type(coverage) is int and coverage >= days
            and isinstance(summary, dict)):
        return summary
    if not (a.reconcile or options["reconcile"]):
        return None
    adapter = core._opt_str(a, "forge_adapter")
    if (cached.get("failed") is True and cached.get("adapter") == adapter and stamp
            and 0 <= (now - stamp).total_seconds() < min(ttl, _FAILURE_BACKOFF_SECONDS)):
        return None
    try:
        issues = _fetch(repo, adapter, since, now, options["forge_timeout_seconds"])
        summary = _summarize_issue_flow(core, issues, now)
    except (OSError, ValueError, subprocess.SubprocessError):
        summary = None
    if ttl:
        entry = {"days": days, "summary": summary} if summary is not None else {"failed": True, "adapter": adapter}
        _save(core, forge, path, repo, {**entry, "ts": now.isoformat()})
    return summary


def _manual(repo, since):
    query = ("query the forge for open issues and issues created or closed since "
             f"{since.isoformat()} (exclude pull requests)")
    if command := _github_command(repo, since):
        query += f" with {shlex.join(command)}"
    return f"issue flow {repo}: unavailable | {query}"


def _counts(counts, separator, *, total=False):
    labels = {"opened": "opened", "closed": "closed", "open": "open total" if total else "open"}
    return separator.join(f"{counts.get(key, 0)} {label}" for key, label in labels.items())


def board_lines(core, a, records, options, ap, now):
    repos = _repositories(core, a, records, options)
    if not repos:
        return [], []
    now = now.astimezone(timezone.utc)
    days = max(7, options["issue_growth_days"])
    oldest = date.fromordinal(max(1, now.date().toordinal() - days))
    since = datetime.combine(oldest, time.min, timezone.utc)
    forge = core._sibling_module("orch_item_refs")
    path = forge._forge_cache_path(ap)
    cache = core._map(forge._read_forge_cache(core, path).get(_CACHE_KEY))
    lines, actions = [], []
    for repo in sorted(repos):
        summary = _observation(core, forge, path, repo, core._map(cache.get(repo)), a, now, options, since, days)
        if summary is None:
            lines.append(_manual(repo, since))
            continue
        totals = summary["totals"]
        net = totals.get("opened", 0) - totals.get("closed", 0)
        trend = f"{net:+d}" if net else "0"
        lines.append(f"issue flow {repo} (7d): {_counts(totals, ' | ', total=True)} | net {trend}")
        if priorities := summary["priorities"]:
            lines.append("  priority: " + " | ".join(f"{priority} {_counts(counts, ', ')}"
                                                     for priority, counts in sorted(priorities.items())))
        if (streak := summary["streak"]) >= options["issue_growth_days"]:
            actions.append(f"{repo} net issue inflow positive for {streak} consecutive UTC days: "
                           "bundle minor follow-ups into a cleanup issue, close stale P3 issues, or raise fix parallelism")
    return lines, actions
