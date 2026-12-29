// `orch.py select --catalog` and `--plans-dir`, against Python.
import assert from "node:assert/strict";
// Queries rank without writes. Tracking must leave both paths untouched before the lock.
// Invalid inputs defer before open. Plans never relocate the assets-local catalog.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  createBox,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { skillFile } from "../skill-dir.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const rated = (id: string, family: string, score: number): string =>
  [
    `  - id: ${id}`,
    `    name: ${id}`,
    `    family: ${family}`,
    "    rating: rated",
    "    source: example",
    "    cost: normal",
    `    scores: {high: ${score}}`,
    "    strengths: [general-coding, code-review]",
    "",
  ].join("\n");
const catalog = [
  "version: 1",
  "index_versions:",
  '  example: {name: Example, source: "https://example.invalid/r", retrieved: 2026-11-20}',
  "models:",
  rated("engine-a", "family-a", 65) + rated("engine-b", "family-b", 66),
].join("\n");

const offers = "claude:engine-a,codex:engine-b,claude:claude-opus-5-5";
const sized = ["--complexity", "hard", "--risk", "medium", "--available", offers];
const calls = {
  implementer: ["--role", "implementer", ...sized],
  reviewer: ["--role", "reviewer", "--implementer", "engine-a", ...sized],
  orchestrator: ["--role", "orchestrator", "--coordination", "1", "--available", offers],
};
const item = ["--ref", "github.com/acme/orchard#7", "--run-id", "turn-1"];

function box(run: (b: Box) => void): void {
  const b = createBox({ rawLedger: "" });
  b.env.env = { ...b.env.env, AO_LEDGER_CACHE: "0" };
  try {
    writeFileSync(join(b.work, "alt.yaml"), catalog);
    mkdirSync(join(b.work, "boards"));
    run(b);
  } finally {
    rmSync(b.root, { recursive: true, force: true });
  }
}

/** Answer, exit code and appended rows as Python's. */
function same(b: Box, args: string[]) {
  resetWrite();
  const before = readFileSync(b.ledger, "utf8");
  b.env.selectHooks = { beforeLock: () => assert.fail("query entered lock path") };
  const native = runSelect(args, b.env);
  if (native.kind !== "handled") assert.fail(JSON.stringify(native));
  const got = taken(b, before, {
    exit: native.exitCode,
    stdout: native.stdout,
    stderr: native.stderr,
  });
  assert.deepEqual(got.rows, []);
  const python = pythonSelect(b, args);
  const want = { exit: python.status, stdout: python.stdout, stderr: python.stderr };
  assert.deepEqual(got, taken(b, before, want));
  return got;
}

function defers(b: Box, args: string[]): void {
  resetWrite();
  const before = readFileSync(b.ledger, "utf8");
  assert.equal(runSelect(args, b.env).kind, "defer", args.join(" "));
  assert.equal(readFileSync(b.ledger, "utf8"), before);
}

for (const [role, args] of Object.entries(calls))
  await test(`--catalog changes the ${role} pick as in Python`, () => {
    box((b) => {
      const got = same(b, [...args, "--catalog", "alt.yaml"]);
      assert.equal(got.exit, 0, got.stdout);
      assert.ok(
        got.stdout.slice(got.stdout.lastIndexOf("action: ")).includes("engine-"),
        got.stdout,
      );
      // The shipped catalog rates neither engine, so without the flag another model is picked.
      if (role === "reviewer") return;
      const usual = same(b, args).stdout;
      assert.ok(!usual.slice(usual.lastIndexOf("action: ")).includes("engine-"), usual);
    });
  });

await test("the shipped catalog named explicitly answers the same", () => {
  box((b) => {
    same(b, [...calls.implementer, `--catalog=${skillFile("catalog.yaml")}`]);
  });
});

for (const [name, content] of Object.entries({
  missing: undefined,
  empty: "",
  scalar: "just text\n",
  unclosed: "models: [\n",
  "bare names": "models:\n  - engine-a\n",
  "a text score": catalog.replace("{high: 65}", "{high: most}"),
  "a decimal score": catalog.replace("{high: 65}", "{high: 65.0}"),
  "a scores list": catalog.replace("{high: 65}", "[65]"),
}))
  await test(`a ${name} --catalog stays with Python`, () => {
    box((b) => {
      if (content !== undefined) writeFileSync(join(b.work, "bad.yaml"), content);
      for (const args of Object.values(calls)) defers(b, [...args, "--catalog", "bad.yaml"]);
    });
  });

for (const [finding, option] of [
  ["F5", "--catalog"],
  ["F8", "--plans-dir"],
] as const)
  await test(finding + " recording defers before path checks or lock-time changes", () => {
    box((b) => {
      b.env.selectHooks = {
        beforeLock: () => {
          rmSync(join(b.work, "alt.yaml"));
          writeFileSync(join(b.work, "boards", "new.md"), "changed");
          assert.fail("entered lock path");
        },
      };
      for (const tracked of [
        // A ref and a run ID record with --catalog: select-catalog-record covers them.
        ...(option === "--catalog" ? [] : [item]),
        ["--ref", "task"],
        ["--run-id", "turn"],
        ["--plan", "plan.md"],
      ]) {
        for (const path of ["absent", option === "--catalog" ? "alt.yaml" : "boards"]) {
          const args = [...calls.implementer, ...tracked, option, path];
          assert.deepEqual(runSelect(args, b.env), {
            kind: "defer",
            reason: "recording with alternate select inputs",
          });
          assert.equal(readFileSync(b.ledger, "utf8"), "");
        }
      }
    });
  });

for (const kind of ["directory", "fifo"]) {
  const special = (path: string) => {
    if (kind === "directory") mkdirSync(path);
    else execFileSync("mkfifo", [path]);
  };
  await test(
    "F6 reject " + kind + " catalogs before open",
    { skip: process.platform === "win32" },
    () => {
      box((b) => {
        special(join(b.work, "special"));

        for (const path of ["special", "alt.yaml"]) {
          if (path === "alt.yaml") special(join(dirname(b.env.assetsPath), "catalog.local.yaml"));
          assert.deepEqual(runSelect([...calls.implementer, "--catalog", path], b.env), {
            kind: "defer",
            reason: "unsafe select input",
          });
        }
      });
    },
  );
  await test(
    "F7 ignore " + kind + " catalog beside alternate plans",
    { skip: process.platform === "win32" },
    () => {
      box((b) => {
        special(join(b.work, "catalog.local.yaml"));
        for (const args of Object.values(calls))
          same(b, [...args, "--plans-dir", "boards", "--catalog", "alt.yaml"]);
        same(b, [...calls.implementer, "--plans-dir", "boards"]);
      });
    },
  );
}
await test("invalid plan directories and files defer", () => {
  box((b) => {
    for (const path of ["absent", "alt.yaml"])
      defers(b, [...calls.implementer, "--plans-dir", path]);
    mkdirSync(join(b.work, "boards", "p.md"));
    defers(b, [...calls.implementer, "--plans-dir", "boards"]);
  });
});

await test("an enabled selection cache on an existing ledger needs Python", () => {
  box((b) => {
    b.env.env = { ...b.env.env, AO_LEDGER_CACHE: "1" };
    for (const flags of [
      ["--catalog", "alt.yaml"],
      ["--plans-dir", "boards"],
    ])
      defers(b, [...calls.implementer, ...flags]);
  });
});

await test("only the selected plans directory supplies a coordinator", () => {
  box((b) => {
    b.env.env = { ...b.env.env, T3CODE_THREAD_ID: "thread-1" };
    writeFileSync(
      join(b.work, "boards", "a.md"),
      "# a\n\nOwner thread: thread-1\nReports to: thread-2\n\n## Current state\n",
    );
    const args = [...calls.orchestrator, "--catalog", "alt.yaml"];
    assert.ok(!same(b, args).stdout.includes("ask coordinator"));
    assert.ok(
      same(b, [...args, "--plans-dir", "boards"]).stdout.includes("ask coordinator thread-2"),
    );
  });
});

for (const flag of ["--catalog", "--plans-dir"])
  for (const missing of ["--ledger", "--now", "--paths"])
    await test(`F2: ${missing} missing before ${flag} precedes stray positionals`, () => {
      box((b) => {
        defers(b, ["a", "b", missing, flag, "alt.yaml"]);
        defers(b, ["a", "b", missing, flag + "=alt.yaml"]);
        defers(b, [flag, "alt.yaml", "a", "b", missing]);
      });
    });

for (const local of [false, true])
  for (const cost of ["", "    cost: invalid", "    cost: [normal]", "    cost: normal"])
    await test(`${local ? "F4 local" : "F1 alternate"} exhausted offer with ${cost || "missing cost"}`, () => {
      box((b) => {
        writeFileSync(
          b.env.assetsPath,
          "version: 1\nproviders:\n  - id: claude\n    status: exhausted\n",
        );
        const path = local
          ? join(dirname(b.env.assetsPath), "catalog.local.yaml")
          : join(b.work, "alt.yaml");
        writeFileSync(path, catalog.replace("    cost: normal", cost));
        const args = [
          "--complexity",
          "hard",
          "--risk",
          "medium",
          "--available",
          "claude:engine-a",
          ...(local ? [] : ["--catalog", "alt.yaml"]),
        ];
        if (cost === "    cost: normal") assert.equal(same(b, args).exit, 4);
        else {
          defers(b, args);
          assert.equal(pythonSelect(b, args).status, 1);
        }
      });
    });

// Python prices every exhausted offer before it compares families with a reserve pick.
const reservePool =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n    policy: preserve\n";
const spentPools = {
  pool: "  - id: codex\n    status: exhausted\n",
  group:
    "  - id: codex\n    status: ok\n    groups: [{name: g, models: [engine-b], status: exhausted}]\n",
  lock: '  - id: codex\n    status: ok\n    groups: [{name: g, models: [engine-b], exhausted_models: {engine-b: "2099-01-01T00:00:00+00:00"}}]\n',
};
const inputs = { catalog: ["--catalog", "alt.yaml"], plans: ["--plans-dir", "boards"], none: [] };
const reserveCall = (flags: string[], offered = "claude:claude-opus-5-5,codex:engine-b") => [
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  offered,
  ...flags,
];

/** A reserve pick beside an exhausted `engine-b`, which only the local catalog rates. */
function reserveBox(b: Box, pools: string, cost: string, edit = (text: string) => text): void {
  writeFileSync(b.env.assetsPath, pools);
  writeFileSync(join(b.work, "alt.yaml"), readFileSync(skillFile("catalog.yaml")));
  const entry = edit(rated("engine-b", "family-b", 90).replace("    cost: normal", cost));
  writeFileSync(join(dirname(b.env.assetsPath), "catalog.local.yaml"), "models:\n" + entry);
}

for (const [input, flags] of Object.entries(inputs))
  for (const [scope, spent] of Object.entries(spentPools))
    await test(`R2-1: a reserve pick prices another family's spent ${scope} (${input})`, () => {
      for (const cost of ["", "    cost: invalid", "    cost: [normal]"])
        box((b) => {
          reserveBox(b, reservePool + spent, cost);
          assert.deepEqual(runSelect(reserveCall(flags), b.env), {
            kind: "defer",
            reason: "model cost",
          });
          assert.equal(readFileSync(b.ledger, "utf8"), "");
          assert.equal(pythonSelect(b, reserveCall(flags)).status, 1);
        });
      box((b) => {
        reserveBox(b, reservePool + spent, "    cost: normal");
        assert.equal(same(b, reserveCall(flags)).exit, 0);
      });
    });

for (const [name, pools, edit] of [
  [
    "a pick that is no reserve",
    reservePool.replace("preserve", "normal") + spentPools.pool,
    undefined,
  ],
  [
    "a spent offer below the floor",
    reservePool + spentPools.pool,
    (text: string) => text.replace("{high: 90}", "{high: 10}"),
  ],
  [
    "a spent unrated offer",
    reservePool + spentPools.pool,
    (text: string) => text.replace("rating: rated", "rating: unrated"),
  ],
  ["a spent avoided offer", reservePool + spentPools.pool + "    policy: avoid\n", undefined],
  ["a spent metered offer", reservePool + spentPools.pool + "    pay_per_use: true\n", undefined],
] as const)
  await test(`R2-1: ${name} needs no cost`, () => {
    for (const flags of Object.values(inputs))
      box((b) => {
        reserveBox(b, pools, "", edit);
        assert.equal(same(b, reserveCall(flags)).exit, 0);
      });
  });
