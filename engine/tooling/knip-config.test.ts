import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { loadKnipConfig } from "./knip-config.ts";
import { scratchRoot } from "./scratch-root.ts";

const ENGINE_ROOT = resolve(import.meta.dirname, "..");

function makeWorkspace(t: test.TestContext): string {
  const dir = mkdtempSync(join(scratchRoot(), "ao-knip-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "knip.json"),
    JSON.stringify({
      ignoreBinaries: ["bwrap"],
      entry: ["src/base.ts!"],
      project: ["src/**/*.ts!"],
    }),
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/base.ts"), "export const base = 1;\n");
  return dir;
}

void test("returns base config when knip.d is absent", (t) => {
  const dir = makeWorkspace(t);
  assert.deepEqual(loadKnipConfig(dir), {
    ignoreBinaries: ["bwrap"],
    entry: ["src/base.ts!"],
    project: ["src/**/*.ts!"],
  });
});

void test("merges sorted fragments, ignores README.md, deduplicates against base, accepts narrow globs", (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(join(dir, "src/alpha.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "src/zeta.ts"), "export const z = 1;\n");
  mkdirSync(join(dir, "knip.d"), { recursive: true });
  writeFileSync(join(dir, "knip.d/README.md"), "# fragments\n");
  writeFileSync(
    join(dir, "knip.d/z-last.json"),
    JSON.stringify({
      entry: ["src/zeta.ts!", "src/alpha*.ts!"],
      ignoreBinaries: ["flock"],
    }),
  );
  writeFileSync(
    join(dir, "knip.d/a-first.json"),
    JSON.stringify({
      entry: ["src/base.ts!", "src/alpha.ts!"],
      project: ["src/**/*.ts!", "tooling/*.ts"],
      ignoreBinaries: ["bwrap", "git"],
    }),
  );
  assert.deepEqual(loadKnipConfig(dir), {
    ignoreBinaries: ["bwrap", "git", "flock"],
    entry: ["src/base.ts!", "src/alpha.ts!", "src/zeta.ts!", "src/alpha*.ts!"],
    project: ["src/**/*.ts!", "tooling/*.ts"],
  });
});

void test("rejects malformed, non-object, unknown-key, and empty fragments", (t) => {
  const dir = makeWorkspace(t);
  const knipDir = join(dir, "knip.d");
  mkdirSync(knipDir, { recursive: true });
  const badCases = [
    "{not json",
    "[]",
    '"str"',
    "{}",
    JSON.stringify({ entry: [] }),
    JSON.stringify({ ignore: ["src/base.ts"] }),
    JSON.stringify({ entry: [42] }),
    JSON.stringify({ entry: ["src/base.ts!"], project: [] }),
  ];
  for (const [idx, body] of badCases.entries()) {
    const file = join(knipDir, `bad-${idx}.json`);
    writeFileSync(file, body);
    assert.throws(() => loadKnipConfig(dir), /knip\.d\/bad-/u, body);
    rmSync(file);
  }
});

void test("rejects invalid filenames, dotfiles, subdirs, and symlinks in knip.d", (t) => {
  const dir = makeWorkspace(t);
  const knipDir = join(dir, "knip.d");
  mkdirSync(knipDir, { recursive: true });

  const nonJson = join(knipDir, "notes.txt");
  writeFileSync(nonJson, "hi");
  assert.throws(() => loadKnipConfig(dir), /notes\.txt/u);
  rmSync(nonJson);

  const dotfile = join(knipDir, ".hidden.json");
  writeFileSync(dotfile, JSON.stringify({ ignoreBinaries: ["git"] }));
  assert.throws(() => loadKnipConfig(dir), /\.hidden\.json/u);
  rmSync(dotfile);

  const subdir = join(knipDir, "sub.json");
  mkdirSync(subdir);
  assert.throws(() => loadKnipConfig(dir), /sub\.json/u);
  rmSync(subdir, { recursive: true });

  const target = join(dir, "outside.json");
  writeFileSync(target, JSON.stringify({ ignoreBinaries: ["git"] }));
  const link = join(knipDir, "link.json");
  symlinkSync(target, link);
  assert.throws(() => loadKnipConfig(dir), /link\.json/u);
  rmSync(link);

  const readmeLink = join(knipDir, "README.md");
  symlinkSync(target, readmeLink);
  assert.throws(() => loadKnipConfig(dir), /README\.md/u);
  rmSync(readmeLink);

  rmSync(knipDir, { recursive: true });
  const realDir = join(dir, "real-knip-d");
  mkdirSync(realDir);
  symlinkSync(realDir, knipDir);
  assert.throws(() => loadKnipConfig(dir), /knip\.d/u);
});

void test("rejects traversal, absolute, backslash, untrimmed, empty, and globstar patterns", (t) => {
  const dir = makeWorkspace(t);
  const knipDir = join(dir, "knip.d");
  mkdirSync(knipDir, { recursive: true });
  const cases = [
    ["entry", ["../outside.ts!"]],
    ["entry", ["src/../src/base.ts!"]],
    ["entry", ["/etc/passwd"]],
    ["entry", ["!/etc/passwd"]],
    ["entry", ["src\\base.ts!"]],
    ["entry", [" src/base.ts!"]],
    ["entry", ["src/base.ts! "]],
    ["entry", [""]],
    ["entry", ["!"]],
    ["entry", ["src/**/*.ts!"]],
    ["project", ["../**/*.ts"]],
    ["ignoreBinaries", ["bad\\bin"]],
  ] as const;
  for (const [key, values] of cases) {
    const file = join(knipDir, "bad.json");
    writeFileSync(file, JSON.stringify({ [key]: values }));
    assert.throws(() => loadKnipConfig(dir), /knip\.d\/bad\.json/u, `${key}: ${values.join(",")}`);
    rmSync(file);
  }
});

void test("rejects duplicate entries within and across fragments", (t) => {
  const dir = makeWorkspace(t);
  const knipDir = join(dir, "knip.d");
  mkdirSync(knipDir, { recursive: true });

  const within = join(knipDir, "dup.json");
  writeFileSync(within, JSON.stringify({ ignoreBinaries: ["git", "git"] }));
  assert.throws(() => loadKnipConfig(dir), /Duplicate/u);
  rmSync(within);

  writeFileSync(join(knipDir, "a.json"), JSON.stringify({ entry: ["src/base.ts!"] }));
  writeFileSync(join(knipDir, "b.json"), JSON.stringify({ entry: ["src/base.ts!"] }));
  assert.throws(() => loadKnipConfig(dir), /a\.json.*b\.json|Duplicate/u);
});

void test("rejects missing literal entry files and escaping symlinks", (t) => {
  const dir = makeWorkspace(t);
  const knipDir = join(dir, "knip.d");
  mkdirSync(knipDir, { recursive: true });

  const missing = join(knipDir, "missing.json");
  writeFileSync(missing, JSON.stringify({ entry: ["src/does-not-exist.ts!"] }));
  assert.throws(() => loadKnipConfig(dir), /does not exist/u);
  rmSync(missing);

  const outsideDir = mkdtempSync(join(scratchRoot(), "ao-knip-outside-"));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = join(outsideDir, "escape.ts");
  writeFileSync(outsideFile, "export const x = 1;\n");

  symlinkSync(outsideFile, join(dir, "src/file-link.ts"));
  writeFileSync(join(knipDir, "link.json"), JSON.stringify({ entry: ["src/file-link.ts!"] }));
  assert.throws(() => loadKnipConfig(dir), /regular file/u);
  rmSync(join(knipDir, "link.json"));

  symlinkSync(outsideDir, join(dir, "src/dir-link"));
  writeFileSync(
    join(knipDir, "dir-link.json"),
    JSON.stringify({ entry: ["src/dir-link/escape.ts!"] }),
  );
  assert.throws(() => loadKnipConfig(dir), /escapes engine root/u);
});

void test("loads real engine knip.json and knip.d cleanly", () => {
  const config = loadKnipConfig(ENGINE_ROOT);
  assert.ok(Array.isArray(config.entry) && config.entry.length > 0);
  assert.ok(Array.isArray(config.project) && config.project.length > 0);
  assert.ok(Array.isArray(config.ignoreBinaries) && config.ignoreBinaries.length > 0);
});

void test("knip CLI honors knip.config.ts and knip.d fragments end-to-end", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-knip-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "knip.d"), { recursive: true });
  mkdirSync(join(dir, "tooling"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "knip-e2e-fixture", private: true, type: "module" }),
  );
  writeFileSync(
    join(dir, "knip.json"),
    JSON.stringify({
      entry: ["src/index.ts!"],
      project: ["src/**/*.ts!", "tooling/*.ts"],
    }),
  );
  writeFileSync(
    join(dir, "tooling/knip-config.ts"),
    `export { loadKnipConfig } from ${JSON.stringify(join(ENGINE_ROOT, "tooling/knip-config.ts"))};\n`,
  );
  writeFileSync(
    join(dir, "knip.config.ts"),
    'import { loadKnipConfig } from "./tooling/knip-config.ts";\nexport default loadKnipConfig(import.meta.dirname);\n',
  );
  writeFileSync(join(dir, "src/index.ts"), "export const ok = true;\n");
  writeFileSync(join(dir, "src/unwired.ts"), "export const unwired = 1;\n");

  const knipBin = join(ENGINE_ROOT, "node_modules/.bin/knip");
  const runKnip = (args: string[]) =>
    spawnSync(knipBin, ["--config", "knip.config.ts", ...args], {
      cwd: dir,
      encoding: "utf8",
    });

  const red = runKnip(["--production"]);
  assert.notEqual(red.status, 0, "expected unwired file without fragment to fail knip");
  assert.match(`${red.stdout}\n${red.stderr}`, /unwired\.ts/u);

  writeFileSync(join(dir, "knip.d/probe.json"), JSON.stringify({ entry: ["src/unwired.ts!"] }));
  const greenDev = runKnip([]);
  assert.equal(greenDev.status, 0, `${greenDev.stdout}\n${greenDev.stderr}`);
  const greenProd = runKnip(["--production"]);
  assert.equal(greenProd.status, 0, `${greenProd.stdout}\n${greenProd.stderr}`);
});
