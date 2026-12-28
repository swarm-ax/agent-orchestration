"""Select the merge queue that guards the default branch and land one pull request through ao-land-queue."""

from pathlib import Path
import re
import shlex

from .repo_common import sh
from .repo_policy import _parse_fields
from .repo_versions import git_output, is_ancestor

NATIVE_QUEUE = "native"
LAND_QUEUE = "ao-land-queue"
LAND_CLI = "engine/tooling/land-queue/cli.ts"
LAND_LABELS = {"land", "land-urgent"}
LAND_COMMAND = re.compile(re.escape(LAND_CLI) + r"\s+enqueue(?![\w-])")
HEAD_MARKER = re.compile(r"<!--\s*ao-land-head\b.*?(?:-->|\Z)", re.S)
POLICY_FILES = (".agents/orchestration.md", "AGENTS.md")
MARKDOWN_TOKEN = re.compile(
    r"^ {0,3}(?P<fence>`{3,}(?=[^`\n]*$)|~{3,})|(?P<block>^ {0,3}<!--)|(?P<ticks>`+)|(?P<inline><!--)|\\[\\`<]", re.M)
PARAGRAPH_END = re.compile(
    r"\n(?:[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]|$)| {0,3}(?:#{1,6}[ \t]|>|[-=]+[ \t]*$|~{3}|`{3,}[^`\n]*$))|\Z", re.M)
LAND_QUERY = """query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) {
  pullRequest(number:$number) { body labels(first:100) { nodes { name } }
    comments(last:100) { nodes { body author { __typename } } } } } }"""


class LandQueueEjected(ValueError):
    """The pull request left ao-land-queue without landing."""


def visible_markdown(text):
    """`text` without fenced blocks and HTML comments; each code span becomes one line between single backticks.

    A code span or an inline comment ends with its paragraph: at a blank line, list item, heading, quote or fence.
    """
    text = text.replace("\r\n", "\n")
    out, pos = [], 0
    while token := MARKDOWN_TOKEN.search(text, pos):
        out.append(text[pos:token.start()])
        pos = token.end()
        if fence := token["fence"]:
            close = re.compile(rf"^ {{0,3}}{fence[0]}{{{len(fence)},}}[ \t]*$", re.M).search(text, pos)
            pos = close.end() if close else len(text)
        elif token["block"]:
            close = re.compile(r"-?>[^\n]*|.*?-->[^\n]*", re.S).match(text, pos)
            pos = close.end() if close else len(text)
        else:
            end = PARAGRAPH_END.search(text, pos).start()
            if ticks := token["ticks"]:
                close = re.compile(rf"(?<!`)`{{{len(ticks)}}}(?!`)").search(text, pos, end)
                out.append("`" + text[pos:close.start()].replace("\n", " ") + "`" if close else "`")
            else:
                close = token["inline"] and re.compile(r"-?>|.*?-->", re.S).match(text, pos, end)
                out.append("" if close else token[0])
            pos = close.end() if close else pos
    return "".join(out) + text[pos:]


def land_queue_declared(root, run, branch):
    """True when a policy file on the fetched default branch declares `- Land:` with the ao-land-queue enqueue command."""
    ref = f"refs/remotes/origin/{branch}"
    for path in git_output(root, run, "ls-tree", "--name-only", ref, "--", *POLICY_FILES).splitlines():
        fields, invalid = _parse_fields(visible_markdown(git_output(root, run, "show", f"{ref}:{path}")).splitlines())
        if "Land" in invalid:
            raise ValueError(f"ambiguous Land policy in {path}; action: declare `- Land:` once, with a value")
        if LAND_COMMAND.search(fields.get("Land", "")):
            return True
    return False


def select_queue(root, run, branch, native):
    """The active queue, native first; None keeps the caller's queue-less path."""
    if native:
        return NATIVE_QUEUE
    return LAND_QUEUE if land_queue_declared(root, run, branch) else None


def engine_node(root):
    """The engine's pinned Node when installed, else the one on PATH."""
    node = Path(root, "engine/node_modules/.bin/node")
    return str(node) if node.is_file() else "node"


def land_fields(root, run, state, url):
    """The body, labels and comments that ao-land-queue keeps its state in."""
    from .repo_release import release_graphql

    owner, name, number = *state["repo"].split("/"), int(url.rsplit("/", 1)[1])
    return release_graphql(root, run, LAND_QUERY, owner=owner, name=name, number=number)["repository"]["pullRequest"]


def labelled_to_land(pr):
    return any(label["name"].lower() in LAND_LABELS for label in pr["labels"]["nodes"])


def marked_to_land(pr, head):
    """True when the body has one head marker and it names this head, as the queue's own admission requires."""
    return HEAD_MARKER.findall(pr["body"] or "") == [f"<!-- ao-land-head: {head} -->"]


def queue_detail(pr):
    """The latest failure the queue's bot reported, on one line, or ""; other authors are ignored."""
    for comment in reversed((pr.get("comments") or {}).get("nodes") or []):
        comment = comment if isinstance(comment, dict) else {}
        body = comment.get("body") or ""
        if (comment.get("author") or {}).get("__typename") == "Bot" and "<!-- ao-land-failure:" in body:
            return ": " + " ".join(re.sub(r"<!--|-->", " ", body).split())[:300]
    return ""


def land_queue_step(root, run, state, pr, active, admitted):
    """Advance one poll of an open pull request; return its status.

    The queue may drop the label before GitHub reports the merge, so a head already on the default branch has landed.
    Without a label, an admission seen by this process or a bot failure comment means an ejection. A head marker alone
    does not: the CLI writes it before the label, so an interrupted call is repeated. GITHUB_REPOSITORY binds the CLI to
    this pull request, and it gets the network timeout that `run_release_command` gives only to gh and git.
    """
    from .repo_release import RELEASE_NETWORK_TIMEOUT, fetch_release_base, run_release_command

    url, head = active["url"], active["sha"]
    labelled = labelled_to_land(pr)
    if labelled and marked_to_land(pr, head):
        return f"queued in {LAND_QUEUE}"
    if is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
        return "landed; awaiting GitHub's merge status"
    command = ["env", f"GITHUB_REPOSITORY={state['repo']}", engine_node(root), LAND_CLI, "enqueue",
               url.rsplit("/", 1)[1], "--head", head]
    detail = queue_detail(pr)
    if not labelled and (admitted or detail):
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{detail}; "
                               f"action: fix the cause and run {shlex.join(command)}")
    rc, output = (sh(command, root, timeout=RELEASE_NETWORK_TIMEOUT) if run is run_release_command
                  else run(command, root))
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"
