import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ENTRY_P9B_URL = pathToFileURL(fileURLToPath(new URL("./entry-p9b.ts", import.meta.url))).href;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p9b-mem-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const COMMIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  LC_ALL: "C.UTF-8",
};

function makeRepo(dir: string): { repo: string; base: string; head: string } {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: repo, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  return { repo, base, head };
}

void test("precheckLandBeforeWrite stays within a 96 MiB heap cap over a large usage archive", () => {
  const dir = join(TEMP, "heap-cap");
  const { repo, base, head } = makeRepo(dir);
  const ref = "github.com/org/demo#42";
  const ledger = join(dir, "ledger.jsonl");
  const archive = `${ledger}.archive-0000000000000001`;
  const usageLine =
    JSON.stringify({
      event: "usage",
      repo: "demo",
      provider: "pool-a",
      model: "engine-a",
      input_tokens: 12345,
      output_tokens: 6789,
      cached_tokens: 4321,
      ts: "2026-12-29T10:00:00+00:00",
      payload: "x".repeat(220),
    }) + "\n";
  const block = usageLine.repeat(2000);
  writeFileSync(archive, block.repeat(40));
  writeFileSync(
    ledger,
    `${JSON.stringify({
      event: "review-round",
      repo: "demo",
      ref,
      run_id: "r-prior-dirty",
      base,
      head,
      dirty: true,
      ts: "2026-12-29T10:05:00+00:00",
    })}\n`,
  );

  const probe = join(dir, "probe.mjs");
  writeFileSync(
    probe,
    `
import { precheckLandBeforeWrite } from ${JSON.stringify(ENTRY_P9B_URL)};
try {
  precheckLandBeforeWrite(
    {
      a: { target: ${JSON.stringify(ref)} },
      path: ${JSON.stringify(ledger)},
      repoDir: ${JSON.stringify(repo)},
      ref: ${JSON.stringify(ref)},
      record: { base: ${JSON.stringify(base)}, head: ${JSON.stringify(head)} },
      assets: new Map(),
    },
    { env: process.env },
  );
  console.log("OK");
} catch (err) {
  console.log("DEFER:" + (err instanceof Error ? err.message : String(err)));
}
`,
  );

  const res = spawnSync(process.execPath, ["--max-old-space-size=96", probe], {
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      LC_ALL: "C.UTF-8",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `exit=${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(res.stdout.trim(), "DEFER:alt-unbound-dirty");
});
