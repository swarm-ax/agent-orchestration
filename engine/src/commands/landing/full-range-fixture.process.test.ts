import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { statSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
export { ref, findings, setup };
const ref = "github.com/org/demo#7";
type Row = Record<string, unknown>;
const findings = { result: "findings", finding_classes: { "false-pass": 1 } };
function setup(t: TestContext, options = ""): ReturnType<typeof fixture> {
  return fixture(t, options);
}
function fixture(t: TestContext, options: string) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + options,
  );
  const { repo, dir, env, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim();
  const commit = (file: string) => {
    writeFileSync(repo + "/" + file, "new content\n");
    git("add", file);
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const ledger = dir + "/ledger.jsonl",
    receipt = dir + "/receipt",
    state = dir + "/forge";
  const args = [
    "--target",
    ref,
    "--ref",
    ref,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
  ];
  /** The TypeScript result alone. A defer leaves the ledger and every other file as they were. */
  function native(rows: Row[], b = base) {
    git("update-ref", "refs/remotes/origin/main", b);
    writeFileSync(
      state,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base: b,
        head: git("rev-parse", "HEAD"),
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    rmSync(receipt, { force: true });
    const files = readdirSync(dir);
    const objectStamp = () => statSync(repo + "/.git/objects", { bigint: true }).mtimeNs;
    const beforeObjects = objectStamp();
    let replayed = false;
    const exec: Exec = (request) => {
      if (request.env["GIT_OBJECT_DIRECTORY"]?.includes("orch-replay-") === true) replayed = true;
      return spawnUtf8Exec(request);
    };
    const actual = landCheckCmd(args, { exec, cwd: repo, env });
    if (actual.status === "defer") {
      assert.equal(replayed, false, actual.reason);
      assert.equal(
        objectStamp(),
        beforeObjects,
        "Git created objects or transient directories before defer",
      );
      assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
      assert.deepEqual(readdirSync(dir), files);
      assert.equal(readFileSync(ledger, "utf8"), before);
    }
    return { actual, before, files };
  }
  function run(rows: Row[], b = base) {
    const { actual, before, files } = native(rows, b);
    const read = () =>
      existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as Row) : null;
    const saved = read();
    for (const name of readdirSync(dir))
      if (name.startsWith("ledger.jsonl.") && !files.includes(name))
        rmSync(dir + "/" + name, { force: true, recursive: true });
    const written = readFileSync(ledger, "utf8").slice(before.length);
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const py = runPy(args, repo, env);
    return {
      actual,
      py,
      saved,
      expected: read(),
      written,
      oracle: readFileSync(ledger, "utf8").slice(before.length),
    };
  }
  function parity(rows: Row[], code: number, b = base, pattern?: string) {
    const { actual, py, saved, expected } = run(rows, b);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    if (pattern !== undefined) assert.ok(py.stdout.includes(pattern), py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    if (!code) {
      assert.ok(expected);
      assert.deepEqual(saved, expected);
    }
  }
  return {
    args,
    repo,
    env,
    ledger,
    native,
    run,
    parity,
    git,
    commit,
    base,
    head,
    first: cleanRow(ref, base, head, "one"),
  };
}
