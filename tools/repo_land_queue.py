"""Select the merge queue that guards the default branch and land one pull request through ao-land-queue."""

from itertools import takewhile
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
MARKDOWN_BLOCK = re.compile(
    r" {0,3}(?:(?P<rule>([-*_])(?: *\2){2,}$|#{1,6}(?: |$))|(?P<fence>`{3,}(?=[^`]*$)|~{3,})|(?P<html><!--)"
    r"|(?P<quote>> ?)|(?P<item>(?:[-*+]|(?P<number>\d{1,9})[.)])(?: {1,4}(?=[^ ])| |$)))")
MARKDOWN_INLINE = re.compile(
    r"\\[\\`<]|(?P<ticks>`+)(?!`)(?:(?P<code>.*?)(?<!`)(?P=ticks)(?!`))?|(?P<comment><!--(?:-?>|.*?-->))", re.S)
LAND_QUERY = """query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) {
  pullRequest(number:$number) { body labels(first:100) { nodes { name } }
    comments(last:100) { nodes { body author { __typename } } } } } }"""


class LandQueueEjected(ValueError):
    """The pull request left ao-land-queue without landing."""


def _visible_inline(match):
    if match["ticks"]:
        return "`" if match["code"] is None else "`" + match["code"].replace("\n", " ") + "`"
    return "" if match["comment"] else match[0]


def _starts_in_code(paragraph, following):
    """True when a code span opened in `paragraph` closes in the lines `following` it, before another block starts."""
    before = "\n".join(paragraph) + "\n"
    after = takewhile(lambda line: line.strip() and (MARKDOWN_BLOCK.match(line) or {"html": True})["html"], following)
    return any(span["code"] and span.start() < len(before) < span.end()
               for span in MARKDOWN_INLINE.finditer(before + "\n".join(after)))


def visible_markdown(text):
    """`text` without code blocks and HTML comments; each code span becomes one line between single backticks.

    `containers` holds the open list items, as their content width, and the open quotes, as 0. `leaf` is the open block:
    "text" for a paragraph, "empty" for an item without content, or the pattern that closes a fence or a comment.
    """
    lines = [line.rstrip() for line in re.sub(r"\r\n?", "\n", text).expandtabs(4).split("\n")] + [""]
    out, paragraph, containers, leaf = [], [], [], None
    for index, line in enumerate(lines):
        rest, depth = line, 0
        for width in containers:
            prefix = re.match(f" {{{width}}}|$" if width else " {0,3}> ?", rest)
            if not prefix:
                break
            rest, depth = rest[prefix.end():], depth + 1
        inside, block = depth == len(containers), MARKDOWN_BLOCK.match(rest)
        if inside and isinstance(leaf, re.Pattern):
            leaf = None if leaf.search(rest) else leaf
            continue
        if leaf == "text" and rest and (not block or inside and (
            block["html"] and _starts_in_code(paragraph, lines[index:])
            or block["item"] and (block.end() == len(rest) or int(block["number"] or 1) != 1)
        )):
            paragraph.append(line)
            leaf = None if inside and re.fullmatch(" {0,3}(?:=+|-+)", rest) else leaf
            continue
        out.append(MARKDOWN_INLINE.sub(_visible_inline, "\n".join(paragraph)) + "\n")
        del containers[depth - (inside and leaf == "empty" and not rest):]
        paragraph, leaf = [], None
        while block and (block["quote"] or block["item"]):
            containers.append(0 if block["quote"] else block.end() + (block.end() == len(rest)))
            rest, leaf = rest[block.end():], "empty" if block["item"] else None
            block = MARKDOWN_BLOCK.match(rest)
        if block and block["fence"]:
            leaf = re.compile(rf"^ {{0,3}}{block['fence'][0]}{{{len(block['fence'])},}}$")
        elif block and block["html"]:
            leaf = None if "-->" in rest else re.compile("-->")
        elif rest:
            paragraph, leaf = ([], None) if rest.startswith("    ") else ([line], None if block else "text")
    return "\n".join(out)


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
    pr = release_graphql(root, run, LAND_QUERY, owner=owner, name=name, number=number)["repository"]["pullRequest"]
    if not isinstance(pr, dict):
        raise ValueError(f"GitHub cannot find pull request {url}; action: retry the release")
    return pr


def _nodes(pr, field):
    """The nodes of a connection, or None when GitHub left it null; any other shape fails closed."""
    value = pr.get(field) if isinstance(pr, dict) else pr
    nodes = value.get("nodes") if isinstance(value, dict) else value
    if not isinstance(pr, dict) or nodes is not None and not (isinstance(value, dict) and isinstance(nodes, list)):
        raise ValueError(f"GitHub returned malformed pull request {field}; action: retry the release")
    return nodes


def labelled_to_land(pr):
    labels = _nodes(pr, "labels")
    if labels is None or not all(isinstance(label, dict) and isinstance(label.get("name"), str) for label in labels):
        raise ValueError("GitHub returned malformed pull request labels; action: retry the release")
    return any(label["name"].lower() in LAND_LABELS for label in labels)


def marked_to_land(pr, head):
    """True when the body has one head marker and it names this head, as the queue's own admission requires."""
    return HEAD_MARKER.findall(pr["body"] or "") == [f"<!-- ao-land-head: {head} -->"]


def queue_detail(pr, number, head):
    """The latest failure the queue's bot reported for this pull request and head, on one line, or ""."""
    marker = re.compile(rf"<!--\s*ao-land-failure:\s*{number}:{re.escape(head)}:\S+\s*-->")
    for comment in reversed(_nodes(pr, "comments") or []):
        comment = comment if isinstance(comment, dict) else {}
        author, body = comment.get("author"), comment.get("body")
        if (isinstance(author, dict) and author.get("__typename") == "Bot"
                and isinstance(body, str) and marker.search(body)):
            return ": " + " ".join(re.sub(r"<!--|-->", " ", body).split())[:300]
    return ""


def land_queue_step(root, run, state, pr, active, admitted):
    """Advance one poll of an open pull request; return its status.

    The queue may drop the label before GitHub reports the merge, so a head already on the default branch has landed.
    Without a label, an admission seen by this process or a bot failure comment for this head means an ejection. A head
    marker alone does not: the CLI writes it before the label, so an interrupted call is repeated. GITHUB_REPOSITORY
    binds the CLI to this pull request, and it gets the network timeout that `run_release_command` gives only to gh and
    git.
    """
    from .repo_release import RELEASE_NETWORK_TIMEOUT, fetch_release_base, run_release_command

    url, head = active["url"], active["sha"]
    number = url.rsplit("/", 1)[1]
    labelled = labelled_to_land(pr)
    if labelled and marked_to_land(pr, head):
        return f"queued in {LAND_QUEUE}"
    if is_ancestor(root, run, head, fetch_release_base(root, run, state["branch"])):
        return "landed; awaiting GitHub's merge status"
    command = ["env", f"GITHUB_REPOSITORY={state['repo']}", engine_node(root), LAND_CLI, "enqueue", number,
               "--head", head]
    detail = queue_detail(pr, number, head)
    if not labelled and (admitted or detail):
        raise LandQueueEjected(f"{url} was ejected from {LAND_QUEUE} at {head}{detail}; "
                               f"action: fix the cause and run {shlex.join(command)}")
    rc, output = (sh(command, root, timeout=RELEASE_NETWORK_TIMEOUT) if run is run_release_command
                  else run(command, root))
    if rc:
        raise ValueError(f"{LAND_CLI} enqueue failed for {url} (exit {rc}): {output.strip()[:300]}")
    return f"queued in {LAND_QUEUE}"
