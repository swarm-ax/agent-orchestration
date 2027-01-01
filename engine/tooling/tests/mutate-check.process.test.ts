import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { runMutateCheck, type MutateResult } from "../mutate-check.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { defaultScratchRoot } from "../scratch-dir.ts";

const cliPath = resolve(import.meta.dirname, "../mutate-check.ts");

function makeRepo(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "ao-mutate-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "engine/src"), { recursive: true });
  writeFileSync(join(root, "engine/package.json"), JSON.stringify({ type: "module" }), "utf8");
  writeFileSync(
    join(root, "engine/src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
    "utf8",
  );
  return root;
}

function makeMutantFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-mutant-src-"));
  const file = join(dir, name);
  writeFileSync(file, content, "utf8");
  return file;
}

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

function listMutateScratch(): string[] {
  const root = defaultScratchRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => name.startsWith("ao-mutate-"));
}

await describe("mutate-check", () => {
  void it("killed in Phase 1 skips Phase 2 completely", async (t) => {
    const repo = makeRepo(t);
    const phase2Marker = join(repo, "phase2.ran");
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "./math.ts";
test("adds", () => assert.equal(add(1, 2), 3));
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/slow.test.ts"),
      `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("should not run", () => writeFileSync(${JSON.stringify(phase2Marker)}, "ran"));
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: ["engine/src/slow.test.ts"],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });

    assert.equal(result.verdict, "killed");
    assert.equal(result.phase, "fast");
    assert.equal(result.exitCode, 0);
    assert.equal(result.slowRan, 0);
    assert.equal(existsSync(phase2Marker), false);
    assert.match(readFileSync(join(repo, "engine/src/math.ts"), "utf8"), /a \+ b/u);
  });

  void it("survived in Phase 1 runs Phase 2 with fail-fast on first test:fail", async (t) => {
    const repo = makeRepo(t);
    const secondTestMarker = join(repo, "slow-second.ran");
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("unrelated fast test", () => assert.equal(1, 1));
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/slow.test.ts"),
      `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { add } from "./math.ts";
test("first catches mutant", () => assert.equal(add(1, 2), 3));
test("second must not run", async () => {
  await new Promise((r) => setTimeout(r, 500));
  writeFileSync(${JSON.stringify(secondTestMarker)}, "ran");
  assert.equal(1, 1);
});
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/slow-second.test.ts"),
      `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("second file must not run", () => writeFileSync(${JSON.stringify(secondTestMarker)}, "ran"));
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: ["engine/src/slow.test.ts", "engine/src/slow-second.test.ts"],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });

    assert.equal(result.verdict, "killed");
    assert.equal(result.phase, "slow");
    assert.equal(result.test, "first catches mutant");
    assert.equal(result.exitCode, 0);
    assert.equal(result.fastRan, 1);
    assert.equal(existsSync(secondTestMarker), false);
  });

  void it("reports survived when both phases pass", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("fast pass", () => assert.equal(1, 1));
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/slow.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "./math.ts";
test("slow pass", () => assert.equal(add(2, 0), 2));
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: ["engine/src/slow.test.ts"],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });

    assert.equal(result.verdict, "survived");
    assert.equal(result.exitCode, 1);
    assert.equal(result.fastRan, 1);
    assert.equal(result.slowRan, 1);
  });

  void it("starts timeout after slot acquisition, not during slot wait", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("quick pass", () => assert.equal(1, 1));
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/hang.test.ts"),
      `import { test } from "node:test";
test("hangs", async () => { await new Promise((r) => setTimeout(r, 10_000)); });
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    // Simulate a fake clock where slot acquisition reports waitedMs > timeoutMs.
    let tick = 0;
    const fakeSlotHost = {
      now: () => {
        const current = tick;
        tick += 5_000;
        return current;
      },
      sleep: () => undefined,
      memory: () => ({ share: 0.1, full: 0 }),
    };
    const prevCi = process.env["CI"];
    const prevSlot = process.env["AO_VERIFY_SLOT"];
    const prevSlotDir = process.env["AO_VERIFY_SLOT_DIR"];
    const slotDir = mkdtempSync(join(tmpdir(), "ao-slot-test-"));
    t.after(() => {
      if (prevCi === undefined) Reflect.deleteProperty(process.env, "CI");
      else process.env["CI"] = prevCi;
      if (prevSlot === undefined) Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
      else process.env["AO_VERIFY_SLOT"] = prevSlot;
      if (prevSlotDir === undefined) Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT_DIR");
      else process.env["AO_VERIFY_SLOT_DIR"] = prevSlotDir;
      rmSync(slotDir, { recursive: true, force: true });
    });
    Reflect.deleteProperty(process.env, "CI");
    Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
    process.env["AO_VERIFY_SLOT_DIR"] = slotDir;

    const ok = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: [],
      timeoutMs: 3_000, // timeout-contract: keep the mutation budget shorter than the slot wait
      slotHost: fakeSlotHost,
    });
    assert.equal(ok.verdict, "survived");
    assert.ok(ok.waitedMs >= 5_000, `expected waitedMs >= 5000, got ${ok.waitedMs}`);

    const timedOut = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/hang.test.ts"],
      slow: [],
      timeoutMs: 300, // timeout-contract: expect mutation evaluation to time out
    });
    assert.equal(timedOut.verdict, "timeout");
    assert.equal(timedOut.exitCode, 124);
  });

  void it("cleans up scratch dir, leaves workspace untouched, and rejects traversal/symlinks", async (t) => {
    const repo = makeRepo(t);
    const original = readFileSync(join(repo, "engine/src/math.ts"), "utf8");
    const mutant = makeMutantFile("math.ts", "export const add = (a: number, b: number) => 0;\n");
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));
    const linkTarget = join(repo, "engine/src/link.ts");
    symlinkSync(join(repo, "engine/src/math.ts"), linkTarget);
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "./math.ts";
test("pass", () => assert.equal(add(1, 2), 0));
`,
      "utf8",
    );

    const before = new Set(listMutateScratch());
    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "survived");
    assert.equal(readFileSync(join(repo, "engine/src/math.ts"), "utf8"), original);
    const leaked = listMutateScratch().filter((name) => !before.has(name));
    assert.deepEqual(leaked, []);

    await assert.rejects(
      () =>
        runMutateCheck({
          repoRoot: repo,
          mutations: [{ dest: "../escape.ts", src: mutant }],
          fast: ["engine/src/fast.test.ts"],
          slow: [],
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
        }),
      /error:.*escapes the repo root/u,
    );
    await assert.rejects(
      () =>
        runMutateCheck({
          repoRoot: repo,
          mutations: [{ dest: "engine/src/link.ts", src: mutant }],
          fast: ["engine/src/fast.test.ts"],
          slow: [],
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
        }),
      /error:.*not a symlink/u,
    );
    await assert.rejects(
      () =>
        runMutateCheck({
          repoRoot: repo,
          mutations: [{ dest: "engine/src/missing.ts", src: mutant }],
          fast: ["engine/src/fast.test.ts"],
          slow: [],
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
        }),
      /error:.*does not exist/u,
    );
  });

  void it("prints error: and action: with exit 2 for invalid CLI args", () => {
    const missing = runCli([]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /error:/u);
    assert.match(missing.stderr, /action:/u);

    const badTimeout = runCli(["--timeout-s", "0", "--mutate", "a=b", "--fast", "c.test.ts"]);
    assert.equal(badTimeout.status, 2);
    assert.match(badTimeout.stderr, /error:/u);
    assert.match(badTimeout.stderr, /action:/u);
  });

  void it("reports error (never false killed) on syntax error or missing test", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(join(repo, "engine/src/syntax.test.ts"), `export const broken = (;\n`, "utf8");
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("only test", () => assert.equal(1, 1));
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const syntaxErr: MutateResult = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/syntax.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(syntaxErr.verdict, "error");
    assert.equal(syntaxErr.exitCode, 3);

    const missingErr = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/does-not-exist.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(missingErr.verdict, "error");
    assert.equal(missingErr.exitCode, 3);

    const noMatch = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: [],
      pattern: "no-such-pattern",
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(noMatch.verdict, "error");
    assert.equal(noMatch.exitCode, 3);
  });

  void it("SIGKILLs a child and detached grandchild ignoring SIGTERM on timeout", async (t) => {
    const repo = makeRepo(t);
    const beatDir = mkdtempSync(join(tmpdir(), "ao-mutate-beat-"));
    t.after(() => rmSync(beatDir, { recursive: true, force: true }));
    const beatFile = join(beatDir, "heartbeat.txt");
    const childCode = `import fs from "node:fs"; process.on("SIGTERM", () => {}); let n = 0; const beat = () => fs.writeFileSync(${JSON.stringify(beatFile)}, String(++n)); beat(); setInterval(beat, 25).unref(); setTimeout(() => {}, 30000);`;
    writeFileSync(
      join(repo, "engine/src/ignore-term.test.ts"),
      `import { spawn } from "node:child_process";
import { test } from "node:test";
test("spawns detached grandchild ignoring sigterm", async () => {
  process.on("SIGTERM", () => {});
  const child = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(childCode)}], { detached: true, stdio: "ignore" });
  child.unref();
  await new Promise((r) => setTimeout(r, 30_000));
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/ignore-term.test.ts"],
      slow: [],
      timeoutMs: 3_000, // timeout-contract: exercise process-tree termination
    });
    assert.equal(result.verdict, "timeout");
    assert.equal(result.exitCode, 124);
    assert.equal(existsSync(beatFile), true);
    const afterKill = readFileSync(beatFile, "utf8");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(readFileSync(beatFile, "utf8"), afterKill);
  });

  void it("fails closed with exit 2 when bwrap is missing from PATH", (t) => {
    const repo = makeRepo(t);
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const res = runCli(
      ["--repo", repo, "--mutate", `engine/src/math.ts=${mutant}`, "--fast", "engine/src/math.ts"],
      { ...process.env, PATH: "" },
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /error:.*bwrap/u);
    assert.match(res.stderr, /action:/u);
  });

  void it("allows subprocesses with stdio: 'ignore' inside bwrap", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/ignore-stdio.test.ts"),
      `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("spawns subprocess with stdio ignore", () => {
  const r = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0);
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/ignore-stdio.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "survived");
    assert.equal(result.exitCode, 1);
  });

  void it("prevents writes through the overlay from modifying the original workspace", async (t) => {
    const repo = makeRepo(t);
    const untouched = join(repo, "engine/src/untouched.txt");
    writeFileSync(untouched, "original\n", "utf8");
    writeFileSync(
      join(repo, "engine/src/writer.test.ts"),
      `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("cannot mutate original repo", () => {
  assert.throws(() => writeFileSync(${JSON.stringify(untouched)}, "corrupted\\n"), { code: "EROFS" });
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/writer.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "survived");
    assert.equal(readFileSync(untouched, "utf8"), "original\n");
  });

  void it("redirects imports with query strings to the mutated copy", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/query.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "./math.ts?mode=demo";
test("query import catches mutant", () => assert.equal(add(1, 2), 3));
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/query.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "killed");
    assert.equal(result.exitCode, 0);
  });

  void it("rejects unsupported .py mutations and symlinked intermediate directories", (t) => {
    const repo = makeRepo(t);
    mkdirSync(join(repo, "skills"), { recursive: true });
    writeFileSync(join(repo, "skills/helper.py"), "def f(): return 1\n", "utf8");
    const pyMutant = makeMutantFile("helper.py", "def f(): return 2\n");
    t.after(() => rmSync(resolve(pyMutant, ".."), { recursive: true, force: true }));
    symlinkSync(join(repo, "engine/src"), join(repo, "engine/alias"));
    const tsMutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(tsMutant, ".."), { recursive: true, force: true }));

    const pyCli = runCli([
      "--repo",
      repo,
      "--mutate",
      `skills/helper.py=${pyMutant}`,
      "--fast",
      "engine/src/math.ts",
    ]);
    assert.equal(pyCli.status, 2);
    assert.match(pyCli.stderr, /error:.*unsupported mutation file extension/u);
    assert.match(pyCli.stderr, /action:/u);

    const symCli = runCli([
      "--repo",
      repo,
      "--mutate",
      `engine/alias/math.ts=${tsMutant}`,
      "--fast",
      "engine/src/math.ts",
    ]);
    assert.equal(symCli.status, 2);
    assert.match(symCli.stderr, /error:.*symlinked directory/u);
    assert.match(symCli.stderr, /action:/u);
  });

  void it("reports error (never false killed) when a Phase 2 before() hook throws", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/fast.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("fast passes", () => assert.equal(1, 1));
`,
      "utf8",
    );
    writeFileSync(
      join(repo, "engine/src/hook-fail.test.ts"),
      `import { before, test } from "node:test";
before(() => { throw new Error("setup boom"); });
test("never runs", () => {});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/fast.test.ts"],
      slow: ["engine/src/hook-fail.test.ts"],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "error");
    assert.equal(result.phase, "slow");
    assert.equal(result.exitCode, 3);
  });

  void it("reports error (never false killed) when a nested before() inside describe() throws", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/nested-hook.test.ts"),
      `import { before, describe, test } from "node:test";
describe("suite", () => {
  before(() => { throw new Error("nested setup boom"); });
  test("cancelled by parent", () => {});
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/nested-hook.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "error");
    assert.equal(result.exitCode, 3);
  });

  void it("reports error (never false killed) when a test fails with EROFS from ro-bind", async (t) => {
    const repo = makeRepo(t);
    const untouched = join(repo, "engine/src/untouched.txt");
    writeFileSync(untouched, "original\n", "utf8");
    writeFileSync(
      join(repo, "engine/src/erofs.test.ts"),
      `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("fails with EROFS", () => {
  writeFileSync(${JSON.stringify(untouched)}, "corrupted\\n");
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/erofs.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "error");
    assert.equal(result.exitCode, 3);
    assert.equal(readFileSync(untouched, "utf8"), "original\n");
  });

  void it("ignores failing test.todo() instead of reporting false killed", async (t) => {
    const repo = makeRepo(t);
    writeFileSync(
      join(repo, "engine/src/todo.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test.todo("known pending assertion", () => {
  assert.equal(1, 2);
});
test("passing test", () => {
  assert.equal(1, 1);
});
`,
      "utf8",
    );
    const mutant = makeMutantFile(
      "math.ts",
      "export const add = (a: number, b: number) => a - b;\n",
    );
    t.after(() => rmSync(resolve(mutant, ".."), { recursive: true, force: true }));

    const result = await runMutateCheck({
      repoRoot: repo,
      mutations: [{ dest: "engine/src/math.ts", src: mutant }],
      fast: ["engine/src/todo.test.ts"],
      slow: [],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.verdict, "survived");
    assert.equal(result.exitCode, 1);
    assert.equal(result.fastRan, 1);
  });
});
