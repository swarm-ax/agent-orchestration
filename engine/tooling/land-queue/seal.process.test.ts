import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { isSealCommit, runEngineMarker } from "../engine-marker.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { candidateSourceHash } from "./engine-publication.ts";
import { planBatch } from "./planner.ts";
import { independentSuffix } from "./probes.ts";
import type { PullSnapshot } from "./types.ts";

const markerDir = "skills/agent-orchestration/engine-changes";
const batchScript = resolve(import.meta.dirname, "../../../tools/batch_merges.py");
function fixture(t: TestContext) {
  const temp = process.env["TMPDIR"] ?? process.env["TEMP"] ?? process.env["TMP"] ?? "/tmp";
  const repo = mkdtempSync(join(temp, "ao-seal-test-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
      },
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  write("engine/src/native.ts", "export const value = 0;\n");
  write(`${markerDir}/${"a".repeat(64)}`, "");
  const base = commit();
  const pull = (number: number, edit: () => void): PullSnapshot => {
    git("checkout", "-qb", `p${number}`, base);
    edit();
    const headSha = commit();
    git("checkout", "-q", "main");
    return {
      number,
      title: `PR ${number}`,
      body: `<!-- ao-land-head: ${headSha} -->`,
      state: "OPEN",
      isDraft: false,
      isFork: false,
      labels: ["land"],
      headSha,
      headRef: `p${number}`,
      baseRef: "main",
      unresolvedThreadCount: 0,
      requeueCount: 0,
      queuedAt: number,
    };
  };
  const plan = (pulls: PullSnapshot[]) =>
    planBatch({ repo, baseSha: base, pulls, sealEnabled: true });
  return { repo, git, write, base, pull, plan };
}

void test("seals a multi-pull engine batch and both readers accept it", (t) => {
  const f = fixture(t);
  const a = f.pull(1, () => {
    f.write("engine/src/native.ts", "export const value = 1;\n");
    f.write(`${markerDir}/${"b".repeat(64)}`, "");
  });
  const b = f.pull(2, () => {
    f.write("engine/src/other.ts", "export const other = 1;\n");
    f.write(`${markerDir}/${"c".repeat(64)}`, "");
  });
  const batch = f.plan([a, b]);
  const hash = candidateSourceHash(f.repo, batch.mergeTipSha);
  assert.notEqual(batch.tipSha, batch.mergeTipSha);
  assert.equal(f.git("show", "-s", "--format=%P", batch.tipSha), batch.mergeTipSha);
  assert.equal(
    f.git("ls-tree", "-r", "--name-only", batch.tipSha, "--", markerDir),
    `${markerDir}/${hash}`,
  );
  assert.ok(isSealCommit(f.repo, batch.tipSha));
  const probe = {
    kind: "probe" as const,
    prefix: batch.entries.slice(0, 1),
    suffix: batch.entries.slice(1),
    probeCommitSha: batch.entries[0]?.commitSha ?? "",
    nextDepth: 1,
  };
  const suffix = f.plan([b]);
  assert.notEqual(suffix.tipSha, suffix.mergeTipSha);
  assert.equal(independentSuffix(f.repo, f.base, probe, [a, b]), suffix.mergeTipSha);
  assert.equal(
    runEngineMarker(f.repo, {
      check: true,
      mergeGroup: true,
      baseRef: f.base,
      headRef: batch.tipSha,
    }).exitCode,
    0,
  );
  f.git("checkout", "-q", "--detach", batch.tipSha);
  assert.equal(spawnSync("python3", [batchScript, f.base], { cwd: f.repo }).status, 1);
  assert.equal(f.plan([a, b]).tipSha, batch.tipSha);
});

void test("skips a seal when the sole marker already matches, for one or multiple pulls", (t) => {
  const f = fixture(t);
  const a = f.pull(1, () => {
    f.write("engine/src/native.ts", "export const value = 1;\n");
  });
  const hash = candidateSourceHash(f.repo, a.headSha);
  f.git("checkout", "-q", "p1");
  rmSync(join(f.repo, markerDir), { recursive: true });
  f.write(`${markerDir}/${hash}`, "");
  f.git("add", "-A");
  f.git("-c", "commit.gpgsign=false", "commit", "-qm", "marker");
  const headSha = f.git("rev-parse", "HEAD");
  f.git("checkout", "-q", "main");
  const first = { ...a, headSha, body: `<!-- ao-land-head: ${headSha} -->` };
  const second = f.pull(2, () => f.write("engine/src/other.ts", "export const other = 1;\n"));
  for (const pulls of [[first], [first, second]]) {
    const batch = f.plan(pulls);
    assert.equal(batch.tipSha, batch.mergeTipSha);
    assert.equal(
      runEngineMarker(f.repo, {
        check: true,
        mergeGroup: true,
        baseRef: f.base,
        headRef: batch.tipSha,
      }).exitCode,
      0,
    );
  }
});

void test("does not seal a non-engine batch", (t) => {
  const f = fixture(t);
  const batch = f.plan([f.pull(1, () => f.write("README.md", "hello\n"))]);
  assert.equal(batch.tipSha, batch.mergeTipSha);
});

void test("default planning keeps the merge chain even when the seal parser is unavailable", (t) => {
  const f = fixture(t);
  const a = f.pull(1, () => f.write("engine/src/native.ts", "export const value = 1;\n"));
  const copy = mkdtempSync(join(f.repo, ".git", "isolated-tooling-"));
  cpSync(resolve(import.meta.dirname, ".."), join(copy, "tooling"), { recursive: true });
  const planner = join(copy, "tooling", "land-queue", "planner.ts");
  const script = `
    const { planBatch } = await import(process.argv[1]);
    const input = JSON.parse(process.argv[2]);
    const off = planBatch(input);
    const on = planBatch({ ...input, sealEnabled: true });
    console.log(JSON.stringify({ off, on }));
  `;
  const input = { repo: f.repo, baseSha: f.base, pulls: [a] };
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", script, planner, JSON.stringify(input)],
    { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  const { off, on } = JSON.parse(output) as Record<"off" | "on", ReturnType<typeof planBatch>>;
  assert.equal(off.tipSha, off.mergeTipSha);
  assert.equal(off.entries.length, 1);
  assert.deepEqual(off.notes, []);
  assert.equal(on.tipSha, off.tipSha);
  assert.deepEqual(on.entries, off.entries);
  assert.match(
    on.notes.join("\n"),
    /Seal skipped for #1: .*node_modules[^\n]*\naction: run pnpm -C engine install/u,
  );
});

void test("validates each merge in an unsealed batch that changes the hash rules", (t) => {
  const f = fixture(t);
  const a = f.pull(1, () => {
    f.write("engine/src/native.ts", "export const value = 1;\n");
    f.write("engine/tooling/engine-source-hash.ts", "// changed rules\n");
    rmSync(join(f.repo, markerDir), { recursive: true });
    f.write(`${markerDir}/${"b".repeat(64)}`, "");
  });
  const b = f.pull(2, () => f.write("engine/tooling/cross/fixture.json", "{}\n"));
  const batch = planBatch({ repo: f.repo, baseSha: f.base, pulls: [a, b] });
  const result = runEngineMarker(f.repo, {
    check: true,
    mergeGroup: true,
    baseRef: f.base,
    headRef: batch.tipSha,
  });
  assert.equal(batch.tipSha, batch.mergeTipSha);
  assert.equal(result.exitCode, 1);
  assert.match(
    result.output,
    new RegExp(`merge ${batch.tipSha.slice(0, 12)} changes the engine`, "u"),
  );
});
