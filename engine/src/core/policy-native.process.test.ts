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

// scriptc exits through SIGSEGV today; a variant of the repro ended with SIGTRAP (status 133 under a shell).
const CRASH_STATUSES = [132, 133, 134, 135, 139];

void test(
  "scriptc release and speed builds crash on the nested loop destructuring repro",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "orch-scriptc-loop-native-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, "repro.ts");
    writeFileSync(source, loopRepro);
    const env = {
      ...process.env,
      SCRIPTC_CHECKER_SERVER: "0",
      SCRIPTC_CODEGEN_SERVER: "0",
      SCRIPTC_STATE_DIR: join(root, "scriptc-state"),
      SCRIPTC_CACHE_DIR: join(root, "scriptc-cache"),
    };
    const fixed: string[] = [];
    for (const level of ["release", "speed"]) {
      const binary = join(root, `repro-${level}`);
      const build = spawnSync(
        scriptc,
        ["build", source, "--optimization", level, "--node-islands", "off"].concat([
          "--strip",
          "--no-keep-llvm",
          "-o",
          binary,
        ]),
        { encoding: "utf8", env, cwd: root, timeout: 90_000 },
      );
      assert.ifError(build.error);
      assert.equal(build.status, 0, `${level}: ${build.stdout}${build.stderr}`);
      const native = spawnSync(binary, [], { cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ifError(native.error);
      if (native.status === 0) fixed.push(level);
      else {
        const crashed = native.signal !== null || CRASH_STATUSES.includes(native.status ?? 0);
        const detail = `signal ${native.signal}, status ${native.status}, stderr ${native.stderr.slice(0, 300)}`;
        assert.ok(crashed, `${level}: the repro no longer ends abnormally (${detail})`);
      }
    }
    assert.deepEqual(
      fixed,
      [],
      fixed.length === 2
        ? "scriptc fixed #5798 under release and speed: delete the lint rule, its fixtures and this test"
        : `scriptc no longer crashes under ${fixed.join(", ")} (#5798, https://github.com/vercel-labs/scriptc/issues/5798): the other level still does, so keep the rule and narrow this test; delete the rule only once BOTH release and speed run the repro without crashing`,
    );
  },
);
