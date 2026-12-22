import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

/** A checkout with the build script and a `scriptc` that only logs its `--define` arguments. */
function checkout(t: TestContext, version: string) {
  const outer = mkdtempSync(join(tmpdir(), "native-build-"));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, "repo");
  const engine = join(root, "engine");
  const skill = join(root, "skills", "agent-orchestration");
  for (const dir of ["src", "tooling/guard", "tooling/cross"])
    mkdirSync(join(engine, dir), { recursive: true });
  mkdirSync(skill, { recursive: true });
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"])
    writeFileSync(join(engine, name), "{}");
  writeFileSync(join(engine, "tooling", "cross", "pnpm-lock.yaml"), "");
  copyFileSync(
    new URL("./native-build.ts", import.meta.url),
    join(engine, "tooling", "native-build.ts"),
  );
  writeFileSync(join(skill, "SKILL.md"), `---\nname: x\nmetadata:\n${version}\n---\n`);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "defines");
  writeFileSync(
    join(bin, "scriptc"),
    `#!/bin/sh
for arg; do case $arg in --define=*) echo "$arg" >>'${log}' ;; esac; done
printf '{"schema":"scriptc-diagnostics","schemaVersion":1,"command":"%s","success":true,"diagnostics":[]}' "$1"
`,
  );
  chmodSync(join(bin, "scriptc"), 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root };
  const args = ["tooling/native-build.ts", "native", join(root, "out")];
  const build = () => spawnSync(process.execPath, args, { cwd: engine, encoding: "utf8", env });
  return { outer, root, build, defines: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

await test("a source tree outside git is stamped with the input digest", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  box.build();
  const [version, tree = ""] = box.defines().split("\n");
  assert.equal(version, '--define=process.env.AO_BUILD_ENGINE_VERSION="1.2.3"');
  assert.match(tree, /^--define=process\.env\.AO_BUILD_SOURCE_TREE="[0-9a-f]{64}"$/u);
});

await test("a git failure inside a checkout stops the build", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  writeFileSync(join(box.root, ".git"), "gitdir: /nowhere\n");
  const result = box.build();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("Cannot read the source tree of"), result.stderr);
  assert.equal(box.defines(), "");
});

await test("a broken .git never takes the tree of an outer repository or the input digest", (t) => {
  const box = checkout(t, '  version: "1.2.3"');
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: box.outer,
      env: { PATH: process.env.PATH, HOME: box.outer, GIT_CONFIG_NOSYSTEM: "1" },
    }).status;
  assert.equal(git("init", "-q"), 0);
  assert.equal(git("commit", "-q", "--allow-empty", "-m", "outer"), 0);
  const path = join(box.root, ".git");
  for (const make of [() => symlinkSync("missing", path), () => mkdirSync(path)]) {
    make();
    const result = box.build();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("Cannot read the source tree of"), result.stderr);
    assert.equal(box.defines(), "");
    rmSync(path, { recursive: true });
  }
});

await test("the version line of SKILL.md is read as strictly as the engine reads it", (t) => {
  for (const line of ["version: 1.2.3", "  version: 1.2.3", '    version: "1.2.3"']) {
    const box = checkout(t, line);
    assert.ok(box.build().stderr.includes("Invalid AO_BUILD_ENGINE_VERSION"), line);
    assert.equal(box.defines(), "");
  }
});
