import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#17";
const fileNames = (dir: string): Set<string> =>
  new Set(readdirSync(dir, { recursive: true, encoding: "utf8" }));

function setup(t: TestContext, ref = target) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const args = [
    "--ref",
    ref,
    "--repo-name",
    "demo",
    "--repo",
    fx.repo,
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--risk",
    "low",
    "--assets",
    fx.assets,
  ];
  const row = cleanRow(ref, fx.base, fx.head, "review-17");
  return { ...fx, args, row, options: { cwd: fx.repo, env: fx.env } };
}

for (const outcome of ["clean", "missing", "unapproved", "operation"] as const) {
  void test(`canonical --ref without --target: ${outcome}`, (t) => {
    const fx = setup(t);
    const py = join(fx.dir, "state/py.jsonl");
    const ts = join(fx.dir, "state/ts.jsonl");
    if (outcome === "clean" || outcome === "unapproved") {
      const row = { ...fx.row, result: outcome === "clean" ? "clean" : "blocking" };
      appendRow(py, row);
      appendRow(ts, row);
    }
    const args = outcome === "operation" ? [...fx.args, "--operation", "merge"] : fx.args;
    const expected = runPy([...args, "--ledger", py], fx.repo, fx.env);
    assert.equal(expected.exitCode, outcome === "clean" ? 0 : 3, JSON.stringify(expected));
    assert.deepEqual(landCheckCmd([...args, "--ledger", ts], fx.options), {
      status: "handled",
      ...expected,
      stdout: expected.stdout.replaceAll(py, ts),
    });
  });
}

function statusFixture(t: TestContext) {
  const fx = setup(t);
  const ledger = join(fx.dir, "state/ledger.jsonl");
  const receipt = join(fx.dir, "receipt.json");
  const called = join(fx.dir, "adapter-called");
  const range = {
    repo: "github.com/org/demo",
    target,
    base: fx.base,
    head: fx.head,
    base_ref: "main",
    draft: false,
    merge_queue: true,
  };
  const adapter = makeAdapter(
    join(fx.dir, "adapter"),
    `print(${JSON.stringify(JSON.stringify(range))})`,
  );
  const args = [
    "--ref",
    target,
    "--risk",
    "low",
    "--repo",
    fx.repo,
    "--assets",
    fx.assets,
    "--adapter",
    adapter,
    "--target",
    target,
  ];
  appendRow(ledger, fx.row);
  const approved = runPy(
    [...args, "--ledger", ledger, "--write-receipt", receipt],
    fx.repo,
    fx.env,
  );
  assert.equal(approved.exitCode, 0, JSON.stringify(approved));
  makeAdapter(
    adapter,
    `open(${JSON.stringify(called)}, "w").close()\nprint('{"status":"pending"}')`,
  );
  return { ...fx, args, ledger, receipt, called };
}

void test("status with offers validates assets before calling the queue adapter", (t) => {
  const fx = statusFixture(t);
  const { ledger, receipt, called, args } = fx;
  writeFileSync(fx.assets, "- invalid\n");
  for (const ledgerArgs of [[], ["--ledger", ledger]]) {
    const status = [...args, ...ledgerArgs, "--status", "--receipt", receipt];
    const control = runPy(status, fx.repo, fx.env);
    assert.equal(control.exitCode, 0);
    assert.deepEqual(landCheckCmd(status, fx.options), { status: "handled", ...control });
    rmSync(called);
    const offers = [...status, "--available", "pool:reviewer"];
    const expected = runPy(offers, fx.repo, fx.env);
    assert.equal(expected.exitCode, 1, JSON.stringify(expected));
    assert.equal(existsSync(called), false);
    const before = fileNames(fx.dir);
    assert.deepEqual(landCheckCmd(offers, fx.options), { status: "handled", ...expected });
    assert.equal(existsSync(called), false);
    assert.deepEqual(fileNames(fx.dir), before);
  }
});

for (const ref of ["PR-17", "#17"] as const) {
  void test(`${ref} blocking hold matches Python natively including ref_shadow`, (t) => {
    const fx = setup(t, ref);
    const py = join(fx.dir, "state/py.jsonl");
    const ts = join(fx.dir, "state/ts.jsonl");
    appendRow(py, { ...fx.row, result: "blocking" });
    appendRow(ts, { ...fx.row, result: "blocking" });
    const expected = runPy([...fx.args, "--ledger", py], fx.repo, fx.env);
    assert.equal(expected.exitCode, 3, JSON.stringify(expected));
    const result = landCheckCmd([...fx.args, "--ledger", ts], fx.options);
    assert.deepEqual(result, {
      status: "handled",
      ...expected,
      stdout: expected.stdout.replaceAll(py, ts),
    });
    const lastShadow = (file: string): unknown =>
      (
        JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "{}") as {
          ref_shadow?: unknown;
        }
      ).ref_shadow;
    assert.deepEqual(lastShadow(ts), lastShadow(py));
  });
}

for (const [ref, flags, reason] of [
  ["local-item", ["--clear-followup", "followup-17"], "--clear-followup"],
  ["local-item", ["--base", "HEAD~1"], "non-full --base"],
] as const) {
  void test(`${ref} ${flags.join(" ")} defers before loading review history`, (t) => {
    const fx = setup(t, ref);
    const py = join(fx.dir, "state/py.jsonl");
    const ts = join(fx.dir, "state/ts.jsonl");
    appendRow(py, { ...fx.row, result: "blocking" });
    appendRow(ts, { ...fx.row, result: "blocking" });
    const args = [...fx.args];
    if (flags[0] === "--base") args[args.indexOf("--base") + 1] = flags[1];
    else args.push(...flags);
    const expected = runPy([...args, "--ledger", py], fx.repo, fx.env);
    assert.equal(expected.exitCode, 3, JSON.stringify(expected));
    const before = readFileSync(ts);
    const names = fileNames(fx.dir);
    let batches = 0;
    const result = landCheckCmd([...args, "--ledger", ts], {
      ...fx.options,
      exec: (req) => {
        if (req.file === "git" && req.args.includes("--batch-check=%(objectname) %(objecttype)"))
          batches++;
        return spawnUtf8Exec(req);
      },
    });
    assert.deepEqual(result, { status: "defer", reason });
    assert.equal(batches, 0, "ledgerNames must not inspect checkout commits");
    assert.deepEqual(readFileSync(ts), before);
    assert.deepEqual(fileNames(fx.dir), names);
  });
}

void test("a different explicit --target cannot approve a clean canonical --ref", (t) => {
  const fx = setup(t);
  const ledger = join(fx.dir, "state/ts.jsonl");
  const oracle = join(fx.dir, "state/py.jsonl");
  for (const file of [ledger, oracle]) appendRow(file, fx.row);
  const other = "github.com/org/demo#18";
  const state = join(fx.dir, "forge.json");
  writeFileSync(
    state,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: other,
      base: fx.base,
      head: fx.head,
      base_ref: "main",
      draft: false,
      merge_queue: true,
    }),
  );
  const receipt = join(fx.dir, "receipt.json");
  const args = [...fx.args, "--target", other, "--forge-state", state, "--write-receipt", receipt];
  const expected = runPy([...args, "--ledger", oracle], fx.repo, fx.env);
  assert.equal(expected.exitCode, 3, JSON.stringify(expected));
  const result = landCheckCmd([...args, "--ledger", ledger], fx.options);
  if (result.status === "handled")
    assert.deepEqual(result, {
      status: "handled",
      ...expected,
      stdout: expected.stdout.replaceAll(oracle, ledger),
    });
  else assert.deepEqual(result, { status: "defer", reason: "store-or-ref" });
  assert.equal(existsSync(receipt), false);
});

// An installed scriptc binary needs the matching SKILL.md alongside it.
const binary = process.env["AO_TEST_LAND_CHECK_BINARY"];
void test("mapped legacy hold records ref_shadow", (t) => {
  const fx = setup(t);
  const legacy = "https://github.com/org/demo/pull/17";
  writeFileSync(
    fx.assets,
    `preferences:
  review:
    cross_family_high_risk: false
    legacy_item_refs:
      "${target}": {repo: demo, ref: "${legacy}"}
`,
  );
  const range = {
    repo: "github.com/org/demo",
    target,
    base: fx.base,
    head: fx.head,
    base_ref: "main",
    draft: false,
    merge_queue: true,
  };
  const adapter = makeAdapter(
    join(fx.dir, "adapter"),
    `print(${JSON.stringify(JSON.stringify(range))})`,
  );
  const receipt = join(fx.dir, "receipt.json");
  const py = join(fx.dir, "state/py.jsonl");
  const ts = join(fx.dir, "state/ts.jsonl");
  const row = { ...fx.row, ref: legacy, result: "blocking" };
  for (const ledger of [py, ts]) appendRow(ledger, row);
  const args = [...fx.args, "--target", target, "--adapter", adapter, "--write-receipt", receipt];
  const expected = runPy([...args, "--ledger", py], fx.repo, fx.env);
  assert.equal(expected.exitCode, 3, JSON.stringify(expected));
  const flags = [...args, "--ledger", ts];
  if (binary === undefined) {
    assert.deepEqual(landCheckCmd(flags, fx.options), {
      status: "handled",
      ...expected,
      stdout: expected.stdout.replaceAll(py, ts),
    });
  } else {
    const stub = join(fx.dir, "no-fallback.py");
    writeFileSync(stub, "raise SystemExit(97)\n");
    const res = spawnSync(binary, ["land-check", ...flags], {
      cwd: fx.repo,
      encoding: "utf8",
      env: { ...fx.env, AO_ENGINE: "ts", AO_NO_DAEMON: "1", AO_PYTHON_CLI: stub },
    });
    assert.equal(res.status, 3, res.stderr + res.stdout);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, expected.stdout.replaceAll(py, ts));
  }
  const shadow = (ledger: string): unknown => {
    const last = readFileSync(ledger, "utf8").trim().split("\n").at(-1);
    assert.ok(last !== undefined);
    const gate = JSON.parse(last) as Record<string, unknown>;
    return gate["ref_shadow"];
  };
  const expectedShadow = shadow(py);
  assert.ok(Array.isArray(expectedShadow) && expectedShadow.length > 0);
  assert.deepEqual(shadow(ts), expectedShadow);
  assert.equal(existsSync(receipt), false);
});

for (const scenario of ["cross-range", "different origin", "flattened ledger ref"] as const) {
  void test(`canonical --ref delegates before writing for ${scenario}`, (t) => {
    const fx = setup(t, scenario === "different origin" ? "github.com/other/repo#17" : target);
    const py = join(fx.dir, "state/py.jsonl");
    const ts = join(fx.dir, "state/ts.jsonl");
    const oldBase = git(fx.repo, ["commit-tree", fx.base + "^{tree}", "-m", "prior reviewed base"]);
    const row = {
      ...fx.row,
      ...(scenario === "cross-range"
        ? { base: oldBase }
        : {
            result: "blocking",
            ...(scenario === "flattened ledger ref" ? { ref: "github.com-org-demo#17" } : {}),
          }),
    };
    for (const ledger of [py, ts]) appendRow(ledger, row);
    const expected = runPy([...fx.args, "--ledger", py], fx.repo, fx.env);
    assert.equal(expected.exitCode, 3, JSON.stringify(expected));
    if (scenario !== "cross-range") {
      assert.ok(expected.stdout.includes("(checkout) current=same shadow=unresolved"));
      assert.ok(readFileSync(py, "utf8").includes('"ref_shadow"'));
    }
    const before = fileNames(fx.dir);
    const bytes = readFileSync(ts);
    const actual = landCheckCmd([...fx.args, "--ledger", ts], fx.options);
    assert.deepEqual(fileNames(fx.dir), before);
    assert.deepEqual(readFileSync(ts), bytes);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  });
}

for (const scenario of ["literal tilde", "invalid UTF-8", "queue confirmation"] as const) {
  void test(`read offers assets before landing dispatch: ${scenario}`, (t) => {
    const fx = statusFixture(t);
    const tilde = scenario === "literal tilde";
    const queue = scenario === "queue confirmation";
    const path = tilde ? "~/bad-assets.yaml" : fx.assets;
    writeFileSync(
      tilde ? join(fx.env["HOME"] ?? "", "bad-assets.yaml") : fx.assets,
      scenario === "invalid UTF-8" ? Buffer.from([0xff, 0x0a]) : "- invalid\n",
    );
    const args = [
      ...fx.args,
      "--receipt",
      fx.receipt,
      "--available",
      "pool:reviewer",
      ...(queue ? ["--queue-confirmation", "pending", "--operation", "merge"] : ["--status"]),
    ];
    args[args.indexOf("--assets") + 1] = path;
    const expected = runPy(args, fx.repo, fx.env);
    assert.equal(expected.exitCode, tilde ? 0 : 1, JSON.stringify(expected));
    if (scenario === "invalid UTF-8")
      assert.equal(expected.stdout, "action: restore read access to assets.yaml and rerun\n");
    assert.deepEqual(landCheckCmd(args, fx.options), { status: "handled", ...expected });
  });
}

for (const result of ["clean", "blocking"] as const) {
  void test(`GitLab canonical --ref without --target defers before reading ${result} reviews`, (t) => {
    const fx = setup(t, "gitlab.com/org/demo#17");
    git(fx.repo, ["remote", "set-url", "origin", "https://gitlab.com/org/demo.git"]);
    const py = join(fx.dir, "state/py.jsonl");
    const ts = join(fx.dir, "state/ts.jsonl");
    for (const path of [py, ts]) appendRow(path, { ...fx.row, result });
    const expected = runPy([...fx.args, "--ledger", py], fx.repo, fx.env);
    assert.equal(expected.exitCode, 3, JSON.stringify(expected));

    const before = fileNames(fx.dir);
    const bytes = readFileSync(ts);
    let batches = 0;
    const actual = landCheckCmd([...fx.args, "--ledger", ts], {
      ...fx.options,
      exec: (req) => {
        if (req.file === "git" && req.args.includes("--batch-check=%(objectname) %(objecttype)"))
          batches++;
        return spawnUtf8Exec(req);
      },
    });
    assert.deepEqual(actual, { status: "defer", reason: "store-or-ref" });
    assert.equal(batches, 0, "ledgerNames must not inspect checkout commits");
    assert.deepEqual(readFileSync(ts), bytes);
    assert.deepEqual(fileNames(fx.dir), before);
  });
}
