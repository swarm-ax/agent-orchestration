// Bundled daemon symlink-chain watching, sibling filtering, cycle ELOOP, and startup-race tests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { install } from "./installed-bundle.fixture.ts";

async function bootDaemon(
  orch: string,
  env: NodeJS.ProcessEnv,
  skillDir: string,
  directBundle?: string,
) {
  const child =
    directBundle === undefined
      ? spawn("sh", [orch, "daemon", "--foreground"], { env, cwd: env.HOME })
      : spawn(process.execPath, [directBundle, "daemon", "--foreground"], {
          env: { ...env, AO_SKILL_DIR: skillDir },
          cwd: env.HOME,
        });
  let output = "";
  let errors = "";
  child.stdout.on("data", (text) => (output += String(text)));
  child.stderr.on("data", (text) => (errors += String(text)));
  const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
  for (let tries = 0; !output.includes("listening "); tries += 1) {
    assert.ok(
      tries < 300 && child.exitCode === null,
      "the daemon did not start: " + output + errors,
    );
    await delay(100);
  }
  return { child, closed, errors: () => errors };
}

async function stopQuietly(child: ReturnType<typeof spawn>) {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await once(child, "close");
  }
}

await test(
  "bundled daemon watches symlink chains, filters siblings, rejects cycles, and catches startup edits",
  { timeout: 180_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ao-ibw-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const previous = process.umask(0o077);
    t.after(() => process.umask(previous));
    const { orch, env } = await install(root);
    const config = join(env.HOME ?? "", ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "preferences:\n  daemon:\n    mode: on\n");

    const skillDir = join(root, "skill");
    const skillMd = join(skillDir, "SKILL.md");
    const originalSkill = readFileSync(skillMd);
    const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");
    const cacheDir = join(env.XDG_CACHE_HOME ?? "", "agent-orchestration");
    const bundleEntry = readdirSync(cacheDir, { recursive: true, withFileTypes: true }).find(
      (entry) => entry.isFile() && entry.name.endsWith(".mjs"),
    );
    assert.ok(bundleEntry !== undefined, `no .mjs bundle under ${cacheDir}`);
    const bundlePath = join(bundleEntry.parentPath, bundleEntry.name);

    const releases = join(root, "releases");
    const relA = join(releases, "a");
    const relB = join(releases, "b");
    const relC = join(releases, "c");
    for (const dir of [relA, relB, relC]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(relA, "SKILL.md"), originalSkill);
    writeFileSync(join(relB, "SKILL.md"), Buffer.concat([originalSkill, Buffer.from("\n# b\n")]));
    writeFileSync(join(relC, "SKILL.md"), Buffer.concat([originalSkill, Buffer.from("\n# c\n")]));
    const current = join(releases, "current");
    const active = join(releases, "active");

    await t.test(
      "2-hop intermediate symlink rotation stops daemon and ignores siblings",
      async () => {
        rmSync(current, { force: true });
        symlinkSync("a", current);
        rmSync(skillMd, { force: true });
        symlinkSync("../releases/current/SKILL.md", skillMd);
        const countFile = join(root, "readlink-count");
        const countHook = join(root, "count-readlink.cjs");
        writeFileSync(
          countHook,
          `const fs = require("node:fs");
const orig = fs.readlinkSync;
fs.readlinkSync = function (file, ...rest) {
  if (String(file) === ${JSON.stringify(current)}) fs.appendFileSync(${JSON.stringify(countFile)}, "x");
  return orig.call(this, file, ...rest);
};
`,
        );
        const run = await bootDaemon(
          orch,
          { ...env, NODE_OPTIONS: `--require=${countHook}` },
          skillDir,
        );
        try {
          writeFileSync(countFile, "");
          writeFileSync(join(releases, "unrelated-release.tmp"), "ignore\n");
          writeFileSync(join(skillDir, "unrelated-skill.tmp"), "ignore\n");
          await delay(300);
          assert.equal(
            run.child.exitCode,
            null,
            "unrelated sibling stopped daemon: " + run.errors(),
          );
          assert.equal(
            readFileSync(countFile, "utf8"),
            "",
            "unrelated sibling write must not re-resolve symlink chain",
          );
          const nextLink = current + ".next";
          symlinkSync("b", nextLink);
          renameSync(nextLink, current);
          await run.closed;
          assert.equal(run.child.exitCode, 0, run.errors());
          assert.ok(run.errors().includes("Source changed at "), run.errors());
          assert.ok(readFileSync(countFile, "utf8").length > 0);
          assert.equal(existsSync(socket), false);
          assert.equal(existsSync(join(relA, "SKILL.md")), true);
        } finally {
          await stopQuietly(run.child);
          rmSync(join(releases, "unrelated-release.tmp"), { force: true });
          rmSync(join(skillDir, "unrelated-skill.tmp"), { force: true });
        }
      },
    );

    await t.test("3-hop intermediate symlink rotation stops daemon", async () => {
      rmSync(active, { force: true });
      rmSync(current, { force: true });
      symlinkSync(relA, active);
      symlinkSync("active", current);
      const run = await bootDaemon(orch, env, skillDir);
      try {
        const nextActive = active + ".next";
        symlinkSync(relC, nextActive);
        renameSync(nextActive, active);
        await run.closed;
        assert.equal(run.child.exitCode, 0, run.errors());
        assert.ok(run.errors().includes("Source changed at "), run.errors());
        assert.equal(existsSync(socket), false);
        assert.equal(existsSync(join(relA, "SKILL.md")), true);
      } finally {
        await stopQuietly(run.child);
      }
    });

    await t.test(
      "retargeting intermediate symlink to a missing target stops daemon cleanly",
      async () => {
        rmSync(current, { force: true });
        symlinkSync(relA, current);
        const run = await bootDaemon(orch, env, skillDir);
        try {
          const nextLink = current + ".next";
          symlinkSync("missing-release", nextLink);
          renameSync(nextLink, current);
          await run.closed;
          assert.equal(run.child.exitCode, 0, run.errors());
          assert.ok(run.errors().includes("Source changed at "), run.errors());
          assert.equal(existsSync(socket), false);
        } finally {
          await stopQuietly(run.child);
        }
      },
    );

    await t.test(
      "bundled .mjs launched through intermediate symlink stops on rotation",
      async () => {
        const bundleV1 = join(releases, "b1");
        const bundleV2 = join(releases, "b2");
        mkdirSync(bundleV1, { recursive: true });
        mkdirSync(bundleV2, { recursive: true });
        const bundleBytes = readFileSync(bundlePath);
        writeFileSync(join(bundleV1, "agent-orchestration-node.mjs"), bundleBytes);
        writeFileSync(
          join(bundleV2, "agent-orchestration-node.mjs"),
          Buffer.concat([bundleBytes, Buffer.from("\n// v2\n")]),
        );
        const curBundle = join(releases, "cur-bundle");
        symlinkSync("b1", curBundle);
        const run = await bootDaemon(
          orch,
          env,
          skillDir,
          join(curBundle, "agent-orchestration-node.mjs"),
        );
        try {
          const nextBundle = curBundle + ".next";
          symlinkSync("b2", nextBundle);
          renameSync(nextBundle, curBundle);
          await run.closed;
          assert.equal(run.child.exitCode, 0, run.errors());
          assert.ok(run.errors().includes("Source changed at "), run.errors());
          assert.equal(existsSync(socket), false);
        } finally {
          await stopQuietly(run.child);
        }
      },
    );

    await t.test(
      "symlink cycle in SKILL.md resolution fails startup with actionable ELOOP",
      async () => {
        rmSync(active, { force: true });
        rmSync(current, { force: true });
        symlinkSync("active", current);
        symlinkSync("current", active);
        const cycleChild = spawn(process.execPath, [bundlePath, "daemon", "--foreground"], {
          env: { ...env, AO_SKILL_DIR: skillDir },
          cwd: env.HOME,
        });
        let cycleErr = "";
        cycleChild.stderr.on("data", (text) => (cycleErr += String(text)));
        try {
          const [cycleCode] = (await once(cycleChild, "close", {
            signal: AbortSignal.timeout(15_000),
          })) as [number | null];
          assert.equal(cycleCode, 1, cycleErr);
          assert.ok(
            cycleErr.includes("Symlink cycle at ") &&
              cycleErr.includes("current") &&
              cycleErr.includes("action:"),
            cycleErr,
          );
        } finally {
          await stopQuietly(cycleChild);
        }
      },
    );

    await t.test("R2: editing symlinked SKILL.md target during startup stops daemon", async () => {
      const targetMd = join(skillDir, "SKILL.startup.md");
      for (const timing of ["before-watch", "before-snapshot"] as const) {
        writeFileSync(targetMd, originalSkill);
        rmSync(skillMd, { force: true });
        symlinkSync("SKILL.startup.md", skillMd);
        const hookPath = join(root, `startup-edit-${timing}.cjs`);
        writeFileSync(
          hookPath,
          timing === "before-watch"
            ? `const fs = require("node:fs");
const origWatch = fs.watch;
let done = false;
fs.watch = function (file, ...rest) {
  if (!done && String(file) === ${JSON.stringify(skillMd)}) {
    done = true;
    fs.appendFileSync(${JSON.stringify(skillMd)}, "\\n# startup-after-snapshot\\n");
  }
  return origWatch.call(this, file, ...rest);
};
`
            : `const fs = require("node:fs");
const origLstat = fs.lstatSync;
let done = false;
fs.lstatSync = function (file, ...rest) {
  if (!done && String(file) === ${JSON.stringify(skillMd)}) {
    done = true;
    fs.appendFileSync(${JSON.stringify(skillMd)}, "\\n# startup-before-snapshot\\n");
  }
  return origLstat.call(this, file, ...rest);
};
`,
        );
        const child = spawn("sh", [orch, "daemon", "--foreground"], {
          env: { ...env, NODE_OPTIONS: `--require=${hookPath}` },
          cwd: env.HOME,
        });
        let errors = "";
        child.stderr.on("data", (text) => (errors += String(text)));
        try {
          const [code] = (await once(child, "close", { signal: AbortSignal.timeout(15_000) })) as [
            number | null,
          ];
          assert.equal(code, 0, `${timing}: ${errors}`);
          assert.ok(
            errors.includes("Source changed at " + JSON.stringify(skillMd)),
            `${timing}: ${errors}`,
          );
          assert.equal(existsSync(socket), false, timing);
        } finally {
          await stopQuietly(child);
        }
      }
    });
  },
);
