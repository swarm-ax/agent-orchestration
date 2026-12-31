import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { candidateSourceHash } from "./engine-publication.ts";
import { createGitHub } from "./github.ts";

void test("the candidate hash comes from Git objects without running the candidate", (t) => {
  const root = mkdtempSync(join(tmpdir(), "land-hash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { stdio: "pipe", encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const marker = join(root, "ran");
  const trap = `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "");\n`;
  git("init", "-q");
  write("engine/src/native.ts", trap);
  write("engine/tooling/engine-source-hash.ts", trap);
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@e.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "c",
  );
  const first = candidateSourceHash(root, "HEAD");
  assert.match(first, /^[0-9a-f]{64}$/u);
  // The working tree does not count: only the commit does.
  write("engine/src/native.ts", "changed\n");
  assert.equal(candidateSourceHash(root, "HEAD"), first);
  assert.equal(existsSync(marker), false);

  const commit = (message: string) => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@e.test", "-c", "commit.gpgsign=false"];
    git("add", "-A");
    git(...who, "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  // The plan step, run as the workflow runs it. Without `release`, a request fails the step.
  const plan = (workflowSha: string, base = "HEAD", release?: 200 | 404) => {
    const output = join(root, "..", `${root.split("/").at(-1)}-output`);
    t.after(() => rmSync(output, { force: true }));
    writeFileSync(output, "");
    const env = {
      PATH: process.env["PATH"],
      BASE_SHA: base === "HEAD" ? git("rev-parse", "HEAD") : base,
      CANDIDATE_SHA: git("rev-parse", "HEAD"),
      GITHUB_SHA: workflowSha,
      GITHUB_REPOSITORY: "o/r",
      GH_TOKEN: "t",
      GITHUB_OUTPUT: output,
    };
    const script = join(import.meta.dirname, "engine-publication.ts");
    const body = JSON.stringify({ draft: false, assets: Array.from({ length: 7 }, () => ({})) });
    const reply =
      release === undefined
        ? `process.exit(70)`
        : `Promise.resolve(new Response(${JSON.stringify(body)}, { status: ${release} }))`;
    const stub = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = () => ${reply};`)}`;
    const args = ["--import", stub, script];
    const { status } = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    return { status, output: readFileSync(output, "utf8") };
  };
  const old = commit("native");
  write(".github/workflows/engine-build.yml", "name: newer\n");
  commit("newer builder");
  const stale = plan(old);
  assert.equal(stale.status, 0);
  assert.match(
    stale.output,
    /^source_hash=[0-9a-f]{64}\nengine_build=false\nengine_upload=false\n$/u,
  );

  // An ordinary batch is built for the publication unless its engine is already released.
  const head = git("rev-parse", "HEAD");
  const flags = (result: ReturnType<typeof plan>) => {
    assert.equal(result.status, 0);
    return result.output.replace(/^source_hash=[0-9a-f]{64}\n/u, "");
  };
  assert.equal(flags(plan(head, "HEAD", 404)), "engine_build=true\nengine_upload=true\n");
  assert.equal(flags(plan(head, "HEAD", 200)), "engine_build=false\nengine_upload=false\n");
  // One that changes the producer is only verified, whatever main's rules make of its hash.
  const verified = "engine_build=true\nengine_upload=false\n";
  for (const path of [
    "engine/tooling/build-identity.ts",
    "engine/tooling/engine-source-hash.ts",
    ".github/workflows/engine-build.yml",
    ".github/workflows/engine-publish.yml",
  ]) {
    const base = git("rev-parse", "HEAD");
    write(path, "name: changed\n");
    commit(path);
    assert.equal(flags(plan(base, base)), verified, path);
    // A run with older build workflows than its base builds nothing.
    assert.equal(flags(plan(old, base)), "engine_build=false\nengine_upload=false\n", path);
  }
  const sound = git("rev-parse", "HEAD");
  write("engine/tooling/build-identity.ts", "export {};\n");
  write("engine/src/native.ts", "const = ;\n");
  commit("producer and syntax error");
  assert.deepEqual(plan(sound, sound), { status: 0, output: `source_hash=\n${verified}` });

  rmSync(join(root, "engine/src/native.ts"));
  commit("no native");
  assert.throws(() => candidateSourceHash(root, "HEAD"), /Missing required engine source/u);
  // A defect of the content passes the plan step without a hash or a build, so the suites run.
  const defect = {
    status: 0,
    output: "source_hash=\nengine_build=false\nengine_upload=false\nhash_defect=true\n",
  };
  assert.deepEqual(plan(old), defect);
  write("engine/src/native.ts", "const = ;\n");
  commit("syntax error");
  assert.deepEqual(plan(old), defect);
  // A Git error is not one: the step fails.
  assert.deepEqual(plan(old, "0".repeat(40)), { status: 1, output: "" });
});

void test("the release lookup treats only a 404 as absent", async () => {
  const urls: string[] = [];
  const reply = (status: number, body: unknown) =>
    createGitHub({
      repo: "o/r",
      token: "t",
      retryBudgetMs: 0,
      transport: (url) => {
        urls.push(url);
        return Promise.resolve(new Response(JSON.stringify(body), { status }));
      },
    });
  const assets = Array.from({ length: 7 }, () => ({}));
  assert.equal(await reply(200, { draft: false, assets }).releasePublished("engine-src-x"), true);
  assert.equal(await reply(200, { draft: true, assets }).releasePublished("engine-src-x"), false);
  assert.equal(await reply(404, {}).releasePublished("engine-src-x"), false);
  await assert.rejects(reply(403, {}).releasePublished("engine-src-x"), /403/u);
  assert.ok(urls.every((url) => !url.includes("graphql")));
});
