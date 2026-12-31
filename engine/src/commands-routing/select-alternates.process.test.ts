// `orch.py select --catalog` and `--plans-dir`, against Python.
import assert from "node:assert/strict";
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
const shipped = ["--role", "reviewer", "--implementer", "claude-opus-5-5", ...sized];
const item = ["--ref", "github.com/acme/orchard#7", "--run-id", "turn-1"];

function box(run: (b: Box) => void): void {
  const b = createBox({ rawLedger: "" });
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
  const native = runSelect(args, b.env);
  if (native.kind !== "handled") assert.fail(JSON.stringify(native));
  const got = taken(b, before, {
    exit: native.exitCode,
    stdout: native.stdout,
    stderr: native.stderr,
  });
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

for (const role of ["implementer", "reviewer"] as const)
  await test(`--catalog records a ${role} item as in Python`, () => {
    box((b) => {
      const got = same(b, [...calls[role], ...item, "--catalog", "alt.yaml"]);
      assert.equal(got.rows.length, 1, got.stdout);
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

const pausing = `# P

## Current state
<!-- orch:paused {"ref acme/orchard#7": "wait"} -->

[repository](https://github.com/acme/orchard)

### Items

| ID | PR/issue | State | Needs owner |
| --- | --- | --- | --- |
| A | #7 | pendiente | no |
`;

for (const [role, args] of Object.entries({ implementer: calls.implementer, reviewer: shipped })) {
  await test(`--plans-dir away from a pausing plan dispatches the ${role}`, () => {
    box((b) => {
      writeFileSync(join(dirname(b.env.assetsPath), "plans", "p.md"), pausing);
      defers(b, [...args, ...item]);
      for (const folder of ["boards", "absent"]) {
        const got = same(b, [...args, ...item, "--plans-dir", folder]);
        assert.equal(got.exit, 0, got.stdout);
      }
    });
  });
  await test(`--plans-dir with a pausing plan holds the ${role} in Python`, () => {
    box((b) => {
      writeFileSync(join(b.work, "boards", "p.md"), pausing);
      defers(b, [...args, ...item, "--plans-dir", "boards"]);
    });
  });
}

await test("--plans-dir naming the usual folder changes nothing", () => {
  box((b) => {
    const usual = join(dirname(b.env.assetsPath), "plans");
    for (const args of [calls.implementer, shipped, calls.orchestrator])
      same(b, [...args, "--plans-dir", usual]);
  });
});

// Python opens the literal path: `alt.yaml/.` is not a folder to it, while `resolve` drops the `/.`.
await test("a --catalog path resolve would rewrite stays with Python", () => {
  box((b) => {
    mkdirSync(join(b.work, "sub"));
    writeFileSync(join(b.work, "sub", "alt.yaml"), catalog);
    for (const path of ["alt.yaml/.", "./alt.yaml", "sub//alt.yaml", "sub/./alt.yaml"])
      for (const args of [...Object.values(calls), [...calls.implementer, ...item]])
        defers(b, [...args, "--catalog", path]);
  });
});

await test("a --plans-dir path resolve would rewrite stays with Python", () => {
  box((b) => {
    writeFileSync(join(b.work, "plain"), "");
    for (const folder of ["plain/.", "boards/.", "boards/", "./boards", "boards//"])
      for (const args of [...Object.values(calls), [...calls.implementer, ...item]])
        defers(b, [...args, "--plans-dir", folder]);
  });
});

// Python keeps each of these a float, or an integer this runtime cannot hold.
for (const score of ["66.0000000000000001", "9007199254740993", "9".repeat(400), "066"]) {
  await test(`a catalog score spelled ${score.slice(0, 24)} stays with Python`, () => {
    box((b) => {
      writeFileSync(join(b.work, "odd.yaml"), catalog.replace("{high: 66}", `{high: ${score}}`));
      for (const args of Object.values(calls)) defers(b, [...args, "--catalog", "odd.yaml"]);
      const local = join(dirname(b.env.assetsPath), "catalog.local.yaml");
      writeFileSync(
        local,
        `models:\n  - id: engine-b\n    family: family-b\n    scores: {high: ${score}}\n`,
      );
      for (const args of Object.values(calls)) defers(b, [...args, "--catalog", "alt.yaml"]);
    });
  });
}

// Python reads each once, before its lock: a later change must not turn into a defer there.
for (const [name, flag, change] of [
  ["a removed --catalog", "--catalog", (path: string) => rmSync(path)],
  ["a rewritten --catalog", "--catalog", (path: string) => writeFileSync(path, "models: [\n")],
  ["a removed --plans-dir", "--plans-dir", (path: string) => rmSync(path, { recursive: true })],
] as const)
  for (const role of ["implementer", "reviewer"] as const)
    await test(`${name} after the first read still records the ${role} as Python`, () => {
      box((b) => {
        const value = flag === "--catalog" ? "alt.yaml" : "boards";
        const path = join(b.work, value);
        // The shipped catalog rates no engine, so without `--catalog` the reviewer names another.
        const base = role === "reviewer" && flag !== "--catalog" ? shipped : calls[role];
        const args = [...base, ...item, flag, value];
        let locked = 0;
        b.env.selectHooks = {
          beforeLock: () => {
            if (locked++ === 0) change(path);
          },
        };
        const before = readFileSync(b.ledger, "utf8");
        resetWrite();
        const native = runSelect(args, b.env);
        assert.ok(locked > 0, "no lock");
        if (native.kind !== "handled") assert.fail(JSON.stringify(native));
        const got = taken(b, before, {
          exit: native.exitCode,
          stdout: native.stdout,
          stderr: native.stderr,
        });
        assert.equal(got.rows.length, 1, got.stdout);
        if (flag === "--catalog") writeFileSync(path, catalog);
        else mkdirSync(path, { recursive: true });
        const python = pythonSelect(b, args);
        const want = { exit: python.status, stdout: python.stdout, stderr: python.stderr };
        assert.deepEqual(got, taken(b, before, want));
      });
    });
