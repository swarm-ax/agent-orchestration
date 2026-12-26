import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { accepted, rejected, target } from "./complex-ref.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

void test("land-check reads unrelated history natively and hands uncertain rows to Python intact", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, base, head, env } = fx;
  const adapter = join(fx.dir, "adapter");
  function configure(subject: string, linked: string[] = []) {
    const range = {
      repo: subject.split("#")[0],
      target: subject,
      linked_issues: linked,
      base,
      head,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    };
    writeFileSync(adapter, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(range)}'\n`, {
      mode: 0o755,
    });
  }
  configure(target);
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    "low",
    "--repo-dir",
    repo,
    "--adapter",
    adapter,
    "--assets",
    fx.assets,
  ];
  const clean = cleanRow(target, base, head, "rev");
  function compare(rows: Record<string, unknown>[], native: boolean, key: string) {
    const before = [...rows, { ...clean, ref: args[1] }]
      .map((r) => JSON.stringify(r) + "\n")
      .join("");
    const ledger = join(fx.dir, key + ".jsonl");
    const receipt = join(fx.dir, key + ".json");
    const argv = [...args, "--ledger", ledger, "--write-receipt", receipt];
    writeFileSync(ledger, before);
    const result = landCheckCmd(argv, { cwd: repo, env });
    assert.equal(result.status, native ? "handled" : "defer", JSON.stringify({ rows, result }));
    if (result.status === "defer") {
      assert.equal(readFileSync(ledger, "utf8"), before);
      assert.ok(!existsSync(receipt));
    }
    const decision = () =>
      (JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>).decision;
    const actual = result.status === "handled" ? result : runPy(argv, repo, env);
    assert.ok([0, 3].includes(actual.exitCode), actual.stderr);
    const observed = actual.exitCode === 0 ? decision() : null;
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const expected = runPy(argv, repo, env);
    assert.equal(actual.exitCode, expected.exitCode, expected.stdout);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    if (native) assert.equal(expected.exitCode, 0, expected.stdout);
    if (expected.exitCode === 0) assert.equal(observed, decision());
  }
  compare(
    accepted.map((r) => ({ ...r, base, head })),
    true,
    "history",
  );
  for (const [i, r] of rejected.entries()) {
    const row =
      r.event === "review-round"
        ? { ...clean, ...r, result: "findings", findings: { correctness: 1 } }
        : r;
    compare([row], false, String(i));
  }
  const history = accepted[0];
  assert.ok(history);
  configure(target, ["github.com/org/demo#99"]);
  compare(
    [
      {
        ...history,
        ref: "github.com-org-demo#99",
        ref_identity: {
          version: 1,
          kind: "pr",
          authority: "github.com",
          repo_path: "org/demo",
          item_id: "99",
          proof: { fetch: "github.com/org/demo" },
        },
      },
    ],
    false,
    "linked",
  );
  configure(target);
  const legacy = { [target]: { repo: "demo", ref: "org-demo#7" } };
  writeFileSync(
    fx.assets,
    "preferences:\n  review:\n    legacy_item_refs: " + JSON.stringify(legacy) + "\n",
  );
  compare([history], false, "legacy");
  writeFileSync(fx.assets, "preferences: {}\n");
  for (const size of [64, 65]) {
    const endpoint = "github.com/org/demo".padEnd(size - 2, "r");
    execFileSync("git", ["remote", "set-url", "origin", "https://" + endpoint + ".git"], {
      cwd: repo,
      env,
    });
    args[1] = args[3] = endpoint + "#7";
    configure(endpoint + "#7");
    const path = endpoint.slice("github.com/".length);
    const ref_identity = {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: path,
      item_id: "7-ab1c",
      proof: { fetch: endpoint },
    };
    compare([{ ...history, ref_identity }], false, "long" + size);
    compare(
      [
        {
          ...history,
          ref_identity,
          ref: ("github.com-" + path.replace("/", "-") + "#7-ab1c").slice(0, 64),
        },
      ],
      false,
      "cut" + size,
    );
  }
});

for (const archived of [false, true]) {
  for (const ref of [undefined, null, "", target]) {
    for (const repo of ["demo", "other"]) {
      void test(`land-check defers identity-correction (archive=${archived}, ref=${JSON.stringify(ref)}, repo=${repo})`, (t) => {
        const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
        t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
        const { base, head, env } = fx;
        const ledger = join(fx.dir, "ledger.jsonl");
        const archive = ledger + ".archive-0000000000000001";
        const receipt = join(fx.dir, "receipt.json");
        const state = join(fx.repo, "state.json");
        writeFileSync(
          state,
          JSON.stringify({
            repo: "github.com/org/demo",
            target,
            base,
            head,
            base_ref: "main",
            draft: false,
            merge_queue: false,
          }),
        );
        const correction =
          JSON.stringify({ event: "identity-correction", repo, ref, ts: "2026-12-25T09:00:00Z" }) +
          "\n";
        const live =
          (archived ? "" : correction) + JSON.stringify(cleanRow(target, base, head, "rev")) + "\n";
        writeFileSync(ledger, live);
        if (archived) writeFileSync(archive, correction);
        const now = Date.now();
        t.mock.method(Date, "now", () => now + 60000);
        const args = [
          "--ref",
          target,
          "--target",
          target,
          "--risk",
          "low",
          "--repo-dir",
          fx.repo,
          "--assets",
          fx.assets,
          "--forge-state",
          state,
          "--ledger",
          ledger,
          "--write-receipt",
          receipt,
        ];
        assert.deepEqual(landCheckCmd(args, { cwd: fx.repo, env }), {
          status: "defer",
          reason: "identity-correction",
        });
        assert.equal(readFileSync(ledger, "utf8"), live);
        if (archived) assert.equal(readFileSync(archive, "utf8"), correction);
        assert.ok(!existsSync(receipt));
        assert.ok(
          !existsSync(join(fx.dir, "home", ".cache", "agent-orchestration", "ledger-summary")),
        );
      });
    }
  }
}
