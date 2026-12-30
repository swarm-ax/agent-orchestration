import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { fingerprint } from "./args.ts";
import { PyFloat } from "./forge/py-json.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";

function fixture(t: TestContext, risk = "low") {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, base, head, dir } = fx;
  const ledger = join(dir, "state", "ledger.jsonl");
  const receipt = join(dir, "receipt.json");
  const catalog = join(dir, "catalog.yaml");
  const range = { repo: "github.com/org/demo", target, base, head, base_ref: "main", draft: false };
  writeFileSync(catalog, "models: []\n");
  const row = JSON.stringify(cleanRow(target, base, head, "rev")) + "\n";
  writeFileSync(ledger, row);
  const adapter = join(dir, "adapter");
  writeFileSync(adapter, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(range)}'\n`, {
    mode: 0o700,
  });
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    risk,
    "--repo-dir",
    repo,
    "--assets",
    assets,
    "--catalog",
    catalog,
    "--ledger",
    ledger,
  ];
  const python = (options: string[]) => runPy([...args, ...options], repo, fx.env);
  const node = (options: string[]) => {
    const code = `
      import { landCheckCmd } from ${JSON.stringify(new URL("./entry-p9b.ts", import.meta.url).href)};
      import { spawnExec } from ${JSON.stringify(new URL("../../core/entry.ts", import.meta.url).href)};
      import * as gh from ${JSON.stringify(new URL("./forge/landing-rows.test.ts", import.meta.url).href)};
      import { execFileSync } from "node:child_process";
      const exec = (req) => {
        if (req.file !== "gh") return spawnExec(req);
        const query = req.args.join(" ");
        if (query.includes("/pulls/"))
          return gh.ok(gh.pull({head: {sha: "${head}"}}, {sha: "${base}", repo: {full_name: "org/demo"}}));
        if (query.includes("/git/ref/"))
          return gh.ok(gh.ref({object: {type: "commit", sha: "${base}"}}));
        if (!query.includes("graphql")) throw new Error(query);
        const oid = execFileSync("git", ["rev-parse", "${base}:AGENTS.md"], {encoding: "utf8"}).trim();
        return gh.ok(gh.snapshot({
          closed: false, headRefOid: "${head}",
          closingIssuesReferences: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}},
        }, {baseRef: {target: {oid: "${base}"}}, orchestrationBlob: null, agentsBlob: {__typename: "Blob", oid}}));
      };
      const result = landCheckCmd(process.argv.slice(1), { cwd: process.cwd(), env: process.env, exec, probe: () => "runs" });
      if (result.status === "defer") process.exitCode = 77;
      else {
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;
      }
    `;
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", code, "--", ...args, ...options],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...fx.env, TMPDIR: process.env.TMPDIR },
      },
    );
    assert.ifError(run.error);
    return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  return { ...fx, ledger, receipt, catalog, row, adapter, node, python };
}

void test("landing fingerprint uses Python's JSON float spelling", () => {
  const script = `
import sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
print(orch._landing_fingerprint({"scores": [57.5, 57.0, 1e-7, -0.0]}))
`;
  const py = spawnSync("python3", ["-c", script], {
    cwd: new URL("../../../../", import.meta.url),
    encoding: "utf8",
    env: { ...process.env, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(
    fingerprint({ scores: [57.5, new PyFloat(57), 1e-7, new PyFloat(-0)] }),
    py.stdout.trim(),
  );
});

void test("landing fingerprint still defers on nonfinite floats and unsafe integers", () => {
  for (const value of [NaN, Infinity, -Infinity, new PyFloat(NaN), new PyFloat(Infinity), 2 ** 53])
    assert.throws(() => fingerprint(value), pythonRegex("float JSON"));
});

for (const local of [false, true]) {
  void test(`--write-receipt matches Python's policy hash for catalog floats (local=${local})`, (t) => {
    const fx = fixture(t, "high");
    if (local) writeFileSync(fx.catalog, "models: []\nindex_versions: {review: 1.0}\n");
    writeFileSync(
      local ? join(fx.dir, "state", "catalog.local.yaml") : fx.catalog,
      "models:\n  - id: reviewer\n    scores: {low: 57.5, medium: 57.0, high: 57, max: -0.0}\n    samples: [57.0, {score: 57.0}, 57]\n",
    );
    const args = ["--adapter", fx.adapter, "--write-receipt", fx.receipt];
    const policy = () =>
      (JSON.parse(readFileSync(fx.receipt, "utf8")) as { policy: string }).policy;
    const py = fx.python(args);
    assert.equal(py.exitCode, 0, py.stdout + py.stderr);
    const expected = policy();
    assert.match(expected, pythonRegex("^[a-f0-9]{64}$"));
    rmSync(fx.receipt);
    writeFileSync(fx.ledger, fx.row);
    assert.deepEqual(fx.node(args), py);
    assert.equal(policy(), expected);
  });
}

const fixAliases = "fix provider aliases in assets.yaml so each name identifies one pool";
for (const [name, assets, catalog, refusal] of [
  [
    "invalid global aliases",
    "providers: [{id: pool, aliases: [invalid alias]}]",
    undefined,
    ["an invalid provider alias", fixAliases],
  ],
  ["harness overlays", "harnesses: {codex: {}}"],
  [
    "invalid scoped aliases",
    "providers: [{id: pool, aliases: {codex: 5}}]",
    undefined,
    ["invalid provider aliases", fixAliases],
  ],
  [
    "invalid catalog",
    "",
    "[invalid]",
    [
      "the catalog is not a mapping",
      "fix the field in catalog.yaml or catalog.local.yaml and retry",
    ],
  ],
  ["worktree retirement", "preferences: {worktrees: {retire: auto}}"],
] as const) {
  void test(`no reviews lock for ${refusal === undefined ? "deferred" : "refused"} preflight: ${name}`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    if (catalog) writeFileSync(fx.catalog, catalog);
    const options =
      name === "worktree retirement"
        ? ["--adapter", "github", "--receipt", fx.receipt, "--operation", "merge"]
        : ["--adapter", fx.adapter, "--available", "pool:reviewer", "--write-receipt", fx.receipt];
    if (name === "worktree retirement") {
      const py = fx.python(["--adapter", fx.adapter, "--write-receipt", fx.receipt]);
      assert.equal(py.exitCode, 0, py.stdout + py.stderr);
      writeFileSync(fx.ledger, fx.row);
      rmSync(fx.ledger + ".reviews.lock.sqlite", { force: true });
    }
    const files = () =>
      readdirSync(fx.dir, { recursive: true })
        .map(String)
        .sort((a, b) => a.localeCompare(b));
    const before = files();
    const result = fx.node(options);
    assert.deepEqual(files(), before);
    assert.equal(readFileSync(fx.ledger, "utf8"), fx.row);
    if (refusal === undefined) {
      assert.deepEqual(result, { exitCode: 77, stdout: "", stderr: "" });
    } else {
      const [reason, action] = refusal;
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(`TypeError: reviewer selection: ${reason}\naction: ${action}\n`),
        result.stderr,
      );
    }
  });
}

for (const [name, assets, available] of [
  ["non-array providers", "providers: 123\n", "pool:reviewer"],
  ["non-ASCII discovery", "", "póol:reviewer"],
] as const) {
  void test(`${name} reaches Python before any native review state writes`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    const options = [
      "--adapter",
      fx.adapter,
      "--available",
      available,
      "--write-receipt",
      fx.receipt,
    ];
    const files = () => readdirSync(join(fx.dir, "state")).sort();
    const before = files();
    const result = fx.node(options);
    assert.deepEqual(files(), before);
    assert.equal(readFileSync(fx.ledger, "utf8"), fx.row);
    assert.deepEqual(result, { exitCode: 77, stdout: "", stderr: "" });
    const py = fx.python(options);
    assert.equal(py.exitCode, 0, py.stdout + py.stderr);
  });
}

for (const [name, assets] of [
  ["bare providers", "providers:\n"],
  ["null providers", "providers: null\n"],
] as const) {
  void test(`${name} is handled natively like Python`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    const options = [
      "--adapter",
      fx.adapter,
      "--available",
      "pool:reviewer",
      "--write-receipt",
      fx.receipt,
    ];
    const py = fx.python(options);
    assert.equal(py.exitCode, 0, py.stdout + py.stderr);
    rmSync(fx.receipt);
    writeFileSync(fx.ledger, fx.row);
    assert.deepEqual(fx.node(options), py);
  });
}

for (const [name, content, exitCode] of [
  ["ASCII offers", "pool:reviewer\n", 0],
  ["non-ASCII offers", "póol:reviewer\n", 0],
  ["unreadable discovery", undefined, 1],
] as const) {
  void test(`@file with ${name} defers to Python before native writes`, (t) => {
    const fx = fixture(t);
    const path = join(fx.dir, "discovery.txt");
    if (content !== undefined) writeFileSync(path, content);
    const options = [
      "--adapter",
      fx.adapter,
      "--available",
      `@${path}`,
      "--write-receipt",
      fx.receipt,
    ];
    const state = join(fx.dir, "state");
    const before = readdirSync(state).sort();
    const native = fx.node(options);
    assert.deepEqual(readdirSync(state).sort(), before);
    assert.equal(readFileSync(fx.ledger, "utf8"), fx.row);
    assert.deepEqual(native, { exitCode: 77, stdout: "", stderr: "" });
    const py = fx.python(options);
    assert.equal(py.exitCode, exitCode, py.stdout + py.stderr);
    if (content === undefined) assert.ok((py.stdout + py.stderr).includes(path));
  });
}

for (const [name, assets] of [
  ["hold hours", "preferences: {land_hold_hours: 4.0}"],
  [
    "followup field",
    `followups: [{kind: preferred-review, ref: "${target}", needs: beta/T2, x: 2.0}]`,
  ],
] as const) {
  void test(`--write-receipt handles integral decimal ${name} safely`, (t) => {
    const fx = fixture(t, "high");
    writeFileSync(fx.assets, assets);
    const args = ["--adapter", fx.adapter, "--write-receipt", fx.receipt];
    const policy = () =>
      (JSON.parse(readFileSync(fx.receipt, "utf8")) as { policy: string }).policy;
    const py = fx.python(args);
    assert.equal(py.exitCode, 0, py.stdout + py.stderr);
    const expected = policy();
    rmSync(fx.receipt);
    rmSync(fx.ledger + ".reviews.lock.sqlite", { force: true });
    writeFileSync(fx.ledger, fx.row);
    const files = () =>
      readdirSync(fx.dir, { recursive: true })
        .map(String)
        .sort((a, b) => a.localeCompare(b));
    const before = files();
    const result = fx.node(args);
    if (name === "followup field") {
      assert.deepEqual(result, { exitCode: 77, stdout: "", stderr: "" });
      assert.deepEqual(files(), before);
    } else {
      assert.deepEqual(result, py);
      assert.equal(policy(), expected);
    }
  });
}
