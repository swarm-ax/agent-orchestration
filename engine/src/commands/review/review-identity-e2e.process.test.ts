// review-round end to end for the reviewer identity (A1a): a ranged clean round that names its
// reviewer, implementer and report appends the row `_review_round` builds as Python's own CLI does
// for the same argv on a copy of the ledger, and a reviewer Python refuses writes nothing on either
// side and prints the same action. The recorded turn's own fields and the report come from the
// harness's stand-ins, so only the built row, its order and the refusal are compared.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { Row } from "./entry.ts";
import {
  clean,
  ledgerRows,
  namespaces,
  pr,
  rangeEnv,
  ranged,
  run,
  stateOf,
} from "./round-e2e-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const LINK = "https://github.com/o/r/pull/12";

/** Python's review-round CLI in `cwd` on `ledger`, with `home` for its state: its code and output. */
function python(cwd: string, ledger: string, home: string, argv: readonly string[]) {
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const args = ["-B", orch, "review-round", ...argv, "--repo-dir", cwd, "--ledger", ledger];
  const py = spawnSync("python3", args, { encoding: "utf8", env: rangeEnv(state) });
  assert.equal(py.stderr, "");
  return { rc: py.status, out: py.stdout };
}

/** A PR's checkout, a home with an empty assets file both sides read, and a round's argv there. */
function opened(name: string, identity: readonly string[]) {
  const { cwd, base, head, keys } = pr(name);
  const home = join(cwd, "..", `${name}-home`);
  mkdirSync(home);
  const assets = join(home, "assets.yaml");
  writeFileSync(assets, "");
  const argv = [...clean("12", ...ranged(base, head)), "--assets", assets, ...identity];
  const [ns] = namespaces(cwd, [argv]) as [Row];
  const ledger = String(ns.ledger);
  const copy = join(dirname(ledger), `${name}-python.jsonl`);
  copyFileSync(ledger, copy);
  const py = python(cwd, copy, home, argv);
  return { cwd, base, head, ns, ledger, copy, py, state: stateOf(keys.repo, "12") };
}

/** The leading fields of the review row, the ones `_review_round` builds, in their order. */
const built = (path: string): [string, unknown][] => {
  const [row] = ledgerRows(path).filter((entry) => entry.event === "review-round");
  const entries = Object.entries(row ?? {});
  return entries.slice(0, entries.findIndex(([key]) => key === "result") + 1);
};

void test("a round that names its reviewer appends the identity Python appends (A1a)", () => {
  const reviewer = ["--reviewer", "openai/GPT-6.3-astra @ High", "--report", LINK];
  const identity = [...reviewer, "--implementer", "claude-opus-5-5@high"];
  const { cwd, base, head, ns, ledger, copy, py, state } = opened("e2e-identity", identity);
  const got = run(ns, state, { cwd, base, head });
  assert.deepEqual([got.rc, py.rc], [0, 0]);
  assert.deepEqual(built(ledger), built(copy));
  const fields = Object.fromEntries(built(ledger));
  const keys = ["head", "provider", "model", "effort", "implementer", "family", "author_family"];
  assert.deepEqual(
    [...keys, "relation", "report"].map((key) => fields[key]),
    [head, "openai", "gpt-6-3-astra", "high", "claude-opus-5-5", "openai", "anthropic"].concat([
      "cross-family",
      LINK,
    ]),
  );
});

void test("a reviewer Python refuses leaves the ledger as Python does and prints its action (A1a)", () => {
  const identity = [
    "--reviewer",
    "anthropic:Claude-Opus-5.5@high",
    "--implementer",
    "claude-opus-5-5",
  ];
  const { cwd, base, head, ns, ledger, copy, py, state } = opened("e2e-identity-refused", identity);
  const before = readFileSync(ledger, "utf8");
  const out: string[] = [];
  const got = run(ns, state, { cwd, base, head }, undefined, null, undefined, out);
  // Python's compatibility check and identity router print their own lines; the harness stands in
  // for both.
  const own = (line: string) => !line.startsWith("warning: ") && !line.startsWith("advisory: ");
  const printed = py.out.split("\n").slice(0, -1).filter(own);
  const action = "action: run select --role reviewer with a different model and rerun review-round";
  assert.deepEqual([got.rc, out, py.rc, printed], [1, [action], 1, [action]]);
  assert.deepEqual([readFileSync(ledger, "utf8"), readFileSync(copy, "utf8")], [before, before]);
});
