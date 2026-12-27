// The scriptc#5798 guard on scriptc's real IR: it rejects every Map entries-iterator loop form,
// allows the safe ones, fails closed on IR it cannot read, and the safe rewrites print Node's values
// in --optimization release and speed builds. Delete with the guard once #5798 is fixed upstream.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  emitIr,
  guardMapIterators,
  MAP_ITER_ACTION,
  mapIterLoops,
} from "./scriptc-map-iter-guard.ts";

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
  await assert.rejects(guardMapIterators([entry], env, dir), (error: Error) => {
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
    await assert.rejects(guardMapIterators([entry], { ...faked, FAKE_IR: mode }, dir), { message });
  await assert.rejects(guardMapIterators([entry], { ...faked, FAKE_IR: "sleep" }, dir, 300), {
    message: /^scriptc --emit ir timed out after 0\.3 s in .*map-iter-canary\.ts; repeat locally/u,
  });
});

await test("every native entry iterates Maps without the entries iterator", async (t) => {
  const { dir, env } = scratch(t);
  const entries = ["src/native.ts", "tooling/projection-parity.ts", "src/index-store/entry.ts"];
  await guardMapIterators(
    entries.map((entry) => join(engine, entry)),
    env,
    dir,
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

await test(
  "the safe rewrites of both scriptc#5798 repros print Node's values in release and speed builds",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the executables here" },
  (t) => {
    const { dir, env } = scratch(t);
    const file = join(dir, "safe.ts");
    writeFileSync(file, SAFE);
    const node = spawnSync(process.execPath, [file], { encoding: "utf8" });
    assert.equal(node.status, 0, node.stderr);
    assert.match(node.stdout, /^\{"sums":\[5\.16,1\.29,/u);
    for (const level of ["release", "speed"]) {
      const binary = join(dir, level);
      const flags = ["--optimization", level, "--node-islands", "off", "--no-keep-llvm"];
      const build = spawnSync("scriptc", ["build", file, ...flags, "-o", binary], {
        encoding: "utf8",
        env,
        timeout: 300_000,
      });
      assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
      const run = spawnSync(binary, [], { encoding: "utf8", timeout: 20_000 });
      assert.deepEqual([level, run.status, run.stdout], [level, 0, node.stdout], run.stderr);
    }
  },
);
