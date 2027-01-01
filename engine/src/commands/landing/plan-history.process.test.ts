import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ledgerEntries } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, github, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
import { planRefusal } from "./plan-overlap.ts";
import type { LandingPolicy } from "./policy.ts";

const target = "github.com/org/demo#7",
  label = "plan_x";
const policy = {
  ref: target,
  repo: "demo",
  names: new Set(["demo"]),
  aliases: new Map(),
  legacyItem: null,
} as unknown as LandingPolicy;
for (const change of ["replacement", "cap", "author", "dirty", "unbound", "unchanged"]) {
  void test("plan evidence on a fresh snapshot: " + change, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
    const { dir, repo, assets, base, head } = fx;
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const work = join(dir, "work"),
      bin = join(dir, "bin"),
      calls = join(dir, "calls");
    mkdirSync(bin);
    const ledger = join(work, "ledger.jsonl"),
      receipt = join(work, "receipt");
    const env = {
      ...github({ ...fx, bin, calls }, false, true),
      AO_NO_DAEMON: "1",
      LANG: "C.UTF-8",
    };
    writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
    const args = [
      "--ref",
      target,
      "--target",
      target,
      "--repo",
      repo,
      "--risk",
      "low",
      "--ledger",
      ledger,
      "--assets",
      assets,
      "--write-receipt",
      receipt,
      "--adapter",
      "github",
      "--plan-ref",
      label,
    ];
    const common = {
      repo: "demo",
      ref: label,
      ref_identity: { kind: "local", version: 1, namespace: "demo", local_id: label },
    };
    const impl = {
      ...common,
      event: "implementation",
      role: "implementer",
      model: "gpt-5.4",
      base,
      head,
    };
    const review = { ...cleanRow(label, base, head, "r"), ...common };
    const start = [impl, review];
    const older = {
      ...review,
      run_id: "old",
      dirty: change === "dirty",
      base: change === "unbound" ? null : base,
    };
    const rows = {
      replacement: [{ ...impl, model: "another" }, review],
      cap: [...start, { ...common, event: "review-cap", decision: "ask" }],
      author: [...start, { ...common, event: "complete", role: "implementer", worker_run: "r" }],
      dirty: [older, ...start],
      unbound: [...start, older],
      unchanged: start,
    };
    const write = (data: readonly unknown[]) =>
      writeFileSync(ledger, data.map((r) => JSON.stringify(r) + "\n").join(""));
    const read = () => ledgerEntries(ledger, { strict: true });
    const files = () =>
      readdirSync(work)
        .sort()
        .map((n) => [n, readFileSync(join(work, n))]);
    const reset = () => {
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work);
      writeFileSync(calls, "");
      writeFileSync(receipt, "existing");
      write(start);
    };
    reset();
    const initial = planRefusal(
      { ref: target, target, base, head, plan_ref: label },
      "demo",
      read(),
      {
        aliases: new Map(),
        git: (command) => {
          assert.deepEqual(command, ["remote", "get-url", "--", "origin"]);
          return {
            text: "https://github.com/org/demo.git",
            stdout: "",
            stderr: "",
            code: 0,
            stdoutBytes: new Uint8Array(),
          };
        },
        repoDir: repo,
        ledger,
        catalog: "catalog",
        links: [],
      },
    );
    assert.ok(initial !== null && typeof initial !== "string");
    const replacement = rows[change as keyof typeof rows];
    write(replacement);
    if (["dirty", "unbound", "replacement"].includes(change))
      assert.throws(() => initial.replay(read()), Defer);
    else {
      const current = initial.replay(read());
      assert.equal(current.readAuthors(policy).runs.has("r"), change === "author");
      assert.equal(current.cap.decision.decision, change === "cap" ? "ask" : undefined);
    }
    const before = files();
    const direct = landCheckCmd(["land-check", ...args], { env, cwd: repo });
    assert.equal(direct.status, "defer", JSON.stringify(direct));
    assert.deepEqual(files(), before);
    const callsBefore = readFileSync(calls, "utf8");
    reset();
    write(replacement);
    const oracle = runPy(args, repo, env);
    assert.equal(callsBefore, readFileSync(calls, "utf8"));
    assert.equal(oracle.stderr, "");
    assert.equal(
      oracle.exitCode,
      ["unbound", "cap", "author"].includes(change) ? 3 : 0,
      oracle.stdout,
    );
  });
}

for (const change of ["report", "blocking", "head", "writer"]) {
  void test("exact plan checks the stored identity before excluding " + change, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
    const { dir, repo, assets, base, head } = fx;
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"),
      calls = join(dir, "calls"),
      work = join(dir, "work");
    mkdirSync(bin);
    const env = {
      ...github({ ...fx, bin, calls }, false, true),
      AO_NO_DAEMON: "1",
      LANG: "C.UTF-8",
    };
    writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
    const ledger = join(work, "ledger.jsonl"),
      receipt = join(work, "receipt"),
      ref = "plan-x";
    const args = [
      "--repo",
      repo,
      "--ref",
      target,
      "--risk",
      "low",
      "--target",
      target,
      "--adapter",
      "github",
      "--plan-ref",
      ref,
      "--ledger",
      ledger,
      "--assets",
      assets,
      "--write-receipt",
      receipt,
    ];
    const ref_identity = { version: 1, kind: "local", namespace: "demo", local_id: ref };
    const impl = {
      event: "implementation",
      ref,
      repo: "demo",
      ref_identity,
      base,
      head,
      role: "implementer",
      model: "gpt-5.4",
    };
    const rounds = Array.from({ length: change === "report" ? 3 : 1 }, (_, i) => ({
      ...cleanRow(ref, base, head, "r" + i),
      ref_identity,
    }));
    const extra =
      change === "report"
        ? {
            event: "report",
            repo: "demo",
            ref: "7",
            ref_identity: {
              version: 1,
              kind: "unverified",
              item_kind: "unknown",
              item_id: "7",
              claim: "",
            },
          }
        : {
            event: "friction",
            repo: "demo",
            component: "project",
            ref: change === "writer" ? "github.com-org-demo#7" : ref,
            ref_identity: {
              version: 1,
              kind: "pr",
              authority: "github.com",
              repo_path: "org/demo",
              item_id: "7",
              proof: { fetch: "github.com/org/demo" },
            },
            ...(change === "head" ? { head } : { blocking: true }),
          };
    const files = () =>
      readdirSync(work)
        .sort()
        .map((n) => [n, readFileSync(join(work, n))]);
    const reset = () => {
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work);
      writeFileSync(calls, "");
      writeFileSync(receipt, "existing");
      writeFileSync(ledger, [impl, ...rounds, extra].map((r) => JSON.stringify(r) + "\n").join(""));
      return files();
    };
    const before = reset();
    const oracle = runPy(args, repo, env);
    const trace = readFileSync(calls, "utf8");
    const saved = readFileSync(receipt, "utf8");
    const hold = change === "report" || change === "blocking";
    assert.equal(oracle.exitCode, hold ? 3 : 0, oracle.stdout);
    if (hold) {
      assert.ok(oracle.stdout.includes("correct-identity"));
      assert.deepEqual(files(), before);
    }
    if (change === "head") assert.ok(oracle.stdout.includes("current=distinct shadow=same"));
    reset();
    const direct = landCheckCmd(["land-check", ...args], { cwd: repo, env });
    assert.equal(readFileSync(calls, "utf8"), trace.repeat(change === "writer" ? 2 : 1));
    if (change === "writer") {
      assert.deepEqual(direct, { status: "handled", ...oracle });
      assert.equal(readFileSync(receipt, "utf8"), saved);
    } else {
      assert.equal(direct.status, "defer", JSON.stringify(direct));
      assert.deepEqual(files(), before);
    }
  });
}
