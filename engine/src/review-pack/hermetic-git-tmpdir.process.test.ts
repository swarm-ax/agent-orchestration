// A hermetic git call needs nothing writable and leaves nothing behind (#1506 round 2):
// review-pack must not depend on TMPDIR, a run killed while git works leaves no directory, and a
// partial clone fetches nothing (Git before 2.45 ignores GIT_NO_LAZY_FETCH).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "ao-hermetic-tmp-"));
const readOnly = join(root, "read-only");
after(() => {
  chmodSync(readOnly, 0o700);
  rmSync(root, { recursive: true, force: true });
});
const env: Record<string, string | undefined> = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const repo = join(root, "repo");
mkdirSync(repo);
function run(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const options = ["-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null"];
  const result = spawnSync("git", [...identity, ...options, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
const git = (...args: string[]) => run(repo, ...args);
git("init", "-q");
git("config", "maintenance.auto", "false");
git("config", "gc.auto", "0");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
writeFileSync(join(repo, "notes.txt"), "hello\n");
git("add", "notes.txt");
git("commit", "-q", "-m", "head");
const head = git("rev-parse", "HEAD");
// `~/` must still expand (round 1) with no HOME directory behind it.
git("config", "include.path", "~/gitconfig.local");
git("config", "uploadpack.allowFilter", "true");
const args = [cli, "review-pack", "--base", base, "--head", head];

mkdirSync(readOnly);
chmodSync(readOnly, 0o500);
const writable = join(root, "writable");
mkdirSync(writable);
symlinkSync(writable, join(root, "link"));
symlinkSync(join(root, "missing"), join(root, "dangling"));

void test("review-pack needs no writable, existing or real TMPDIR", async (t) => {
  for (const name of ["read-only", "missing", "link", "dangling"])
    await t.test(`TMPDIR ${name}`, () => {
      const result = spawnSync(process.execPath, args, {
        cwd: repo,
        env: { ...env, TMPDIR: join(root, name) },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes("\n    +hello\n"), result.stdout);
    });
  assert.deepEqual(readdirSync(writable), []);
});

void test("a review-pack killed while git runs leaves nothing in TMPDIR", async () => {
  const temp = mkdtempSync(join(root, "killed-"));
  const bin = join(root, "slow-git");
  const marker = join(root, "slow-git-started");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(bin);
  const script = join(bin, "git");
  writeFileSync(
    script,
    `#!/bin/sh\nfor arg; do [ "$arg" = version ] && { : > '${marker}'; exec sleep 5; }; done\n` +
      `exec '${real}' "$@"\n`,
  );
  chmodSync(script, 0o755);
  const child = spawn(process.execPath, args, {
    cwd: repo,
    env: { ...env, TMPDIR: temp, PATH: `${bin}:${env.PATH ?? ""}` },
    stdio: "ignore",
    detached: true,
  });
  const exited = once(child, "exit");
  for (let waited = 0; !existsSync(marker) && waited < 10_000; waited += 10) await sleep(10);
  assert.ok(existsSync(marker), "the slow git never started");
  child.kill("SIGTERM");
  await exited;
  // The slow git outlives Node; stop it with the rest of the process group.
  spawnSync("kill", ["-KILL", "--", `-${child.pid ?? 0}`]);
  assert.deepEqual(readdirSync(temp), []);
});

void test("a blob-less partial clone exits 2 and fetches nothing", () => {
  const clone = join(root, "partial");
  run(
    root,
    "clone",
    "-q",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    "--no-checkout",
    "--filter=blob:none",
    `file://${repo}`,
    clone,
  );
  const files = () =>
    readdirSync(join(clone, ".git"), { recursive: true, encoding: "utf8" }).sort();
  const before = files();
  const result = spawnSync(process.execPath, args, { cwd: clone, env, encoding: "utf8" });
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes("from promisor remote"), result.stderr);
  assert.deepEqual(files(), before);
});
