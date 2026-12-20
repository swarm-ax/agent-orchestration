import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

type Fixture = { files: Record<string, string>; reportedIn?: string };
type RuleCases = Record<string, { valid: Fixture[]; invalid: Fixture[] }>;
type Diagnostic = { filename: string; code: string };

const engine = fileURLToPath(new URL("../", import.meta.url));

function lint(paths: string[], status: number, config: string, cwd: string): Map<string, string[]> {
  const result = spawnSync(
    process.execPath,
    ["node_modules/oxlint/bin/oxlint", "-c", config, "--deny-warnings", "-f", "json", ...paths],
    { cwd, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stdout + result.stderr);
  const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: Diagnostic[] };
  const byFile = new Map<string, string[]>();
  for (const { filename, code } of diagnostics) {
    const codes = byFile.get(filename) ?? [];
    codes.push(code);
    byFile.set(filename, codes);
  }
  return byFile;
}

export function expectRuleCases(t: TestContext, rules: RuleCases, config = ".oxlintrc.json"): void {
  const workspace = mkdtempSync(join(tmpdir(), "rule-probe-"));
  cpSync(join(engine, "tooling"), join(workspace, "tooling"), { recursive: true });
  cpSync(join(engine, ".oxlintrc.json"), join(workspace, ".oxlintrc.json"));
  symlinkSync(join(engine, "node_modules"), join(workspace, "node_modules"));
  cpSync(join(engine, "package.json"), join(workspace, "package.json"));
  cpSync(join(engine, "tsconfig.json"), join(workspace, "tsconfig.json"));
  cpSync(join(engine, "src"), join(workspace, "src"), { recursive: true });
  const root = join(workspace, "src", "rule-probe");
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const writeFixture = ({ files, reportedIn }: Fixture, dir: string) => {
    const paths = Object.entries(files).map(([name, source]) => {
      const file = join(dir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
      return relative(workspace, file);
    });
    return {
      paths,
      target: relative(workspace, join(dir, reportedIn ?? Object.keys(files)[0] ?? "")),
    };
  };
  const valid: string[] = [];
  const invalid: string[] = [];
  const expected: { code: string; file: string }[] = [];
  for (const [rule, cases] of Object.entries(rules)) {
    assert.ok(cases.valid.length && cases.invalid.length, rule);
    const [plugin, name] = rule.split("/");
    const code = `${plugin}(${name})`;
    for (const [n, fixture] of cases.valid.entries())
      valid.push(...writeFixture(fixture, join(root, `valid-${name}-${n}`)).paths);
    for (const [n, fixture] of cases.invalid.entries()) {
      const { paths, target } = writeFixture(fixture, join(root, `invalid-${name}-${n}`));
      invalid.push(...paths);
      expected.push({ code, file: target });
    }
  }
  assert.equal(lint(valid, 0, config, workspace).size, 0);
  const findings = lint(invalid, 1, config, workspace);
  for (const { code, file } of expected) {
    const codes = findings.get(file) ?? [];
    assert.ok(codes.includes(code), `${file}: expected ${code}; got ${codes.join(", ")}`);
  }
}
