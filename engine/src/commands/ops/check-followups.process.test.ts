// Differential parity of a host's `followups` and `ledger.repo_aliases` against the real Python
// `check`: accepted assets print Python's bytes and stay unchanged; others defer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runOpsCommand } from "./entry.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts", import.meta.url).pathname;

const BATCH = `
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch
out = []
for path in json.load(sys.stdin):
    sys.argv = ["orch.py", "check", "--assets", path]
    text, errors = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(text), contextlib.redirect_stderr(errors):
        try:
            code = orch.main()
        except SystemExit as exit:
            code = exit.code
        except Exception as error:
            code = type(error).__name__
    out.append([code or 0, text.getvalue(), errors.getvalue()])
print(json.dumps(out))
`;

type Case = { name: string; body: string; accepted: boolean; reported?: boolean };

const ok = (name: string, body: string): Case => ({ name, body, accepted: true });
/** Python prints something for it, so a `handled` clean verdict would be wrong. */
const bad = (name: string, body: string): Case => ({
  name,
  body,
  accepted: false,
  reported: true,
});
/** Python may stay silent; the port does not model it. */
const left = (name: string, body: string): Case => ({ name, body, accepted: false });

const followups = (...rows: string[]): string =>
  `followups:\n${rows.map((row) => `  - ${row}\n`).join("")}`;
const entry = (extra: string): string =>
  followups(`{kind: resume, ref: 'PR #1', needs: any${extra === "" ? "" : `, ${extra}`}}`);
const needs = (value: string): string => followups(`{kind: ui-review, ref: a, needs: '${value}'}`);
const aliases = (map: string): string => `preferences:\n  ledger:\n    repo_aliases: ${map}\n`;

const cases: Case[] = [
  ok("no followups", "followups:\n"),
  ok("an empty list", "followups: []\n"),
  ok(
    "the block style a host writes",
    [
      "followups:",
      "  - kind: preferred-review",
      '    ref: "PR #42"',
      '    needs: "!anthropic/t3"',
      "    recorded_at: 2026-12-01T10:00:00-05:00",
      "  - kind: resume",
      "    ref: item-3",
      "    needs: provider:claude/claude-opus-5-5",
      "    after: 2026-12-02T10:00:00+00:00",
      "    on_recovery: true",
      "    recorded_at: 2026-12-01T10:00:00.123456+00:00",
      "    seen_at: 2026-12-01T10:00:00Z",
      "    fail_on_low: false",
      "    thread: whatever",
      "",
    ].join("\n"),
  ),
  ok("provider with a group", needs("provider:codex/weekly/T3")),
  ok("a model need", needs("claude-opus-5-5")),
  ok("any case of a bang need", needs("!OpenAI/T1")),
  ok("an entry's other keys are unread", entry("after: soon, note: x")),
  bad("followups that are not a list", "followups: {}\n"),
  bad("followups that are text", "followups: later\n"),
  bad("an entry that is not a map", followups("later")),
  bad("no kind", followups("{ref: a, needs: any}")),
  bad("an unknown kind", followups("{kind: review, ref: a, needs: any}")),
  bad("no ref", followups("{kind: resume, needs: any}")),
  bad("an empty ref", followups("{kind: resume, ref: '', needs: any}")),
  left("a numeric ref", followups("{kind: resume, ref: 12, needs: any}")),
  bad("no needs", followups("{kind: resume, ref: a}")),
  left("a numeric need", followups("{kind: resume, ref: a, needs: 5}")),
  bad("a short provider need", needs("provider:claude")),
  bad("a long provider need", needs("provider:a/b/c/d")),
  bad("an unknown family", needs("!nobody/T3")),
  bad("an unknown tier", needs("!anthropic/T9")),
  bad("a missing tier", needs("!anthropic")),
  bad("a time without an offset", entry("recorded_at: '2026-12-01T10:00:00'")),
  bad("a date that does not exist", entry("recorded_at: '2026-02-30T10:00:00Z'")),
  bad("a seen time that is not a time", entry("seen_at: later")),
  bad("an empty recorded time", entry("recorded_at: null")),
  bad("a date only", entry("recorded_at: 2026-12-01")),
  left("a spaced time", entry("recorded_at: '2026-12-01 10:00:00+00:00'")),
  bad("a recovery flag that is text", entry("on_recovery: 'true'")),
  bad("a capitalized flag", entry("fail_on_low: True")),
  ok("no aliases", aliases("{}")),
  ok("aliases that are null", aliases("")),
  ok("aliases", aliases("{t3-abc123: app, app-wt: app, old.name: new_name}")),
  ok("a chain", aliases("{a: b, b: c}")),
  bad("an alias cycle", aliases("{a: b, b: a}")),
  bad("a self alias", aliases("{a: a}")),
  bad("aliases that are not a map", aliases("[a]")),
  bad("an alias to a number", aliases("{a: 1}")),
  bad("an alias to unknown", aliases("{a: unknown}")),
  bad("an alias to a parent", aliases("{a: '..'}")),
  left("a path alias", aliases("{'/x/a': b}")),
  left("a path target", aliases("{a: '/x/b'}")),
  ok(
    "both together",
    `${aliases("{t3-abc123: app}")}${entry("recorded_at: 2026-12-01T10:00:00+00:00")}`,
  ),
];

await test("a host's follow-ups and repo aliases answer as Python or defer", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-followups-"));
  try {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const paths = cases.map((spec, at) => {
      const path = join(dir, `${at}.yaml`);
      writeFileSync(path, spec.body);
      return path;
    });
    const python = spawnSync("python3", ["-I", "-c", BATCH, scripts], {
      cwd,
      env,
      input: JSON.stringify(paths),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(python.status, 0, python.stderr);
    const answers = JSON.parse(python.stdout) as [unknown, string, string][];
    for (const [at, spec] of cases.entries()) {
      const path = paths[at] ?? "";
      const port = runOpsCommand("check", ["--assets", path], { cwd, env });
      const [exitCode, stdout, stderr] = answers[at] ?? [-1, "", ""];
      const clean = exitCode === 0 && stdout === "ok: catalog and assets valid\n" && stderr === "";
      if (spec.accepted) {
        assert.ok(clean, `${spec.name}: Python ${String(exitCode)} ${stdout}${stderr}`);
        assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr }, spec.name);
      } else {
        assert.equal(port.status, "defer", `${spec.name}: ${JSON.stringify(port)}`);
        assert.equal(clean, spec.reported !== true, `${spec.name}: Python ${stdout}${stderr}`);
      }
      assert.equal(readFileSync(path, "utf8"), spec.body, spec.name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
