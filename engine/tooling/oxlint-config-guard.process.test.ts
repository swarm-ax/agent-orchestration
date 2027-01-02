import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const engine = join(import.meta.dirname, "..");
const guard = join(engine, "tooling/oxlint-config-guard.ts");
const ratchet = join(
  engine,
  "node_modules/@swarm-ax/swarmready-tools/bin/swarmready-config-ratchet",
);
const retained = [
  "eslint/eqeqeq",
  "eslint/no-shadow",
  "eslint/no-warning-comments",
  "eslint/require-unicode-regexp",
  "import/no-commonjs",
  "import/no-cycle",
  "import/no-duplicates",
  "import/no-mutable-exports",
  "typescript/await-thenable",
  "typescript/ban-ts-comment",
  "typescript/consistent-type-exports",
  "typescript/no-deprecated",
  "typescript/no-import-type-side-effects",
  "typescript/no-misused-promises",
  "typescript/no-unnecessary-type-assertion",
  "typescript/only-throw-error",
  "typescript/prefer-promise-reject-errors",
  "typescript/require-await",
  "typescript/switch-exhaustiveness-check",
  "unicorn/prefer-node-protocol",
  "unicorn/prefer-string-replace-all",
];
type Config = {
  options: { typeAware: boolean; typeCheck: boolean };
  rules: Record<string, unknown> & {
    "swarmready/no-policy-suppression": [string, { rules: string[] }];
  };
  overrides: { files: string[]; rules: Record<string, string> }[];
};

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function commit(root: string): void {
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
}
function run(root: string, script: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: join(root, "engine"),
    encoding: "utf8",
  });
}
function runBin(root: string, bin: string, ...args: string[]) {
  return spawnSync(bin, args, {
    cwd: join(root, "engine"),
    encoding: "utf8",
  });
}
function fixture(t: import("node:test").TestContext): { root: string; config: Config } {
  const root = mkdtempSync(join(tmpdir(), "ao-oxlint-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "engine"));
  git(root, "init", "-q");
  // The guard runs oxlint in the fixture, whose config loads a preset and JS plugins.
  writeFileSync(join(root, ".git/info/exclude"), "node_modules\ntooling\n");
  for (const name of ["node_modules", "tooling"])
    symlinkSync(join(engine, name), join(root, "engine", name), "dir");
  const config = JSON.parse(readFileSync(join(engine, ".oxlintrc.json"), "utf8")) as Config;
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(config));
  // The guard lists the TypeScript program; the symlinked tooling stays out of it.
  writeFileSync(join(root, "engine/tsconfig.json"), '{"include":["*.ts","src/**/*.ts"]}');
  mkdirSync(join(root, "engine/src"));
  writeFileSync(join(root, "engine/src/main.ts"), "export const main = 1;\n");
  commit(root);
  return { root, config };
}

void test("ratchet rejects root and override weakening for every retained rule", (t) => {
  const { root, config } = fixture(t);
  const preset = JSON.parse(
    readFileSync(join(engine, "node_modules/@swarm-ax/swarmready/presets/node-cli.json"), "utf8"),
  ) as { rules: Record<string, unknown> };
  for (const rule of Object.keys(preset.rules)) {
    if (rule !== "swarmready/no-policy-suppression")
      assert.ok(config.rules["swarmready/no-policy-suppression"][1].rules.includes(rule), rule);
  }
  for (const rule of retained)
    assert.ok(config.rules["swarmready/no-policy-suppression"][1].rules.includes(rule), rule);
  const base = git(root, "rev-parse", "HEAD");
  for (const rule of retained) config.rules[rule] = "off";
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(config));
  commit(root);
  let result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of retained) assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);
  git(root, "reset", "--hard", "-q", base);
  const next = JSON.parse(readFileSync(join(root, "engine/.oxlintrc.json"), "utf8")) as Config;
  next.overrides.push({
    files: ["src/**/*.ts"],
    rules: Object.fromEntries(retained.map((rule) => [rule, "off"])),
  });
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(next));
  commit(root);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of retained) assert.ok(result.stderr.includes(`overrides sets "${rule}"`), rule);

  const nonPresetRetained = retained.filter((rule) => !(rule in preset.rules));
  const oxlint = join(engine, "node_modules/.bin/oxlint");
  for (const single of ["import/no-commonjs", "import/no-cycle"] as const) {
    if (!nonPresetRetained.includes(single)) continue;
    git(root, "reset", "--hard", "-q", base);
    const deleted = JSON.parse(readFileSync(join(root, "engine/.oxlintrc.json"), "utf8")) as Config;
    delete deleted.rules[single];
    writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(deleted));
    commit(root);
    const printed = JSON.parse(runBin(root, oxlint, "--print-config").stdout) as {
      rules?: Record<string, unknown>;
    };
    assert.equal(printed.rules?.[single], undefined, single);
    const guardResult = run(root, guard);
    assert.equal(guardResult.status, 1, guardResult.stderr);
    assert.ok(guardResult.stderr.includes(single), single);
  }

  git(root, "reset", "--hard", "-q", base);
  const droppedBoth = JSON.parse(
    readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
  ) as Config;
  delete droppedBoth.rules["import/no-commonjs"];
  delete droppedBoth.rules["import/no-cycle"];
  droppedBoth.rules["swarmready/no-policy-suppression"][1].rules = droppedBoth.rules[
    "swarmready/no-policy-suppression"
  ][1].rules.filter((rule) => rule !== "import/no-commonjs" && rule !== "import/no-cycle");
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(droppedBoth));
  commit(root);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes("swarmready/no-policy-suppression"), result.stderr);

  git(root, "reset", "--hard", "-q", base);
  const deletedAll = JSON.parse(
    readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
  ) as Config;
  for (const rule of nonPresetRetained) delete deletedAll.rules[rule];
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(deletedAll));
  commit(root);
  const guardAll = run(root, guard);
  assert.equal(guardAll.status, 1, guardAll.stderr);
  for (const rule of nonPresetRetained) assert.ok(guardAll.stderr.includes(rule), rule);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of ["eslint/eqeqeq", "typescript/await-thenable"])
    assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);
});

void test("guard rejects narrowing global rules into overrides and allows preset root inheritance", (t) => {
  const { root } = fixture(t);
  const preset = JSON.parse(
    readFileSync(join(engine, "node_modules/@swarm-ax/swarmready/presets/node-cli.json"), "utf8"),
  ) as { rules: Record<string, unknown> };
  const base = git(root, "rev-parse", "HEAD");
  const oxlint = join(engine, "node_modules/.bin/oxlint");
  const nonPresetRetained = retained.filter((rule) => !(rule in preset.rules));

  if (
    nonPresetRetained.includes("import/no-cycle") &&
    nonPresetRetained.includes("import/no-commonjs")
  ) {
    const narrowedNew = JSON.parse(
      readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
    ) as Config;
    delete narrowedNew.rules["import/no-cycle"];
    delete narrowedNew.rules["import/no-commonjs"];
    narrowedNew.overrides.push({
      files: ["**/*.test.ts"],
      rules: { "import/no-cycle": "error", "import/no-commonjs": "error" },
    });
    writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(narrowedNew));
    commit(root);
    const printedNew = JSON.parse(runBin(root, oxlint, "--print-config", "src/main.ts").stdout) as {
      rules?: Record<string, unknown>;
    };
    assert.equal(printedNew.rules?.["import/no-cycle"], undefined);
    assert.equal(printedNew.rules?.["import/no-commonjs"], undefined);
    const guardNew = run(root, guard);
    assert.equal(guardNew.status, 1, guardNew.stderr);
    assert.ok(guardNew.stderr.includes("import/no-cycle"), guardNew.stderr);
    assert.ok(guardNew.stderr.includes("import/no-commonjs"), guardNew.stderr);

    git(root, "reset", "--hard", "-q", base);
    const narrowedExisting = JSON.parse(
      readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
    ) as Config;
    delete narrowedExisting.rules["import/no-cycle"];
    const srcOverride = narrowedExisting.overrides.find((entry) =>
      entry.files.includes("src/**/*"),
    );
    assert.ok(srcOverride);
    srcOverride.rules["import/no-cycle"] = "error";
    writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(narrowedExisting));
    commit(root);
    const guardExisting = run(root, guard);
    assert.equal(guardExisting.status, 1, guardExisting.stderr);
    assert.ok(guardExisting.stderr.includes("import/no-cycle"), guardExisting.stderr);
  }

  git(root, "reset", "--hard", "-q", base);
  writeFileSync(
    join(root, "engine/preset-011.json"),
    JSON.stringify({
      extends: ["./node_modules/@swarm-ax/swarmready/presets/node-cli.json"],
      rules: { "import/no-commonjs": "error", "import/no-cycle": "error" },
    }),
  );
  const inherited = JSON.parse(
    readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
  ) as Config & { extends?: string[] };
  inherited.extends = ["./preset-011.json"];
  delete inherited.rules["import/no-commonjs"];
  delete inherited.rules["import/no-cycle"];
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(inherited));
  commit(root);
  assert.equal(run(root, guard).status, 0);
});

void test("guard rejects narrowing global rules via preset overrides or test-timing config", (t) => {
  const { root } = fixture(t);
  const base = git(root, "rev-parse", "HEAD");
  const oxlint = join(engine, "node_modules/.bin/oxlint");

  writeFileSync(
    join(root, "engine/preset-override.json"),
    JSON.stringify({
      extends: ["./node_modules/@swarm-ax/swarmready/presets/node-cli.json"],
      overrides: [
        {
          files: ["**/*.test.ts"],
          rules: { "import/no-commonjs": "error", "import/no-cycle": "error" },
        },
      ],
    }),
  );
  const fromPresetOverride = JSON.parse(
    readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
  ) as Config & { extends?: string[] };
  fromPresetOverride.extends = ["./preset-override.json"];
  delete fromPresetOverride.rules["import/no-commonjs"];
  delete fromPresetOverride.rules["import/no-cycle"];
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(fromPresetOverride));
  commit(root);
  const printedPreset = JSON.parse(
    runBin(root, oxlint, "--print-config", "src/main.ts").stdout,
  ) as { rules?: Record<string, unknown> };
  assert.equal(printedPreset.rules?.["import/no-commonjs"], undefined);
  assert.equal(printedPreset.rules?.["import/no-cycle"], undefined);
  const guardPreset = run(root, guard);
  assert.equal(guardPreset.status, 1, guardPreset.stderr);
  assert.ok(guardPreset.stderr.includes("import/no-commonjs"), guardPreset.stderr);
  assert.ok(guardPreset.stderr.includes("import/no-cycle"), guardPreset.stderr);

  git(root, "reset", "--hard", "-q", base);
  rmSync(join(root, "engine/preset-override.json"), { force: true });
  rmSync(join(root, "engine/tooling"), { force: true });
  mkdirSync(join(root, "engine/tooling/test-timing"), { recursive: true });
  for (const file of ["regex-rule.ts", "prototype-rule.ts"])
    symlinkSync(join(engine, "tooling", file), join(root, "engine/tooling", file));
  const timing = JSON.parse(
    readFileSync(join(engine, "tooling/test-timing/oxlint.json"), "utf8"),
  ) as { rules: Record<string, unknown> };
  timing.rules["import/no-cycle"] = "error";
  writeFileSync(join(root, "engine/tooling/test-timing/oxlint.json"), JSON.stringify(timing));
  const fromTiming = JSON.parse(
    readFileSync(join(root, "engine/.oxlintrc.json"), "utf8"),
  ) as Config;
  delete fromTiming.rules["import/no-cycle"];
  writeFileSync(join(root, "engine/.oxlintrc.json"), JSON.stringify(fromTiming));
  commit(root);
  const guardTiming = run(root, guard);
  assert.equal(guardTiming.status, 1, guardTiming.stderr);
  assert.ok(guardTiming.stderr.includes("import/no-cycle"), guardTiming.stderr);
});

void test("guard rejects disabled type options and unapproved nested configs", (t) => {
  const { root, config } = fixture(t);
  const path = join(root, "engine/.oxlintrc.json");
  assert.equal(run(root, guard).status, 0);
  for (const key of ["typeAware", "typeCheck"] as const) {
    config.options[key] = false;
    writeFileSync(path, JSON.stringify(config));
    const result = run(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`options.${key}`));
    config.options[key] = true;
  }
  writeFileSync(path, JSON.stringify(config));
  const nested = "engine/src/nested/.oxlintrc.json";
  const content = '{"rules":{"import/no-cycle":"off"}}';
  mkdirSync(join(root, "engine/src/nested"), { recursive: true });
  writeFileSync(join(root, nested), content);
  let result = run(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(nested));
  const dir = join(root, ".swarmready/oxlint-nested");
  mkdirSync(dir, { recursive: true });
  const fragment = {
    path: nested,
    sha256: createHash("sha256").update(content).digest("hex"),
    reason: "fixture",
  };
  writeFileSync(join(dir, "fixture.json"), JSON.stringify(fragment));
  assert.equal(run(root, guard).status, 0);
  writeFileSync(join(root, nested), "{}");
  result = run(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(nested));
});

void test("guard rejects anything that hides a tracked source from oxlint type-checking", (t) => {
  const { root, config } = fixture(t);
  const path = join(root, "engine/.oxlintrc.json");
  const source = "engine/knip.config.ts";
  writeFileSync(join(root, source), "export const probe: string = 1;\n");
  commit(root);
  assert.equal(run(root, guard).status, 0);
  writeFileSync(path, JSON.stringify({ ...config, ignorePatterns: ["knip.config.ts"] }));
  let result = run(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("set ignorePatterns"), result.stderr);
  writeFileSync(path, JSON.stringify(config));
  const ignores = [
    [".gitignore", `/${source}`],
    ["engine/.gitignore", "knip.config.ts"],
    ["engine/.gitignore", "{knip.config,xyz}.ts"],
    ["engine/.gitignore", "knip.config.{js,ts}"],
    [".eslintignore", `/${source}`],
    ["engine/.eslintignore", "knip.config.ts"],
  ] as const;
  for (const [file, pattern] of ignores) {
    writeFileSync(join(root, file), `${pattern}\n`);
    result = run(root, guard);
    assert.equal(result.status, 1, pattern);
    assert.ok(result.stderr.includes("Oxlint skips") && result.stderr.includes(source), pattern);
    rmSync(join(root, file));
  }
});

void test("guard rejects a TypeScript program file outside what oxlint lints", (t) => {
  const { root } = fixture(t);
  writeFileSync(join(root, "shared.d.ts"), "export interface Shared { name: MissingType }\n");
  writeFileSync(
    join(root, "engine/src/main.ts"),
    'import type { Shared } from "../../shared";\nexport const main: Shared[] = [];\n',
  );
  commit(root);
  const result = run(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("not type-check them: shared.d.ts."), result.stderr);
});
