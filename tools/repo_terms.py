"""Private-term and skill-version helpers of the repository checks.

Same rules as skills/agent-orchestration/scripts/orch_private_terms.py and orch_policy_version.py, kept here
so the checks do not import the skill's scripts; tests/test_repo_decoupled.py holds the two to the same
answers while both exist.
"""

import os
import re

_VERSION = re.compile(r"\.".join(["(0|[1-9][0-9]*)"] * 3))


def load_terms(terms_file=None):
    """Read case-folded terms, raising FileNotFoundError when no list exists."""
    if terms_file is None:
        terms_file = os.environ.get("AO_PRIVATE_TERMS") or "~/.config/agent-orchestration/private-terms.txt"
        terms_file = os.path.expanduser(terms_file)
    with open(terms_file, encoding="utf-8-sig") as lines:
        return {line.casefold() for line in map(str.strip, lines) if line and not line.startswith("#")}


def contains_term(text, terms):
    folded = text.casefold()
    return any(term in folded for term in terms)


def installed_version(value):
    """Compare canonical components by digit count, then lexicographically."""
    match = _VERSION.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    return tuple((len(part), part) for part in match.groups())


def minimum_version(value):
    """Return a numeric minimum, or None for a malformed policy value."""
    return installed_version(value[2:]) if isinstance(value, str) and value.startswith(">=") else None
