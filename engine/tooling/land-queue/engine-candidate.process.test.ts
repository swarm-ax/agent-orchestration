import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { skillFingerprint } from "../../src/installer/fingerprint.ts";
import { candidateSkillIdentity, candidateSourceHash } from "./engine-publication.ts";
import { createGitHub } from "./github.ts";

const HASH = "a".repeat(64);

void test("the candidate hash and identity come from Git objects without running the candidate", (t) => {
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
  write("skills/agent-orchestration/SKILL.md", '---\nmetadata:\n  version: "2.3.4"\n---\nx\n');
  write("skills/agent-orchestration/engine-changes/0123456789abcdef", "");
  write("skills/agent-orchestration/engine-changes/fedcba9876543210", "not empty");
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
  const expected = skillFingerprint(join(root, "skills/agent-orchestration")).fingerprint;
  const first = candidateSourceHash(root, "HEAD");
  assert.match(first, /^[0-9a-f]{64}$/u);
  // The working tree does not count: only the commit does.
  write("engine/src/native.ts", "changed\n");
  write("skills/agent-orchestration/SKILL.md", "broken\n");
  assert.equal(candidateSourceHash(root, "HEAD"), first);
  assert.equal(candidateSkillIdentity(root, "HEAD"), expected);
  assert.equal(existsSync(marker), false);
});

void test("release and attestation lookups treat only a 404 as absent", async () => {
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
  assert.equal(await reply(404, {}).identityAttested(HASH), false);
  assert.equal(await reply(200, { attestations: [] }).identityAttested(HASH), false);
  assert.equal(await reply(200, { attestations: [{}] }).identityAttested(HASH), true);
  await assert.rejects(reply(403, {}).identityAttested(HASH), /403/u);
  assert.ok(urls.every((url) => !url.includes("graphql")));
  assert.match(urls.at(-1) ?? "", /attestations\/sha256:a+\?.*engine-identity%2Fv1$/u);
});
