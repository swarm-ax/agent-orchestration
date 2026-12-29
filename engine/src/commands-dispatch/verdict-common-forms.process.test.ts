import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const noSettings = {
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
};
const boundSelect = (over: Fields = {}): Fields => ({
  event: "select",
  ts: "2026-03-02T11:30:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung: "claude:claude-opus-5-5@high",
  service_tier: "default",
  candidates: ["claude:claude-opus-5-5@high"],
  provider_instance: "claude",
  requested: "claude:claude-opus-5-5@high",
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  verified: true,
  worker_run: "run-1",
  exact_run: true,
  effective: "claude:claude-opus-5-5@high",
  effective_service_tier: "default",
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "2".repeat(32),
  ...over,
});
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const stale = { ts: "2026-03-01T10:00:00+00:00" };
const archive = "ledger.jsonl.archive-0000000000000001";
const codex = (over: Record<string, string | null> = {}): string[] =>
  flags({ "--harness": "codex", ...over });
const t3 = (over: Record<string, string | null> = {}): string[] => flags({ ...over });

function pull({ commit, git }: Checkout): { base: string; head: string } {
  commit("note.txt", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");
  commit("note.txt", "y");
  return { base, head: git("rev-parse", "HEAD") };
}

const range = (() => {
  const folder = mkdtempSync("/tmp/dispatch-common-range-");
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]): string =>
    spawnSync(
      "git",
      ["-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        env,
        encoding: "utf8",
      },
    ).stdout.trim();
  git("init", "-q");
  const commit = (file: string, text: string): void => {
    writeFileSync(join(folder, file), text);
    git("add", file);
    git("commit", "-qm", "c", "--allow-empty");
  };
  try {
    return pull({ work: folder, git, commit });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
})();
const capDecision: Fields = {
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  ...range,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
};

const cases: Case[] = [
  // First check with/without/partial values, with and without harness=t3.
  { name: "first with values (t3)", args: t3() },
  { name: "first with values (codex)", args: codex() },
  { name: "first without values (t3)", args: t3(noSettings) },
  { name: "first without values (codex)", args: codex(noSettings) },
  {
    name: "first partial provider only (t3)",
    args: t3({ "--model": null, "--effort": null, "--service-tier": null }),
  },
  {
    name: "first partial missing tier (t3)",
    args: t3({ "--service-tier": null }),
  },
  {
    name: "first partial missing effort (t3)",
    args: t3({ "--effort": null }),
  },
  {
    name: "first partial missing provider (codex)",
    args: codex({ "--provider": null }),
  },
  {
    name: "first partial unknown and unverified",
    args: t3({ "--model": "unknown", "--effort": "UNVERIFIED" }),
  },
  {
    name: "first executed without model or effort (t3)",
    args: t3({
      "--model": null,
      "--effort": null,
      "--executed-model": "claude-opus-5-5-20260101",
    }),
  },
  {
    name: "first executed satisfies missing model (t3)",
    args: t3({ "--model": null, "--executed-model": "claude-opus-5-5-20260101" }),
  },
  {
    name: "first unverified with null provider_instance",
    args: codex(noSettings),
    ledger: lines(receipt({ provider_instance: null })),
  },
  {
    name: "first unverified with unsafe t3 childRunId",
    args: t3({ ...noSettings, "--worker-run": "/run-1" }),
  },
  {
    name: "first unverified implementer (t3)",
    args: t3(noSettings),
    ledger: lines(imp()),
  },
  {
    name: "first unverified final-review (t3)",
    prepare: (repo) => void pull(repo),
    ledger: lines(receipt({ ...range, review_families: ["claude"] }), ...rounds(3), capDecision),
    args: [...t3({ ...noSettings, "--base": range.base, "--head": range.head }), "--final-review"],
  },
  // Second check (bound receipt) in every combination.
  { name: "second ok after ok (t3)", before: t3(), args: t3() },
  { name: "second ok after ok (codex)", before: codex(), args: codex() },
  { name: "second unverified after ok (t3)", before: t3(), args: t3(noSettings) },
  { name: "second unverified after ok (codex)", before: codex(), args: codex(noSettings) },
  { name: "second ok after unverified (t3)", before: t3(noSettings), args: t3() },
  { name: "second ok after unverified (codex)", before: codex(noSettings), args: codex() },
  {
    name: "second unverified after unverified (t3)",
    before: t3(noSettings),
    args: t3(noSettings),
  },
  {
    name: "second unverified after unverified (codex)",
    before: codex(noSettings),
    args: codex(noSettings),
  },
  {
    name: "second partial after unverified (t3)",
    before: t3(noSettings),
    args: t3({ "--effort": null, "--service-tier": null }),
  },
  {
    name: "second ok omitting worker-run",
    before: t3(),
    args: t3({ "--worker-run": null }),
  },
  {
    name: "second unverified omitting worker-run (t3)",
    before: t3(noSettings),
    args: t3({ ...noSettings, "--worker-run": null }),
  },
  {
    name: "second ok implementer",
    ledger: lines(imp()),
    before: t3(),
    args: t3(),
  },
  {
    name: "second unverified implementer (t3)",
    ledger: lines(imp()),
    before: t3(noSettings),
    args: t3(noSettings),
  },
  {
    name: "second ok on expired receipt",
    ledger: lines(receipt(stale), boundSelect()),
    args: t3(),
  },
  {
    name: "second ok when bound in an archive",
    files: { [archive]: lines(boundSelect()), "ledger.jsonl": lines(receipt(stale)) },
    args: t3(),
  },
  // Still-deferred cases: must leave no byte or lock behind.
  {
    name: "legacy binding without exact_run defers",
    ledger: lines(receipt(), boundSelect({ exact_run: false })),
    defers: true,
  },
  {
    name: "select row without worker_run defers",
    ledger: lines(receipt(), boundSelect({ worker_run: undefined })),
    defers: true,
  },
  {
    name: "duplicate select rows defer",
    ledger: lines(receipt(), boundSelect(), boundSelect({ idempotency_key: "3".repeat(32) })),
    defers: true,
  },
  {
    name: "bound final-review replay defers",
    prepare: (repo) => void pull(repo),
    ledger: lines(
      receipt({ ...range, review_families: ["claude"] }),
      ...rounds(3),
      capDecision,
      boundSelect(range),
    ),
    args: [...t3({ "--base": range.base, "--head": range.head }), "--final-review"],
    defers: true,
  },
  {
    name: "bound worker_run conflict defers",
    ledger: lines(receipt(), boundSelect()),
    args: t3({ "--worker-run": "run-2" }),
    defers: true,
    refused: true,
  },
  {
    name: "bound ref mismatch defers",
    ledger: lines(receipt(), boundSelect({ ref: "github.com/o/r#99" })),
    defers: true,
    refused: true,
  },
  {
    name: "bound repo mismatch defers",
    ledger: lines(receipt(), boundSelect({ repo: "other" })),
    defers: true,
  },
  {
    name: "bound row with ref_shadow defers",
    ledger: lines(
      receipt(),
      boundSelect({ ref_shadow: [{ reader: "cap", current: "distinct", shadow: "unresolved" }] }),
    ),
    defers: true,
  },
  {
    name: "bound with shadowed round defers",
    ledger: lines(
      receipt(),
      boundSelect(),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
    ),
    defers: true,
  },
  {
    name: "unverified with supplied effort mismatch defers",
    args: t3({ "--model": null, "--effort": "low" }),
    defers: true,
    refused: true,
  },
  {
    name: "unverified with fast tier defers",
    args: t3({ "--model": null, "--service-tier": "fast" }),
    defers: true,
    refused: true,
  },
  {
    name: "unverified with avoided model defers",
    args: t3(noSettings),
    files: {
      "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
    },
    defers: true,
    refused: true,
  },
  {
    name: "unverified with emergency model without grant defers",
    args: t3(noSettings),
    ledger: lines(
      receipt({
        rung: "claude:claude-fable-5-2@high",
        candidates: ["claude:claude-fable-5-2@high"],
        score_breakdown: { "claude:claude-fable-5-2@high": { capability: 2.0 } },
      }),
    ),
    files: {
      "assets.yaml": assets.replace("[claude-opus-5-5]", "[claude-opus-5-5, claude-fable-5-2]"),
    },
    defers: true,
    refused: true,
  },
  {
    name: "unverified with metered pool defers",
    args: t3(noSettings),
    files: { "assets.yaml": assets + "    pay_per_use: true\n" },
    defers: true,
    refused: true,
  },
  {
    name: "unbound unverified without worker-run defers",
    args: t3({ ...noSettings, "--worker-run": null }),
    defers: true,
    refused: true,
  },
  {
    name: "unverified with non-ASCII model defers",
    args: t3({ "--model": "m\u00e9", "--effort": null }),
    defers: true,
  },
  {
    name: "unverified with resumed flag",
    args: [...t3(noSettings), "--resumed"],
  },
  {
    name: "unverified with observed flag defers",
    args: [...t3(noSettings), "--observed", "seen.json"],
    files: { "seen.json": "{}" },
    defers: true,
    refused: true,
  },
  // F1: non-canonical rungs keep literal provider/model on `select` when unverified;
  // `dispatch-check` keeps canonical provider.
  {
    name: "F1: dot model id without observed values (t3)",
    args: t3(noSettings),
    ledger: lines(
      receipt({
        rung: "claude:claude-opus-5.5@high",
        candidates: ["claude:claude-opus-5.5@high"],
        score_breakdown: { "claude:claude-opus-5.5@high": { capability: 2.0 } },
      }),
    ),
  },
  {
    name: "F1: dot model id with partial model supplied (t3)",
    args: t3({ "--model": "claude-opus-5.5", "--effort": null, "--service-tier": null }),
    ledger: lines(
      receipt({
        rung: "claude:claude-opus-5.5@high",
        candidates: ["claude:claude-opus-5.5@high"],
        score_breakdown: { "claude:claude-opus-5.5@high": { capability: 2.0 } },
      }),
    ),
  },
  {
    name: "F1: dated snapshot model id without observed values (codex)",
    args: codex(noSettings),
    ledger: lines(
      receipt({
        rung: "claude:claude-opus-5-5-20260101@high",
        candidates: ["claude:claude-opus-5-5-20260101@high"],
        score_breakdown: { "claude:claude-opus-5-5-20260101@high": { capability: 2.0 } },
      }),
    ),
  },
  {
    name: "F1: dated snapshot model id with partial provider supplied (t3)",
    args: t3({ "--model": null, "--effort": null, "--service-tier": null }),
    ledger: lines(
      receipt({
        rung: "claude:claude-opus-5-5-20260101@high",
        candidates: ["claude:claude-opus-5-5-20260101@high"],
        score_breakdown: { "claude:claude-opus-5-5-20260101@high": { capability: 2.0 } },
      }),
    ),
  },
  {
    name: "F1: prefixed model id without observed values (t3)",
    args: t3(noSettings),
    ledger: lines(
      receipt({
        rung: "claude:anthropic/claude-opus-5-5@high",
        candidates: ["claude:anthropic/claude-opus-5-5@high"],
        score_breakdown: { "claude:anthropic/claude-opus-5-5@high": { capability: 2.0 } },
      }),
    ),
  },
  {
    name: "F1: other pool casing without provider_instance or observed values",
    args: t3(noSettings),
    ledger: lines(
      receipt({
        rung: "Claude:claude-opus-5-5@high",
        candidates: ["Claude:claude-opus-5-5@high"],
        score_breakdown: { "Claude:claude-opus-5-5@high": { capability: 2.0 } },
        provider_instance: undefined,
      }),
    ),
  },
  {
    name: "F1: other pool casing with partial provider supplied",
    args: t3({ "--provider": "Claude", "--model": null, "--effort": null, "--service-tier": null }),
    ledger: lines(
      receipt({
        rung: "Claude:claude-opus-5-5@high",
        candidates: ["Claude:claude-opus-5-5@high"],
        score_breakdown: { "Claude:claude-opus-5-5@high": { capability: 2.0 } },
        provider_instance: undefined,
      }),
    ),
  },
  {
    name: "F1: pool alias without provider_instance or observed values",
    args: t3(noSettings),
    files: {
      "assets.yaml": assets + "    aliases: [anthropic]\n",
    },
    ledger: lines(
      receipt({
        rung: "anthropic:claude-opus-5-5@high",
        candidates: ["anthropic:claude-opus-5-5@high"],
        score_breakdown: { "anthropic:claude-opus-5-5@high": { capability: 2.0 } },
        provider_instance: undefined,
      }),
    ),
  },
  // F2: bound receipt carrying `worker` is handled natively with Python parity.
  {
    name: "F2: bound receipt carrying worker with missing values",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound receipt carrying worker with full values",
    args: t3(),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound receipt carrying empty worker",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: "" })),
  },
  {
    name: "F2: bound receipt carrying null worker",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: null })),
  },
  {
    name: "F2: bound receipt carrying worker omitting worker-run",
    args: t3({ ...noSettings, "--worker-run": null }),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound receipt carrying worker matching observed childThreadId",
    args: flags({ ...noSettings, "--observed": "obs.json" }),
    prepare: ({ work }) =>
      writeFileSync(
        join(work, "obs.json"),
        JSON.stringify({
          childRunId: "run-1",
          childThreadId: "thread-1",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          serviceTier: "default",
        }),
      ),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound receipt carrying worker mismatching observed childThreadId",
    args: flags({ ...noSettings, "--observed": "obs.json" }),
    prepare: ({ work }) =>
      writeFileSync(
        join(work, "obs.json"),
        JSON.stringify({
          childRunId: "run-1",
          childThreadId: "thread-2",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          serviceTier: "default",
        }),
      ),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound worker mismatch reports --risk context mismatch first",
    args: flags({ ...noSettings, "--risk": "high", "--observed": "obs.json" }),
    prepare: ({ work }) =>
      writeFileSync(
        join(work, "obs.json"),
        JSON.stringify({
          childRunId: "run-1",
          childThreadId: "thread-2",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          serviceTier: "default",
        }),
      ),
    ledger: lines(receipt(), boundSelect({ worker: "thread-1" })),
  },
  {
    name: "F2: bound worker mismatch with shadowed round defers before refusing",
    args: flags({ ...noSettings, "--observed": "obs.json" }),
    prepare: ({ work }) =>
      writeFileSync(
        join(work, "obs.json"),
        JSON.stringify({
          childRunId: "run-1",
          childThreadId: "thread-2",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          serviceTier: "default",
        }),
      ),
    ledger: lines(
      receipt(),
      boundSelect({ worker: "thread-1" }),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
    ),
    defers: true,
  },
  {
    name: "F2: bound receipt carrying non-ASCII worker defers",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: "équipe-1" })),
    defers: true,
  },
  {
    name: "F2: bound receipt carrying DEL control char worker defers",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: "thread\u007f1" })),
    defers: true,
  },
  {
    name: "F2: bound receipt carrying low control char worker defers",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: "thread\u001f1" })),
    defers: true,
  },
  {
    name: "F2: bound receipt carrying non-string worker defers",
    args: t3(noSettings),
    ledger: lines(receipt(), boundSelect({ worker: 123 })),
    defers: true,
  },
  {
    name: "unbound generated item id under a paused plan defers",
    args: ["--ref", "i-79403a38", "--expected", "claude:claude-opus-5-5@high"],
    files: {
      "plans/p.md": `## Current state
| Item | State | PR / issue | Needs owner |
| --- | --- | --- | --- |
| Prune | pending | #12 | |

<!-- orch:paused {"ref #12":"wait"} -->
`,
    },
    defers: true,
    refused: true,
  },
];

await runCases(cases);

for (const [label, args, ledgerRows] of [
  ["bound ok", t3(), lines(receipt(), boundSelect())],
  ["bound unverified (t3)", t3(noSettings), lines(receipt(), boundSelect())],
  ["unbound unverified (t3)", t3(noSettings), lines(receipt())],
] as const) {
  await test(`unwritable ledger defers cleanly without locks for ${label}`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-ro-"));
    try {
      const [engine, oracle] = ["a", "b"].map((name) => {
        mkdirSync(join(base, name));
        return sandbox({ name, ledger: ledgerRows }, join(base, name));
      });
      assert.ok(engine !== undefined && oracle !== undefined);
      chmodSync(join(engine.home, "ledger.jsonl"), 0o444);
      chmodSync(join(oracle.home, "ledger.jsonl"), 0o444);
      const before = engine.state();
      const actual = runDispatchCheck(args, {
        cwd: engine.cwd,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual(engine.state(), before, "an unwritable ledger leaves no byte or lock");
      const expected = oracle.python(args);
      assert.equal(expected.status, 1);
      assert.equal(expected.stdout.includes("restore ledger access"), true);
      assert.equal(expected.stdout.includes("advisory:"), false);
    } finally {
      for (const name of ["a", "b"]) {
        const ledger = join(base, name, "home", "ledger.jsonl");
        if (existsSync(ledger)) chmodSync(ledger, 0o644);
      }
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await test("concurrent native and Python checks of one receipt write at most one select row", async () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-race-"));
  try {
    const side = sandbox({ name: "race" }, base);
    const ledger = join(side.home, "ledger.jsonl");
    const entry = new URL("entry.ts", import.meta.url).href;
    const args = t3(noSettings);
    const call = [
      args,
      {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      },
    ];
    const nativeScript = `import { runDispatchCheck } from ${JSON.stringify(entry)};
process.stdout.write(runDispatchCheck(...${JSON.stringify(call)}).status);`;
    const runChild = (cmd: string, childArgs: string[]) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const child = spawn(cmd, childArgs, { cwd: side.cwd, env: side.env });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += String(chunk)));
        child.stderr.on("data", (chunk) => (err += String(chunk)));
        child.on("close", (code) => resolve({ code, out, err }));
      });
    const [native, py] = await Promise.all([
      runChild(process.execPath, ["--input-type=module", "-e", nativeScript]),
      runChild("python3", [orch, "dispatch-check", ...args]),
    ]);
    assert.equal(native.code, 0, native.err);
    assert.equal(py.code, 0, py.err);
    assert.ok(native.out === "handled" || native.out === "defer", native.out);
    const rows = readFileSync(ledger, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Fields);
    const selects = rows.filter((row) => row.event === "select" && row.run_id === "sel-1");
    assert.equal(selects.length, 1, `expected 1 select row, got ${selects.length}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
