// `orch.py select` on a first run (no assets.yaml) and its output flags, against Python.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  createBox,
  jsonLine,
  provenRound,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const offers = "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const sized = ["--complexity", "standard", "--risk", "low", "--available", offers];
const impl = ["--role", "implementer", ...sized];
const review = ["--role", "reviewer", "--implementer", "claude-opus-5-5", ...sized];
const orchestrator = ["--role", "orchestrator", "--coordination", "1", "--available", offers];
const rubric = "size=1,uncertainty=1,deps=1,consequences=1,verification=1,coordination=1";

function box(assets: string | undefined, run: (b: Box) => void): void {
  const b = createBox({ rawLedger: "" });
  try {
    rmSync(b.ledger);
    rmSync(b.env.assetsPath);
    rmSync(join(dirname(b.env.assetsPath), "plans"), { recursive: true });
    if (assets !== undefined) writeFileSync(b.env.assetsPath, assets);
    run(b);
  } finally {
    rmSync(b.root, { recursive: true, force: true });
  }
}

function same(assets: string | undefined, args: string[]): void {
  box(assets, (b) => {
    resetWrite();
    const native = runSelect(args, b.env);
    assert.equal(existsSync(b.ledger), false);
    assert.equal(existsSync(b.env.assetsPath), assets !== undefined);
    const python = pythonSelect(b, args);
    assert.deepEqual(native, {
      kind: "handled",
      exitCode: python.status,
      stdout: python.stdout,
      stderr: python.stderr,
    });
  });
}

/** Python's answer, or a defer. */
function answeredOrDeferred(
  assets: string | undefined,
  args: string[],
  setup?: (b: Box) => void,
): void {
  box(assets, (b) => {
    setup?.(b);
    resetWrite();
    const native = runSelect(args, b.env);
    assert.equal(existsSync(b.ledger), false, args.join(" "));
    if (native.kind === "defer") return;
    const python = pythonSelect(b, args);
    assert.deepEqual(
      native,
      { kind: "handled", exitCode: python.status, stdout: python.stdout, stderr: python.stderr },
      args.join(" "),
    );
  });
}

const plain = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";
const roles = { implementer: impl, reviewer: review, orchestrator };
for (const [role, args] of Object.entries(roles)) {
  for (const [name, extra] of Object.entries({
    bare: [],
    "--fail-on-low": ["--fail-on-low"],
    "--below-tier": ["--below-tier", "stage"],
  }))
    await test(`first run ${role} ${name}`, () => {
      same(undefined, [...args, ...extra]);
    });
  for (const assets of [undefined, plain]) {
    const state = assets === undefined ? "first run" : "assets";
    await test(`${state} ${role} valid rubric`, () => {
      same(assets, [...args, "--rubric", rubric]);
    });
    await test(`${state} ${role} refused rubric`, () => {
      same(assets, [...args, "--rubric", "size=1"]);
    });
  }
}
for (const [role, args] of Object.entries({ reviewer: review, orchestrator }))
  for (const assets of [undefined, plain])
    await test(`--ui is ignored for ${role}, ${assets === undefined ? "first run" : "assets"}`, () => {
      same(assets, [...args, "--ui"]);
    });

await test("implementer --ui stays with Python", () => {
  box(undefined, (b) => {
    assert.deepEqual(runSelect([...impl, "--ui"], b.env), {
      kind: "defer",
      reason: "--ui needs Python",
    });
  });
});

// Only an item's cap reads `review.max_rounds` and only `dispatch-check` reads `dispatch.verify`.
const both =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const capped = `${both}preferences:\n  review:\n    max_rounds: 2\n`;
const verifying = (mode: string): string => `${both}preferences:\n  dispatch: {verify: ${mode}}\n`;
const item = ["--ref", "github.com/acme/orchard#7", "--run-id", "turn-1"];
const self = ["--ref", "orchestrator-self-a", "--run-id", "turn-1"];

for (const [name, assets] of Object.entries({
  "review.max_rounds": capped,
  "dispatch.verify": verifying("check"),
}))
  await test(`an item call with ${name} defers before any lock`, () => {
    for (const args of [
      [...impl, ...item],
      [...review, ...item],
      [...review, ...item.slice(0, 2)],
      [...review, ...item.slice(2)],
      [...orchestrator, ...self],
    ])
      for (const rounds of [0, 2])
        box(assets, (b) => {
          const history = Array.from({ length: rounds }, (_, i) => jsonLine(provenRound(i))).join(
            "",
          );
          writeFileSync(b.ledger, history);
          b.env.selectHooks = { beforeLock: () => assert.fail("reached a lock") };
          const before = readdirSync(dirname(b.ledger)).sort();
          resetWrite();
          assert.equal(runSelect(args, b.env).kind, "defer", args.join(" "));
          assert.equal(readFileSync(b.ledger, "utf8"), history);
          assert.deepEqual(readdirSync(dirname(b.ledger)).sort(), before);
        });
  });

await test("a max_rounds Python does not read as a count stays with it", () => {
  for (const value of ["0", "1.5", "true", "'2'"])
    box(`${both}preferences:\n  review:\n    max_rounds: ${value}\n`, (b) => {
      assert.equal(runSelect(review, b.env).kind, "defer", value);
    });
});

for (const [role, args] of Object.entries(roles))
  for (const [name, assets] of Object.entries({
    "review.max_rounds": capped,
    "dispatch.verify check": verifying("check"),
    "dispatch.verify off": verifying("off"),
  }))
    await test(`${name} leaves a ${role} ranking with no item native`, () => {
      same(assets, args);
    });

await test("another dispatch.verify or dispatch key stays with Python", () => {
  for (const dispatch of ["{verify: maybe}", "{other: 1}", "off"])
    box(`${both}preferences:\n  dispatch: ${dispatch}\n`, (b) => {
      assert.equal(runSelect(review, b.env).kind, "defer", dispatch);
    });
});

// Python refuses an empty offer list before it reads anything else, the rubric included.
for (const [role, args] of Object.entries(roles))
  for (const assets of [undefined, plain, capped, verifying("off")])
    for (const offered of ["", " , "]) {
      const state = assets === undefined ? "first run" : JSON.stringify(assets.slice(-24));
      await test(`no offers ${JSON.stringify(offered)} before a refused rubric: ${role}, ${state}`, () => {
        const empty = args.map((value) => (value === offers ? offered : value));
        for (const extra of [[], ["--rubric", "size=1"], role === "implementer" ? [] : ["--ui"]])
          answeredOrDeferred(assets, [...empty, ...extra]);
      });
      await test(`no offers ${JSON.stringify(offered)} with an item: ${role}, ${state}`, () => {
        const empty = args.map((value) => (value === offers ? offered : value));
        answeredOrDeferred(assets, [...empty, ...item, "--rubric", "size=1"]);
      });
    }

// How far Python gets before it reads the policy decides what it says about an unreadable one.
for (const file of ["AGENTS.md", ".agents/orchestration.md"])
  for (const assets of [undefined, plain])
    await test(`an unreadable ${file} with the new forms, ${assets === undefined ? "first run" : "assets"}`, () => {
      for (const offered of ["", offers])
        for (const [role, args] of Object.entries(roles))
          for (const extra of [
            ["--rubric", rubric],
            ["--rubric", "size=1"],
            ...(role === "implementer" ? [] : [["--ui"]]),
          ]) {
            const call = [...args.map((value) => (value === offers ? offered : value)), ...extra];
            answeredOrDeferred(assets, call, (b) => {
              const path = join(b.work, file);
              rmSync(path, { force: true });
              mkdirSync(path, { recursive: true });
            });
          }
    });
