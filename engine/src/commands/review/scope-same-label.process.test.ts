// Differential checks for Slice A same-label ref_shadow, unverified, and plain work-row parity.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand } from "./scope-cli.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-same-label-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
mkdirSync(home);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  CODEX_HOME: join(home, "codex"),
  CLAUDE_CONFIG_DIR: join(home, "claude"),
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex=sys.argv[3])
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;
const DIGEST_DRIVER = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_identity_corrections
sys.stdout.write(orch_identity_corrections.digest(json.loads(sys.argv[2])))
`;

type Row = Record<string, unknown>;
let count = 0;
function seeded(history: Row[]): string {
  const path = join(box, `${count++}.jsonl`);
  writeFileSync(path, history.map((row) => JSON.stringify(row) + "\n").join(""));
  return path;
}
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

function rowDigest(row: Row): string {
  const res = spawnSync("python3", ["-c", DIGEST_DRIVER, scripts, JSON.stringify(row)], {
    cwd: box,
    env,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

function fixture(folder: string) {
  const dir = join(box, folder, "widget");
  mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main", "--template=");
  const commit = (name: string) => {
    g("commit", "-q", "--allow-empty", "-m", name);
    return g("rev-parse", "HEAD");
  };
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents/orchestration.md"), "- Repo-name: example\n");
  g("add", ".agents");
  const start = commit("base");
  const middle = commit("first");
  const head = commit("head");
  g("remote", "add", "origin", "git@github.com:team/example.git");

  const compare = (
    label: string,
    history: Row[],
    options: {
      from?: string;
      full?: boolean;
      author?: string;
      deferred?: true;
    } = {},
  ) => {
    const from = options.from ?? start;
    const path = seeded(history);
    const before = readFileSync(path);
    const argv = [
      "--repo",
      dir,
      "--base",
      from,
      "--ref",
      label,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "orchestrator",
      "--author",
      options.author ?? "claude:claude-opus-5-5@high",
      ...(options.full === true ? ["--full"] : []),
    ];
    const snapshot = options.deferred === true ? tree(box) : undefined;
    const result = runScopeCommand(Object.freeze(argv), {
      cwd: box,
      env: { ...env, AO_ALLOW_PYTHON: "0" },
    });
    if (options.deferred === true) {
      assert.deepEqual(result, { status: "defer", reason: "scope receipt identity" }, label);
      assert.deepEqual(tree(box), snapshot, `${label}: zero writes before defer`);
      assert.deepEqual(readFileSync(path), before, `${label}: ledger unchanged`);
      return [];
    }
    assert.equal(result.status, "handled", `${label}: ${JSON.stringify(result)}`);
    const actual = readFileSync(path);
    const written = rows(path).slice(history.length);
    writeFileSync(path, before);
    const key = written[0]?.idempotency_key ?? "0".repeat(32);
    assert.ok(typeof key === "string");
    const py = spawnSync(
      "python3",
      ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv]), key],
      {
        cwd: box,
        env: { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
      },
    );
    assert.equal(py.status, 0, py.stderr);
    assert.deepEqual([result.exitCode, result.stdout], JSON.parse(py.stdout), label);
    assert.equal(result.stderr, py.stderr, label);
    assert.equal(actual.toString(), readFileSync(path, "utf8"), label);
    return written;
  };

  return { dir, g, start, middle, head, compare };
}

void test("same-label ref_shadow rows match Python for verified, alt-verified, and unverified refs", () => {
  const { start, middle, compare } = fixture("ref-shadow");
  const gh = "github.com/team/example#7";
  const [first] = compare(gh, []);
  assert.ok(first);
  const shadow = [{ reader: "review-round", current: "same", shadow: "unresolved" }];

  // Verified same-label review-round, select-receipt, dispatch-check with ref_shadow
  const rev = {
    ...first,
    head: middle,
    event: "review-round",
    result: "clean",
    ref_shadow: shadow,
  };
  compare(gh, [rev]);
  compare(gh, [first, rev]);
  compare(gh, [{ ...first, event: "select-receipt", ref_shadow: shadow }]);
  compare(gh, [{ ...first, event: "dispatch-check", ref_shadow: shadow }]);

  // Sibling isAltVerified with ref_shadow
  const altImpl = { ...first, ref: "team/example#7", ref_shadow: shadow };
  const altRev = { ...rev, ref: "team/example#7" };
  compare(gh, [altImpl]);
  compare(gh, [altRev]);
  compare(gh, [altImpl, altRev]);

  // Unverified (#12, PR-12) same-label review-round and select-receipt with ref_shadow
  const [hash12] = compare("#12", []);
  const [pr12] = compare("PR-12", []);
  assert.ok(hash12 && pr12);
  compare("#12", [{ ...hash12, event: "review-round", result: "clean", ref_shadow: shadow }]);
  compare("#12", [{ ...hash12, event: "select-receipt", ref_shadow: shadow }]);
  compare("PR-12", [{ ...pr12, event: "review-round", result: "clean", ref_shadow: shadow }]);
  compare("PR-12", [{ ...pr12, event: "select-receipt", ref_shadow: shadow }]);

  // Negative control: same-label review-round with ref_shadow + identity-correction targeting its digest
  const corr = {
    event: "identity-correction",
    repo: "example",
    ref: gh,
    target_digest: rowDigest(rev),
    ref_identity: first.ref_identity,
  };
  compare(gh, [rev, corr], { deferred: true });
  compare(gh, [corr, rev], { deferred: true });
  compare(
    "#12",
    [{ ...hash12, event: "review-round", result: "clean", ref_shadow: shadow }, corr],
    {
      from: start,
      deferred: true,
    },
  );
});

void test("unverified same-label targets without --full match Python on new range, repeat, and conflict", () => {
  const { middle, compare } = fixture("unverified-no-full");

  // #12 without --full
  const [hashFirst] = compare("#12", []);
  assert.ok(hashFirst);
  const [hashNew] = compare("#12", [{ ...hashFirst, head: middle }], { from: middle });
  assert.deepEqual(hashNew?.ref_shadow, [
    { reader: "scope", current: "same", shadow: "unresolved" },
  ]);
  compare("#12", [hashFirst]);
  compare("#12", [hashFirst], { author: "claude:claude-opus-5-5@low" });

  // PR-12 without --full: repeated=True suppresses advisory, but still writes ref_shadow on new range
  const [prFirst] = compare("PR-12", []);
  assert.ok(prFirst);
  const [prNew] = compare("PR-12", [{ ...prFirst, head: middle }], { from: middle });
  assert.deepEqual(prNew?.ref_shadow, [{ reader: "scope", current: "same", shadow: "unresolved" }]);
  compare("PR-12", [prFirst]);
  compare("PR-12", [prFirst], { author: "claude:claude-opus-5-5@low" });

  // x/y#12 without --full (raw !== cleanRef(raw), claim[0] !== "")
  const [xyFirst] = compare("x/y#12", []);
  assert.ok(xyFirst);
  const [xyNew] = compare("x/y#12", [{ ...xyFirst, head: middle }], { from: middle });
  assert.deepEqual(xyNew?.ref_shadow, [{ reader: "scope", current: "same", shadow: "unresolved" }]);
  compare("x/y#12", [xyFirst]);
});

void test("plain same-label non-impl/non-cap work rows match Python with legacy or unverified ref_identity", () => {
  const { start, head, compare } = fixture("plain-work-rows");
  const gh = "github.com/team/example#7";
  const unvId = {
    version: 1,
    kind: "unverified",
    item_kind: "pr",
    item_id: "7",
    claim: "team/example",
  };
  const unvClaimId = {
    version: 1,
    kind: "local",
    namespace: "example",
    local_id: "PR-12",
    external: "unverified",
  };

  for (const event of ["select", "select-receipt", "dispatch-check", "complete"]) {
    const legacy = { event, repo: "example", ref: gh, base: start, head };
    compare(gh, [legacy]);
    compare(gh, [{ ...legacy, ref_identity: unvId }]);
    compare("#12", [{ event, repo: "example", ref: "#12" }]);
    compare("#12", [{ event, repo: "example", ref: "#12", ref_identity: unvClaimId }]);
    compare("PR-12", [{ event, repo: "example", ref: "PR-12" }]);
    compare("PR-12", [{ event, repo: "example", ref: "PR-12", ref_identity: unvId }]);
  }
});

void test("negative controls still defer unchanged with zero writes", () => {
  const { start, middle, head, compare } = fixture("negatives");
  const gh = "github.com/team/example#7";
  const unv7 = { version: 1, kind: "unverified", item_kind: "pr", item_id: "7", claim: "" };
  const unv12 = { version: 1, kind: "unverified", item_kind: "pr", item_id: "12", claim: "" };

  // review-cap (legacy and unverified)
  compare(gh, [{ event: "review-cap", repo: "example", ref: gh, decision: "close-and-redesign" }], {
    deferred: true,
  });
  compare("#12", [{ event: "review-cap", repo: "example", ref: "#12", ref_identity: unv12 }], {
    deferred: true,
  });

  // pr 12 (claim[0] === "" and raw !== cleanRef(raw))
  const [prSpace] = compare("pr 12", []);
  assert.ok(prSpace);
  compare("pr 12", [{ ...prSpace, head: middle }], { from: middle, deferred: true });

  // path-prefix and :// unverified targets (advisory label rewrite mismatch)
  for (const raw of ["/foo#12", "./foo#12", "~/foo#12", "https://unverified.example/a/b/pull/12"]) {
    const [seed] = compare(raw, []);
    assert.ok(seed);
    compare(raw, [{ ...seed, head: middle }], { from: middle, deferred: true });
  }

  // malformed ref_identity and local-plan ref_identity on same-label select
  for (const badId of [
    null,
    {},
    { item_id: "7" },
    { version: 2, kind: "unverified", item_kind: "pr", item_id: "7", claim: "" },
    { version: 1, kind: "local", namespace: "example", local_id: gh },
  ]) {
    compare(gh, [{ event: "select", repo: "example", ref: gh, ref_identity: badId }], {
      deferred: true,
    });
  }

  // pinned, control, linked, blocking, parent-linked rows on same-label select
  for (const patch of [
    { pinned: true },
    { pin: true },
    { cap_decision: "stop" },
    { disputed_authorship: true },
    { author_conflict: true },
    { blocking: true },
    { findings: ["blocking"] },
    { linked_issues: ["#99"] },
    { parent_row_id: "p1" },
    { amendment_of: "p1" },
  ]) {
    compare(gh, [{ event: "select", repo: "example", ref: gh, ref_identity: unv7, ...patch }], {
      deferred: true,
    });
    compare(
      "#12",
      [{ event: "select", repo: "example", ref: "#12", ref_identity: unv12, ...patch }],
      {
        deferred: true,
      },
    );
  }

  // blocking/redesign results defer on both legacy select and unverified review-round
  for (const result of ["blocking", "redesign"]) {
    compare("#12", [{ event: "select", repo: "example", ref: "#12", result }], {
      deferred: true,
    });
    compare(
      "#12",
      [{ event: "review-round", repo: "example", ref: "#12", ref_identity: unv12, result }],
      { deferred: true },
    );
  }

  // !verified && plans.works.length > 0 (finishPrior)
  const [planWork] = compare("topic", [], { from: start });
  assert.ok(planWork);
  const planRev = { ...planWork, event: "review-round", result: "clean" };
  const [hash12] = compare("#12", []);
  const [pr12] = compare("PR-12", []);
  assert.ok(hash12 && pr12);
  compare("#12", [planWork, planRev, { ...hash12, head: middle }], { from: start, deferred: true });
  compare("PR-12", [planWork, planRev, { ...pr12, head: middle }], { from: start, deferred: true });
  assert.ok(head);
});
