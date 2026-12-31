import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  lines,
  receipt,
  sandbox,
  type Case,
} from "./verdict-harness.process.test.ts";

// Edge text on the provider, model and effort of both sides of the comparison. Python's `strip`,
// JavaScript's `trim` and `isprintable` disagree about it: the engine answers as `orch.py` does, or
// defers and writes nothing.
// One of each class: both strip it, only Python does (`\x1c`, `\x85`), only JavaScript does (`\ufeff`),
// neither does (`\x7f`).
const edges = ["", " ", "\t", "\x1c", "\x7f", "\x85", "\ufeff"];
type Edit = (value: string) => string;
const edits: [string, Edit][] = edges.flatMap((edge): [string, Edit][] =>
  edge === ""
    ? [["plain", (value) => value]]
    : [
        [`${JSON.stringify(edge)} before`, (value) => edge + value],
        [`${JSON.stringify(edge)} after`, (value) => value + edge],
      ],
);

const plain = { provider: "claude", model: "claude-opus-5-5", effort: "high" };
type Settings = typeof plain;
const fields = Object.keys(plain) as (keyof Settings)[];
const rung = ({ provider, model, effort }: Settings): string => `${provider}:${model}@${effort}`;
const now = ["--now", "2026-03-02T12:00:00+00:00"];
const fromFile = ["--observed", "../home/observed.json"];
const expected = (value: string): string[] => ["--ref", "item-7", "--expected", value, ...now];
const bound = flags({
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
  "--worker-run": null,
});
const observing = (args: string[], observed: object): Omit<Case, "name"> => ({
  args: [...args, ...fromFile],
  files: { "observed.json": JSON.stringify(observed) },
  ...(args.includes("--expected") ? { ledger: "" } : {}),
});
const run = { childRunId: "run-1", childThreadId: "worker-1", serviceTier: "default" };

/** One side of the comparison, built from settings of which one value carries the edge. */
const sides: Record<string, (s: Settings) => Omit<Case, "name">> = {
  ...Object.fromEntries(
    Object.entries({ "a receipt": bound, "--expected": expected(rung(plain)) }).flatMap(
      ([form, args]) =>
        Object.entries({
          "T3 instance": (s: Settings) => ({
            ...run,
            providerInstanceId: s.provider,
            model: s.model,
            options: [{ id: "effort", value: s.effort }],
          }),
          "T3 bare provider": (s: Settings) => ({
            ...run,
            provider: s.provider,
            model: s.model,
            effort: s.effort,
          }),
        }).map(([adapter, build]) => [
          `${form}, observed by ${adapter}`,
          (s: Settings) => observing(args, build(s)),
        ]),
    ),
  ),
  "claude adapter": (s) =>
    observing([...expected(rung(plain)), "--harness", "claude"], {
      type: "assistant",
      sessionId: "worker-1",
      message: { model: s.model, usage: { speed: "standard" } },
    }),
  "codex adapter": (s) =>
    observing([...expected(rung(plain)), "--harness", "codex"], {
      type: "turn_context",
      payload: { model: s.model, effort: s.effort, service_tier: "default" },
    }),
  "plain adapter": (s) =>
    observing([...expected(rung(plain)), "--harness", "other"], { ...s, service_tier: "default" }),
  "setting flags": (s) => ({
    args: [
      ...expected(rung(plain)),
      "--provider",
      s.provider,
      "--model",
      s.model,
      "--effort",
      s.effort,
    ],
    ledger: "",
  }),
  "the --expected rung": (s) =>
    observing(expected(rung(s)), { ...run, providerInstanceId: "claude", ...plain }),
  "an --expected @file rung": (s) => ({
    args: [...expected("@../home/row.json"), ...fromFile],
    ledger: "",
    files: {
      "row.json": JSON.stringify({ event: "select", requested: rung(s) }),
      "observed.json": JSON.stringify({ ...run, providerInstanceId: "claude", ...plain }),
    },
  }),
  "an --expected @file setting": (s) => ({
    args: [...expected("@../home/row.json"), ...fromFile],
    ledger: "",
    files: {
      "row.json": JSON.stringify({ event: "select", ...s }),
      "observed.json": JSON.stringify({ ...run, providerInstanceId: "claude", ...plain }),
    },
  }),
  "a receipt rung": (s) => ({
    args: flags(),
    ledger: lines(
      receipt({
        rung: rung(s),
        candidates: [rung(s)],
        score_breakdown: { [rung(s)]: { capability: 2.0 } },
      }),
    ),
  }),
};

/** The same text in a key of `assets.yaml`, read back against a plain observation. */
const assetKeys: Record<string, (edit: Edit) => Omit<Case, "name">> = {
  "a pool ID": (edit) => keyed(`id: ${JSON.stringify(edit("claude"))}`, "claude"),
  "a pool alias": (edit) =>
    keyed(`id: claude\n    aliases: [${JSON.stringify(edit("claude_alt"))}]`, "claude_alt"),
};
function keyed(entry: string, observed: string): Omit<Case, "name"> {
  const spec = observing(expected(rung(plain)), { ...run, providerInstanceId: observed, ...plain });
  return {
    ...spec,
    files: { ...spec.files, "assets.yaml": assets.replace("id: claude", entry) },
  };
}

/** Whether the engine answered; an answer matches Python's output and files. */
function compare(spec: Case): boolean {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-trim-"));
  try {
    const [engine, oracle] = ["a", "b"].map((name) => {
      mkdirSync(join(base, name));
      return sandbox(spec, join(base, name));
    });
    assert.ok(engine !== undefined && oracle !== undefined);
    const before = engine.state();
    const args = spec.args ?? [];
    const actual = guardDefer(["dispatch-check", ...args], () =>
      runDispatchCheck(args, {
        cwd: engine.cwd,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      }),
    );
    if (actual.status === "defer") {
      assert.deepEqual(engine.state(), before, `${spec.name}: a defer writes nothing`);
      return false;
    }
    const python = oracle.python(args);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr, engine.state()],
      [
        python.status,
        python.stdout.replaceAll(join(base, "b"), join(base, "a")),
        python.stderr,
        oracle.state(),
      ],
      spec.name,
    );
    return true;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function check(side: string, specs: Case[]): void {
  void test(`dispatch-check edge text: ${side}`, () => {
    const wrong: string[] = [];
    let answered = 0;
    for (const spec of specs) {
      try {
        if (compare(spec)) answered++;
      } catch (error) {
        wrong.push(`${spec.name}: ${String(error).split("\n")[0]}`);
      }
    }
    console.log(`${side}: ${answered} answered of ${specs.length}`);
    assert.deepEqual(wrong, []);
  });
}

for (const [side, build] of Object.entries(sides))
  check(
    side,
    fields.flatMap((field) =>
      edits.map(([edit, apply]) => ({
        name: `${field} ${edit}`,
        ...build({ ...plain, [field]: apply(plain[field]) }),
      })),
    ),
  );
for (const [side, build] of Object.entries(assetKeys))
  check(
    side,
    edits.map(([name, apply]) => ({ name, ...build(apply) })),
  );
