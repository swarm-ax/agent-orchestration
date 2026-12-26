import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { hasProvenArgparseError } from "./bridge-argparse.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const SIBLING_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: claude_extra
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: codex
    status: ok
    probe: { kind: codex }
    models: [gpt-6-2-sol]
`;

const PY_CORPUS = `
import io, json, sys, contextlib
sys.path.insert(0, sys.argv[1])
import orch as orch_core, orch_cli
ap = orch_cli.build_parser(orch_core)
cwd, spec_file = sys.argv[2], sys.argv[3]
AV = ["--available", "claude:claude-opus-5-5"]
BASES = {
    "select": ["select", *AV],
    "launch": ["launch", *AV, spec_file],
    "escalate": ["escalate", "--role", "implementer", "--ref", "item-1", "--current", "claude:claude-opus-5-5@low", "--cause", "status", *AV],
    "land-check": ["land-check", "--ref", "item-1", "--risk", "low", *AV],
}
cases = []
def sample(act):
    if act.choices:
        return str(list(act.choices)[0])
    if act.type is int:
        return "1"
    if act.dest == "repo":
        return cwd
    if act.dest == "ref":
        return "https://github.com/org/repo/pull/1"
    if act.dest == "available":
        return "claude:claude-opus-5-5"
    return "val"

for cmd, base in BASES.items():
    p = ap._command_parsers[cmd]
    for act in p._actions:
        if not act.option_strings:
            continue
        opt = act.option_strings[0]
        bridge = act.dest not in ("help", "override", "check_brief", "assets")
        uniq = None
        for k in range(3, len(opt)):
            pref = opt[:k]
            ms = p._get_option_tuples(pref)
            if len(ms) == 1 and ms[0][0] is act:
                uniq = pref
                break
        if act.dest == "help":
            cases.append((f"{cmd} -h", [*base, "-h"], "help", False))
            cases.append((f"{cmd} --help", [*base, "--help"], "help", False))
            cases.append((f"{cmd} --bogus --help", [*base, "--bogus", "--help"], "help", False))
            cases.append((f"{cmd} -h=1", [*base, "-h=1"], "f1", False))
            continue
        if act.nargs == 0:
            cases.append((f"{cmd} {opt}", [*base, opt], "valid", bridge))
            cases.append((f"{cmd} {opt}=1", [*base, f"{opt}=1"], "f1", bridge))
            if uniq:
                cases.append((f"{cmd} uniq {uniq}", [*base, uniq], "valid", bridge))
        elif act.nargs == "?":
            cases.append((f"{cmd} {opt} bare", [*base, opt], "valid", bridge))
            cases.append((f"{cmd} {opt} val", [*base, opt, "reason"], "valid", bridge))
            cases.append((f"{cmd} {opt}=-1", [*base, f"{opt}=-1"], "valid", bridge))
            if uniq:
                cases.append((f"{cmd} uniq {uniq}", [*base, uniq], "valid", bridge))
        elif act.nargs == "+":
            cases.append((f"{cmd} {opt} 2vals", [*base, opt, "a", "b"], "valid", bridge))
            cases.append((f"{cmd} {opt} neg", [*base, opt, "-1"], "valid", bridge))
            cases.append((f"{cmd} {opt} missing", [*base, opt], "f1", bridge))
            cases.append((f"{cmd} {opt} opt", [*base, opt, "-x"], "f1", bridge))
        else:
            v = sample(act)
            cases.append((f"{cmd} {opt}", [*base, opt, v], "valid", bridge))
            cases.append((f"{cmd} {opt}=v", [*base, f"{opt}={v}"], "valid", bridge))
            cases.append((f"{cmd} {opt} repeated", [*base, opt, v, opt, v], "valid", bridge))
            cases.append((f"{cmd} {opt} missing", [*base, opt], "f1", bridge))
            if uniq:
                cases.append((f"{cmd} uniq {uniq}", [*base, uniq, v], "valid", bridge))
            if act.choices:
                cases.append((f"{cmd} {opt} bad choice", [*base, opt, "nope_bad"], "f1", bridge))
            if act.type is int:
                cases.append((f"{cmd} {opt} bad int", [*base, opt, "abc"], "f1", bridge))
                if not act.choices:
                    cases.append((f"{cmd} {opt} -1", [*base, opt, "-1"], "valid", bridge))
                    cases.append((f"{cmd} {opt} 1_0", [*base, opt, "1_0"], "valid", bridge))
                else:
                    cases.append((f"{cmd} {opt} +0", [*base, opt, "+0"], "valid", bridge))
                    cases.append((f"{cmd} {opt} -0", [*base, opt, "-0"], "valid", bridge))
                    cases.append((f"{cmd} {opt} space", [*base, opt, " 1 "], "valid", bridge))
                    cases.append((f"{cmd} {opt} arabic", [*base, opt, "\\u0661"], "valid", bridge))
                    cases.append((f"{cmd} {opt} oob", [*base, opt, "9"], "f1", bridge))
            elif not act.choices and act.dest not in ("repo", "available"):
                cases.append((f"{cmd} {opt} -1", [*base, opt, "-1"], "valid", bridge))
                cases.append((f"{cmd} {opt} -", [*base, opt, "-"], "valid", bridge))
                cases.append((f"{cmd} {opt} space", [*base, opt, "-a b"], "valid", bridge))
                cases.append((f"{cmd} {opt}=--x", [*base, f"{opt}=--x"], "valid", bridge))
                cases.append((f"{cmd} {opt} -x", [*base, opt, "-x"], "f1", bridge))
    cases.append((f"{cmd} --bogus", [*base, "--bogus"], "f1", True))
    if cmd != "launch":
        cases.append((f"{cmd} -- extra", [*base, "--", "extra"], "f1", True))
        cases.append((f"{cmd} bare --", [*base, "--"], "f1", True))
cases.extend([
    ("launch -- spec", ["launch", *AV, "--", spec_file], "valid", True),
    ("launch --", ["launch", *AV, "--"], "valid", True),
    ("launch -1", ["launch", *AV, "-1"], "valid", True),
    ("launch -- 2pos", ["launch", *AV, "--", "a", "b"], "f1", True),
    ("launch mutex", ["launch", "--print-brief", "--check-brief", spec_file, *AV], "f1", True),
    ("land-check mutex", ["land-check", "--ref", "x", "--risk", "low", "--adapter", "a", "--forge-state", spec_file, *AV], "f1", True),
    ("land-check missing req", ["land-check", "--ref", "x", *AV], "f1", True),
    ("escalate missing req", ["escalate", "--rol", "implementer", "--cur", "a:b@low", "--cau", "status", "--av", "claude:claude-opus-5-5"], "f1", True),
    ("select no-avail --bogus", ["select", "--bogus"], "f1", True),
    ("select no-avail bad choice", ["select", "--complexity", "nope", "--risk", "low"], "f1", True),
    ("select no-avail missing val", ["select", "--role"], "f1", True),
    ("global --harn", ["--harn", "t3", "select", *AV], "valid", True),
    ("global --ha", ["--ha", "t3", "select", *AV], "valid", True),
    ("global --h ambig", ["--h", "t3", "select", *AV], "f1", True),
])
out = []
for label, argv, kind, bridge in cases:
    buf, obuf = io.StringIO(), io.StringIO()
    status = "ok"
    try:
        with contextlib.redirect_stderr(buf), contextlib.redirect_stdout(obuf):
            ap.parse_args(argv)
    except SystemExit as e:
        status = "help" if e.code == 0 else "err"
    except Exception:
        status = "exc"
    out.append([label, argv, kind, bridge, status])
print(json.dumps(out))
`;

void test("differential: orch_cli.build_parser().parse_args over every flag of the four guarded commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-bridge-diff-"));
  try {
    const sib = join(dir, "sibling.yaml");
    const spec = join(dir, "task.launch.yaml");
    writeFileSync(sib, SIBLING_ASSETS, "utf8");
    writeFileSync(spec, "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\n", "utf8");

    const py = spawnSync(
      "python3",
      ["-c", PY_CORPUS, join(REPO_ROOT, "skills/agent-orchestration/scripts"), dir, spec],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(py.status, 0, py.stderr);
    const rows = JSON.parse(py.stdout) as [
      string,
      string[],
      "valid" | "f1" | "help",
      boolean,
      string,
    ][];
    assert.ok(rows.length > 300, `expected >300 generated cases, got ${rows.length}`);

    const sibBytes = Buffer.from(SIBLING_ASSETS, "utf8");
    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: sib,
      AO_ENGINE: "ts",
      T3CODE_THREAD_ID: "t-diff",
    };
    const failures: string[] = [];
    for (const [label, argv, kind, checkBridge, pyStatus] of rows) {
      const head = argv[0] ?? "";
      if (!head.startsWith("-")) {
        const proven = hasProvenArgparseError(head, argv.slice(1), false);
        if ((pyStatus === "ok" || pyStatus === "help") && proven)
          failures.push(`PREDICATE FALSE POSITIVE: ${label} :: ${argv.join(" ")}`);
        if (kind === "f1" && pyStatus === "err" && !proven)
          failures.push(`PREDICATE F1 MISS: ${label} :: ${argv.join(" ")}`);
      }
      if (!checkBridge) continue;
      let errText = "";
      const res = applyDiscoveryBridge(argv, {
        env,
        cwd: dir,
        read: (p) => (p === sib ? sibBytes : undefined),
        stdout: () => {},
        stderr: (s) => {
          errText += s;
        },
      });
      const command = head.startsWith("-") ? argv[2] : head;
      const stderrMatches = command === "select" ? errText === "" : errText.startsWith("note:");
      if (pyStatus === "ok" && (res.status !== "run" || !stderrMatches))
        failures.push(
          `BRIDGE FALSE PASS: ${label} :: ${argv.join(" ")} (status=${res.status}, err=${errText})`,
        );
      if (kind === "f1" && pyStatus === "err" && (res.status !== "run" || errText !== ""))
        failures.push(
          `BRIDGE F1 REGRESSION: ${label} :: ${argv.join(" ")} (status=${res.status}, err=${errText})`,
        );
    }
    assert.deepEqual(
      failures,
      [],
      `Differential failures (${failures.length}):\n${failures.slice(0, 20).join("\n")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
