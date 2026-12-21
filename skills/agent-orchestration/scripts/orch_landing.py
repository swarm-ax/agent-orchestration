"""GitHub transport for the forge-neutral land-check adapter protocol."""

import json
import os
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re
import shlex
import subprocess
import time
from urllib.parse import quote


try:
    import orch_landing_base as _landing_base
except ModuleNotFoundError:
    _base_spec = spec_from_file_location("orch_landing_base", Path(__file__).with_name("orch_landing_base.py"))
    _landing_base = module_from_spec(_base_spec)
    _base_spec.loader.exec_module(_landing_base)


_TARGET = re.compile(r"([a-zA-Z0-9][a-zA-Z0-9.-]*)/([\w.-]+/[\w.-]+)#([1-9][0-9]*)", re.ASCII)


ENQUEUE = ("mutation($id:ID!, $head:GitObjectID!) { "
           "enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$head}) { mergeQueueEntry { id enqueuedAt } } }")


class LandingRetry(ValueError):
    """Retry with the same landing inputs after resolving the reported cause."""


class QueueOutcomeUnknown(ValueError):
    """An executable adapter may have committed its queue operation."""


class _GraphQLRejection(ValueError):
    """A definite GraphQL error response with no partial mutation data."""

    def __init__(self, message, *, single=True):
        super().__init__(message); self.single = single


class _DupKeyError(ValueError): pass


class UnknownRequiredChecks(ValueError):
    """GitHub's rollup did not identify the current head."""

    def __init__(self, message, command=None):
        super().__init__(message)
        self.command = command


def _manual_check_route(host, slug, number, head):
    command = shlex.join(("gh", "pr", "checks", number, "--repo", f"{host}/{slug}", "--web"))
    return command, f"verify required checks on {head} with {command}, then use the repository's Land process"


class PendingRequiredChecks(LandingRetry):
    def __init__(self, head, names):
        self.head = head
        self.names = list(names)
        super().__init__(f"wait for required checks on {head}, then rerun this command (pending: {', '.join(names)})")


class FailedRequiredChecks(LandingRetry):
    def __init__(self, head, names):
        self.head = head
        self.names = list(names)
        super().__init__(f"required checks failed on {head} (failed: {', '.join(names)})")


def adapter_required_checks(current):
    checks = current.get("checks")
    if not isinstance(checks, list):
        return [], []
    pending, failed = set(), set()
    for check in checks:
        if isinstance(check, dict) and check.get("required") is True:
            name, status = check.get("name"), check.get("status")
            status = status.casefold() if isinstance(status, str) else None
            if isinstance(name, str) and name.strip() and name.isprintable():
                if status == "pending":
                    pending.add(name)
                elif status in ("failed", "failure", "error", "cancelled", "timed_out"):
                    failed.add(name)
    return sorted(pending), sorted(failed)


def check_adapter_pending(current, *, regime="auto"):
    pending, failed = adapter_required_checks(current)
    if regime == "in-queue":
        return pending
    if regime == "before-enqueue" and failed:
        raise FailedRequiredChecks(current["head"], failed)
    if pending:
        raise PendingRequiredChecks(current["head"], pending)
    return []


_NON_PENDING_REJECT_RE = re.compile(
    r"\b(?:forbidden|unauthorized|permission|access\s+denied|not\s+authorized|conflict|not\s+mergeable|merge\s+conflict|"
    r"out\s+of\s+date|failed|failing|failure|errored|timed\s+out|cancelled|canceled|optional|non[- ]required|advisory|"
    r"informational|protected\s+branch\s+policy|review(?:s)?\s+required|changes\s+requested|draft|not\s+found|"
    r"does\s+not\s+exist|rate\s+limit|locked)\b", re.I)
_APOSTROPHE_TRANS = str.maketrans("`\u2018\u2019\u02bc\u2032", "'''''")
_NEG_WORDS = (r"no|not|none|never|neither|nor|without|aren't|isn't|wasn't|weren't|"
              r"don't|doesn't|didn't|won't|wouldn't|can't|couldn't|shouldn't|haven't|hasn't|hadn't|ain't")
_NEGATION_RE = re.compile(rf"(?<![A-Za-z0-9_./-])(?:{_NEG_WORDS})(?![A-Za-z0-9_./-])", re.I)
_PENDING_PREFIX_RE = re.compile(r"^(?:gh:\s*)?(?:HTTP(?:/\d+(?:\.\d+)?)?\s+422(?:\s+Unprocessable\s+Entity)?(?:\s*[:\-]\s*|\s+)|GraphQL(?:\s+error)?\s*[:\-]\s*)*", re.I)
_PENDING_SUFFIX_RE = re.compile(r"\s+\((?:HTTP(?:/\d+(?:\.\d+)?)?\s+422|enqueuePullRequest)\)\Z", re.I)
_PENDING_STATE = r"(?:(?:is|are|remains?|still)\s+(?:currently\s+|still\s+)?(?:pending|expected|in\s+progress|waiting(?:\s+for\s+status)?|queued)|pending|queued)"
_CHECK_NAME = rf"(?!(?:is|are|was|were|and|or|but|yet|ok|good|passed|passing|green|{_NEG_WORDS})(?![A-Za-z0-9_./-]))[A-Za-z0-9_./]+(?:-[A-Za-z0-9_./]+)*"
_GH_REQUIRED_CHECK_RE = re.compile(rf'^gh:[ \t]+Pull[ \t]+request[ \t]+Required[ \t]+status[ \t]+check[ \t]+"{_CHECK_NAME}"[ \t]+is[ \t]+expected\.?\Z', re.I)
_PENDING_REJECT_RE = re.compile(
    rf"(?:required\s+(?:status\s+)?checks?\s+(?:{_PENDING_STATE}(?:\s*[\u2014-]\s*waiting\s+for\s+status)?|"
    rf"(?:(?:is|are|has|have)\s+)?not\s+(?:yet\s+)?(?:complete|completed|finished|passed|satisfied))"
    rf"|required\s+(?:status\s+)?checks?\s*[:\u2014-]\s*(?:pending|in\s+progress|queued)"
    rf"|(?:pull\s+request\s+)?required\s+(?:status\s+)?check\s+(?:{_CHECK_NAME}|\"{_CHECK_NAME}\")\s+{_PENDING_STATE}"
    rf"|waiting\s+for\s+(?:all\s+)?(?:required\s+)?(?:status\s+)?checks?(?:\s+to\s+(?:pass|complete|finish|succeed))?"
    rf"|status\s+checks?\s+(?:(?:is|are)\s+)?(?:still\s+)?(?:pending|queued|in\s+progress|expected|waiting))", re.I)


def _matches_known_pending(stmt, known_pending):
    for name in known_pending:
        if isinstance(name, str) and (cleaned := name.strip()) and re.fullmatch(
                rf"(?:required\s+(?:status\s+)?)?(?:checks?\s+)?{re.escape(cleaned)}"
                rf"(?:\s+{_PENDING_STATE}|\s*[:\u2014-]\s*(?:pending|in\s+progress|queued))", stmt, re.I):
            return True
    return False


def _no_dup_pairs(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise _DupKeyError("duplicate key")
        obj[k] = v
    return obj


def _is_partial_data(data):
    return data is not None and (not isinstance(data, dict) or any(v is not None for v in data.values()))


def _single_line(raw):
    text = re.sub(r"\r?\n\Z", "", raw) if isinstance(raw, str) else ""
    return text.rstrip(" \t") if text and text.splitlines() == [text] else None


def _parse_json_no_partial(stream):
    if not isinstance(stream, str) or not re.sub(r"\r?\n\Z", "", stream).strip(" \t"):
        return None
    if stream.lstrip().startswith("\ufeff"):
        return False
    try:
        response = json.loads(stream, object_pairs_hook=_no_dup_pairs)
    except ValueError:
        return False
    return False if not isinstance(response, dict) or _is_partial_data(response.get("data")) else response


def _has_partial_graphql_data(*streams):
    for stream in streams:
        if not isinstance(stream, str) or not (cleaned := stream.lstrip().lstrip("\ufeff")).strip():
            continue
        try:
            response = json.loads(cleaned, object_pairs_hook=_no_dup_pairs)
        except _DupKeyError:
            return True
        except ValueError:
            continue
        if isinstance(response, dict) and _is_partial_data(response.get("data")):
            return True
    return False


def _has_non_422_http_code(*streams):
    return any(isinstance(s, str) and any(
        c != "422" for c in re.findall(r"\bHTTP(?:/\d+(?:\.\d+)?)?\s+(\d{3})\b", s, re.I)) for s in streams)


def _is_pending_text(raw, known_pending):
    if not (text := _single_line(raw)) or not (norm := " ".join(text.split())):
        return False
    stmt = _PENDING_SUFFIX_RE.sub("", re.sub(r"\.\Z", "", _PENDING_PREFIX_RE.sub("", norm).strip()).strip()).strip()
    if not stmt or _NON_PENDING_REJECT_RE.search(stmt):
        return False
    return bool(_PENDING_REJECT_RE.fullmatch(stmt)) or (
        not _NEGATION_RE.search(stmt.translate(_APOSTROPHE_TRANS)) and _matches_known_pending(stmt, known_pending))


def _graphql_pending_error(stream, known_pending):
    if not isinstance(response := _parse_json_no_partial(stream), dict):
        return response
    errors = response.get("errors")
    if not isinstance(errors, list) or len(errors) != 1 or not isinstance(errors[0], dict):
        return False
    msg = errors[0].get("message")
    return isinstance(msg, str) and not _has_non_422_http_code(msg) and _is_pending_text(msg, known_pending)


def is_pending_checks_rejection(exc, *, known_pending=()):
    """Return True iff a definite 422/GraphQL rejection unambiguously indicates pending required checks."""
    if isinstance(exc, QueueOutcomeUnknown):
        return False
    if isinstance(exc, subprocess.CalledProcessError):
        err, out = exc.stderr or "", exc.stdout or ""
        if _has_partial_graphql_data(err, out) or _has_non_422_http_code(err, out) or not adapter_queue_rejected(exc):
            return False
        out_pending = _graphql_pending_error(out, known_pending)
        if out_pending is True and not re.sub(r"\r?\n\Z", "", err).strip(" \t"):
            return True
        return out_pending is not False and _is_pending_text(err, known_pending)
    if isinstance(exc, ValueError):
        raw = str(exc)
        return not _has_partial_graphql_data(raw) and not _has_non_422_http_code(raw) and _is_pending_text(raw, known_pending)
    return False


def _forge_message(message, *, redact=None):
    message = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", message or "")
    message = "".join(char if char.isprintable() else " " for char in message)
    message = " ".join(message.split())
    return (redact(message) if redact else message)[:400]


def _command_error(exc, program="gh", *, redact=None):
    if isinstance(exc, subprocess.CalledProcessError):
        return _forge_message(exc.stderr, redact=redact) or f"{program} exited {exc.returncode}"
    if isinstance(exc, subprocess.TimeoutExpired):
        return f"{program} timed out after {exc.timeout} seconds"
    if isinstance(exc, OSError):
        return f"cannot run {program}: {_forge_message(exc.strerror, redact=redact)}"
    if isinstance(exc, ValueError) and not isinstance(exc, (UnicodeError, json.JSONDecodeError)):
        return _forge_message(str(exc), redact=redact)
    return f"invalid {program} response"


def adapter_queue_rejected(exc):
    if isinstance(exc, OSError):
        return True  # The adapter could not be started.
    if not isinstance(exc, subprocess.CalledProcessError):
        return False
    err, out = exc.stderr or "", exc.stdout or ""
    if _has_partial_graphql_data(out, err):
        return False
    out_obj = _parse_json_no_partial(out)
    if out_obj is False:
        return False
    codes = re.findall(r"\bHTTP(?:/\d+(?:\.\d+)?)?\s+([1-5]\d\d)\b", f"{err}\n{out}", re.I)
    if codes:
        return len(set(codes)) == 1 and codes[0].startswith("4") and codes[0] != "408"
    for response in (out_obj, _parse_json_no_partial(err)):
        errors = response.get("errors") if isinstance(response, dict) else None
        if isinstance(errors, list) and any(
                isinstance(e, dict) and isinstance(e.get("message"), str) and e["message"].strip() for e in errors):
            return True
    err_line = _single_line(err)
    return bool(out_obj is None and err_line and (
        re.search(r"^(?:gh: )?GraphQL: [^\n]+\(enqueuePullRequest\)$", err_line)
        or _GH_REQUIRED_CHECK_RE.fullmatch(err_line)))


_CHECK_STATUS = {"SUCCESS": "passed", "NEUTRAL": "skipped", "SKIPPED": "skipped", "EXPECTED": "pending", "PENDING": "pending", "": "pending", None: "pending", "ACTION_REQUIRED": "failed", "CANCELLED": "failed", "ERROR": "failed", "FAILURE": "failed", "STALE": "failed", "STARTUP_FAILURE": "failed", "TIMED_OUT": "failed"}
_CHECK_PRIORITY = {"passed": 0, "skipped": 1, "pending": 2, "failed": 3}


def _normalize_checks(runs, *, require_is_required=False):
    if not isinstance(runs, list):
        raise TypeError("expected a GitHub check list")
    checks = {}
    for run in runs:
        if not isinstance(run, dict):
            raise ValueError("invalid check entry")
        name = run.get("name") or run.get("context")
        if not isinstance(name, str) or not name.strip() or not name.isprintable():
            raise ValueError("invalid check name")
        status = _CHECK_STATUS[run.get("conclusion") if run.get("name") else run.get("state")]
        required = run.get("isRequired")
        if require_is_required and not isinstance(required, bool):
            raise UnknownRequiredChecks("GitHub required checks are unknown: check is missing boolean isRequired")
        check = {"name": name, "status": status}
        if previous := checks.get(name):
            if _CHECK_PRIORITY[previous["status"]] > _CHECK_PRIORITY[status]:
                check["status"] = previous["status"]
            prior_required = previous.get("required")
            required = True if prior_required is True or required is True else (
                False if prior_required is False and required is False else None)
        if isinstance(required, bool):
            check["required"] = required
        checks[name] = check
    return [checks[name] for name in sorted(checks)]


def github_check_evidence(item, head, *, deadline=None):
    try:
        eff_timeout = 15
        if deadline is not None:
            left = deadline - time.monotonic()
            if left <= 0:
                return [], "gh timed out after 0 seconds"
            eff_timeout = min(left, 15)
        result = subprocess.run(
            ["gh", "pr", "view", item.item_id, "--repo", item.repo,
             "--json", "headRefOid,statusCheckRollup"],
            capture_output=True, check=True, encoding="utf-8", timeout=eff_timeout,
            env={**os.environ, "GH_PROMPT_DISABLED": "1"},
        )
        data = json.loads(result.stdout, object_pairs_hook=_no_dup_pairs)
        actual = data["headRefOid"]
        if not isinstance(actual, str) or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", actual):
            return [], "invalid PR head"
        if actual != head:
            return [], f"stale head {actual}"
        return _normalize_checks(data["statusCheckRollup"]), None
    except subprocess.CalledProcessError as exc:
        return [], f"gh exit {exc.returncode}"
    except subprocess.TimeoutExpired as exc:
        return [], f"gh timed out after {exc.timeout} seconds"
    except OSError as exc:
        return [], f"cannot run gh: {exc.strerror}"
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return [], "invalid gh check response"


def _gh(host, *args, timeout=None, deadline=None):
    eff_timeout = timeout
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0:
            raise subprocess.TimeoutExpired(["gh", "api", "--hostname", host], 0)
        eff_timeout = min(left, timeout) if timeout is not None else left
    result = subprocess.run(["gh", "api", "--hostname", host, *args], encoding="utf-8",
                            capture_output=True, check=True, timeout=eff_timeout)
    data = json.loads(result.stdout, object_pairs_hook=_no_dup_pairs)
    if not isinstance(data, dict):
        raise TypeError("expected a GitHub JSON object")
    return data


def github_landing(request, merge_method, *, verify_base=None, timeout=None, deadline=None, before_mutate=None):
    operation = request["operation"]
    if operation not in ("read", "merge", "queue", "status"):
        raise ValueError("use read, merge, queue or status")
    target = request["target"]
    match = _TARGET.fullmatch(target)
    if not match:
        raise ValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER")
    host, slug, number = match.groups()
    resource = f"repos/{slug}/pulls/{number}"
    step = "read the pull request"
    try:
        if operation == "status":
            return _github_status(host, slug, number, request, allow_status_fallback=True,
                                  timeout=timeout, deadline=deadline)
        pull = _gh(host, resource, timeout=timeout, deadline=deadline)
        base = pull["base"]
        base_repo = base["repo"]["full_name"]
        canonical = f"{host.lower()}/{base_repo}"
        if f"{canonical}#{pull['number']}" != target:
            raise ValueError("use the canonical GitHub repository and pull number returned by the forge")
        branch = base["ref"]
        if operation == "read" and request.get("merged"):
            if pull.get("merged") is not True:
                raise ValueError("GitHub no longer reports the pull request as merged")
            return {"repo": canonical, "target": target, "base": base["sha"],
                    "base_ref": branch, "head": pull["head"]["sha"]}
        if pull["state"] != "open" or pull["draft"]:
            reason = "PR is closed" if pull["state"] != "open" else "PR is a draft"
            raise LandingRetry(f"GitHub pre-check failed ({reason}); make the PR open and ready")
        escaped_ref = quote("heads/" + branch, safe="/")
        step = "read the target branch tip"
        ref = _gh(host, f"repos/{base_repo}/git/ref/{escaped_ref}", timeout=timeout, deadline=deadline)
        if ref["ref"] != "refs/heads/" + branch or ref["object"]["type"] != "commit":
            raise ValueError("read the exact GitHub base branch ref before landing")
        state = {"repo": canonical, "target": target, "base": ref["object"]["sha"],
                 "base_ref": branch, "head": pull["head"]["sha"], "draft": pull["draft"]}
        if operation == "read":
            if isinstance(pull.get("body"), str):
                state["body"] = pull["body"]
            return state
        strict_fields = (("repo", "repo"), ("base_ref", "expected_base_ref"), ("head", "expected_head"))
        if operation != "queue" or verify_base is None:
            strict_fields = (*strict_fields, ("base", "expected_base"))
        if any(state[key] != request[field] for key, field in strict_fields):
            raise LandingRetry("forge range changed before execution")
        if operation == "queue":
            step = "read the PR node ID"
            return _enqueue(host, slug, number, request, pull["node_id"],
                            live_base=state["base"], verify_base=verify_base,
                            timeout=timeout, deadline=deadline, before_mutate=before_mutate)
        raise ValueError("GitHub direct merge cannot condition on the target tip; use the repository merge queue "
                         "or rerun land-check with --adapter pointing to a target-conditional executable")
    except (OSError, UnicodeError, subprocess.SubprocessError, json.JSONDecodeError, _DupKeyError, KeyError, TypeError, AttributeError) as exc:
        if operation == "queue":
            raise LandingRetry(f"GitHub enqueue pre-check failed ({step}): {_command_error(exc)}") from None
        if operation == "status":
            raise ValueError(f"GitHub queue status failed: {_command_error(exc)}") from None
        if operation == "read":
            raise LandingRetry(f"GitHub pre-check failed ({step}): {_command_error(exc)}") from None
        raise LandingRetry(f"GitHub merge pre-check failed ({step}): {_command_error(exc)}") from None


def _enqueue(host, slug, number, request, node_id, *, live_base=None, verify_base=None,
             timeout=None, deadline=None, before_mutate=None):
    policy_ref = request.get("expected_base_ref")
    try:
        status = _github_status(host, slug, number, dict(request, admitted=False),
                                policy_ref=policy_ref, timeout=timeout, deadline=deadline)
    except UnknownRequiredChecks as exc:
        command, guidance = _manual_check_route(host, slug, number, request["expected_head"])
        raise UnknownRequiredChecks(f"{exc}; {guidance}", command) from None
    except (ValueError, OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError) as exc:
        raise LandingRetry(f"GitHub enqueue pre-check failed (read required checks): {_command_error(exc)}") from None
    if status.get("range_changed"):
        raise LandingRetry("forge range changed before execution")
    if "expected_linked_issues" in request:
        live_issues = status.get("linked_issues")
        if live_issues is None or tuple(live_issues) != tuple(request["expected_linked_issues"]):
            raise LandingRetry("forge linked issues changed before execution")
    graphql_base = status.get("base_tip_oid")
    if not graphql_base:
        raise LandingRetry("target base tip could not be verified before execution")
    require_blob = verify_base is not None or bool(policy_ref) or "policy_blob_present" in status
    live_blob = status.get("policy_blob_oid") if status.get("policy_blob_present") else None
    if require_blob and (not status.get("policy_blob_present") or not _landing_base.valid_policy_blob_oid(live_blob)):
        raise LandingRetry("target policy blob could not be verified before execution")
    if verify_base is not None:
        verify_base(graphql_base, live_blob)
    elif graphql_base != request["expected_base"]:
        raise LandingRetry("forge range changed before execution")
    if status["status"] == "pending":
        return status.get("enqueued_at")
    if status["status"] == "merged":
        raise LandingRetry("GitHub already reports the PR merged")
    head = request["expected_head"]
    regime = request.get("merge_queue_checks") or "auto"
    pending = status.get("pending_checks") or []
    failed = status.get("failed_checks") or []
    if regime == "before-enqueue" and failed:
        raise FailedRequiredChecks(head, failed)
    if regime != "in-queue" and pending:
        raise PendingRequiredChecks(head, pending)
    if before_mutate is not None:
        before_mutate()
    if deadline is not None and deadline <= time.monotonic():
        raise PendingRequiredChecks(head, pending or ["required checks"])
    try:
        data = _graphql(host, ENQUEUE, expose_errors=True, timeout=timeout, deadline=deadline, id=node_id, head=head)
        entry = data["enqueuePullRequest"]["mergeQueueEntry"]
    except QueueOutcomeUnknown as exc:
        raise QueueOutcomeUnknown(f"GitHub enqueuePullRequest failed: {exc}") from None
    except _GraphQLRejection as exc:
        if exc.single and is_pending_checks_rejection(exc, known_pending=pending):
            raise PendingRequiredChecks(head, pending or ["required checks"]) from None
        raise LandingRetry(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
    except subprocess.CalledProcessError as exc:
        if is_pending_checks_rejection(exc, known_pending=pending):
            raise PendingRequiredChecks(head, pending or ["required checks"]) from None
        if request.get("one_call") and not adapter_queue_rejected(exc):
            raise QueueOutcomeUnknown(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
        raise LandingRetry(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
    except subprocess.TimeoutExpired as exc:
        if exc.timeout == 0:
            raise PendingRequiredChecks(head, pending or ["required checks"]) from None
        raise QueueOutcomeUnknown(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
    except OSError as exc:
        raise LandingRetry(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
    except (ValueError, subprocess.SubprocessError, KeyError, TypeError) as exc:
        if request.get("one_call") or isinstance(exc, (UnicodeError, json.JSONDecodeError, _DupKeyError, KeyError, TypeError)):
            raise QueueOutcomeUnknown(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
        raise LandingRetry(f"GitHub enqueuePullRequest failed: {_command_error(exc)}") from None
    entry_id = entry.get("id") if isinstance(entry, dict) else None
    if not isinstance(entry_id, str) or not entry_id.strip():
        if request.get("one_call"):
            raise QueueOutcomeUnknown("GitHub enqueuePullRequest returned no queue entry")
        raise LandingRetry("GitHub enqueuePullRequest returned no queue entry")
    return entry.get("enqueuedAt")


def _graphql(host, query, *, expose_errors=False, timeout=None, deadline=None, **variables):
    args = ["graphql", "-f", "query=" + query]
    for key, value in variables.items():
        args.extend(("-F" if isinstance(value, int) else "-f", f"{key}={value}"))
    response = _gh(host, *args, timeout=timeout, deadline=deadline)
    if "errors" in response:
        partial_data = _is_partial_data(response.get("data"))
        if expose_errors:
            errors = response["errors"]
            raw_msgs = ([e.get("message") if isinstance(e, dict) else None for e in errors]
                        if isinstance(errors, list) else [])
            display = _forge_message("; ".join(m for m in raw_msgs if isinstance(m, str)))
            if partial_data or not raw_msgs or not display or any(not isinstance(m, str) or not _single_line(m) for m in raw_msgs):
                raise QueueOutcomeUnknown(display or "GitHub returned GraphQL errors")
            raise _GraphQLRejection(raw_msgs[0] if len(raw_msgs) == 1 else display, single=len(raw_msgs) == 1)
        raise _GraphQLRejection("check GitHub GraphQL access and rerun land-check")
    return response["data"]


def github_closing_issues(target, *, expected_head, expected_base_ref, timeout=None, deadline=None):
    """Read forge-confirmed closing issue references for a GitHub PR at an exact head/base_ref."""
    match = _TARGET.fullmatch(target)
    if not match:
        raise ValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER")
    host, slug, number = match.groups()
    owner, name = slug.split("/")
    query = """
        query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
          repository(owner:$owner, name:$name) {
            pullRequest(number:$number) {
              headRefOid baseRefName
              closingIssuesReferences(first:100, after:$cursor) {
                nodes { number repository { nameWithOwner } }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }"""
    issues, cursors, cursor = [], set(), None
    try:
        while True:
            pull = _graphql(host, query, timeout=timeout, deadline=deadline, owner=owner, name=name, number=int(number),
                            **({"cursor": cursor} if cursor else {}))["repository"]["pullRequest"]
            if pull["headRefOid"] != expected_head or pull["baseRefName"] != expected_base_ref:
                raise LandingRetry("forge range changed before execution")
            links = pull["closingIssuesReferences"]
            page = links.get("pageInfo") if isinstance(links, dict) else None
            if not isinstance(page, dict) or not isinstance(page.get("hasNextPage"), bool):
                raise ValueError("GitHub returned incomplete closing reference pagination")
            issues.extend(f"{host}/{node['repository']['nameWithOwner']}#{node['number']}" for node in links["nodes"])
            if not page["hasNextPage"]:
                return tuple(sorted(set(issues)))
            cursor = page.get("endCursor")
            if not cursor or cursor in cursors:
                raise ValueError("GitHub returned an invalid closing reference cursor")
            cursors.add(cursor)
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError, json.JSONDecodeError, _DupKeyError):
        raise ValueError("check GitHub access to PR status and closing references") from None


def github_landing_state(target, *, retry_removed=None, timeout=None, deadline=None, on_retry_removed=None):
    """Read current admission and forge-confirmed closing references together."""
    match = _TARGET.fullmatch(target)
    if not match:
        raise ValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER")
    host, slug, number = match.groups()
    owner, name = slug.split("/")
    query = """
        query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
          repository(owner:$owner, name:$name) {
            pullRequest(number:$number) {
              headRefOid baseRefName merged closed mergeQueueEntry { id }
              timelineItems(last:1, itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT,
                                              BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_COMMIT]) {
                nodes { __typename ... on RemovedFromMergeQueueEvent { id reason } }
              }
              closingIssuesReferences(first:100, after:$cursor) {
                nodes { number repository { nameWithOwner } }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }"""
    issues, cursors = [], set()
    cursor, matched_removed = None, None
    try:
        while True:
            pull = _graphql(host, query, timeout=timeout, deadline=deadline, owner=owner, name=name, number=int(number),
                            **({"cursor": cursor} if cursor else {}))["repository"]["pullRequest"]
            status = ("merged" if pull["merged"] else "queued" if pull["mergeQueueEntry"]
                      else "closed" if pull["closed"] else "open")
            snapshot = (pull["headRefOid"], pull["baseRefName"], status)
            if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", snapshot[0]) or not snapshot[1]:
                raise ValueError("GitHub supplied an invalid pull request head or target")
            if cursor is None:
                first = snapshot
            if status == "closed":
                return (*snapshot, ())
            if snapshot != first:
                raise ValueError("PR range changed while reading linked issues")
            events = pull["timelineItems"]["nodes"]
            if not isinstance(events, list):
                raise ValueError("GitHub returned invalid timelineItems")
            event = events[-1] if events else None
            if status == "open" and isinstance(event, dict) and event.get("__typename") == "RemovedFromMergeQueueEvent":
                if not retry_removed or event.get("id") != retry_removed:
                    return (snapshot[0], snapshot[1], "removed", event)
                matched_removed = event.get("id") if (cursor is None or matched_removed == event.get("id")) else None
            else:
                matched_removed = None
            links = pull["closingIssuesReferences"]
            page = links.get("pageInfo") if isinstance(links, dict) else None
            if not isinstance(page, dict) or not isinstance(page.get("hasNextPage"), bool):
                raise ValueError("GitHub returned incomplete closing reference pagination")
            issues.extend(f"{host}/{node['repository']['nameWithOwner']}#{node['number']}" for node in links["nodes"])
            if not page["hasNextPage"]:
                if matched_removed and on_retry_removed is not None:
                    on_retry_removed(matched_removed)
                return (*snapshot, tuple(sorted(set(issues))))
            cursor = page.get("endCursor")
            if not cursor or cursor in cursors:
                raise ValueError("GitHub returned an invalid closing reference cursor")
            cursors.add(cursor)
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError, json.JSONDecodeError, _DupKeyError):
        raise ValueError("check GitHub access to PR status and closing references") from None


GITHUB_QUEUE_QUERY = ("query($owner:String!, $name:String!, $branch:String!) { "
                      "repository(owner:$owner, name:$name) { mergeQueue(branch:$branch) { id } } }")


def github_queue(item, branch, *, deadline=None):
    """Read the effective branch queue, including rulesets and classic protection."""
    host, owner, name = item.repo.split("/")
    try:
        result = _graphql(host, GITHUB_QUEUE_QUERY, deadline=deadline, owner=owner, name=name, branch=branch)
        queue = result["repository"]["mergeQueue"]
        if queue is None:
            return False
        if isinstance(queue["id"], str) and queue["id"]:
            return True
    except (OSError, ValueError, subprocess.SubprocessError, KeyError, TypeError):
        pass
    return None


def _status_snapshot(host, slug, number, cursor=None, *, include_checks=True, policy_ref=None, timeout=None, deadline=None):
    owner, name = slug.split("/")
    cursor_parameter = ", $cursor:String" if include_checks else ""
    blob_params = ", $baseRefQual:String!, $orchExpr:String!, $agentsExpr:String!" if policy_ref else ""
    blob_fields = (
        "baseRef: ref(qualifiedName:$baseRefQual) { target { oid } }\n"
        "            orchestrationBlob: object(expression:$orchExpr) { __typename oid }\n"
        "            agentsBlob: object(expression:$agentsExpr) { __typename oid }"
    ) if policy_ref else ""
    issues_field = (
        "closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } pageInfo { endCursor hasNextPage } }"
    ) if policy_ref else ""
    rollup = """
              commits(last:1) { nodes { commit { oid statusCheckRollup {
                contexts(first:100, after:$cursor) { pageInfo { endCursor hasNextPage } nodes {
                  ... on CheckRun { name conclusion isRequired(pullRequestNumber:$number) }
                  ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
                } }
              } } } }""" if include_checks else ""
    query = """
        query($owner:String!, $name:String!, $number:Int!%s%s) {
          repository(owner:$owner, name:$name) {
            %s
            pullRequest(number:$number) {
              headRefOid baseRefName merged mergeCommit { oid } mergeQueueEntry { id enqueuedAt } mergeStateStatus
              %s
              %s
              timelineItems(last:1, itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]) {
                nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
              }
            }
          }
        }""" % (cursor_parameter, blob_params, blob_fields, issues_field, rollup)
    extra = {}
    if cursor:
        extra["cursor"] = cursor
    if policy_ref:
        extra["baseRefQual"] = f"refs/heads/{policy_ref}"
        extra["orchExpr"] = f"{policy_ref}:.agents/orchestration.md"
        extra["agentsExpr"] = f"{policy_ref}:AGENTS.md"
    data = _graphql(host, query, expose_errors=True, timeout=timeout, deadline=deadline,
                    owner=owner, name=name, number=int(number), **extra)
    repo_data = data["repository"]
    pull = repo_data["pullRequest"]
    if policy_ref:
        present, digest = _landing_base.policy_blob_oid_from_graphql(repo_data)
        base_tip_oid = _landing_base.base_tip_oid_from_graphql(repo_data)
        meta = {"_policy_blob_present": present, "_policy_blob_oid": digest, "_base_tip_oid": base_tip_oid}
        links = pull.get("closingIssuesReferences")
        page = links.get("pageInfo") if isinstance(links, dict) else None
        if isinstance(links, dict) and isinstance(links.get("nodes"), list) and isinstance(page, dict) and isinstance(page.get("hasNextPage"), bool):
            if page["hasNextPage"]:
                meta["_linked_issues"] = github_closing_issues(
                    f"{host}/{slug}#{number}", expected_head=pull["headRefOid"],
                    expected_base_ref=pull["baseRefName"], timeout=timeout, deadline=deadline,
                )
            else:
                meta["_linked_issues"] = tuple(sorted({
                    f"{host}/{node['repository']['nameWithOwner']}#{node['number']}" for node in links["nodes"]
                }))
        pull = dict(pull, **meta)
    return pull


def _status_blob_meta(pull):
    meta = {}
    if "_policy_blob_present" in pull:
        meta["policy_blob_present"] = pull["_policy_blob_present"]
        meta["policy_blob_oid"] = pull.get("_policy_blob_oid")
    if "_base_tip_oid" in pull:
        meta["base_tip_oid"] = pull["_base_tip_oid"]
    if "_linked_issues" in pull:
        meta["linked_issues"] = pull["_linked_issues"]
    return meta


def _check_contexts(pull):
    commits_conn = pull.get("commits")
    if not isinstance(commits_conn, dict) or not isinstance(commits_conn.get("nodes"), list):
        raise ValueError("GitHub returned incomplete commits connection")
    commits = commits_conn["nodes"]
    if not commits:
        raise ValueError("GitHub returned incomplete commits connection")
    commit = commits[-1].get("commit") if isinstance(commits[-1], dict) else None
    if not isinstance(commit, dict):
        raise ValueError("GitHub returned an invalid commit object")
    if commit.get("oid") != pull["headRefOid"]:
        raise UnknownRequiredChecks("GitHub required checks are unknown: check-rollup commit differs from the PR head")
    if "statusCheckRollup" not in commit:
        raise ValueError("GitHub returned incomplete statusCheckRollup field")
    rollup = commit["statusCheckRollup"]
    if rollup is None:
        return None
    if not isinstance(rollup, dict):
        raise ValueError("GitHub returned an invalid statusCheckRollup response")
    contexts = rollup.get("contexts")
    if not isinstance(contexts, dict) or not isinstance(contexts.get("nodes"), list):
        raise ValueError("GitHub returned incomplete required check contexts")
    return contexts


def _github_status(host, slug, number, request, *, allow_status_fallback=False, policy_ref=None, timeout=None, deadline=None):
    def snapshot(cursor=None):
        return _status_snapshot(host, slug, number, cursor, policy_ref=policy_ref, timeout=timeout, deadline=deadline)

    try:
        return _queue_status(snapshot(), request, snapshot)
    except (ValueError, subprocess.CalledProcessError) as exc:
        if not allow_status_fallback:
            raise
        pull = _status_snapshot(host, slug, number, include_checks=False, policy_ref=policy_ref,
                                timeout=timeout, deadline=deadline)
        result = _queue_status(pull, request, snapshot, require_commits=False)
        result["checks_error"] = _command_error(exc)
        if isinstance(exc, UnknownRequiredChecks):
            _, result["checks_guidance"] = _manual_check_route(host, slug, number, request["expected_head"])
        return result


def _queue_status(pull, request, next_page, *, require_commits=True):
    blob_meta = _status_blob_meta(pull)
    if pull["headRefOid"] != request["expected_head"] or pull["baseRefName"] != request["expected_base_ref"]:
        if not request["admitted"]:
            return {"status": "not admitted", "reason": "PR head or target changed", "range_changed": True, **blob_meta}
        return {"status": "removed", "reason": "PR head or target changed", **blob_meta}
    if pull["merged"]:
        return {"status": "merged", "sha": pull["mergeCommit"]["oid"], **blob_meta}
    if pull["mergeQueueEntry"]:
        return {"status": "pending", "enqueued_at": pull["mergeQueueEntry"].get("enqueuedAt"), **blob_meta}
    if not request["admitted"]:
        nodes, cursors = [], set()
        contexts = _check_contexts(pull) if require_commits else None
        while contexts is not None:
            page = contexts.get("pageInfo")
            if not isinstance(page, dict) or not isinstance(page.get("hasNextPage"), bool):
                raise ValueError("GitHub returned incomplete required check pagination")
            nodes.extend(contexts["nodes"])
            if not page["hasNextPage"]:
                break
            cursor = page.get("endCursor")
            if not cursor or cursor in cursors:
                raise ValueError("GitHub returned an invalid required check cursor")
            cursors.add(cursor)
            other = next_page(cursor)
            if (other["headRefOid"], other["baseRefName"]) != (pull["headRefOid"], pull["baseRefName"]):
                return {"status": "not admitted", "reason": "PR head or target changed", "range_changed": True, **blob_meta}
            other_meta = _status_blob_meta(other)
            if blob_meta and (other_meta != blob_meta or (
                "policy_blob_present" in blob_meta and (
                    not other_meta.get("policy_blob_present")
                    or not _landing_base.valid_policy_blob_oid(other_meta.get("policy_blob_oid"))))):
                raise LandingRetry("forge base, policy blob, or linked issues changed while reading required checks")
            if other["merged"] or other["mergeQueueEntry"]:
                return _queue_status(other, request, next_page)
            contexts = _check_contexts(other)
            if contexts is None:
                raise ValueError("GitHub returned incomplete required check pagination")
        normalized = _normalize_checks(nodes, require_is_required=require_commits)
        if require_commits and any(not isinstance(check.get("required"), bool) for check in normalized):
            raise UnknownRequiredChecks("GitHub required checks are unknown: check is missing boolean isRequired")
        pending = [check["name"] for check in normalized if check.get("required") and check["status"] == "pending"]
        failed = [check["name"] for check in normalized if check.get("required") and check["status"] == "failed"]
        state = _forge_message(pull.get("mergeStateStatus")) or "unknown"
        return {"status": "not admitted", "reason": f"no queue entry (merge state {state})",
                "pending_checks": pending, "failed_checks": failed, **blob_meta}
    events = pull["timelineItems"]["nodes"]
    admitted = request.get("enqueued_at")
    reason = None
    if events and isinstance(admitted, str) and events[-1]["createdAt"] > admitted:
        reason = events[-1]["reason"]
    return {"status": "removed", "reason": reason or "no queue entry and GitHub supplied no reason", **blob_meta}
