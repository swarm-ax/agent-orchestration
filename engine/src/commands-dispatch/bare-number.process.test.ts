import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { withBareNumber } from "./bare-number.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  type Case,
  type Fields,
  flags,
  lines,
  receipt,
  root,
  runCases,
  sandbox,
} from "./verdict-harness.process.test.ts";

// Python refuses a bare number even under the ref that select was given, so the accepted cases are
// held to what both engines do with `#12`, and the refused ones to Python itself.
const identity = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
const selection = (over: Fields = {}): Fields =>
  receipt({ ref: "12", role: "implementer", ref_identity: identity, ...over });
/** What `select` stores for a role: an orchestrator has no complexity or risk. */
const roleFields = (role: string): Fields =>
  role === "orchestrator"
    ? {
        role,
        complexity: null,
        risk: null,
        rubric: {
          size: 1,
          uncertainty: 1,
          deps: 1,
          consequences: 1,
          verification: 1,
          coordination: 1,
        },
      }
    : { role };
const beside = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-02T10:00:00+00:00",
  repo: "r",
  ref: "#12",
  run_id: "old-1",
  ref_identity: identity,
  ...over,
});

const without = (row: Fields, key: string): Fields =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

function check(ref: string, ledger: string) {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-bare-"));
  try {
    const spec: Case = { name: ref, ledger };
    mkdirSync(join(base, "a"));
    const side = sandbox(spec, join(base, "a"));
    const result = runDispatchCheck(flags({ "--ref": ref }), {
      cwd: side.cwd,
      assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: side.work,
      env: side.env,
    });
    const rows = readFileSync(join(side.home, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.includes('"event":"gate"'))
      .map((line) => JSON.parse(line.replaceAll('"#12"', '"12"')) as Fields)
      // Random in every written row.
      .map((row) => without(row, "idempotency_key"));
    return { result, rows };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

for (const role of ["implementer", "reviewer", "orchestrator"]) {
  for (const [name, others] of [
    ["alone", []],
    ["beside a finished row of the item", [beside("complete", { outcome: "ok" })]],
  ] as const) {
    await test(`dispatch-check binds a bare number like its shorthand: ${role} ${name}`, () => {
      const bare = check("12", lines(selection(roleFields(role)), ...others));
      const marked = check(
        "#12",
        lines(selection({ ...roleFields(role), ref: "#12", exact_shorthand: true }), ...others),
      );
      assert.equal(bare.result.status, "handled", JSON.stringify(bare.result));
      assert.equal(marked.result.status, "handled", JSON.stringify(marked.result));
      assert.equal(bare.result.exitCode, 0);
      assert.equal(
        bare.result.stdout,
        "advisory: 12 (dispatch) current=same shadow=unresolved\n" +
          "dispatch-check: ok\naction: none; dispatch verified\n",
      );
      assert.equal(bare.result.stdout, marked.result.stdout.replaceAll("#12", "12"));
      const unmarked = marked.rows.map((row) => without(row, "exact_shorthand"));
      assert.deepEqual(bare.rows, unmarked);
      assert.deepEqual(
        bare.rows.slice(-2).map((row) => [row.event, row.ref_identity]),
        [
          ["select", identity],
          ["dispatch-check", identity],
        ],
      );
    });
  }
}

await test("dispatch-check refuses a bare number selected in another repository", () => {
  const { result, rows } = check("12", lines(selection({ repo: "other" })));
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "action: pass the same --ref and repository used for select\n");
  assert.equal(rows.length, 1);
});

const refused = (name: string, over: Partial<Case>): Case => ({
  name: `bare number ${name}`,
  ledger: lines(selection()),
  args: flags({ "--ref": "12" }),
  defers: true,
  refused: true,
  ...over,
});

await runCases([
  ...[
    "13",
    "012",
    "#12",
    "pr-12",
    "PR-13",
    "PR-12",
    "12-x",
    "github.com/o/r#12",
    "github.com/x/y#12",
    "https://github.com/x/y/pull/12",
  ].map((ref) => refused(`beside --ref ${ref}`, { args: flags({ "--ref": ref }) })),
  ...Object.entries<unknown>({
    "a missing identity": undefined,
    "a null identity": null,
    "a text identity": "12",
    "another item": { ...identity, item_id: "13" },
    "a claimed repository": { ...identity, claim: "x/y" },
    "a stated kind": { ...identity, item_kind: "pr" },
    "an extra field": { ...identity, extra: 1 },
    "another version": { ...identity, version: 2 },
  }).map(([name, value]) =>
    refused(`with ${name}`, { ledger: lines(selection({ ref_identity: value })) }),
  ),
  ...["implementer", "reviewer", "orchestrator"].map((role) =>
    refused(`with a marker stored in the ledger: ${role}`, {
      ledger: lines(selection({ ...roleFields(role), exact_shorthand: true })),
    }),
  ),
  refused("with a false marker", { ledger: lines(selection({ exact_shorthand: false })) }),
  refused("beside a review round", {
    ledger: lines(selection(), beside("review-round", { round: 1, outcome: "findings" })),
  }),
  refused("beside a proven pull request row", {
    ledger: lines(selection(), beside("select", { repo: "other", ref: "github.com/o/r#12" })),
  }),
]);

await test("only the receipt's own bare number is marked", () => {
  const row = selection();
  assert.equal(withBareNumber(row, "12").exact_shorthand, true);
  assert.equal(row.exact_shorthand, undefined);
  for (const [over, ref] of [
    [{}, "13"],
    [{ base: "a" }, "12"],
    [{ head: "a" }, "12"],
    [{ ref_shadow: [] }, "12"],
    [{ exact_shorthand: false }, "12"],
  ] as [Fields, string][]) {
    const kept = selection(over);
    assert.equal(withBareNumber(kept, ref), kept);
  }
  const named = (ref: string): Fields =>
    withBareNumber({ ref, ref_identity: { ...identity, item_id: ref } }, ref);
  assert.equal(named("123456789").exact_shorthand, true);
  for (const ref of ["0", "012", "1234567890", "#12", "a", ""])
    assert.equal(named(ref).exact_shorthand, undefined, ref);
});

for (const role of ["implementer", "orchestrator"]) {
  await test(`the CLI without Python binds a bare number and refuses a stored marker: ${role}`, () => {
    for (const stored of [false, true]) {
      const base = realpathSync(mkdtempSync("/tmp/dispatch-bare-cli-"));
      try {
        const row = selection({
          ...roleFields(role),
          ...(stored ? { exact_shorthand: true } : {}),
        });
        const side = sandbox({ name: role, ledger: lines(row) }, base);
        const { _AO_HANDED_OFF: _handed, ...env } = side.env;
        const cli = join(root, "engine/src/cli.ts");
        const run = spawnSync(
          process.execPath,
          [cli, "dispatch-check", ...flags({ "--ref": "12" })],
          {
            cwd: side.cwd,
            encoding: "utf8",
            input: "",
            timeout: PROCESS_HANG_TIMEOUT_MS,
            env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
          },
        );
        const output = run.stdout + run.stderr;
        assert.equal(run.status, stored ? 1 : 0, output);
        assert.equal(run.stdout.includes("dispatch-check: ok"), !stored, output);
        if (stored) assert.ok(output.includes("unrecognized exact shorthand receipt"), output);
        const ledger = readFileSync(join(side.home, "ledger.jsonl"), "utf8");
        assert.equal(ledger.includes('"worker_run":"run-1"'), !stored);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  });
}
