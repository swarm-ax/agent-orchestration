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

import { checkHandoffs, claimsOf, readBatches, sourcePaths } from "./check.ts";
import { countHandoffs } from "./scan.ts";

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
  for (const name of ["action-errors.ts", "check.ts", "scan.ts"])
    copyFileSync(join(import.meta.dirname, name), join(root, dirname(script), name));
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
    /src\/owned\/a\.ts: claimed by O1\.json "owned\/" and O2\.json "owned\/"; action: keep only one/u,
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
  const doneResult = checkHandoffs(root, "HEAD");
  assert.deepEqual(doneResult.errors, []);
  assert.deepEqual(doneResult.warnings, []);
});

void test("a batch with 0 sites and no done warns without failing", (t) => {
  const root = repo(t);
  rmSync(join(root, "src/owned/a.ts"));
  const { errors, warnings } = checkHandoffs(root, "HEAD");
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0],
    'warning: engine/tooling/parity/python-handoffs/batches/O1.json: 0 Python handoff(s) remain; action: add "done": true to engine/tooling/parity/python-handoffs/batches/O1.json',
  );
});

void test("a lower total passes without editing any batch file", (t) => {
  const root = repo(t);
  write(root, "src/owned/a.ts", 'deferNow("a");\n');
  const result = checkHandoffs(root, "HEAD");
  assert.deepEqual([result.errors, result.warnings], [[], []]);
  assert.equal(result.summary, "1 handoff sites in 1 files, -1 against base");
  assert.equal(readFileSync(join(root, BATCH), "utf8"), batch);
});

void test("an unknown base warns with the fetch and does not block", (t) => {
  const { errors, warnings } = checkHandoffs(repo(t), "origin/main");
  assert.deepEqual(errors, []);
  assert.match(warnings.join(), /^warning: .*git fetch origin main:refs\/remotes\/origin\/main$/u);
});

void test("committed batches never tie on a path", () => {
  const batches = readBatches(join(import.meta.dirname, "../../.."));
  const paths = batches.flatMap((entry) => entry.paths);
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(
    claimsOf("commands-routing/defer.ts", batches).map((claim) => claim.batch.batch),
    ["O2"],
  );
});

void test("resolves static names and import aliases, not variable keys", () => {
  const counted = [
    'host["deferNow"]("x");',
    "host[`deferNow`]('x');",
    'const a = { "status": "defer" }; const b = { ["kind"]: `defer` };',
    'import { deferNow as bail, orDefer as attempt } from "./x.ts"; bail("x"); attempt(run);',
    'host["\\x64eferNow"]("x");',
  ];
  assert.deepEqual(
    counted.map((source) => countHandoffs("x.ts", source)),
    [1, 1, 2, 2, 1],
  );
  const dynamic = [
    'const status = "reason"; const r = { [status]: "defer" };',
    'const deferNow = "report"; host[deferNow]("x");',
    'import { report as bail } from "./x.ts"; bail("defer");',
  ];
  for (const source of dynamic) assert.equal(countHandoffs("x.ts", source), 0, source);
});

void test("counts executable transports, not types, tests or labels", () => {
  const counted = [
    "spawn(`python3`, []);",
    'spawn(ts ? node : "python3", []);',
    'const command = ["python3", script, "--help"];',
    'join(dir, "bridge.py");',
    'const python = "python3"; spawn(python, []);',
    'run({ command: "python3" });',
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
  const ignored = [
    'const label = "python3"; type RuntimeName = "python3";',
    'interface R { name: "python3" } let v: "bridge.py" | undefined;',
    'export const fixture = "not-a-bridge.py"; spawn("not-a-bridge.py");',
    'path.endsWith("/bridge.py"); if (name === "python3") run();',
    'const view = { label: "python3", python3: true };',
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
});

void test("native Windows separators reach the same owner", () => {
  const found = sourcePaths(["src\\owned\\a.ts", "src\\owned\\a.test.ts"]);
  assert.deepEqual(found, ["src/owned/a.ts"]);
  const entry = { file: "O1.json", batch: "O1", owner: "waves", paths: ["owned/"] };
  assert.equal(claimsOf((found[0] ?? "").slice("src/".length), [entry]).length, 1);
});

void test("a shallow clone's recovery command restores the comparison", (t) => {
  const origin = repo(t);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(origin, "branch", "-M", "main");
  git(origin, "switch", "-qc", "topic");
  write(origin, "src/owned/b.ts", 'deferNow("c");\n');
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "topic");
  const clone = mkdtempSync(join(tmpdir(), "handoffs-shallow-"));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  git(clone, "clone", "-q", "--depth=1", "--branch=topic", `file://${origin}`, ".");
  const [warning = ""] = checkHandoffs(clone, "origin/main").warnings;
  const action = /shallow clone; action: (.*)$/u.exec(warning)?.[1] ?? "";
  assert.match(action, /^git fetch --unshallow origin && git fetch origin main:/u);
  for (const command of action.split(" && ")) git(clone, ...command.split(" ").slice(1));
  assert.match(checkHandoffs(clone, "origin/main").warnings.join(), /grew by 1 \(2 to 3\)/u);
});

void test("an invalid manifest fails and names the file and field", (t) => {
  const root = repo(t);
  const valid = JSON.parse(batch) as Record<string, unknown>;
  for (const [change, problem] of [
    [{ owner: 0 }, "owner"],
    [{ paths: [] }, "paths"],
    [{ paths: ["owned/", 1] }, "paths"],
    [{ done: "yes" }, "done"],
  ] as const) {
    write(root, BATCH, JSON.stringify({ ...valid, ...change }));
    assert.throws(() => checkHandoffs(root, "HEAD"), new RegExp(`O1\\.json: "${problem}"`, "u"));
  }
  write(root, BATCH, "{");
  assert.throws(() => checkHandoffs(root, "HEAD"), /O1\.json: not valid JSON/u);
});

void test("display calls are not transports; received members and Windows paths are", () => {
  const counted = [
    'const settings = { command: "python3" }; spawn(settings.command, []);',
    'const s = { run: { command: "python3" } } as const; spawn(s.run["command"], []);',
    'const settings = { command: "python3" }; spawn(settings);',
    'spawn("C:\\\\engine\\\\bridge.py", []);',
    'console.log(["python3", script, "--help"].join(" "));',
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
  const ignored = [
    'console.log("python3");',
    'console.error("python3" as const); process.stdout.write(`bridge.py`);',
    'console.log(ok ? "python3" : name);',
    'const s = { command: "python3" }; console.log(s.command); spawn(s.other, []);',
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
});

void test("type-only imports and shadowed aliases are not the primitive", () => {
  const wire = 'import { Defer as Wire } from "./x.ts";';
  const ignored = [
    'import type { Defer as Wire } from "./x.ts"; new Wire();',
    'import { type Defer as Wire } from "./x.ts"; new Wire();',
    `${wire} function f(Wire: new () => object) { new Wire(); }`,
    `${wire} const f = ({ Wire }: any) => new Wire();`,
    `${wire} { const Wire = Other; new Wire(); }`,
    `${wire} function f() { let Wire = Other; return () => new Wire(); }`,
    `${wire} function f() { function Wire() {} Wire(); }`,
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
  const outside = `${wire} function f(Wire: any) { new Wire(); } new Wire();`;
  assert.equal(countHandoffs("x.ts", outside), 1);
});

void test("a primitive's own name is checked for type-only imports and runtime bindings", () => {
  const value = 'import { Defer } from "./x.ts";';
  const ignored = [
    'import type { Defer } from "./x.ts"; new Defer();',
    'import { type Defer } from "./x.ts"; new Defer();',
    `${value} function f(Defer: any) { new Defer(); }`,
    `${value} try {} catch (Defer) { Defer(); }`,
    `${value} function f() { if (x) { var Defer = Other; } new Defer(); }`,
    'import { Defer as Wire } from "./x.ts"; function f() { { var Wire = Other; } new Wire(); }',
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
  const counted = [
    `${value} new Defer();`,
    `${value} function f(Defer: any) {} new Defer();`,
    `${value} function f() { var Defer = Other; } new Defer();`,
    'const defer = (why: string) => fail(why); defer("x");',
    "function f(host: any) { host.deferNow(); }",
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
});

void test("a body or namespace var binds only the code inside it", () => {
  const value = 'import { Defer } from "./x.ts";';
  const counted = [
    `${value} function f(x = new Defer()) { var Defer = Other; }`,
    `${value} const f = (x = new Defer()) => { var Defer = Other; };`,
    'const s = { command: "python3" }; function f(x = spawn(s.command, [])) { var s = Other; }',
    `${value} namespace N { var Defer = Other; } new Defer();`,
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
  const ignored = [
    `${value} namespace N { var Defer = Other; new Defer(); }`,
    `${value} namespace N { if (x) { var Defer = Other; } const f = () => new Defer(); }`,
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
});

void test("the nearest declaration of a primitive's own name decides", () => {
  const helper = "function inner() { function defer() {} defer(); }";
  const counted = [
    `function outer(defer: () => void) { ${helper} }`,
    `try {} catch (defer) { ${helper} }`,
    `var defer = Other; ${helper}`,
    `import type { defer } from "./x.ts"; ${helper}`,
    `function outer(defer: any) { namespace N { export function defer() {} defer(); } }`,
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
  const nearer = "function f() { function defer() {} return (defer: any) => defer(); }";
  assert.equal(countHandoffs("x.ts", nearer), 0);
});

void test("a switch discriminant is outside the scope its cases share", () => {
  for (const source of [
    "function f(defer: () => number) { switch (defer()) { case 0: function defer() {} } }",
    'import type Defer from "./x.ts"; switch (new Defer()) { case 0: class Defer {} }',
  ])
    assert.equal(countHandoffs("x.ts", source), 0, source);
  for (const source of [
    "function f(defer: any) { switch (x) { case defer(): break; case 1: function defer() {} } }",
    "function f(defer: any) { switch (x) { case 0: defer(); case 1: function defer() {} } }",
  ])
    assert.equal(countHandoffs("x.ts", source), 1, source);
});

void test("default and namespace type imports are not the primitive", () => {
  for (const source of [
    'import type Defer from "./x.ts"; new Defer();',
    'import type * as Defer from "./x.ts"; new Defer();',
  ])
    assert.equal(countHandoffs("x.ts", source), 0, source);
  assert.equal(countHandoffs("x.ts", 'import Defer from "./x.ts"; new Defer();'), 1);
});

void test("displayed values are not transports and bindings keep their scope", () => {
  const ignored = [
    'console.log({ runtime: "python3" });',
    'process.stderr.write(`runtime: ${"python3"}`);',
    'console.log("runtime " + { ...{ name: "python3" } });',
    'const s = { command: "python3" }; function f(s: { command: string }) { spawn(s.command, []); }',
    'const c = "python3"; try {} catch (c) { spawn(c, []); }',
  ];
  for (const source of ignored) assert.equal(countHandoffs("x.ts", source), 0, source);
  const counted = [
    'console.log({ replay: ["python3", script].join(" ") });',
    'console.log(spawnSync("python3", []));',
    'const s = { command: "python3" }; function f() { spawn(s.command, []); }',
    'function f() { if (x) { var c = "python3"; } spawn(c, []); }',
    'export const c = "python3"; function f() { spawn(c, []); }',
  ];
  for (const source of counted) assert.equal(countHandoffs("x.ts", source), 1, source);
});

void test("a wrapped transport counts once", () => {
  for (const source of [
    'spawn("python3" as const, []);',
    'spawn(("python3" satisfies string)!, []);',
    "spawn(`python3` as string, []);",
  ])
    assert.equal(countHandoffs("x.ts", source), 1, source);
});

void test("a pattern that could match nothing fails and names the file and value", (t) => {
  const root = repo(t);
  const valid = JSON.parse(batch) as Record<string, unknown>;
  for (const pattern of [
    "owned\\a.ts",
    "./owned/",
    "owned/**",
    "owned/*.ts",
    "/owned/",
    "a/../b",
    "owned//",
    "owned//a.ts",
    "C:/owned/",
    "owned/*\n",
    "owned /a.ts",
    "owned\u0000",
  ]) {
    write(root, BATCH, JSON.stringify({ ...valid, paths: [pattern] }));
    assert.throws(
      () => checkHandoffs(root, "HEAD"),
      (error: Error) =>
        error.message.includes(`O1.json: "paths" entry ${JSON.stringify(pattern)} must be`),
      pattern,
    );
  }
});

void test("equivalent patterns in one manifest are one claim", (t) => {
  const root = repo(t);
  const paths = ["owned/", "owned/*"];
  write(root, BATCH, JSON.stringify({ ...JSON.parse(batch), paths }));
  assert.deepEqual(checkHandoffs(root, "HEAD").errors, []);
  write(root, BATCH.replace("O1", "O2"), batch.replace("O1", "O2"));
  assert.match(
    checkHandoffs(root, "HEAD").errors.join(),
    /claimed by O1\.json "owned\/" and O2\.json "owned\/"; action/u,
  );
});

void test("reports action errors from cross-file callers, once per throw", (t) => {
  const root = repo(t);
  write(
    root,
    "src/owned/input.ts",
    [
      'export function single() { throw new Error("bad input; action: fix it"); }',
      "export function multi() {",
      "  throw new Error(",
      "    `bad ${input}\naction: fix it`,",
      "  );",
      "}",
      'export const native = () => { throw new Error("bad input; action: fix it"); };',
    ].join("\n"),
  );
  write(
    root,
    "src/owned/entry.ts",
    'export { single as validate, multi, native } from "./input.ts";',
  );
  write(
    root,
    "src/owned/caller.ts",
    [
      'import * as input from "./entry.ts";',
      'import { deferNow as fallback } from "./result.ts";',
      "function parse() { input.multi(); }",
      "export function run() {",
      "  try { input.validate(); parse(); } catch (error) { return fallback(String(error)); }",
      "}",
      "export function refuse() {",
      "  try { input.native(); } catch (error) { console.error(String(error)); return 1; }",
      "}",
    ].join("\n"),
  );
  const { summary, warnings } = checkHandoffs(root, "HEAD");
  assert.match(summary, /2 hidden handoff\(s\) among 3 action error\(s\)/u);
  assert.deepEqual(
    warnings
      .map((warning) => /^warning: (src\/[^:]+:\d+): action error/u.exec(warning)?.[1])
      .filter((path) => path !== undefined),
    ["src/owned/input.ts:1", "src/owned/input.ts:3"],
  );
});

void test("distinguishes native guards and resolves synchronous callback wrappers", (t) => {
  const root = repo(t);
  write(
    root,
    "src/owned/a.ts",
    [
      'function checked() { throw new Error("action: fix the input"); }',
      'function native() { throw new Error("action: fix the other input"); }',
      "function wrap(run: () => unknown) {",
      '  try { return run(); } catch { return { status: "defer" }; }',
      "}",
      "export function shadowed(checked: () => unknown) { wrap(checked); }",
      "export function deferred() { wrap(() => [1].map(() => checked())); }",
      "export function refused() {",
      "  try { native(); } catch (error) {",
      '    if (error instanceof Error) return { status: "handled" };',
      '    return { status: "defer" };',
      "  }",
      "}",
      "export function typed() {",
      "  try { native(); } catch (error) {",
      "    if (error instanceof Deferral) return deferNow(error.message);",
      "    throw error;",
      "  }",
      "}",
    ].join("\n"),
  );
  const { summary, warnings } = checkHandoffs(root, "HEAD");
  assert.match(summary, /1 hidden handoff\(s\) among 2 action error\(s\)/u);
  assert.match(warnings.join("\n"), /src\/owned\/a\.ts:1: action error/u);
  assert.doesNotMatch(warnings.join("\n"), /src\/owned\/a\.ts:2: action error/u);
});
