import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const engineRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const scriptPath = join(engineRoot, "tooling", "parity", "node-pin-check.ts");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

const FIVE_ROWS = (version: string) =>
  [
    `${version} linux-x64-gnu ${"a".repeat(64)}`,
    `${version} linux-x64-musl ${"b".repeat(64)}`,
    `${version} linux-arm64-gnu ${"c".repeat(64)}`,
    `${version} linux-arm64-musl ${"d".repeat(64)}`,
    `${version} darwin-arm64 ${"e".repeat(64)}`,
  ].join("\n") + "\n";

function setupGitFixture(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), "ao-node-pin-cli-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const bare = join(scratch, "origin.git");
  const repo = join(scratch, "repo");
  const fakeBin = join(scratch, "bin");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  runGit(bare, ["init", "--bare", "-q"], gitEnv);
  runGit(repo, ["init", "-q"], gitEnv);
  runGit(repo, ["remote", "add", "origin", bare], gitEnv);

  const scripts = join(repo, "skills", "agent-orchestration", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));
  runGit(repo, ["add", "-A"], gitEnv);
  runGit(repo, ["commit", "-q", "-m", "pre-pin"], gitEnv);
  const prePinCommit = runGit(repo, ["rev-parse", "HEAD"], gitEnv);

  const v1Body = "export const release = '0.144.7';\n";
  const v1Sha = sha256(v1Body);
  writeFileSync(join(scripts, "engine.mjs"), v1Body);
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.7 node ${v1Sha}\n`);
  runGit(repo, ["add", "-A"], gitEnv);
  runGit(repo, ["commit", "-q", "-m", "base"], gitEnv);
  const baseCommit = runGit(repo, ["rev-parse", "HEAD"], gitEnv);
  runGit(repo, ["tag", "-a", "engine-v0.144.7", "-m", "engine-v0.144.7", baseCommit], gitEnv);
  runGit(
    repo,
    ["push", "-q", "origin", "HEAD:refs/heads/main", "refs/tags/engine-v0.144.7"],
    gitEnv,
  );
  runGit(repo, ["branch", "-M", "main"], gitEnv);
  return {
    scratch,
    bare,
    repo,
    scripts,
    fakeBin,
    gitEnv,
    prePinCommit,
    baseCommit,
    v1Body,
    v1Sha,
  };
}

function writeFakeGh(binDir: string, logPath: string, releaseAssetPath: string, attestExit = 0) {
  const gh = join(binDir, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> '${logPath}'
if [ "$1" = "release" ] && [ "$2" = "download" ]; then
  dir=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--dir" ]; then dir="$2"; shift 2; continue; fi
    shift
  done
  cp '${releaseAssetPath}' "$dir/agent-orchestration-node.mjs"
  exit 0
fi
if [ "$1" = "attestation" ] && [ "$2" = "verify" ]; then
  exit ${attestExit}
fi
echo "unexpected gh args: $*" >&2
exit 9
`,
  );
  chmodSync(gh, 0o755);
}

await test("CLI exits 1 with error: node-pin-check: on a bad fixture, including via symlinked dir", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-node-pin-sym-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const badRepo = join(scratch, "bad-repo");
  const scripts = join(badRepo, "skills", "agent-orchestration", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "engine.mjs"), "export const x = 1;\n");
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.7 node ${"0".repeat(64)}\n`);
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));

  const direct = spawnSync(process.execPath, [scriptPath, "--root", badRepo], { encoding: "utf8" });
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /^error: node-pin-check:/mu);

  const symEngine = join(scratch, "linked-engine");
  symlinkSync(engineRoot, symEngine);
  const symScript = join(symEngine, "tooling", "parity", "node-pin-check.ts");
  const viaSym = spawnSync(process.execPath, [symScript, "--root", badRepo], { encoding: "utf8" });
  assert.equal(viaSym.status, 1, "CLI must run even when invoked through a symlinked directory");
  assert.match(viaSym.stderr, /^error: node-pin-check:/mu);
});

await test("release binding skips gh when pin is unchanged and fails/passes when pin changes", (t) => {
  const { scratch, repo, scripts, fakeBin, gitEnv, baseCommit } = setupGitFixture(t);
  const ghLog = join(scratch, "gh.log");
  const releaseAsset = join(scratch, "release-asset.mjs");
  const v2ReleaseBody = "export const release = '0.144.8-official';\n";
  const v2ReleaseSha = sha256(v2ReleaseBody);
  writeFileSync(releaseAsset, v2ReleaseBody);

  writeFileSync(join(repo, "README.md"), "doc edit only\n");
  runGit(repo, ["add", "README.md"], gitEnv);
  runGit(repo, ["commit", "-q", "-m", "doc only"], gitEnv);
  writeFakeGh(fakeBin, ghLog, releaseAsset, 0);
  const envWithGh: NodeJS.ProcessEnv = {
    ...gitEnv,
    PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GITHUB_REPOSITORY: "acme/widgets",
  };
  const unchanged = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(existsSync(ghLog), false, "unchanged pin must not invoke gh");

  const noGhBin = join(scratch, "no-gh");
  mkdirSync(noGhBin, { recursive: true });
  const gitBin = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(gitBin, join(noGhBin, "git"));
  const unchangedNoGh = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: { ...gitEnv, PATH: noGhBin, GITHUB_REPOSITORY: "acme/widgets" } },
  );
  assert.equal(unchangedNoGh.status, 0, unchangedNoGh.stderr);

  const v2TagCommit = runGit(repo, ["rev-parse", "HEAD"], gitEnv);
  runGit(repo, ["tag", "-a", "engine-v0.144.8", "-m", "engine-v0.144.8", v2TagCommit], gitEnv);
  runGit(repo, ["push", "-q", "origin", "refs/tags/engine-v0.144.8"], gitEnv);

  const forgedBody = "export const release = '0.144.8-forged';\n";
  const forgedSha = sha256(forgedBody);
  writeFileSync(join(scripts, "engine.mjs"), forgedBody);
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${forgedSha}\n`);
  const forged = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(forged.status, 1, "bundle+row changed with forged bytes must fail release binding");
  assert.match(forged.stderr, /error: node-pin-check:.*differs from.*action:/u);

  rmSync(ghLog, { force: true });
  writeFileSync(join(scripts, "engine.mjs"), v2ReleaseBody);
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${v2ReleaseSha}\n`);
  const lagged = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(lagged.status, 1, "version lag against engine.txt must fail closed");
  assert.match(lagged.stderr, /error: node-pin-check:.*gh release download engine-v0\.144\.7/u);
  const logText = readFileSync(ghLog, "utf8");
  assert.match(
    logText,
    /release download engine-v0\.144\.8 --repo acme\/widgets --pattern agent-orchestration-node\.mjs/u,
  );
  assert.match(
    logText,
    new RegExp(
      `attestation verify .* --repo acme/widgets --signer-workflow acme/widgets/\\.github/workflows/engine-release\\.yml --source-ref refs/tags/engine-v0\\.144\\.8 --source-digest ${v2TagCommit}`,
      "u",
    ),
  );

  rmSync(ghLog, { force: true });
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.8"));
  const matched = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(matched.status, 0, matched.stderr);
  assert.match(matched.stdout, /ok: node bundle pin verified \(0\.144\.8/u);
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));

  writeFakeGh(fakeBin, ghLog, releaseAsset, 1);
  const badAttest = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(badAttest.status, 1, "attestation failure must fail closed");
  assert.match(badAttest.stderr, /error: node-pin-check:.*action:/u);

  const missingGh = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: { ...gitEnv, PATH: noGhBin, GITHUB_REPOSITORY: "acme/widgets" } },
  );
  assert.equal(missingGh.status, 1, "missing gh when pin changed must fail with action:");
  assert.match(
    missingGh.stderr,
    /error: node-pin-check:.*gh CLI is missing.*action: install and authenticate gh CLI/u,
  );
});

await test("release binding fails closed on pre-pin base, unknown base sha, and row-only re-label", (t) => {
  const { scratch, repo, scripts, fakeBin, gitEnv, prePinCommit, baseCommit, v1Body, v1Sha } =
    setupGitFixture(t);
  const ghLog = join(scratch, "gh.log");
  const releaseAsset = join(scratch, "release-asset.mjs");
  writeFileSync(releaseAsset, "export const release = '0.144.8-official';\n");
  writeFakeGh(fakeBin, ghLog, releaseAsset, 0);
  const envWithGh: NodeJS.ProcessEnv = {
    ...gitEnv,
    PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GITHUB_REPOSITORY: "acme/widgets",
  };

  const v2TagCommit = runGit(repo, ["rev-parse", "HEAD"], gitEnv);
  runGit(repo, ["tag", "-a", "engine-v0.144.8", "-m", "engine-v0.144.8", v2TagCommit], gitEnv);
  runGit(repo, ["push", "-q", "origin", "refs/tags/engine-v0.144.8"], gitEnv);

  const forgedBody = "export const release = '0.144.8-forged-pre-pin';\n";
  writeFileSync(join(scripts, "engine.mjs"), forgedBody);
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${sha256(forgedBody)}\n`);
  const prePin = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", prePinCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(prePin.status, 1, "forged bundle added after a pre-pin base must fail");
  assert.match(prePin.stderr, /error: node-pin-check:.*differs from.*action:/u);
  assert.equal(existsSync(ghLog), true, "pre-pin base must invoke gh release download");

  const badBase = spawnSync(
    process.execPath,
    [
      scriptPath,
      "--root",
      repo,
      "--base",
      "000000000000000000000000000000000000dead",
      "--wait-seconds",
      "5",
    ],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(badBase.status, 1, "nonexistent --base sha must fail closed");
  assert.match(badBase.stderr, /error: node-pin-check:.*cannot resolve merge-base/u);

  rmSync(ghLog, { force: true });
  writeFileSync(join(scripts, "engine.mjs"), v1Body);
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${v1Sha}\n`);
  const relabeled = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", baseCommit, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(relabeled.status, 1, "re-labeling row to another tag must trigger release binding");
  assert.equal(existsSync(ghLog), true, "row-only re-label must invoke gh");
  assert.match(readFileSync(ghLog, "utf8"), /release download engine-v0\.144\.8 /u);
});

await test("version lag errors only when a pin file changed relative to --base", (t) => {
  const { scratch, repo, scripts, fakeBin, gitEnv } = setupGitFixture(t);
  const ghLog = join(scratch, "gh.log");
  const releaseAsset = join(scratch, "release-asset.mjs");
  const v2ReleaseBody = "export const release = '0.144.8-official';\n";
  const v2ReleaseSha = sha256(v2ReleaseBody);
  writeFileSync(releaseAsset, v2ReleaseBody);
  writeFakeGh(fakeBin, ghLog, releaseAsset, 0);
  const envWithGh: NodeJS.ProcessEnv = {
    ...gitEnv,
    PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GITHUB_REPOSITORY: "acme/widgets",
  };
  const v2TagCommit = runGit(repo, ["rev-parse", "HEAD"], gitEnv);
  runGit(repo, ["tag", "-a", "engine-v0.144.8", "-m", "engine-v0.144.8", v2TagCommit], gitEnv);
  runGit(repo, ["push", "-q", "origin", "refs/tags/engine-v0.144.8"], gitEnv);

  const commitState = (label: string, fn: () => void) => {
    fn();
    runGit(repo, ["add", "-A"], gitEnv);
    runGit(repo, ["commit", "-q", "-m", label], gitEnv);
    return runGit(repo, ["rev-parse", "HEAD"], gitEnv);
  };

  // (1) Lag already present at base, unrelated PR changes no pin file -> ok with warning.
  const laggedBase = commitState("lagged-base", () => {
    writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.8"));
  });
  writeFileSync(join(repo, "README.md"), "unrelated edit\n");
  const noPinChange = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", laggedBase, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(noPinChange.status, 0, noPinChange.stderr);
  assert.match(
    noPinChange.stderr,
    /warning: node-pin-check:.*gh release download engine-v0\.144\.8/u,
  );
  assert.equal(existsSync(ghLog), false, "no pin change must not invoke gh");

  // (5) Same lag without --base -> warning only, exit 0.
  const noBase = spawnSync(process.execPath, [scriptPath, "--root", repo], {
    encoding: "utf8",
    env: envWithGh,
  });
  assert.equal(noBase.status, 0, noBase.stderr);
  assert.match(noBase.stderr, /warning: node-pin-check:.*gh release download engine-v0\.144\.8/u);

  // (2) Lag caused by changing engine.txt alone -> error, exit 1.
  const syncedBase = commitState("synced-base", () => {
    writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));
  });
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.8"));
  const onlyEngineTxt = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", syncedBase, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(onlyEngineTxt.status, 1, "changing engine.txt alone into a lag must fail");
  assert.match(
    onlyEngineTxt.stderr,
    /error: node-pin-check:.*gh release download engine-v0\.144\.8/u,
  );

  // (3a) Lag with only engine.mjs changed relative to base -> error, exit 1.
  const staleBundleBase = commitState("stale-bundle-base", () => {
    writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));
    writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${v2ReleaseSha}\n`);
    writeFileSync(join(scripts, "engine.mjs"), "export const stale = true;\n");
  });
  writeFileSync(join(scripts, "engine.mjs"), v2ReleaseBody);
  const onlyBundle = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", staleBundleBase, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(onlyBundle.status, 1, "changing only engine.mjs while lagging engine.txt must fail");
  assert.match(onlyBundle.stderr, /error: node-pin-check:.*gh release download engine-v0\.144\.7/u);

  // (3b) Lag with only engine-node.txt changed relative to base -> error, exit 1.
  const stalePinBase = commitState("stale-pin-base", () => {
    writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.7"));
    writeFileSync(join(scripts, "engine-node.txt"), `0.144.7 node ${v2ReleaseSha}\n`);
    writeFileSync(join(scripts, "engine.mjs"), v2ReleaseBody);
  });
  writeFileSync(join(scripts, "engine-node.txt"), `0.144.8 node ${v2ReleaseSha}\n`);
  const onlyNodePin = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", stalePinBase, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(
    onlyNodePin.status,
    1,
    "changing only engine-node.txt while lagging engine.txt must fail",
  );
  assert.match(
    onlyNodePin.stderr,
    /error: node-pin-check:.*gh release download engine-v0\.144\.7/u,
  );

  // (4) All three move together to 0.144.8 -> ok, exit 0, no warning.
  writeFileSync(join(scripts, "engine.txt"), FIVE_ROWS("0.144.8"));
  const allThree = spawnSync(
    process.execPath,
    [scriptPath, "--root", repo, "--base", syncedBase, "--wait-seconds", "5"],
    { encoding: "utf8", env: envWithGh },
  );
  assert.equal(allThree.status, 0, allThree.stderr);
  assert.equal(allThree.stderr.includes("warning:"), false, allThree.stderr);
  assert.match(allThree.stdout, /ok: node bundle pin verified \(0\.144\.8/u);
});
