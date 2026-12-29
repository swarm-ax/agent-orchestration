import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkHandoffs, countHandoffs, ownersOf, readBatches } from "./check.ts";

const BATCH = "tooling/parity/python-handoffs/batches/O1.json";
const batch = JSON.stringify({ batch: "O1", owner: "waves", paths: ["owned/"] });
const two = 'deferNow("a");\ndeferNow("b");\n';

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A repository whose committed base has two owned sites. */
function repo(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "handoffs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  git("init", "-q");
  write(root, BATCH, batch);
  write(root, "src/owned/a.ts", two);
  git("add", "-A");
  git("commit", "-qm", "base");
  return root;
}

void test("counts calls, defer results and transports, not text or types", () => {
  const source = [
    'deferNow("x"); host.deferNow("y"); new Defer("z"); orDefer(run, "r");',
    'const r = { status: "defer" as const }; const k = { kind: "defer" };',
    'spawn("python3", [new URL("../bridge.py", import.meta.url)]);',
    '// deferNow("comment")',
    'type T = { status: "defer" }; const help = "python3 orch.py"; runDefer();',
  ].join("\n");
  assert.equal(countHandoffs("x.ts", source), 8);
});

void test("an unclassified new handoff fails and names the edit", (t) => {
  const root = repo(t);
  write(root, "src/owned/a.ts", 'deferNow("a");\n');
  write(root, "src/fresh/b.ts", 'deferNow("new");\n');
  const { errors } = checkHandoffs(root, "HEAD");
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /src\/fresh\/b\.ts.*add "fresh\/b\.ts" to "paths"/u);
});

void test("a classified handoff moved between files passes", (t) => {
  const root = repo(t);
  write(root, "src/owned/a.ts", 'deferNow("a");\n');
  write(root, "src/owned/b.ts", 'deferNow("b");\n');
  assert.deepEqual(checkHandoffs(root, "HEAD").errors, []);
});

void test("a higher total than the base fails", (t) => {
  const root = repo(t);
  write(root, "src/owned/b.ts", 'deferNow("c");\n');
  const { errors } = checkHandoffs(root, "HEAD");
  assert.match(errors.join(), /grew from 2 to 3 \(src\/owned\/b\.ts \+1\)/u);
});

void test("a lower total passes without editing any batch file", (t) => {
  const root = repo(t);
  rmSync(join(root, "src/owned/a.ts"));
  const result = checkHandoffs(root, "HEAD");
  assert.deepEqual(result, { errors: [], summary: "0 handoff sites in 0 files, -2 against base" });
  assert.equal(readFileSync(join(root, BATCH), "utf8"), batch);
});

void test("an unknown base names the fetch", (t) => {
  assert.throws(() => checkHandoffs(repo(t), "origin/main"), /git fetch origin main/u);
});

void test("committed batches never tie on a path", () => {
  const batches = readBatches(join(import.meta.dirname, "../../.."));
  const paths = batches.flatMap((entry) => entry.paths);
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(
    ownersOf("commands-routing/defer.ts", batches).map((entry) => entry.batch),
    ["O2"],
  );
});
