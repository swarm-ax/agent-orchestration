import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-03-02T12:00:00+00:00";
const ref = "github.com/o/r#12";
const rung = "claude:claude-opus-5-5@high";
const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};

type Fields = Record<string, unknown>;
const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
  task_shape: "x",
  quota_reason_mask: 0,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "0".repeat(32),
  ...over,
});
const KEY = pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`, "gu");
const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const round = (over: Fields = {}): Fields => ({
  event: "review-round",
  ts: "2026-03-01T11:00:00+00:00",
  repo: "r",
  ref,
  run_id: "run-0",
  ref_identity: identity,
  ...over,
});
const assets = `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
const flags = (over: Record<string, string | null> = {}): string[] =>
  Object.entries<string | null>({
    "--ref": ref,
    "--selection": "sel-1",
    "--now": NOW,
    "--worker-run": "run-1",
    "--provider": "claude",
    "--model": "claude-opus-5-5",
    "--effort": "high",
    "--service-tier": "default",
    ...over,
  }).flatMap(([name, value]) => (value === null ? [] : [name, value]));

type Case = {
  name: string;
  args?: string[];
  ledger?: string;
  files?: Record<string, string>;
  remote?: string;
  defers?: boolean;
  /** Runs Python first, so that the sandbox holds what it wrote. */
  before?: string[];
};

const emergency = (name: string, grant: string, defers: boolean): Case => {
  const fable = "claude:claude-fable-5-2@high";
  const over = {
    rung: fable,
    candidates: [fable],
    score_breakdown: { [fable]: { capability: 2.0 } },
  };
  return {
    name,
    defers,
    args: flags({ "--model": "claude-fable-5-2" }),
    ledger: lines(receipt(over)),
    files: {
      "assets.yaml": assets
        .replace("[codex:*]", `[${grant}]`)
        .replace("[claude-opus-5-5]", "[claude-opus-5-5, claude-fable-5-2]"),
    },
  };
};
const held = flags({ "--effort": "low" });
const cases: Case[] = [
  { name: "plain verdict" },
  ...[
    ["an emergency model granted", "claude-fable-5-2", false],
    [
      "an emergency model granted for the task",
      "{target: claude-fable-5-2, when: {risk: [low]}}",
      false,
    ],
    [
      "an emergency grant for another task",
      "{target: claude-fable-5-2, when: {risk: [high]}}",
      true,
    ],
    [
      "an emergency grant with an end and a task",
      "{target: claude-fable-5-2, when: {risk: [low]}, until: 2026-01-01}",
      true,
    ],
    ["an emergency grant with an end", "{target: claude-fable-5-2, until: 2027-01-01}", true],
    ["an emergency model without a grant", "codex:*", true],
  ].map(([name, grant, defers]) => emergency(name as string, grant as string, defers as boolean)),
  {
    name: "repository aliases",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      old: r"),
    },
  },
  {
    name: "aliased receipt repository",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      r: s"),
    },
    defers: true,
  },
  { name: "executed model", args: flags({ "--executed-model": "claude-opus-5-5-20260101" }) },
  { name: "explicit harness", args: flags({ "--harness": "codex" }) },
  {
    name: "rows of another number",
    ledger: lines(receipt(), round({ ref: "github.com/o/r#120", ref_identity: null })),
  },
  { name: "a held dispatch", before: held, defers: true },
  { name: "invalid gate index", files: { "ledger.jsonl.gates.json": "[]" }, defers: true },
  { name: "a ref outside github.com", args: flags({ "--ref": "o/r#12" }), defers: true },
  { name: "another repository", ledger: lines(receipt({ repo: "s" })), defers: true },
  { name: "unreadable rung tier", ledger: lines(receipt({ service_tier: "fast" })), defers: true },
  { name: "bound receipt", before: flags(), defers: true },
  { name: "implementer", ledger: lines(receipt({ role: "implementer" })), defers: true },
  { name: "range receipt", ledger: lines(receipt({ base: "a", head: "b" })), defers: true },
  { name: "shorthand receipt", ledger: lines(receipt({ exact_shorthand: true })), defers: true },
  { name: "another role", args: flags({ "--role": "implementer" }), defers: true },
  { name: "another ref", args: flags({ "--ref": "github.com/o/r#13" }), defers: true },
  { name: "receipt ref differs", ledger: lines(receipt({ ref: "x" })), defers: true },
  {
    name: "receipt identity differs",
    ledger: lines(receipt({ ref_identity: { ...identity, item_id: "13" } })),
    defers: true,
  },
  { name: "other remote", remote: "https://github.com/o/other.git", defers: true },
  { name: "no worker run", args: flags({ "--worker-run": null }), defers: true },
  { name: "no provider", args: flags({ "--provider": null }), defers: true },
  { name: "other provider", args: flags({ "--provider": "codex" }), defers: true },
  { name: "other model", args: flags({ "--model": "claude-sonnet-5-5" }), defers: true },
  { name: "other executed", args: flags({ "--executed-model": "nothing" }), defers: true },
  { name: "other effort", args: flags({ "--effort": "low" }), defers: true },
  { name: "fast tier", args: flags({ "--service-tier": "fast" }), defers: true },
  { name: "unknown model", args: flags({ "--model": "unknown" }), defers: true },
  {
    name: "avoided model",
    files: {
      "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
    },
    defers: true,
  },
  {
    name: "verification off",
    files: { "assets.yaml": assets.replace("never", "never\n  dispatch:\n    verify: off") },
    defers: true,
  },
  {
    name: "metered pool",
    files: { "assets.yaml": assets + "    pay_per_use: true\n" },
    defers: true,
  },
  { name: "a round of this pull request", ledger: lines(receipt(), round()), defers: true },
  {
    name: "a short form of the number",
    ledger: lines(receipt(), round({ ref: "PR-12" })),
    defers: true,
  },
  {
    name: "a round without an identity",
    ledger: lines(receipt(), round({ ref: "PR-12", ref_identity: null })),
    defers: true,
  },
  {
    name: "a paused plan",
    files: { "plans/p.md": `## Current state\n<!-- orch:paused {"plan":"wait"} -->\n` },
    defers: true,
  },
];

function sandbox(spec: Case, base: string) {
  const home = join(base, "home");
  const work = join(base, "work");
  const files = { "assets.yaml": assets, "ledger.jsonl": spec.ledger ?? lines(receipt()) };
  for (const [name, text] of Object.entries({ ...files, ...spec.files })) {
    mkdirSync(join(home, name, ".."), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "host",
    T3CODE_THREAD_ID: "t",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { env }).status, 0);
  git("init", "-q", work);
  git("-C", work, "remote", "add", "origin", spec.remote ?? "https://github.com/o/r.git");
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  const python = (args: string[]) =>
    spawnSync("python3", [orch, "dispatch-check", ...args], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env,
    });
  /** The ledger and gate index, without the writers' random keys. */
  const state = () =>
    ["ledger.jsonl", "ledger.jsonl.gates.json"].map((name) => {
      try {
        return readFileSync(join(home, name), "utf8").replaceAll(KEY, "K");
      } catch {
        return "";
      }
    });
  return { home, work, env, python, state };
}

for (const spec of cases) {
  await test(`dispatch-check verdict: ${spec.name}`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-verdict-"));
    try {
      const [engine, oracle] = ["a", "b"].map((name) => {
        mkdirSync(join(base, name));
        return sandbox(spec, join(base, name));
      });
      assert.ok(engine !== undefined && oracle !== undefined);
      if (spec.before !== undefined) for (const side of [engine, oracle]) side.python(spec.before);
      const before = engine.state();
      const args = spec.args ?? flags();
      const actual = runDispatchCheck(args, {
        cwd: engine.work,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.deepEqual(engine.state(), before, "a defer writes nothing");
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = oracle.python(args);
      assert.equal(actual.stdout, expected.stdout, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(expected.stderr, "");
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
