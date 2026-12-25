import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const WORKFLOW = ".github/workflows/engine-release.yml";
const TRANSIENT_RE =
  /HTTP 5\d\d|returned error: 5\d\d|timed out|timeout|connection reset|release not found/iu;
const GITHUB_URL_RE = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

class NonRetryableError extends Error {}

export type PinPaths = {
  pinRel: string;
  bundleRel: string;
  assetName: string;
};

export function gitEnv(root: string): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CEILING_DIRECTORIES: dirname(resolve(root)) };
}

function runCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; stdout: Buffer; stderr: Buffer; error?: NodeJS.ErrnoException } {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    timeout: Math.max(1_000, Math.min(300_000, Math.floor(timeoutMs))),
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error !== undefined) {
    return {
      status: res.status,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      error: res.error,
    };
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

export function isPinChanged(root: string, base: string, rels: readonly string[]): boolean {
  const env = gitEnv(root);
  const mb = runCommand("git", ["merge-base", "--", base, "HEAD"], root, 30_000, env);
  if (mb.status !== 0) {
    throw new Error(
      `cannot resolve merge-base for ${base}: ${mb.stderr.toString("utf8").trim()}; action: run git fetch origin and rerun node engine/tooling/parity/node-pin-check.ts --base ${base}`,
    );
  }
  const mergeBase = mb.stdout.toString("utf8").trim();
  for (const rel of rels) {
    const shown = runCommand("git", ["show", `${mergeBase}:${rel}`], root, 30_000, env);
    if (shown.status !== 0) {
      const errText = shown.stderr.toString("utf8");
      if (errText.includes("does not exist") || errText.includes("exists on disk, but not in")) {
        return true;
      }
      throw new Error(
        `cannot read ${rel} at ${mergeBase.slice(0, 12)}: ${errText.trim().slice(0, 200)}; action: run git fetch origin`,
      );
    }
    if (!existsSync(join(root, rel))) return true;
    if (!readFileSync(join(root, rel)).equals(shown.stdout)) return true;
  }
  return false;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.floor(ms)));
}

function retryUntil<T>(deadlineMs: number, step: (remainingMs: number) => T): T {
  for (;;) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) throw new Error("deadline passed before release verification completed");
    try {
      return step(remaining);
    } catch (error) {
      if (error instanceof NonRetryableError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_RE.test(msg)) throw new NonRetryableError(msg);
      const after = deadlineMs - Date.now();
      if (after <= 0) throw new Error(`gave up at the deadline: ${msg}`);
      sleepSync(Math.min(5_000, after));
      if (Date.now() >= deadlineMs) throw new Error(`gave up at the deadline: ${msg}`);
    }
  }
}

function originTagCommit(root: string, tag: string, deadlineMs: number): string {
  const ref = `refs/tags/${tag}`;
  const env = gitEnv(root);
  return retryUntil(deadlineMs, (remaining) => {
    const res = runCommand(
      "git",
      ["ls-remote", "--tags", "origin", ref, `${ref}^{}`],
      root,
      remaining,
      env,
    );
    if (res.status !== 0) {
      throw new Error(
        `git ls-remote failed for ${tag}: ${res.error?.message ?? res.stderr.toString("utf8").trim()}`,
      );
    }
    const map = new Map<string, string>();
    for (const line of res.stdout.toString("utf8").split("\n")) {
      const parts = line.trim().split(/\s+/u);
      if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
        map.set(parts[1], parts[0]);
      }
    }
    const commit = map.get(`${ref}^{}`) ?? map.get(ref);
    if (commit === undefined) {
      throw new NonRetryableError(
        `tag ${tag} is not on origin; action: pin a published engine release (gh release list) or publish ${tag} with ${WORKFLOW}`,
      );
    }
    return commit;
  });
}

function githubRepo(root: string): string {
  const envRepo = process.env.GITHUB_REPOSITORY ?? "";
  if (envRepo !== "") return envRepo;
  const res = runCommand("git", ["remote", "get-url", "origin"], root, 15_000, gitEnv(root));
  const url = res.stdout.toString("utf8").trim();
  const match = GITHUB_URL_RE.exec(url);
  if (res.status !== 0 || match?.[1] === undefined) {
    throw new NonRetryableError(
      `origin ${url || "(missing)"} is not a GitHub repository; action: set GITHUB_REPOSITORY=<owner>/<repo>`,
    );
  }
  return match[1];
}

function runGhStep(
  args: readonly string[],
  cwd: string,
  remainingMs: number,
  paths: PinPaths,
): void {
  const res = runCommand("gh", args, cwd, remainingMs);
  if (res.error?.code === "ENOENT") {
    throw new NonRetryableError(
      `gh CLI is missing while verifying changed ${paths.pinRel}/${paths.bundleRel}; action: install and authenticate gh CLI or run on a connected host`,
    );
  }
  if (res.status !== 0) {
    const stderrText = res.stderr.toString("utf8").trim();
    const detail = (res.error?.message ?? (stderrText !== "" ? stderrText : "failed")).slice(
      0,
      300,
    );
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
}

export function verifyPinReleaseIfChanged(
  root: string,
  base: string,
  version: string,
  sha256: string,
  committedBytes: Buffer,
  waitSeconds: number,
  paths: PinPaths,
): string | undefined {
  try {
    if (!isPinChanged(root, base, [paths.pinRel, paths.bundleRel])) return undefined;
    const tag = `engine-v${version}`;
    const deadlineMs = Date.now() + waitSeconds * 1_000;
    const commit = originTagCommit(root, tag, deadlineMs);
    const repo = githubRepo(root);
    const scratch = mkdtempSync(join(tmpdir(), "ao-node-pin-verify-"));
    try {
      const assetPath = join(scratch, paths.assetName);
      retryUntil(deadlineMs, (remaining) => {
        rmSync(assetPath, { force: true });
        runGhStep(
          [
            "release",
            "download",
            tag,
            "--repo",
            repo,
            "--pattern",
            paths.assetName,
            "--dir",
            scratch,
          ],
          root,
          remaining,
          paths,
        );
      });
      const downloaded = readFileSync(assetPath);
      if (!downloaded.equals(committedBytes)) {
        const releaseSha = createHash("sha256").update(downloaded).digest("hex");
        throw new NonRetryableError(
          `${paths.bundleRel} (sha256 ${sha256}) differs from ${tag} asset ${paths.assetName} (sha256 ${releaseSha}); action: gh release download ${tag} --repo ${repo} --pattern ${paths.assetName} --output ${paths.bundleRel} && printf '%s node %s\\n' ${version} ${releaseSha} > ${paths.pinRel}`,
        );
      }
      retryUntil(deadlineMs, (remaining) => {
        runGhStep(
          [
            "attestation",
            "verify",
            assetPath,
            "--repo",
            repo,
            "--signer-workflow",
            `${repo}/${WORKFLOW}`,
            "--source-ref",
            `refs/tags/${tag}`,
            "--source-digest",
            commit,
          ],
          root,
          remaining,
          paths,
        );
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return undefined;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return msg.includes("action:")
      ? msg
      : `${msg}; action: verify engine-v${version} release and attestation, then rerun node engine/tooling/parity/node-pin-check.ts --base ${base}`;
  }
}
