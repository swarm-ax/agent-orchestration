import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";
import { recordPatch } from "./patch.ts";
import { Defer } from "./report-text.ts";

const box = mkdtempSync(join(tmpdir(), "ao-node-cap-hooks-"));
after(() => rmSync(box, { recursive: true, force: true }));

const gitEnv = {
  PATH: process.env.PATH ?? "",
  LANG: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
};

function makeRepo() {
  const dir = join(box, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", "--template=", dir], { env: gitEnv });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  writeFileSync(join(dir, "file.txt"), "one\n");
  const base = commit("base");
  writeFileSync(join(dir, "file.txt"), "one\ntwo\n");
  const textHead = commit("text");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  const binHead = commit("binary");
  writeFileSync(
    join(dir, "raw.txt"),
    Buffer.concat([Buffer.alloc(8193, 0xff), Buffer.from([0xfe, 0x5c, 0x0d, 0x0a])]),
  );
  const nonUtf8Head = commit("non-utf8");
  return { dir, base, textHead, binHead, nonUtf8Head };
}

function makeHooks(dir: string, base: string, head: string, env = gitEnv) {
  return nodeCapHooks(
    { base },
    dir,
    "demo",
    {
      path: join(box, "ledger.jsonl"),
      record: { ref: "PR-1", head },
      now: "2026-12-01T00:00:00+00:00",
      selfLimit: 3,
      aliases: new Map(),
      options: {},
      adjudicate: false,
      coordinates: { base, head },
      target: {
        reviewable: true,
        policy: {},
        version: { head, target: ["main", base, "origin"] },
      },
    },
    env,
    () => "retry",
  );
}

const repo = makeRepo();

const HEX40 = pythonRegex(String.raw`^[0-9a-f]{40}\Z`);
const HEX64 = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);

void test("nodePatchId hashes UTF-8 text diffs and reports empty diffs", () => {
  const hooks = makeHooks(repo.dir, repo.base, repo.textHead);
  const nonempty = hooks.patch.patchId(repo.base, repo.textHead);
  assert.equal(nonempty.diff, "nonempty");
  assert.ok(nonempty.patch !== undefined);
  assert.equal(nonempty.patch.length, 2);
  assert.ok(HEX40.test(nonempty.patch[0]));
  assert.ok(HEX64.test(nonempty.patch[1]));
  assert.deepEqual(hooks.patch.patchId(repo.base, repo.base), { diff: "empty" });
});

void test("nodePatchId sends binary and non-UTF-8 diffs intact and hashes their raw bytes", () => {
  const { dir, base, textHead, binHead, nonUtf8Head } = repo;
  const pairs = [
    [base, textHead],
    [textHead, binHead],
    [binHead, nonUtf8Head],
  ];
  const oracle = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
from orch_review_range_evidence import _review_patch_id
rows = []
for base, head in json.load(sys.stdin):
    evidence = {}
    patch = _review_patch_id(None, sys.argv[1], base, head, verified=True, evidence=evidence)
    rows.append(dict(evidence, **({"patch": [patch[0].decode("ascii"), patch[1].hex()]} if patch else {})))
print(json.dumps(rows))
`;
  const expected: unknown = JSON.parse(
    execFileSync("python3", ["-B", "-c", oracle, dir], {
      cwd: new URL("../../../../", import.meta.url),
      env: gitEnv,
      encoding: "utf8",
      input: JSON.stringify(pairs),
    }),
  );
  const hooks = makeHooks(dir, base, textHead);
  assert.deepEqual(
    pairs.map(([start, end]) => hooks.patch.patchId(start, end)),
    expected,
  );
});

for (const [label, size, code] of [
  ["oversized", 5 * 1024 * 1024, 0],
  ["timeout", 1, 124],
  ["unavailable adapter", 1, 127],
] as const) {
  void test(`byte patch-id defers when ${label}`, () => {
    const dir = mkdtempSync(join(box, "byte-pipe-"));
    const marker = join(dir, "patch-called");
    writeFileSync(join(dir, "diff"), Buffer.alloc(size, 0xff));
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --no-replace-objects) shift ;;
    -c) shift 2 ;;
    *) break ;;
  esac
done
case "$1" in
  diff) cat diff ;;
  patch-id) : > patch-called; cat >/dev/null; exit ${code} ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    const hooks = makeHooks(dir, repo.base, repo.nonUtf8Head, {
      ...gitEnv,
      PATH: `${dir}:${gitEnv.PATH}`,
    });
    assert.throws(() => hooks.patch.patchId(repo.base, repo.nonUtf8Head), Defer);
    assert.equal(existsSync(marker), code !== 0);
  });
}

void test("nodeCapHooks observe key order and VersionObservation compare", () => {
  const hooks = makeHooks(repo.dir, repo.base, repo.textHead);
  const prior = { base: repo.base, head: repo.textHead, run_id: "r0" };
  const observed = hooks.patch.observe(
    { ref: "PR-1", run_id: "r1", base: repo.base, head: repo.textHead },
    prior,
  );
  assert.deepEqual(observed, {
    target: ["main", repo.base, "origin"],
    source: "manual",
    supplied: repo.base,
  });
  assert.deepEqual(Object.keys(observed), ["target", "source", "supplied"]);
  assert.ok(!("missing" in observed));
  assert.deepEqual(hooks.patch.compare(prior, observed), { kind: "identical" });
  const other = hooks.patch.observe(
    { ref: "PR-1", run_id: "r2", base: repo.base, head: repo.base },
    prior,
  );
  assert.deepEqual(other, { source: "manual", supplied: repo.base });
  assert.deepEqual(Object.keys(other), ["source", "supplied"]);
  assert.deepEqual(hooks.patch.compare(prior, other), { kind: "patch-changed" });
});

void test("recordPatch matches Python with identical, changed, and unavailable versions", () => {
  const { dir, base, textHead } = repo;
  const missing = "f".repeat(40);
  const row = { ref: "PR-1", run_id: "r1", dirty: false, base, head: textHead };
  const prior = { run_id: "r0", base, head: textHead, patch_id: "prior-patch" };
  const cases = [
    { row, prior, options: {} },
    { row: { ...row, head: base }, prior, options: {} },
    { row: { ...row, head: missing }, prior, options: { round_counting: "review" } },
    { row, prior: { ...prior, head: missing }, options: {} },
    { row, prior: { ...prior, head: missing }, options: { round_counting: "review" } },
  ];
  const oracle = String.raw`
import json, sys
from types import SimpleNamespace
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch

core = orch._review_outcome.args[0]
cap = core._sibling_module("orch_review_cap")
results = []
for case in json.load(sys.stdin):
    row = case["row"]
    target = SimpleNamespace(branch="main", tip=row["base"], remote="origin",
                             head=row["head"], reviewable=True)
    args = SimpleNamespace(_review_target=target, _coordinates=SimpleNamespace(base=row["base"]))
    try:
        cap.record_patch(core, sys.argv[1], row, [case["prior"]], args, lambda *_: "retry",
                         ordinary=True, options=case["options"])
        results.append({"kind": "patched", "row": row})
    except ValueError as error:
        results.append({"kind": "invalid", "message": str(error)})
print(json.dumps(results))
`;
  const expected: unknown = JSON.parse(
    execFileSync("python3", ["-B", "-c", oracle, dir], {
      cwd: new URL("../../../../", import.meta.url),
      env: gitEnv,
      encoding: "utf8",
      input: JSON.stringify(cases),
    }),
  );
  const actual = cases.map(({ row: current, prior: historical, options }) => {
    const { patch } = makeHooks(dir, base, current.head);
    const result = recordPatch(current, [historical], true, options, patch);
    return result.kind === "patched"
      ? { kind: result.kind, row: { ...current, ...result.fields } }
      : result;
  });
  assert.deepEqual(actual, expected);
});

void test("comparison requires a successful current version observation", () => {
  const { dir, base, textHead } = repo;
  const { patch } = makeHooks(dir, base, textHead);
  const row = { ref: "PR-1", run_id: "r1", base, head: textHead };
  const prior = { ...row, run_id: "r0" };
  const observed = patch.observe(row, prior);
  assert.ok(!("missing" in observed));
  assert.ok("missing" in patch.observe({ ...row, head: "f".repeat(40) }, prior));
  assert.throws(
    () => patch.compare(prior, observed),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof Defer) &&
      error.message === "patch comparison requires a successful observation",
  );
});

void test("nodePatchId isolates hooks, fsmonitor, and lazy fetch", () => {
  const dir = mkdtempSync(join(box, "patchid-iso-"));
  const hooksDir = join(dir, "hooks");
  const trap = join(dir, "trap.log");
  mkdirSync(hooksDir, { recursive: true });
  for (const name of ["pre-commit", "reference-transaction", "post-checkout"])
    writeFileSync(join(hooksDir, name), `#!/bin/sh\necho ${name} >> '${trap}'\n`, { mode: 0o755 });
  const fsmon = join(dir, "fsmon.sh");
  writeFileSync(fsmon, `#!/bin/sh\necho fsmonitor >> '${trap}'\nexit 1\n`, { mode: 0o755 });
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", repo.dir, ...args], { env: gitEnv, encoding: "utf8" }).trim();
  const prevHooks = g("config", "--local", "--default", "", "--get", "core.hooksPath");
  const prevFsmon = g("config", "--local", "--default", "", "--get", "core.fsmonitor");
  try {
    g("config", "core.hooksPath", hooksDir);
    g("config", "core.fsmonitor", fsmon);
    const { patch } = makeHooks(repo.dir, repo.base, repo.textHead);
    const res = patch.patchId(repo.base, repo.textHead);
    assert.ok(res.patch, `expected patch-id result, got ${JSON.stringify(res)}`);
    assert.equal(
      existsSync(trap),
      false,
      `trap executed: ${existsSync(trap) ? readFileSync(trap, "utf8") : ""}`,
    );
  } finally {
    if (prevHooks === "") g("config", "--local", "--unset-all", "core.hooksPath");
    else g("config", "core.hooksPath", prevHooks);
    if (prevFsmon === "") g("config", "--local", "--unset-all", "core.fsmonitor");
    else g("config", "core.fsmonitor", prevFsmon);
  }
});

void test("nodePatchId defers on missing promisor blob instead of returning empty", () => {
  const dir = mkdtempSync(join(box, "patchid-promisor-"));
  const work = join(dir, "repo");
  const remote = join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "-b", "main", "--template=", work], { env: gitEnv });
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: work, env: gitEnv, encoding: "utf8" }).trim();
  writeFileSync(join(work, "a.txt"), "one\n");
  g("add", "a.txt");
  g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(join(work, "a.txt"), "two\n");
  g("add", "a.txt");
  g("commit", "-qm", "head");
  const head = g("rev-parse", "HEAD");
  execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", work, remote], { env: gitEnv });
  g("config", "core.repositoryformatversion", "1");
  g("config", "extensions.partialClone", "lazy");
  g("config", "remote.lazy.url", "file://" + remote);
  g("config", "remote.lazy.promisor", "true");
  g("config", "remote.lazy.partialclonefilter", "blob:none");
  const blob = g("rev-parse", `${base}:a.txt`);
  rmSync(join(work, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const { patch } = makeHooks(work, base, head);
  assert.throws(() => patch.patchId(base, head), {
    name: "Error",
    message: "patch diff requires lazy fetch",
  });
});
