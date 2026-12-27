// The scriptc build reads a declared policy with no field check as Node does: it once threw there, so
// every native call in a checkout with a policy went to Python as `handler failed`. scriptc builds
// for the host with clang; without it on PATH the build cannot run, and the test is skipped.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const probe = join(engine, "tooling", "policy-native-probe.ts");
const scriptc = join(engine, "node_modules", ".bin", "scriptc");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test(
  "the native build loads a declared policy without a field check",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "orch-policy-native-"));
    const binary = join(root, "policy");
    const env = {
      ...process.env,
      SCRIPTC_CHECKER_SERVER: "0",
      SCRIPTC_CODEGEN_SERVER: "0",
      SCRIPTC_STATE_DIR: join(root, "scriptc-state"),
      SCRIPTC_CACHE_DIR: join(root, "scriptc-cache"),
    };
    const build = spawnSync(
      scriptc,
      ["build", probe, "--node-islands", "off", "--strip", "--no-keep-llvm", "-o", binary],
      { encoding: "utf8", env, cwd: engine, timeout: 300_000 },
    );
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const native = spawnSync(binary, [], { encoding: "utf8", timeout: 20_000 });
    assert.equal(native.stdout, "true false 0\n", native.stderr);
    assert.equal(native.status, 0, native.stderr);
  },
);

// https://github.com/vercel-labs/scriptc/issues/5798
const loopRepro = `
function deferNow(msg: string): never { throw new Error(msg); }
function report(minItems: number, decay: number): string[] {
  const efforts: string[] = [];
  for (const label of ["a", "b"]) {
    const tiers = new Map<string, { weight: number; n: number }>();
    const tier = tiers.get("standard") ?? { weight: 0, n: 0 };
    tiers.set("standard", { weight: tier.weight + 1.29, n: tier.n });
    for (const [level, { weight, n }] of tiers) {
      if (weight >= minItems && weight * decay < minItems) deferNow("x");
      if (weight >= minItems) efforts.push(\`\${label} \${level} (\${n})\`);
    }
  }
  return efforts;
}
console.log(report(5, 1));
`;

// The same form returns a wrong number with exit 0 (Node and dev print 5.16, release prints 4).
const mulRepro = `
function total(factor: number): number {
  let sum = 0;
  for (const label of ["a", "b"]) {
    const tiers = new Map<string, { weight: number }>();
    tiers.set(label, { weight: 1.29 });
    for (const [, { weight }] of tiers) {
      sum += weight * factor;
    }
  }
  return sum;
}
console.log(total(2));
`;

const repros = [
  { name: "crash", source: loopRepro, expected: "[]\n" },
  { name: "wrong number", source: mulRepro, expected: "5.16\n" },
];

void test(
  "scriptc release and speed builds fail on the nested loop destructuring repros",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "orch-scriptc-loop-native-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = {
      ...process.env,
      SCRIPTC_CHECKER_SERVER: "0",
      SCRIPTC_CODEGEN_SERVER: "0",
      SCRIPTC_STATE_DIR: join(root, "scriptc-state"),
      SCRIPTC_CACHE_DIR: join(root, "scriptc-cache"),
    };
    const fine: string[] = [];
    const broken: string[] = [];
    for (const { name, source, expected } of repros) {
      const file = join(root, `${name.replaceAll(" ", "-")}.ts`);
      writeFileSync(file, source);
      for (const level of ["release", "speed"]) {
        const binary = `${file.slice(0, -3)}-${level}`;
        const build = spawnSync(
          scriptc,
          ["build", file, "--optimization", level, "--node-islands", "off", "--strip"].concat([
            "--no-keep-llvm",
            "-o",
            binary,
          ]),
          { encoding: "utf8", env, cwd: root, timeout: 90_000 },
        );
        assert.ifError(build.error);
        assert.equal(build.status, 0, `${name} ${level}: ${build.stdout}${build.stderr}`);
        const native = spawnSync(binary, [], { cwd: root, encoding: "utf8", timeout: 20_000 });
        assert.ifError(native.error);
        if (native.status === 0 && native.stdout === expected) fine.push(`${name} under ${level}`);
        else
          broken.push(
            `${name} under ${level}: signal ${native.signal}, status ${native.status}, stdout ${JSON.stringify(native.stdout)}, stderr ${native.stderr.slice(0, 200)}`,
          );
      }
    }
    assert.deepEqual(
      fine,
      [],
      fine.length === repros.length * 2
        ? "scriptc fixed #5798 under release and speed: delete the lint rule, its fixtures and this test"
        : `scriptc ran ${fine.join(", ")} correctly (#5798, https://github.com/vercel-labs/scriptc/issues/5798) but still fails: ${broken.join("; ")}. Keep the rule and narrow this test; delete the rule only once BOTH release and speed run every repro with the right exit status and output`,
    );
  },
);
