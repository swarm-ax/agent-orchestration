import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  build,
  c,
  checkout,
  d,
  git,
  normalize,
  play,
  runCases,
  sel,
  tree,
  type Box,
  type Case,
} from "../commands/ledger/harness.process.test.ts";
import { pythonRegex } from "../parity/regex.ts";

// A `harnesses:` section is read natively: the calling harness's preferences and pool overrides
// apply, and ledger storage settings stay the unscoped file's.
const T3 = () => ({ T3CODE_THREAD_ID: "t-1" });
const row = (extra: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", event: "select", repo: "r", ...extra }) + "\n";
const LEDGER = row({
  ref: "PR-1",
  role: "implementer",
  provider: "codex",
  model: "m",
  effort: "low",
});
const assets = (...lines: string[]): string => lines.join("\n") + "\n";
const OVERRIDE = assets(
  "providers:",
  "  - id: codex",
  "harnesses:",
  "  t3:",
  "    providers:",
  "      codex: {service_tier: default}",
);
const FAST = OVERRIDE.replace(
  "service_tier: default",
  "service_tier: fast, effort_key: reasoningEffort",
);
const scoped = (preferences: string, name = "t3"): string =>
  assets("harnesses:", `  ${name}:`, `    preferences: ${preferences}`);
const host = (content: string, ledger = LEDGER): Partial<Case> => ({
  home: { "assets.yaml": content, "ledger.jsonl": ledger },
  env: T3,
});
const HISTORY = ["history"];
const CHECK = ["ledger-check", "--now", "2026-01-02T00:00:00+00:00"];

await runCases([
  c("history reads a harness pool override", [HISTORY], host(OVERRIDE)),
  c(
    "history by model reads a harness pool override",
    [["history", "--by", "model,effort", "--role", "implementer"]],
    host(OVERRIDE),
  ),
  c(
    "pacing reads a harness pool override",
    [["history", "--pacing", "--now", "2026-01-02T00:00:00+00:00"]],
    host(OVERRIDE),
  ),
  d("history defers a fast pool override, as for a fast base pool", [HISTORY], host(FAST)),
  c("select logs under a harness pool override", [sel({ provider: "codex" })], host(FAST, "")),
  c("ledger-check ignores an empty section", [CHECK], host("harnesses: {}\n")),
  c(
    "ledger-check reads the calling harness's preferences",
    [CHECK],
    host(scoped("{receipts: {ttl_hours: 1}}")),
  ),
  c(
    "ledger-check ignores another harness",
    [CHECK],
    host(scoped("{board: {language: en}}", "codex")),
  ),
  c("ledger-check scopes by an overlay repository alias", [[...CHECK, "--repo", "old"]], {
    ...host(scoped("{ledger: {repo_aliases: {old: r}}}")),
    work: {},
  }),
  d(
    "ledger-check still defers an overlay daily setting it does not model",
    [CHECK],
    host(scoped("{ledger: {daily_timezone: UTC}}")),
  ),
  c(
    "ledger-check keeps rotation from the unscoped file",
    [CHECK],
    host(scoped("{ledger: {rotate_bytes: 1}}")),
  ),
]);

// Every value Python reads as empty, in each field that decides an answer: the port answers as
// Python does, or defers with the sandbox untouched.
const EMPTY = ["null", "0", "0.0", '""', "[]", "{}", "false"];
const stamp = pythonRegex(String.raw`"ts": ?"[^"]*"`, "g");
const stamps = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(normalize(files)).map(([name, body]) => [
      name,
      body.replaceAll(stamp, '"ts":"<ts>"'),
    ]),
  );
let answered = 0;
async function sameOrDefers(spec: Case): Promise<void> {
  await test(spec.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-overlay-"));
    const at = join(dir, "box");
    try {
      const port = play(spec, at, true);
      if (port.results.some((outcome) => outcome.stdout === "defer")) {
        build(spec, at);
        assert.deepEqual(tree(at), port.files, "a defer must not write");
        return;
      }
      answered++;
      const python = play(spec, at, false);
      assert.deepEqual(port.results, python.results);
      assert.deepEqual(stamps(port.files), stamps(python.files));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

const receipt = JSON.stringify({
  STATUS: "BLOCKED",
  PR: null,
  HEAD: null,
  CHECKS: "passed",
  OBSTACLES: ["need input"],
  VERIFICATION: [],
  SUMMARY: "waiting",
});
const intake: Partial<Case> = {
  work: { "r.md": `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${receipt}\n\`\`\`\n` },
  setup: (box: Box) => {
    checkout(box);
    git(box, "remote", "add", "origin", "git@github.com:o/proj.git");
  },
};
// Python bounds these integers at 2**31 - 1; past it the default 24 hour window drops the select.
const TWO_DAYS_OLD = row({
  ref: "task-1",
  repo: "proj",
  role: "implementer",
  provider: "codex",
  model: "m",
  effort: "low",
});
await runCases(
  ["2147483647", "2147483648"].map((hours) =>
    c(
      `an early-handback window of ${hours} hours`,
      [["handback", "--ref", "task-1", "--report", "r.md", "--now", "2026-01-03T00:00:00+00:00"]],
      {
        ...intake,
        work: { "r.md": "STATUS: INCOMPLETE\n" },
        ...host(
          scoped(`{select: {early_handback_window_hours: ${hours}, early_handback_limit: 0}}`),
          TWO_DAYS_OLD,
        ),
      },
    ),
  ),
);

const REPORT = ["handback", "--ref", "task-1", "--report", "r.md"];
const FIELDS = [
  "handback: {auto_classify: V}",
  "handback: V",
  "select: {early_handback_window_hours: V}",
  "select: {early_handback_limit: V}",
  "select: V",
  "receipts: {ttl_hours: V}",
  "usage: {flag_unapproved_fast: V}",
  "ledger: {repo_aliases: V}",
  "ledger: V",
];
for (const value of EMPTY) {
  for (const field of FIELDS) {
    const preferences = `{${field.replace("V", value)}}`;
    await sameOrDefers({
      name: `intake, ${preferences}`,
      runs: [REPORT],
      ...intake,
      ...host(scoped(preferences), ""),
    });
    await sameOrDefers({
      name: `history, ${preferences}`,
      runs: [HISTORY],
      ...host(scoped(preferences)),
    });
    await sameOrDefers({
      name: `ledger-check, ${preferences}`,
      runs: [CHECK],
      ...host(scoped(preferences)),
    });
  }
  for (const [label, content] of [
    ["harnesses", `harnesses: ${value}\n`],
    ["a harness", `harnesses: {t3: ${value}}\n`],
    ["preferences", scoped(value)],
    ["pool overrides", `harnesses: {t3: {providers: ${value}}}\n`],
  ] as const)
    await sameOrDefers({
      name: `history, empty ${label} ${value}`,
      runs: [HISTORY],
      ...host(content),
    });
}
await test("the empty-value matrix is mostly answered natively", () => {
  assert.ok(answered > 100, String(answered));
});
