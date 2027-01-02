// The scriptc#5798 guard on scriptc's real IR: it rejects every Map entries-iterator loop form,
// allows the safe ones, fails closed on IR it cannot read, and the safe rewrites print Node's values
// in --optimization release and speed builds. Delete with the guard once #5798 is fixed upstream.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { emitIr, guardNativeIr, MAP_ITER_ACTION, mapIterLoops } from "./scriptc-map-iter-guard.ts";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

function scratch(t: TestContext, bin = join(engine, "node_modules", ".bin")) {
  const dir = mkdtempSync(join(tmpdir(), "ao-map-iter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TMPDIR: dir,
    SCRIPTC_CHECKER_SERVER: "0",
    SCRIPTC_CODEGEN_SERVER: "0",
    SCRIPTC_STATE_DIR: join(dir, "state"),
    SCRIPTC_CACHE_DIR: join(dir, "cache"),
  };
  return { dir, env };
}

/** One function per line, all called, so each reported line names one case. */
function program(dir: string, cases: string[]): string {
  const calls = cases.map((_, i) => `c${i}(m, 2)`).join(", ");
  const file = join(dir, "cases.ts");
  writeFileSync(
    file,
    `const mul = (a: number, b: number): number => a * b;\n${cases.map((body, i) => body.replace("function c", `function c${i}`)).join("\n")}\nconst m = new Map<string, number>([["a", 1.29]]);\nconsole.log(mul(1, 1), ${calls});\n`,
  );
  return file;
}

const REJECT = [
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [, w] of m) s += w * f; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [, w] of m.entries()) s += w / f; return s; }",
  'function c(m: Map<string, number>, f: number): number { let s = 0; let k = ""; let w = 0; for ([k, w] of m) s += (w % f) + k.length; return s; }',
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const p of m) { const [, w] = p; s += w * f; } return s; }",
  "function c(m: ReadonlyMap<string, number>, f: number): number { let s = 0; for (const [, w] of m) s += w * f; return s; }",
  "function c(m: Map<string, number> | undefined, f: number): number { let s = 0; for (const [, w] of m ?? []) s += w * f; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [, w] of m) s += mul(w, f); return s; }",
];

const ALLOW = [
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const w of m.values()) s += w * f; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const k of m.keys()) s += (m.get(k) ?? 0) / f; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; m.forEach((w, k) => { s += (w % f) + k.length; }); return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [k, w] of [...m]) s += mul(w, f) + k.length; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [k, w] of Array.from(m)) s += w * f + k.length; return s; }",
  'function c(m: Map<string, number>, f: number): number { let s = m.size; const rows: [string, { w: number }][] = [["a", { w: 1.29 }]]; for (const [i, [, { w }]] of rows.entries()) s += w * f + i; return s; }',
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const [k, w] of Object.entries(Object.fromEntries(m))) s += w * f + k.length; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const w of new Set(m.values())) s += w * f; return s; }",
  "function c(m: Map<string, number>, f: number): number { let s = 0; for (const k of m.keys()) s += k.length; for (const w of m.values()) s += w * f; return s; }",
];

await test("the guard rejects every Map entries-iterator loop form in scriptc's IR", async (t) => {
  const { dir, env } = scratch(t);
  const file = program(dir, REJECT);
  const loops = mapIterLoops(await emitIr(file, join(dir, "ir.json"), env));
  assert.deepEqual(
    loops,
    REJECT.map((_, i) => ({ file, line: i + 2 })),
  );
});

// User classes named like scriptc's helpers: %map.total (the review's repro), %map.entries,
// %map.static:values, %map.forEach%<hash> (generic) and %collection.ingest.
const NAMED_LIKE_HELPERS = `const t = new Map<string, number>([["a", 1.29]]);
class map {
  total(f: number){ let s=0; for (const l of ["a","b"]) { const t=new Map<string,{weight:number}>(); t.set(l,{weight:1.29}); for (const [,{weight}] of t) { s += weight*f; } } return s; }
  entries(f: number): number { let s = 0; for (const [, w] of t) s += w * f; return s; }
  static values(f: number): number { let s = 0; for (const [, w] of t.entries()) s += w * f; return s; }
  forEach<T>(x: T, f: number): T { let s = 0; for (const [, w] of t) s += w * f; console.log(s); return x; }
}
class collection {
  ingest(f: number): number { let s = 0; for (const [, w] of t) s += w / f; return s; }
}
console.log(new map().total(2), new map().entries(2), map.values(2), new map().forEach("x", 2), new map().forEach(1, 2), new collection().ingest(2));
`;

await test("the guard flags loops in user classes named like scriptc's Map helpers", async (t) => {
  const { dir, env } = scratch(t);
  const file = join(dir, "named.ts");
  writeFileSync(file, NAMED_LIKE_HELPERS);
  const loops = mapIterLoops(await emitIr(file, join(dir, "ir.json"), env));
  assert.deepEqual(
    loops,
    [3, 4, 5, 6, 9].map((line) => ({ file, line })),
  );
});

// The round-2 review's repro: a quoted method named exactly like a helper. Reading this.bias keeps
// scriptc from emitting a receiverless copy that would show the loop anyway.
const REVIEW_REPRO = `class map { bias = 0; "entries.abcdef123456"(f: number) { let s = this.bias; for (const l of ["a","b"]) { const t = new Map<string,{weight:number}>(); t.set(l,{weight:1.29}); for (const [,{weight}] of t) s += weight*f; } return s; } } console.log(new map()["entries.abcdef123456"](2));
`;
const QUOTED_HELPER_NAMES = `const t = new Map<string, number>([["a", 1.29]]);
class map {
  bias = 0;
  "forEach.abcdef123456"(f: number): number { let s = this.bias; for (const [, w] of t) s += w * f; return s; }
  "keys.abcdef123456"(f: number): number { let s = this.bias; for (const [, w] of t) s += w / f; return s; }
  "values.abcdef123456"(f: number): number { let s = this.bias; for (const [, w] of t) s += w % f; return s; }
}
class collection {
  bias = 0;
  "ingest.abcdef123456"(source: Map<string, number>): number { let s = this.bias; for (const [, w] of source) s += w * 3; return s; }
}
const o = new map();
console.log(o["forEach.abcdef123456"](2), o["keys.abcdef123456"](2), o["values.abcdef123456"](2), new collection()["ingest.abcdef123456"](t));
`;

await test("the guard flags quoted user methods named exactly like scriptc's helpers", async (t) => {
  const { dir, env } = scratch(t);
  for (const [name, source, lines] of [
    ["repro.ts", REVIEW_REPRO, [1]],
    ["quoted.ts", QUOTED_HELPER_NAMES, [4, 5, 6, 10]],
  ] as const) {
    const file = join(dir, name);
    writeFileSync(file, source);
    const ir = await emitIr(file, join(dir, `${name}.json`), env);
    assert.deepEqual(
      mapIterLoops(ir),
      lines.map((line) => ({ file, line })),
    );
  }
});

await test("the guard skips a helper-named function only when it takes the helper's Map", (t) => {
  const { dir } = scratch(t);
  const file = join(dir, "loop.ts");
  writeFileSync(file, "for (const [k, w] of m) s += w;\n");
  const loc = { file, start: 0, end: 31 };
  const body = ["iterKey", "iterValue"].map((method) => ({ kind: "mapIntrinsic", method, loc }));
  const loops = (name: string, params: unknown[]) =>
    mapIterLoops({ irVersion: 17, functions: [{ name, params, body }] });
  const map = (name: string, kind = "map") => ({ name, type: { kind } });
  assert.deepEqual(loops("%map.entries.abcdef123456", [map("m")]), []);
  assert.deepEqual(loops("%collection.ingest.abcdef123456", [map("source")]), []);
  for (const [name, params] of [
    ["%map.entries.abcdef123456", [map("m", "object")]],
    ["%map.entries.abcdef123456", [map("this", "object"), map("m")]],
    ["%map.entries.abcdef123456", [map("source")]],
    ["%collection.ingest.abcdef123456", [map("m")]],
    ["%map.forEach.abcdef123456", []],
  ] as const)
    assert.deepEqual(loops(name, [...params]), [{ file, line: 1 }], name);
});

await test("the guard allows values, keys, forEach, copies, arrays, objects and sets", async (t) => {
  const { dir, env } = scratch(t);
  const ir = await emitIr(program(dir, ALLOW), join(dir, "ir.json"), env);
  const text = JSON.stringify(ir);
  // Not vacuous: the IR iterates Maps by key and by value, and helpers read both.
  for (const method of ["iterKey", "iterValue"]) assert.ok(text.includes(`"method":"${method}"`));
  assert.deepEqual(mapIterLoops(ir), []);
});

await test("the guard names the loop and the replacement, and fails closed on IR it cannot trust", async (t) => {
  const { dir, env } = scratch(t);
  const entry = program(dir, REJECT.slice(0, 1));
  const errors = t.mock.method(console, "error", () => undefined);
  await assert.rejects(guardNativeIr([entry], env, dir), (error: Error) => {
    assert.equal(
      error.message,
      `1 Map entries-iterator loop(s) in native entries (repeat locally: cd engine && pnpm exec node tooling/native-build.ts --coverage-only); ${MAP_ITER_ACTION}`,
    );
    return true;
  });
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [[`${entry}:2: for...of over a Map's entries iterator (scriptc#5798)`]],
  );
  const fake = join(dir, "fake");
  mkdirSync(fake);
  // The real compiler answers for the canary in the modes after "format": the entry's IR alone is bad.
  writeFileSync(
    join(fake, "scriptc"),
    `#!/bin/sh
for arg; do [ "$prev" = -o ] && out=$arg; prev=$arg; done
case $2:$FAKE_IR in
  *map-iter-canary.ts:empty | *map-iter-canary.ts:bodyless | *map-iter-canary.ts:version) exec "$REAL_SCRIPTC" "$@" ;;
esac
case $FAKE_IR in
  exit) echo boom; exit 3 ;;
  json) echo "{" > "$out" ;;
  sleep) exec sleep 30 ;;
  silent) ;;
  empty) echo '{"irVersion":17,"functions":[]}' > "$out" ;;
  bodyless) echo '{"irVersion":17,"functions":[{"name":"%main"}]}' > "$out" ;;
  *) echo '{"irVersion":99,"functions":[{"name":"%main","body":[]}]}' > "$out" ;;
esac
`,
  );
  chmodSync(join(fake, "scriptc"), 0o755);
  const faked = {
    ...scratch(t, fake).env,
    REAL_SCRIPTC: join(engine, "node_modules", ".bin", "scriptc"),
  };
  const format = "; action: update tooling/parity/scriptc-map-iter-guard.ts to the IR format$";
  for (const [mode, message] of [
    ["exit", /^scriptc --emit ir failed \(exit 3\) in .*map-iter-canary\.ts: boom\n$/u],
    ["json", /^scriptc --emit ir wrote unreadable IR for .*map-iter-canary\.ts; repeat locally/u],
    [
      "format",
      /^the scriptc#5798 guard no longer sees Map entries-iterator loops in scriptc's IR/u,
    ],
    ["empty", new RegExp(`^scriptc IR has no functions${format}`, "u")],
    ["bodyless", new RegExp(`^scriptc IR function %main has no body array${format}`, "u")],
    [
      "version",
      new RegExp(
        `^scriptc IR irVersion 99 in .*cases\\.ts differs from the canary's 17${format}`,
        "u",
      ),
    ],
    // After "version" an earlier IR lies at the output path; a run that writes nothing must not pass.
    ["silent", /^scriptc --emit ir wrote unreadable IR for .*map-iter-canary\.ts; repeat locally/u],
  ] as const)
    await assert.rejects(guardNativeIr([entry], { ...faked, FAKE_IR: mode }, dir), { message });
  await assert.rejects(guardNativeIr([entry], { ...faked, FAKE_IR: "sleep" }, dir, 300), {
    message: /^scriptc --emit ir timed out after 0\.3 s in .*map-iter-canary\.ts; repeat locally/u,
  });
});

const NATIVE_ENTRIES = [
  "src/native.ts",
  "tooling/projection-parity.ts",
  "src/index-store/entry.ts",
  "src/idempotency-sqlite.ts",
];

await test("native-build.ts guards every native entry with guardNativeIr", () => {
  const source = readFileSync(join(engine, "tooling", "native-build.ts"), "utf8");
  const nativeMatch = /^const nativeEntry = "([^"]+)";$/mu.exec(source);
  const extraMatch = /^const extraEntries = \[([\s\S]*?)\];$/mu.exec(source);
  assert.ok(nativeMatch?.[1] !== undefined, "missing nativeEntry in tooling/native-build.ts");
  assert.ok(extraMatch?.[1] !== undefined, "missing extraEntries in tooling/native-build.ts");
  const extras = [...extraMatch[1].replaceAll(/\/\/.*$/gmu, "").matchAll(/"([^"]+)"/gu)].map(
    (match) => match[1],
  );
  const guarded = [nativeMatch[1], ...extras];
  for (const entry of NATIVE_ENTRIES) {
    assert.ok(guarded.includes(entry), `native-build.ts must guard ${entry}`);
  }
  assert.match(source, /guardNativeIr\(\[nativeEntry, \.\.\.extraEntries\], env, state\)/u);
  assert.match(source, /^\s*await guard;$/mu);
});

await test("guardNativeIr passes multiple clean entries", async (t) => {
  const { dir, env } = scratch(t);
  const cleanA = program(dir, ALLOW.slice(0, 2));
  const cleanB = join(dir, "clean-b.ts");
  writeFileSync(
    cleanB,
    'const m = new Map<string, number>([["a", 1.29]]);\nlet s = 0;\nfor (const k of m.keys()) s += (m.get(k) ?? 0) * 2;\nconsole.log(s);\n',
  );
  const logs = t.mock.method(console, "log", () => undefined);
  await guardNativeIr([cleanA, cleanB], env, dir);
  assert.deepEqual(
    logs.mock.calls.map((call) => call.arguments),
    [[`scriptc --emit ir ${cleanA} ${cleanB}: 0 Map entries-iterator loops`]],
  );
});

const SAFE = `type Tier = { weight: number; n: number };
function deferNow(message: string): never {
  throw new Error(message);
}
function mul(a: number, b: number): number {
  return a * b;
}
function tiersFor(label: string): Map<string, Tier> {
  return new Map<string, Tier>([[label, { weight: 1.29, n: 3 }]]);
}
function sums(f: number): number[] {
  const out = [0, 0, 0, 0, 0, 0];
  for (const label of ["a", "b"]) {
    const tiers = tiersFor(label);
    for (const { weight } of tiers.values()) out[0] = (out[0] ?? 0) + weight * f;
    for (const key of tiers.keys()) out[1] = (out[1] ?? 0) + (tiers.get(key)?.weight ?? 0) / f;
    tiers.forEach(({ weight }, key) => {
      out[2] = (out[2] ?? 0) + ((weight * 10) % 7) + key.length;
    });
    for (const [key, { weight }] of [...tiers]) out[3] = (out[3] ?? 0) + mul(weight, f) + key.length;
    for (const [key, { weight }] of Array.from(tiers)) out[4] = (out[4] ?? 0) + weight / f + key.length;
    for (const { weight } of tiers.values()) out[5] = (out[5] ?? 0) + mul(weight, f);
  }
  return out;
}
function report(minItems: number, decay: number): string[] {
  const efforts: string[] = [];
  for (const label of ["a", "b"]) {
    const tiers = tiersFor(label);
    for (const [level, { weight, n }] of Array.from(tiers)) {
      if (weight >= minItems && weight * decay < minItems) deferNow("unreachable");
      if (weight >= minItems) efforts.push(\`\${label} \${level} (\${n}) \${weight * decay}\`);
    }
    for (const { weight, n } of tiers.values()) {
      if (weight >= minItems && weight * decay < minItems) deferNow("unreachable");
      if (weight >= minItems) efforts.push(\`\${label} \${n} \${weight / decay}\`);
    }
  }
  return efforts;
}
console.log(JSON.stringify({ sums: sums(2), report: report(1, 1.5) }));
`;

function runAsync(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeout);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child
      .once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      })
      .once("close", (status) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error(`${command} timed out after ${options.timeout}ms`));
        else resolve({ status, stdout, stderr });
      });
  });
}

await test("the safe rewrites of both scriptc#5798 repros print Node's values in release and speed builds", async (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the executables here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the executables here");
  const { dir, env } = scratch(t);
  const file = join(dir, "safe.ts");
  writeFileSync(file, SAFE);
  const node = spawnSync(process.execPath, [file], { encoding: "utf8" });
  assert.equal(node.status, 0, node.stderr);
  assert.match(node.stdout, /^\{"sums":\[5\.16,1\.29,/u);
  const settled = await Promise.allSettled(
    ["release", "speed"].map(async (level) => {
      const levelDir = join(dir, level);
      mkdirSync(levelDir);
      const binary = join(levelDir, "safe");
      const levelEnv = {
        ...env,
        TMPDIR: levelDir,
        SCRIPTC_STATE_DIR: join(levelDir, "state"),
        SCRIPTC_CACHE_DIR: join(levelDir, "cache"),
      };
      const flags = ["--optimization", level, "--node-islands", "off", "--no-keep-llvm"];
      const build = await runAsync("scriptc", ["build", file, ...flags, "-o", binary], {
        env: levelEnv,
        timeout: 300_000,
      });
      assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
      const run = await runAsync(binary, [], { timeout: 20_000 });
      assert.deepEqual([level, run.status, run.stdout], [level, 0, node.stdout], run.stderr);
    }),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
});
