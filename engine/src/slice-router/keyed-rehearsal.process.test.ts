import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { editPlan } from "../commands/plans/plan-file.ts";
import { handled } from "../commands/shared/result.ts";
import {
  approve,
  ASSETS,
  bound,
  checked,
  crossFamily,
  env,
  fx,
  ledger,
  LEVEL,
  OFFERS,
  pass,
  pick,
  PLAN,
  state,
  store,
} from "./keyed-gates-fixture.test.ts";
import { rpcHandler, rpcMutation } from "./rpc-gates.ts";
import { rehearse, rehearsing } from "./wrote.ts";

// A keyed call asks its handler how far it gets before the receipt store changes (`rehearse`). What
// that leaves behind would be an effect ahead of the receipt, or of Python's own refusal.
const tree = () =>
  readdirSync(fx.dir, { recursive: true, encoding: "utf8" })
    .filter((name) => !name.includes("/.git/"))
    .sort()
    .map((name) => {
      const info = lstatSync(join(fx.dir, name));
      return [
        name,
        info.ino,
        info.mtimeMs,
        info.isFile() ? readFileSync(join(fx.dir, name), "utf8") : "",
      ];
    });

const high = checked.map((arg) => (arg === "low" ? "high" : arg));
const query = ["select", ...OFFERS, "--role", "implementer", ...LEVEL, "--plans-dir", state];
const log = "log --event friction --ref beds --repo demo --note slow".split(" ");
const rotation = "log when the ledger is due to rotate";
const unreviewed = "land-check without its catalog";
const forms: [name: string, argv: readonly string[], seen?: string][] = [
  ["select", pick],
  ["select without a record", query, "selection cache update"],
  ["dispatch-check", bound],
  ["review-round", pass],
  ["land-check", checked, "handled"],
  ["land-check at high risk", high, "handled"],
  [
    unreviewed,
    [...high, "--catalog", "missing.yaml"],
    "reviewer selection: cannot read missing.yaml",
  ],
  ["log", log],
  [rotation, log],
  ["item", "item demo one --note started".split(" ")],
];
for (const [name, argv, seen] of forms)
  void test(`rehearsing ${name} sees how it ends and leaves no trace`, ({ mock }) => {
    if (name === unreviewed) crossFamily();
    else approve();
    if (name === rotation)
      writeFileSync(
        fx.assets,
        ASSETS.replace("preferences:", "preferences:\n  ledger: {rotate_bytes: 1}"),
      );
    const archive = ledger + ".archive-0000000000000001";
    writeFileSync(archive, readFileSync(ledger));
    utimesSync(archive, 1e9, 1e9);
    mkdirSync(join(state, "plans"));
    writeFileSync(join(state, "plans/demo.md"), PLAN);
    const before = tree();
    const [command = "", ...rest] = argv;
    const node = { nativeAvailable: false, nodeAvailable: true, defaultEngine: "ts" } as const;
    const route = { env, assets: {}, ...node };
    // A summary is only cached for an archive that has not changed in the last two seconds.
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
    const answer = rehearse(() => rpcHandler(command)(command, rest, { cwd: fx.repo, route }));
    assert.equal(answer?.status === "defer" ? answer.reason : answer?.status, seen);
    assert.deepEqual(tree(), before);
    assert.equal(rehearsing(), false);
  });

void test("rehearsing a plan edit that writes nothing asks whether its lock can be created", () => {
  const plans = join(state, "plans");
  const plan = join(plans, "demo.md");
  mkdirSync(plans);
  writeFileSync(plan, PLAN);
  const refused = handled(1, ["action: nothing to change"]);
  const host = { cwd: fx.repo, env, assetsPath: fx.assets, home: fx.dir, repoRoot: fx.repo };
  const edit = () => rehearse(() => editPlan(host, plan, () => ({ result: refused })));
  chmodSync(plans, 0o500);
  try {
    assert.throws(edit, { message: "plan directory cannot be written" });
    chmodSync(plans, 0o700);
    writeFileSync(plan + ".items.lock.sqlite", "", { mode: 0o600 });
    chmodSync(plans, 0o500);
    assert.deepEqual(edit(), refused);
  } finally {
    chmodSync(plans, 0o700);
  }
});

void test("rehearsing takes no landing lock that its directory would refuse", () => {
  const path = join(state, "x.lock.sqlite");
  const take = () =>
    rehearse(() => nodeLocks({ sleep: () => undefined }).lock(path, () => "taken"));
  assert.equal(take(), "taken");
  chmodSync(state, 0o500);
  try {
    assert.throws(take);
  } finally {
    chmodSync(state, 0o700);
  }
  assert.ok(!existsSync(path));
});

void test("over RPC a call left to Python late, or refused by argparse, leaves no store", () => {
  crossFamily();
  const ask = ([command = "", ...rest]: readonly string[]) =>
    rpcMutation(command, rest, { cwd: fx.repo, env }, "k");
  assert.equal(ask([...high, "--catalog", "missing.yaml"]), undefined);
  assert.equal(ask(query), undefined);
  assert.equal(ask([...pick, "--surface-rule", "BOGUS"]), undefined);
  assert.ok(!existsSync(store));
  assert.ok("result" in (ask(pass) ?? {}));
});
