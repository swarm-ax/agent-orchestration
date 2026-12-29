import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

void test("a higher total than the base warns in one line and exits 0", (t) => {
  const root = repo(t);
  write(root, "src/owned/b.ts", 'deferNow("c");\n');
  const script = "tooling/parity/python-handoffs/check.ts";
  copyFileSync(join(import.meta.dirname, "check.ts"), join(root, script));
  write(root, "package.json", '{"type":"module"}');
  symlinkSync(join(import.meta.dirname, "../../../node_modules"), join(root, "node_modules"));
  const run = spawnSync(process.execPath, [join(root, script), "--summary"], {
    encoding: "utf8",
    env: { ...process.env, CANDIDATE_BASE: "HEAD" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stderr,
    "warning: Python handoffs grew by 1 (2 to 3) in O1 +1; details: node engine/tooling/parity/python-handoffs/check.ts --summary\n",
  );
  assert.match(run.stdout, /^O1 \(waves\): 3 site\(s\), 1 against base$/mu);
});

void test("an ambiguous handoff fails and names both files", (t) => {
  const root = repo(t);
  write(root, BATCH.replace("O1", "O2"), batch.replace("O1", "O2"));
  const { errors } = checkHandoffs(root, "HEAD");
  assert.equal(errors.length, 1);
  assert.match(
    errors[0] ?? "",
    /src\/owned\/a\.ts: claimed by O1\.json and O2\.json; action: keep that path in only one/u,
  );
});

void test("a done batch with a live handoff fails and names the edit", (t) => {
  const root = repo(t);
  write(root, BATCH, JSON.stringify({ ...JSON.parse(batch), done: true }));
  const { errors } = checkHandoffs(root, "HEAD");
  assert.equal(errors.length, 1);
  assert.match(
    errors[0] ?? "",
    /batches\/O1\.json: marked "done" but 2 .* in src\/owned\/a\.ts; action: .*remove "done"/u,
  );
  rmSync(join(root, "src/owned/a.ts"));
  assert.deepEqual(checkHandoffs(root, "HEAD").errors, []);
});

void test("a lower total passes without editing any batch file", (t) => {
  const root = repo(t);
  rmSync(join(root, "src/owned/a.ts"));
  const result = checkHandoffs(root, "HEAD");
  assert.deepEqual([result.errors, result.warnings], [[], []]);
  assert.equal(result.summary, "0 handoff sites in 0 files, -2 against base");
  assert.equal(readFileSync(join(root, BATCH), "utf8"), batch);
});

void test("an unknown base warns with the fetch and does not block", (t) => {
  const { errors, warnings } = checkHandoffs(repo(t), "origin/main");
  assert.deepEqual(errors, []);
  assert.match(warnings.join(), /^warning: .*git fetch origin main/u);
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
