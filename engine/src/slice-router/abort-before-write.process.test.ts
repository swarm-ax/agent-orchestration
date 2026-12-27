import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { writeCommandGate } from "../commands/ledger/command-gate.ts";
import { keyedCommands } from "../rpc-idempotency.ts";
import { dispatchSliceC } from "./entry.ts";
import manifest from "./host-shape/must-answer.json" with { type: "json" };
import { buildHost, tree } from "./host-shape/tree.ts";
import { resetWrite, withBeforeWrite } from "./wrote.ts";

const ABORT = new Error("abort before write");

function domain(box: string) {
  const files = tree(box);
  // The irrigation plan links to this fixture outside the plans directory.
  delete files["home/notes/shared-plan.md.items.lock.sqlite"];
  for (const suffix of ["write", "retro", "gates.json"])
    delete files["home/.config/agent-orchestration/ledger.jsonl." + suffix + ".lock.sqlite"];
  delete files["home/.config/agent-orchestration/plans/harvest.md.items.lock.sqlite"];
  delete files["home/.config/agent-orchestration/plans/compost.md.items.lock.sqlite"];
  return files;
}

void test("the domain comparison retains unexpected plan locks", (t: TestContext) => {
  const box = mkdtempSync(join(tmpdir(), "locks-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const plans = "home/.config/agent-orchestration/plans";
  mkdirSync(join(box, plans), { recursive: true });
  const before = domain(box);
  const unexpected = join(plans, "unexpected.md.items.lock.sqlite");
  writeFileSync(join(box, unexpected), "unexpected");
  t.assert.notDeepStrictEqual(domain(box), before);
});

function abortBeforeWrite(t: TestContext, box: string, label: string, invoke: () => unknown) {
  const before = domain(box);
  let fired = false;
  resetWrite();
  try {
    withBeforeWrite(() => {
      fired = true;
      throw ABORT;
    }, invoke);
  } catch (error) {
    if (error !== ABORT) throw error;
  }
  t.assert.deepStrictEqual(domain(box), before, label);
  return fired;
}

void test("abort before any domain change across the keyed command corpus", (t: TestContext) => {
  const box = mkdtempSync(join(tmpdir(), "abort-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const home = join(box, "home");
  const config = join(home, ".config/agent-orchestration");
  const cwd = join(box, "orchard");
  const ledger = join(config, "ledger.jsonl");
  const env = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    AO_HOST_ID: "fixture",
    T3CODE_THREAD_ID: "t-1",
    TZ: process.env.TZ,
  };
  const route = {
    env,
    assets: { preferences: { runtime: { engine: "ts" } } },
    nodeAvailable: true,
    nativeAvailable: false,
  };
  const now = new Date().toISOString().slice(0, 19) + "+00:00";
  const forms = manifest.filter(
    (row) => row.retired === undefined && keyedCommands.has(row.args[0] ?? ""),
  );
  for (const absent of [false, true]) {
    const shas = buildHost(box, now, env.PATH);
    if (absent) unlinkSync(ledger);
    const reached = new Set<string>();
    for (const row of forms) {
      const [command = "", ...args] = row.args.map((arg) =>
        arg
          .replaceAll("{box}", box)
          .replaceAll("{base}", shas.base)
          .replaceAll("{head}", shas.head),
      );
      if (
        abortBeforeWrite(t, box, row.args.join(" "), () =>
          dispatchSliceC(command, args, { cwd, route }),
        )
      )
        reached.add(command);
    }
    t.assert.deepStrictEqual(reached, keyedCommands);
    t.diagnostic(`${forms.length} forms, ledger absent=${String(absent)}`);
    t.assert.ok(
      abortBeforeWrite(t, box, "command gate", () =>
        writeCommandGate({ cwd, env, assetsPath: join(config, "assets.yaml") }, ledger, {
          gate: "surface",
          label: "fixture",
          root: cwd,
          repo: "orchard",
          now,
          inputs: null,
          hold: { reason: "conversation-approval" },
        }),
      ),
    );
  }
});
