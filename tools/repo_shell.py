"""Portability checks for the shipped shell entry points."""

import re
from pathlib import Path

SHELL_PATHS = (
    "skills/agent-orchestration/scripts/orch",
    "skills/agent-orchestration/scripts/orch-launcher.sh",
    "engine/npm/bin/orch",
    "engine/tooling/guard/run.sh",
)

BASH4_PATTERNS = (
    (re.compile(r"\b(?:mapfile|readarray)\b"), "mapfile/readarray"),
    (re.compile(r"\bdeclare\s+-[aA]\b"), "declare -A/-a"),
    (re.compile(r"\$\{[^}]*(?:,,|\^\^)"), "case modification expansion"),
    (re.compile(r"(?<!\|)\|&(?!&)"), "|& pipe"),
)


# These check launcher conventions. ShellCheck separately checks shell syntax.
UTILITY_PATTERNS = (
    # Arithmetic expansion already accepts the whitespace in BSD wc output.
    (re.compile(r"(?<!\$\(\()\$\(\s*wc\s+-c\b[^|\n]*\)"),
     "raw wc -c output can contain leading spaces; normalize it in the pipeline"),
    (re.compile(r"\bsed\s+(?:-[^\s]*[irz]|--)"), "GNU sed option; use POSIX sed options"),
    (re.compile(r"\bmktemp\s+(?:-p\b|--|-t\b)"),
     "nonportable mktemp option; pass an explicit path template"),
)
GNU_STAT = re.compile(r"\bstat\s+(?:-c\b|--)")
BARE_HASH_COMMAND = re.compile(r"(?<!command -v )\b(?:sha256sum|shasum)\b")
HASH_FALLBACK = re.compile(
    r"if command -v sha256sum >/dev/null; then\s+sha256sum\s*(?:;|\n)\s*"
    r"else\s+shasum -a 256\s*(?:;|\n)\s*fi"
)


def shell_issues(name: str, text: str) -> list[str]:
    issues: list[str] = []
    # Stack of enclosing scopes: (kind, saved_in_double) for "cmd" | "sub" | "arith".
    stack: list[tuple[str, bool]] = []
    # Stack of active `case` states: dict(in_pat=bool, seen_in=bool, has_lparen=bool)
    cases: list[dict[str, object]] = []
    i = 0
    n = len(text)
    line = 1
    in_single = False
    in_double = False
    at_line_start = True

    shell_rows = set()
    comments = {}
    while i < n:
        ch = text[i]
        if ch == "\n":
            line += 1
            at_line_start = True
            i += 1
            continue
        if not in_single and not in_double and not ch.isspace():
            shell_rows.add(line)
        if in_single:
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            if text[i + 1] == "\n":
                line += 1
            i += 2
            continue
        if in_double:
            if ch == '"':
                in_double = False
                i += 1
                continue
            if ch == "$" and i + 1 < n and text[i + 1] == "(":
                if i + 2 < n and text[i + 2] == "(":
                    stack.append(("arith", True))
                    in_double = False
                    i += 3
                else:
                    stack.append(("cmd", True))
                    in_double = False
                    i += 2
                continue
            i += 1
            continue
        if ch == "'":
            in_single = True
            at_line_start = False
            i += 1
            continue
        if ch == '"':
            in_double = True
            at_line_start = False
            i += 1
            continue
        if ch == "#" and (at_line_start or text[i - 1] in (" ", "\t", ";", "|", "&", "(")):
            end = text.find("\n", i)
            if end == -1:
                end = n
            comments[line] = text[i:end]
            if ")" in comments[line] and any(kind == "cmd" for kind, _ in stack):
                issues.append(f"{name}:{line}: closing parenthesis in comment inside $(...)")
            i = end
            continue
        if ch == "$" and i + 1 < n and text[i + 1] == "(":
            if i + 2 < n and text[i + 2] == "(":
                stack.append(("arith", False))
                i += 3
            else:
                stack.append(("cmd", False))
                i += 2
            at_line_start = False
            continue
        if ch == ";" and i + 1 < n and text[i + 1] == ";":
            i += 2
            if cases and cases[-1]["seen_in"]:
                cases[-1]["in_pat"] = True
            at_line_start = False
            continue
        if ch == "(":
            if cases and cases[-1]["in_pat"]:
                # Parenthesized case pattern `(*...)` — handled when closing `)` arrives.
                cases[-1]["has_lparen"] = True
                i += 1
                continue
            stack.append(("sub", False))
            at_line_start = False
            i += 1
            continue
        if ch == ")":
            if cases and cases[-1]["in_pat"]:
                if not cases[-1]["has_lparen"] and any(k == "cmd" for k, _ in stack):
                    issues.append(f"{name}:{line}: unparenthesized case pattern inside $(...)")
                cases[-1]["in_pat"] = False
                cases[-1]["has_lparen"] = False
                i += 1
                continue
            if stack:
                kind, saved_double = stack.pop()
                if kind == "arith" and i + 1 < n and text[i + 1] == ")":
                    in_double = saved_double
                    i += 2
                    at_line_start = False
                    continue
                in_double = saved_double
            at_line_start = False
            i += 1
            continue
        if ch.isalpha() or ch == "_":
            start = i
            while i < n and (text[i].isalnum() or text[i] == "_"):
                i += 1
            word = text[start:i]
            prev = text[start - 1] if start > 0 else " "
            is_kw = prev in (" ", "\t", "\n", ";", "(", "{", "|", "&")
            # Ignore `word` inside arithmetic expressions.
            if is_kw and word == "case" and not (stack and stack[-1][0] == "arith"):
                cases.append({"seen_in": False, "in_pat": False, "has_lparen": False})
            elif is_kw and word == "in" and cases and not cases[-1]["seen_in"]:
                cases[-1]["seen_in"] = True
                cases[-1]["in_pat"] = True
            elif is_kw and word == "esac" and cases:
                cases.pop()
            at_line_start = False
            continue
        if ch not in (" ", "\t"):
            at_line_start = False
        i += 1

    hash_calls = HASH_FALLBACK.sub(lambda m: "\n" * m[0].count("\n"), text).splitlines()
    for lineno, row in enumerate(text.splitlines(), 1):
        if lineno not in shell_rows or row.lstrip().startswith("#"):
            continue
        comment = comments.get(lineno)
        if comment:
            row = row.removesuffix(comment)
        for pat, label in BASH4_PATTERNS:
            if pat.search(row):
                issues.append(f"{name}:{lineno}: bash 4+ {label}: {row.strip()}")
        for pat, label in UTILITY_PATTERNS:
            if pat.search(row):
                issues.append(f"{name}:{lineno}: {label}")
        if GNU_STAT.search(row) and comment != "# portable-shell: GNU stat branch":
            issues.append(f"{name}:{lineno}: GNU stat option; use a Darwin/BSD branch")
        if lineno <= len(hash_calls) and BARE_HASH_COMMAND.search(hash_calls[lineno - 1].removesuffix(comment or "")):
            issues.append(f"{name}:{lineno}: use the sha256sum command check with a shasum -a 256 fallback")
    return issues



def check_portable_shell(root, report):
    for name in SHELL_PATHS:
        path = Path(root) / name
        if not path.exists():
            continue
        for issue in shell_issues(name, path.read_text(encoding="utf-8")):
            report.error("portable-shell", f"{issue}; action: fix the shell construct and rerun python3 tools/repo.py check")


BAD_SAMPLES = (
    ("inline", "id=$(case $x in a) echo b ;; esac)\n"),
    ("multiline", "id=$(\n  case $x in\n    a) echo b ;;\n  esac\n)\n"),
    ("second-arm", "id=$(\n  case $x in\n    (a) echo 1 ;;\n    b) echo 2 ;;\n  esac\n)\n"),
    ("after-paren-case", "id=$(\n  case $x in (*[!0-9a-f]*) continue ;; esac\n  case $y in foo) echo bad ;; esac\n)\n"),
    ("after-subshell", "id=$(\n  (echo ok)\n  case $y in foo) echo bad ;; esac\n)\n"),
    ("after-quoted-arith", 'id=$(\n  x="$((1+1))"\n  case $y in foo) echo bad ;; esac\n)\n'),
    ("comment", "id=$(echo ok # ) breaks bash 3.2\n)\n"),
    ("wc", 'size="$(wc -c <file)"\n'),
    ("sed", "sed -i 's/a/b/' file\n"),
    ("stat", "stat -c %s file\n"),
    ("mktemp", "mktemp --tmpdir path.XXXXXXXX\n"),
    ("sha256sum", "sha256sum file\n"),
    ("shasum", "shasum -a 256 file\n"),
    ("mktemp prefix", "mktemp -t prefix\n"),
    ("wrong fallback", "if command -v sha256sum >/dev/null; then sha256sum; else sha1sum; fi\n"),
    ("unguarded extra hash", "if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi\nsha256sum <file\n"),
)

GOOD_SAMPLES = (
    ("paren-inline", "id=$(case $x in (a) echo b ;; (c) echo d ;; esac)\n"),
    ("outside-cmd", "case $x in a) echo b ;; esac\n"),
    ("comment outside substitution", "# )\necho ok\n"),
    ("quoted parenthesis", """id=$(printf '%s' '# )')\n"""),
    ("wc normalized", """size=$(wc -c <file | awk '{print $1}')\n"""),
    ("wc arithmetic", 'size=$(($(wc -c <file)))\n'),
    ("sed portable", """sed -n '1p' file\n"""),
    ("bsd stat", """stat -f '%z' file\n"""),
    ("mktemp template", 'mktemp "$dir/file.XXXXXXXX"\n'),
    ("fallback", "if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi\n"),
)


def portable_shell_self_tests():
    for label, sample in BAD_SAMPLES:
        issues = shell_issues(label, sample)
        yield f"portable shell rejects {label}", bool(issues), issues
    for label, sample in GOOD_SAMPLES:
        issues = shell_issues(label, sample)
        yield f"portable shell accepts {label}", not issues, issues
    root = Path(__file__).resolve().parents[1]
    for name in SHELL_PATHS:
        issues = shell_issues(name, (root / name).read_text(encoding="utf-8"))
        yield f"portable shell accepts {name}", not issues, issues
