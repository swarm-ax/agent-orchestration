import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

import {
  cleanRow,
  git,
  makeRepoFixture,
} from "../commands/landing/node-compositor-fixture.test.ts";

// Keyed gate calls on Node and on Python (#618 B2c): one receipt, and a stored success that stands
// only while the gate still passes. Node's own Python child exits 97, so a deferral is never taken
// for an engine answer.
export const DEFERRED = { status: 97, stdout: "", stderr: "" };
export const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
export const bridge = fileURLToPath(new URL("../../bridge.py", import.meta.url));
export const REF = "github.com/org/demo#15";

export const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
after(() => rmSync(fx.dir, { recursive: true, force: true }));
export const state = join(fx.dir, "state");
export const ledger = join(state, "ledger.jsonl");
export const store = join(state, ".idempotency");
export const live = join(fx.dir, "live.json");
const calls = join(fx.dir, "calls");
export const adapter = join(fx.dir, "adapter");
export const stub = join(fx.dir, "stub");
mkdirSync(stub);
writeFileSync(join(stub, "python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
writeFileSync(join(stub, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
// Answers the range in `live.json`, or a queued effect, and notes every operation.
writeFileSync(
  adapter,
  `#!/bin/sh\nread -r req\nop=$(printf %s "$req" | sed 's/.*"operation": *"\\([a-z]*\\)".*/\\1/')\n` +
    `echo "$op" >> '${calls}'\nif [ "$op" = read ]; then cat '${live}'; else echo '{"status":"pending"}'; fi\n`,
  { mode: 0o755 },
);

export const ASSETS = `preferences:
  review:
    cross_family_high_risk: false
providers:
  - {id: claude, plan: Fixture, policy: normal, status: ok, resets: weekly}
  - {id: codex, plan: Fixture, policy: spend-first, status: ok}
`;
export const range = (head = fx.head): Record<string, unknown> => ({
  repo: "github.com/org/demo",
  target: REF,
  base: fx.base,
  base_ref: "main",
  head,
  draft: false,
  merge_queue: true,
});
export const PLAN = `# Demo

## Current state

- Owner thread: t-1

### Items

| ID | Item | State | PR / issue | Needs owner | Note | Updated |
| --- | --- | --- | --- | --- | --- | --- |
| one | Prune | pending | #7 | no | - | |
`;
/** A high-risk landing then needs a reviewer from another family. */
export const crossFamily = (): void =>
  writeFileSync(fx.assets, ASSETS.replace("risk: false", "risk: true"));
/** The host as every test finds it: no ledger rows, receipts or forge calls. */
export function fresh(): void {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, ASSETS);
  writeFileSync(ledger, "");
  writeFileSync(live, JSON.stringify(range()));
  rmSync(calls, { force: true });
  git(fx.repo, ["checkout", "-q", "-B", "feat", fx.head]);
}
beforeEach(fresh);

export const env: Record<string, string> = {
  ...fx.env,
  AGENT_ORCHESTRATION_ASSETS: fx.assets,
  T3CODE_THREAD_ID: "t-1",
  LANG: "C.UTF-8",
};
type Answer = { status: number | null; stdout: string; stderr: string };
export function call(
  python: boolean,
  args: readonly string[],
  extra: Record<string, string> = {},
): Answer {
  // `BIN` holds a caller's own `gh`, or the Python the engine may hand over to.
  const { BIN = "", ...more } = extra;
  const path = [BIN, python ? "" : stub, fx.env.PATH].filter(Boolean).join(":");
  const vars = { ...env, ...more, PATH: path };
  const done = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--cli", ...args] : [cli, ...args],
    {
      cwd: fx.repo,
      env: { ...vars, AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts") },
      encoding: "utf8",
      timeout: 60000,
    },
  );
  assert.ifError(done.error);
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}
export const keyed = (args: readonly string[]): string[] => [...args, "--idempotency-key", "k"];
export const rows = (): Record<string, unknown>[] =>
  readFileSync(ledger, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
export const add = (row: Record<string, unknown>): void =>
  writeFileSync(ledger, JSON.stringify(row) + "\n", { flag: "a" });
type Receipt = {
  streams?: string[];
  files?: { path: string; transient: boolean }[];
  forge_range?: unknown;
};
export const receipts = (): string[] =>
  existsSync(store) ? readdirSync(store).filter((name) => name.endsWith(".json")) : [];
export const receipt = (): Receipt =>
  JSON.parse(readFileSync(join(store, receipts()[0] ?? ""), "utf8")) as Receipt;
export const operations = (): string[] =>
  existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];

export const OFFERS = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
export const LEVEL = ["--complexity", "standard", "--risk", "low"];
export const pick = [
  "select",
  ...OFFERS,
  "--role",
  "implementer",
  ...LEVEL,
  "--ref",
  "beds",
  "--run-id",
  "auto",
];
export const reviewer = [
  "select",
  ...OFFERS,
  "--role",
  "reviewer",
  ...LEVEL,
  "--implementer",
  "gpt-6-2-sol",
  "--ref",
  "beds",
  "--run-id",
  "auto",
];
export const bound = [
  "dispatch-check",
  "--ref",
  "beds",
  "--expected",
  "codex:gpt-6-2-sol@low,default",
];
export const pass = ["review-round", "--self", "--ref", "beds", "--run-id", "pass-1"];
export const manual = ["land-check", "--ref", REF, "--risk", "low", "--repo-dir", fx.repo];
export const adapted = [...manual, "--target", REF, "--adapter", adapter];
export const round = (id: string, extra = {}): Record<string, unknown> => ({
  ...cleanRow("beds", fx.base, fx.head, id),
  result: "findings",
  finding_counts: { regression: 1 },
  ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: "beds" },
  ...extra,
});
export const approve = (): void =>
  add({
    ...cleanRow(REF, fx.base, fx.head, "rev-15"),
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "15",
      proof: { fetch: "github.com/org/demo" },
    },
  });

export function both(args: readonly string[], python: boolean, effect: () => number): Answer {
  const first = call(python, args);
  assert.notDeepEqual(first, DEFERRED);
  const done = effect();
  const seen = JSON.stringify(receipt());
  assert.deepEqual(call(!python, args), first);
  assert.deepEqual(call(python, args), first);
  assert.equal(effect(), done);
  assert.equal(JSON.stringify(receipt()), seen);
  return first;
}
const selectionOf = (stdout: string) => stdout.split("--selection ")[1]?.split(" ")[0] ?? "";
export const written = (): number => rows().length;
/** A dispatch bound to a selection Python has just recorded. */
export function selected(): string[] {
  const selection = selectionOf(call(true, pick).stdout);
  const row = rows().find(({ event }) => event === "select-receipt");
  const [provider = "", model = "", effort = ""] = String(row?.rung).replace("@", ":").split(":");
  const args = ["dispatch-check", "--ref", "beds", "--selection", selection];
  args.push("--provider", provider, "--model", model, "--effort", effort);
  return [...args, "--service-tier", String(row?.service_tier), "--worker-run", "w-1"];
}
export const checked = [...manual, "--base", fx.base, "--head", fx.head];
export const FOUR = {
  select: pick,
  "dispatch-check": bound,
  "review-round": pass,
  "land-check": checked,
};
