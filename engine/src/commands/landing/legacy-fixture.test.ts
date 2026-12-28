import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { spawnExec, type Exec, type ExecOutcome } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { runPy } from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";
const label = "org-Demo#7";
const owner = { repo: "demo", ref: label };
const map = { [target]: owner };
export { target, label, owner, map };
type Row = Record<string, unknown>;
export function fixture(
  t: TestContext,
  extra = "",
  priorRepo?: string,
  endpoint = "github.com/org/demo",
  number = "7",
): ReturnType<typeof setup> {
  return setup(t, extra, priorRepo, endpoint, number);
}
function setup(
  t: TestContext,
  extra: string,
  priorRepo: string | undefined,
  endpoint: string,
  number: string,
) {
  const item = endpoint + "#" + number;
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { AO_HOST_ID: "legacy-test", HOME: dir, TMPDIR: dir, PATH: process.env.PATH ?? "" };
  const path = join(dir, "ledger.jsonl");
  const cwd = join(dir, "checkout");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  if (priorRepo !== undefined) {
    fs.writeFileSync(
      join(cwd, "AGENTS.md"),
      `## Orchestration\n- Repo-name: ${priorRepo}\n- Land: squash merge\n`,
    );
    git("add", ".");
    git("commit", "-qm", "prior-repo");
  }
  fs.writeFileSync(
    join(cwd, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + extra,
  );
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://" + endpoint + ".git");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "feat");
  fs.writeFileSync(join(cwd, "change"), "change");
  git("add", ".");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const assets = join(dir, "assets.yaml");
  fs.writeFileSync(assets, "preferences: {}\n");
  const row = {
    event: "review-round",
    repo: "demo",
    ref: label,
    base,
    head,
    result: "clean",
    dirty: false,
    run_id: "rev",
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
  const adapter = join(dir, "adapter");
  const receipt = join(dir, "receipt.json");
  const range = {
    repo: endpoint,
    target: item,
    base,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  fs.writeFileSync(adapter, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(range)}'\n`, {
    mode: 0o755,
  });
  const catalog = join(dir, "catalog.yaml");
  fs.writeFileSync(
    catalog,
    `models:
  - id: alpha-one
    family: alpha
    provider: prov-a
    scores: { high: 60 }
  - id: beta-one
    family: beta
    provider: prov-b
    scores: { high: 62 }
`,
  );
  const args = [
    "--catalog",
    catalog,
    "--ref",
    item,
    "--target",
    item,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    path,
    "--adapter",
    adapter,
    "--write-receipt",
    receipt,
  ];
  function forgeState() {
    const state = join(dir, "state.json");
    fs.writeFileSync(state, JSON.stringify(range));
    args.splice(args.indexOf("--adapter"), 2, "--forge-state", state);
  }
  const cache = new Map<string, ExecOutcome>();
  const exec: Exec = (req) => {
    if (req.file !== "git") return spawnExec(req);
    const key = JSON.stringify([req.args, req.input]);
    const result = cache.get(key) ?? spawnExec(req);
    cache.set(key, result);
    return result;
  };
  function invoke(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const config =
      "preferences:\n  ledger:\n    repo_aliases:\n      old: demo\n  review:\n    cross_family_high_risk: " +
      (risk === "high" ? "strict" : "false") +
      "\n    legacy_item_refs: " +
      JSON.stringify(refs) +
      "\n";
    fs.writeFileSync(
      assets,
      scope === "overlay"
        ? "harnesses:\n  other:\n" +
            config
              .replace("  ledger:\n    repo_aliases:\n      old: demo\n", "")
              .trimEnd()
              .split("\n")
              .map((s) => "    " + s + "\n")
              .join("")
        : config,
    );
    const before = Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join(""));
    fs.writeFileSync(path, before);
    fs.rmSync(receipt, { force: true });
    const result = landCheckCmd([...args, "--risk", risk], { cwd, env, exec });
    if (result.status === "handled" && result.exitCode === 0) {
      const after = fs.readFileSync(path);
      assert.deepEqual(after.subarray(0, before.length), before);
      if (after.length > before.length) {
        const appended = JSON.parse(after.subarray(before.length).toString()) as Row;
        assert.equal(appended.event, "gate");
        assert.equal(appended.reason, "resolved-association");
      }
    }
    return result;
  }
  function run(...params: Parameters<typeof invoke>) {
    const result = invoke(...params);
    assert.equal(result.status, "handled", JSON.stringify(result));

    return result;
  }
  function deferred(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const lock = path + ".reviews.lock.sqlite";
    const existed = fs.existsSync(lock);
    const actual = invoke(rows, refs, scope, risk);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(fs.existsSync(receipt), false);
    assert.equal(fs.existsSync(lock), existed);
    assert.equal(fs.readFileSync(path, "utf8"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
    return actual;
  }
  function held(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const result = compare(rows, refs, scope, risk);
    assert.equal(result.exitCode, 3, result.stdout);
    return result.stdout;
  }
  function invokeLocal(rows: Row[], assetsYaml: string, ref = "my-task") {
    fs.writeFileSync(assets, assetsYaml);
    fs.writeFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    const local = [
      "--catalog",
      catalog,
      "--ref",
      ref,
      "--repo",
      cwd,
      "--base",
      base,
      "--head",
      head,
      "--risk",
      "low",
      "--assets",
      assets,
      "--ledger",
      path,
    ];
    return landCheckCmd(local, { cwd, env, exec });
  }
  function compare(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const actual = invoke(rows, refs, scope, risk);
    const { expected, oracle } = python(rows, risk);
    assert.equal(actual.status, "handled", JSON.stringify({ actual, expected }));
    assert.deepEqual(actual, {
      ...expected,
      stdout: expected.stdout.replaceAll(oracle, path),
      status: "handled",
    });
    if (expected.exitCode === 3) {
      const original = Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join(""));
      const py = fs.readFileSync(oracle);
      const ts = fs.readFileSync(path);
      if (py.equals(original)) assert.deepEqual(ts, py);
      else {
        // Gate telemetry has per-run timestamps and idempotency keys.
        const events = (ledger: Buffer) => {
          assert.deepEqual(ledger.subarray(0, original.length), original);
          return ledger
            .subarray(original.length)
            .toString()
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const { ts: _ts, idempotency_key: _key, ...entry } = JSON.parse(line) as Row;
              return entry;
            });
        };
        assert.deepEqual(events(ts), events(py));
      }
    }
    assert.equal(fs.existsSync(receipt), fs.existsSync(receipt + ".py"));
    if (fs.existsSync(receipt)) {
      assert.deepEqual(
        JSON.parse(fs.readFileSync(receipt, "utf8")),
        JSON.parse(fs.readFileSync(receipt + ".py", "utf8")),
      );
    }
    return actual;
  }
  function python(rows: Row[], risk = "low") {
    const oracle = join(dir, "python.jsonl");
    fs.writeFileSync(oracle, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    const flags = args.map((arg) =>
      arg === path ? oracle : arg === receipt ? receipt + ".py" : arg,
    );
    fs.rmSync(receipt + ".py", { force: true });
    const expected = runPy([...flags, "--risk", risk], cwd, env);
    return { expected, oracle };
  }
  return {
    row,
    forgeState,
    invoke,
    invokeLocal,
    run,
    held,
    path,
    receipt,
    compare,
    deferred,
    python,
  };
}
