import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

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
} from "./keyed-gates-fixture.test.ts";
import { rpcHandler } from "./rpc-gates.ts";
import { rehearse } from "./wrote.ts";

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
  void test(`rehearsing ${name} sees how it ends and leaves no trace`, () => {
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
    const answer = rehearse(() => rpcHandler(command)(command, rest, { cwd: fx.repo, route }));
    assert.equal(answer?.status === "defer" ? answer.reason : answer?.status, seen);
    assert.deepEqual(tree(), before);
  });
