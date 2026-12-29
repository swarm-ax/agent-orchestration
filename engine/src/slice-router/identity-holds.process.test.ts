// #618: without Python, only a defer about a retired feature (repo_transfers, identity corrections)
// is a hold (exit 3, no writes). An unported route stays a defer: never a hold, never a pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { cleanRow, makeRepoFixture } from "../commands/landing/node-compositor-fixture.test.ts";
import {
  makeBox,
  makeRepo,
  NOW,
  runPython,
} from "../commands/review/cra5a-fixtures.process.test.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { holdingIdentity } from "./identity-holds.ts";
import { runNodePorted } from "./wire-node.ts";

type Row = Record<string, unknown>;
type Env = Readonly<Record<string, string>>;
const target = "github.com/org/demo#7";
const jsonl = (rows: readonly Row[]): string => rows.map((r) => JSON.stringify(r) + "\n").join("");
/** Every part is in `text`, in this order. */
function says(text: string | undefined, ...parts: readonly string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text?.indexOf(part, from) ?? -1;
    assert.ok(at >= 0, `missing ${part} in ${text ?? "no action"}`);
    from = at + part.length;
  }
}

/** Every file under `dir` with its bytes: locks, receipts and ledgers all show up. */
function tree(dir: string): [string, string][] {
  return (
    readdirSync(dir, { recursive: true })
      .map(String)
      // The fixture's `git` shim logs the reads it serves.
      .filter((name) => !name.split("/").includes(".git") && !name.endsWith("git.log"))
      .sort()
      .map((name) => {
        const path = join(dir, name);
        const file = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
        return [name, file ? readFileSync(path, "latin1") : "/"];
      })
  );
}

async function call(argv: readonly string[], cwd: string, env: Env, allowPython: boolean) {
  let [out, err] = ["", ""];
  const code = await runNodePorted(argv, {
    defaultEngine: "ts",
    allowPython,
    cwd,
    env: allowPython ? { ...env, AO_ENGINE: "ts" } : env,
    stdout: (text) => (out += text),
    stderr: (text) => (err += text),
    follow: new Map(),
    beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
  });
  return { code, out, err };
}

/** The same call defers while Python is allowed and holds without it, and neither writes. */
async function holds(
  argv: readonly string[],
  cwd: string,
  env: Env,
  dir: string,
  parts: readonly string[],
) {
  const before = tree(dir);
  const bridged = await call(argv, cwd, env, true);
  assert.deepEqual(bridged, { code: undefined, out: "", err: "" });
  const held = await call(argv, cwd, env, false);
  assert.equal(held.code, 3, held.out + held.err);
  assert.equal(held.err, "");
  assert.ok(held.out.startsWith("action: "), held.out);
  assert.equal(held.out.indexOf("\n"), held.out.length - 1, held.out);
  says(held.out, ...parts);
  assert.ok(!held.out.includes("correct-identity"), held.out);
  assert.deepEqual(tree(dir), before);
  return held.out;
}

/** The same call defers with and without Python, names `reason`, and writes nothing. */
async function defers(argv: readonly string[], cwd: string, env: Env, dir: string, reason: string) {
  const before = tree(dir);
  assert.deepEqual(await call(argv, cwd, env, true), { code: undefined, out: "", err: "" });
  const alone = await call(argv, cwd, env, false);
  assert.deepEqual([alone.code, alone.out], [1, ""], alone.err);
  says(alone.err, `error: ${reason}\n`);
  assert.deepEqual(tree(dir), before);
}

/** `review-round` names the plan by itself: the same hold with Python allowed or not, and no write. */
async function answersPlan(argv: readonly string[], cwd: string, env: Env, dir: string) {
  const before = tree(dir);
  for (const allowPython of [true, false]) {
    const held = await call(argv, cwd, env, allowPython);
    assert.deepEqual([held.code, held.err], [3, ""], held.out);
    says(held.out, "action: hold review; local plan step-400 overlaps", "--ref step-400 --base");
    assert.deepEqual(tree(dir), before);
  }
}

function landing(t: TestContext, ref = target, assetsExtra = "") {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, dir, base, head, assets } = fx;
  writeFileSync(assets, readFileSync(assets, "utf8") + assetsExtra);
  const [state, ledger] = [join(dir, "state.json"), join(dir, "ledger.jsonl")];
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
  const forge = ref === target ? ["--target", target, "--forge-state", state] : [];
  const argv = [
    "land-check",
    ...forge,
    "--ref",
    ref,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
  ];
  if (forge.length > 0) argv.push("--write-receipt", join(dir, "receipt"));
  const round = (run: string): Row => cleanRow(ref, base, head, run);
  const env = { ...fx.env, AGENT_ORCHESTRATION_ASSETS: assets };
  const rows = (list: readonly Row[]) => writeFileSync(ledger, jsonl(list));
  return { repo, dir, base, head, env, argv, round, rows };
}

const AFFIRM = ["pass --repo-name", "preferences.ledger.repo_aliases", "canonical ref"];
const identityRows: Record<string, [string, (round: Row) => readonly Row[]]> = {
  "a same-ref row of another project": ["repo", (round) => [{ ...round, repo: "demo-fork" }]],
  "a row without a project": ["missing repo", (round) => [{ ...round, repo: undefined }]],
  "a dirty round": ["alt-unbound-dirty", (round) => [{ ...round, dirty: true }]],
  "an unproved identity": [
    "unverified ref identity",
    (round) => [{ ...round, ref_identity: { version: 1, kind: "pr" } }],
  ],
};
for (const [name, [reason, make]] of Object.entries(identityRows)) {
  void test(`land-check defers, without a hold, on ${name}`, async (t) => {
    const { repo, dir, env, argv, round, rows } = landing(t);
    rows(make(round("one")));
    await defers(argv, repo, env, dir, reason);
  });
}

void test("land-check defers on a local plan's range", async (t) => {
  const { repo, dir, base, head, env, argv, round, rows } = landing(t);
  const plan = { repo: "demo", ref: "step-400", base, head };
  rows([{ ...plan, event: "implementation" }, { ...round("local"), ...plan }, round("own")]);
  await defers(argv, repo, env, dir, "local plan");
});

void test("land-check asks to migrate repo_transfers", async (t) => {
  const extra = "    repo_transfers:\n      github.com/org/old: github.com/org/demo\n";
  const { repo, dir, env, argv, round, rows } = landing(t, target, extra);
  rows([round("one")]);
  await holds(argv, repo, env, dir, ["repo_transfers to preferences.ledger.repo_aliases"]);
});

for (const ref of [target, "item-7"]) {
  void test(`land-check without Python passes over an identity correction on ${ref}`, async (t) => {
    const { repo, env, argv, round, rows } = landing(t, ref);
    rows([round("one")]);
    const plain = await call(argv, repo, env, false);
    assert.notEqual(plain.code, undefined);
    assert.equal(plain.err, "");
    rows([{ event: "identity-correction", repo: "demo", ref }, round("one")]);
    assert.equal((await call(argv, repo, env, true)).code, undefined);
    assert.deepEqual(await call(argv, repo, env, false), plain);
  });
}

void test("land-check keeps benign local claims in both modes", async (t) => {
  const { repo, env, argv, round, rows } = landing(t, "item-7");
  rows([round("one")]);
  const plain = await call(argv, repo, env, false);
  assert.equal(plain.err, "");
  const own = { repo: "demo", ref: "item-7" };
  rows([{ ...own, event: "implementation" }, { ...own, event: "select" }, round("one")]);
  const hybrid = await call(argv, repo, env, true);
  const skipped = await call(argv, repo, env, false);
  assert.deepEqual(hybrid, skipped);
  assert.equal(skipped.err, "");
  assert.ok(!skipped.out.includes("action: hold landing; cannot prove"), skipped.out);
});

void test("land-check defers on an own row with a blocking field", async (t) => {
  const { repo, dir, env, argv, round, rows } = landing(t, "item-7");
  const own = { repo: "demo", ref: "item-7", event: "implementation", disputed_authorship: true };
  rows([own, round("one")]);
  await defers(argv, repo, env, dir, "scope event");
});

/** A `land-check --plan` call on a clean checkout whose `origin/HEAD` names the base. */
function planBox(t: TestContext, ref: string, policy: string) {
  const fx = makeRepoFixture(`## Orchestration\n${policy}- Land: squash merge\n`);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, dir, base, head, assets } = fx;
  for (const args of [
    ["update-ref", "refs/remotes/origin/main", base],
    ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
  ])
    assert.equal(spawnSync("git", ["-C", repo, ...args], { env: fx.env }).status, 0);
  const ledger = join(dir, "ledger.jsonl");
  const argv = ["land-check", "--plan", "--ref", ref, "--risk", "low", "--repo", repo];
  argv.push("--ledger", ledger, "--assets", assets);
  const env = { ...fx.env, AGENT_ORCHESTRATION_ASSETS: assets };
  const rows = (list: readonly Row[]) => writeFileSync(ledger, jsonl(list));
  return { repo, dir, base, head, assets, env, argv, rows };
}

void test("land-check --plan without Python passes over an identity correction", async (t) => {
  const { repo, env, argv, rows } = planBox(t, target, "- Repo-name: demo\n");
  rows([]);
  const plain = await call(argv, repo, env, false);
  assert.equal(plain.code, 0, plain.out + plain.err);
  rows([{ event: "identity-correction", repo: "demo", ref: target }]);
  assert.equal((await call(argv, repo, env, true)).code, undefined);
  assert.deepEqual(await call(argv, repo, env, false), plain);
});

void test("land-check --plan defers unresolved range evidence", async (t) => {
  const { repo, dir, base, head, assets, env, argv, rows } = planBox(t, "item-7", "");
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: true\n");
  argv[argv.indexOf("low")] = "high";
  rows([cleanRow("item-7", base, head, "one")]);
  const before = tree(dir);
  const result = await call(argv, repo, env, false);
  assert.equal(result.code, 1);
  assert.ok(result.err.includes("unnamed landing range evidence"));
  assert.equal(result.out, "");
  assert.deepEqual(tree(dir), before);
  const retried = await call([...argv, "--repo-name", "demo"], repo, env, false);
  assert.equal(retried.code, 0, retried.out + retried.err);
  assert.ok(!retried.out.includes("cannot prove which project"), retried.out);
});

const checkout = makeRepo({ remote: "https://github.com/acme/widget.git" });
const TRANSFERS = "preferences:\n  review:\n    repo_transfers:\n      grove: orchard\n";

function reviewRound(assets: string, rows: readonly Row[]) {
  const box = makeBox(assets, jsonl(rows));
  const argv = ["review-round", "--ref", "item-7", "--run-id", "x1", "--result", "clean"];
  argv.push("--repo-dir", checkout.cwd, "--assets", box.assets, "--ledger", box.tsLedger);
  argv.push("--now", NOW);
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  return { box, argv, env };
}

const foreign: Row = {
  event: "review-round",
  repo: "zzz",
  ref: "item-7",
  run_id: "r0",
  role: "reviewer",
  result: "clean",
  ts: "2026-12-25T09:00:00+00:00",
};

void test("review-round matches Python's hold for a shared commit across projects", async () => {
  const head = checkout.git("rev-parse", "HEAD");
  const { box, argv, env } = reviewRound("", [{ ...foreign, head }]);
  const python = runPython(
    checkout.cwd,
    argv.slice(1).map((arg) => (arg === box.tsLedger ? box.pyLedger : arg)),
    env,
  );
  assert.equal(python.rc, 3, python.stdout);
  const before = tree(box.box);
  for (const allowPython of [true, false]) {
    const held = await call(argv, checkout.cwd, env, allowPython);
    assert.deepEqual(held, {
      code: python.rc,
      out: python.stdout.replaceAll(box.pyLedger, box.tsLedger),
      err: python.stderr,
    });
    assert.deepEqual(tree(box.box), before);
  }
});

void test("review-round asks to migrate repo_transfers", async () => {
  const { box, argv, env } = reviewRound(TRANSFERS, []);
  await holds(argv, checkout.cwd, env, box.box, ["action: hold review-round; ", "repo_aliases"]);
});

void test("review-round without Python passes over an identity correction", async () => {
  const plain = reviewRound("", []);
  const answered = await call(plain.argv, checkout.cwd, plain.env, false);
  assert.equal(answered.code, 0, answered.out + answered.err);
  const correction = { event: "identity-correction", repo: "widget", row_digest: "d" };
  const corrected = reviewRound("", [correction]);
  assert.equal((await call(corrected.argv, checkout.cwd, corrected.env, true)).code, undefined);
  const passed = await call(corrected.argv, checkout.cwd, corrected.env, false);
  assert.deepEqual([passed.code, passed.out], [answered.code, answered.out]);
});

void test("review-round answers the local plan that may own this range", async () => {
  const range = {
    base: checkout.git("rev-parse", "HEAD~1"),
    head: checkout.git("rev-parse", "HEAD"),
  };
  const plan = { ...foreign, repo: "widget", ref: "step-400", ...range };
  const { box, argv, env } = reviewRound("", [{ ...plan, event: "implementation" }, plan]);
  argv[2] = "github.com/acme/widget#7";
  argv.push("--base", range.base, "--head", range.head);
  await answersPlan(argv, checkout.cwd, env, box.box);
});

const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};
const pull = "github.com/o/r#12";
const receipt: Row = {
  event: "select-receipt",
  ts: new Date(Date.parse(NOW) - 3_600_000).toISOString().replace(".000Z", "+00:00"),
  repo: "r",
  ref: cleanRef(pull),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung: "claude:claude-opus-5-5@high",
  service_tier: "default",
  candidates: ["claude:claude-opus-5-5@high"],
  provider_instance: "claude",
  score_breakdown: { "claude:claude-opus-5-5@high": { capability: 2, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
};

const OFFERS = `version: 1
preferences:
  pay_per_use: never
providers:
  - id: claude
    models: [claude-opus-5-5]
`;

const withTransfers = OFFERS.replace(
  "  pay_per_use: never\n",
  "  pay_per_use: never\n  review:\n    repo_transfers:\n      grove: orchard\n",
);

function dispatchCheck(ref: string, assets = OFFERS) {
  const box = makeBox(assets, "");
  const ledger = join(box.box, "home/.config/agent-orchestration/ledger.jsonl");
  writeFileSync(ledger, jsonl([receipt]));
  const work = join(box.box, "work");
  mkdirSync(work);
  const argv = ["dispatch-check", "--ref", ref, "--selection", "sel-1", "--now", NOW];
  argv.push("--worker-run", "run-1", "--provider", "claude", "--model", "claude-opus-5-5");
  argv.push("--effort", "high", "--service-tier", "default");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  return { box, work, argv, env };
}

void test("dispatch-check defers on a receipt for another ref", async () => {
  const { box, work, argv, env } = dispatchCheck("github.com/o/r#13");
  spawnSync("git", ["init", "-q", work]);
  await defers(argv, work, env, box.box, "the receipt names another ref");
});

void test("dispatch-check asks to migrate repo_transfers", async () => {
  const { box, work, argv, env } = dispatchCheck(pull, withTransfers);
  spawnSync("git", ["init", "-q", work]);
  await holds(argv, work, env, box.box, ["action: hold dispatch; ", "repo_aliases"]);
});

void test("select asks to migrate repo_transfers", async () => {
  const box = makeBox(withTransfers, "");
  const argv = ["select", "--role", "reviewer", "--ref", "item-7", "--assets", box.assets];
  argv.push("--implementer", "claude-opus-5-5", "--available", "claude:claude-opus-5-5");
  argv.push("--complexity", "standard", "--risk", "low");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  await holds(argv, checkout.cwd, env, box.box, ["action: hold selection; ", "repo_aliases"]);
});

// Assets `select` can rank, so a call that reads the ledger answers 0.
const RANKABLE = `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
`;
const EMPTY_TRANSFERS = "preferences:\n  review:\n    repo_transfers: {}\n";

const itemFor = (role: string): string =>
  role === "orchestrator" ? "orchestrator-self-7" : "item-7";

async function reviewerSelect(rows: readonly Row[], assets = RANKABLE, role = "reviewer") {
  const box = makeBox(assets, "");
  writeFileSync(join(box.box, "home/.config/agent-orchestration/ledger.jsonl"), jsonl(rows));
  const argv = ["select", "--role", role, "--ref", itemFor(role)];
  if (role === "reviewer") argv.push("--assets", box.assets);
  if (role === "orchestrator") argv.push("--coordination", "1");
  else argv.push("--implementer", "claude-opus-5-5", "--complexity", "standard", "--risk", "low");
  argv.push("--available", "claude:claude-sonnet-5-5,codex:gpt-6-2-sol");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  return call(argv, checkout.cwd, env, false);
}

for (const role of ["reviewer", "orchestrator"]) {
  void test(`select without Python passes over a same-ref identity correction (${role})`, async () => {
    const plain = await reviewerSelect([], RANKABLE, role);
    assert.equal(plain.code, 0, plain.out + plain.err);
    const corrected = { event: "identity-correction", repo: "widget", ref: itemFor(role) };
    assert.deepEqual(await reviewerSelect([corrected], RANKABLE, role), plain);
  });
}

void test("select without Python takes an empty repo_transfers as none", async () => {
  const plain = await reviewerSelect([]);
  assert.deepEqual(await reviewerSelect([], RANKABLE + EMPTY_TRANSFERS), plain);
});

async function checkedDispatch(assets: string, rows: readonly Row[]) {
  const { box, work, argv, env } = dispatchCheck(pull, assets);
  spawnSync("git", ["init", "-q", work]);
  const origin = ["remote", "add", "origin", "https://github.com/o/r.git"];
  spawnSync("git", ["-C", work, ...origin]);
  const ledger = join(box.box, "home/.config/agent-orchestration/ledger.jsonl");
  writeFileSync(ledger, jsonl([receipt, ...rows]));
  return call(argv, work, env, false);
}

void test("dispatch-check without Python passes over a same-ref identity correction", async () => {
  const row = { event: "identity-correction", repo: "r", ref: cleanRef(pull) };
  const passed = await checkedDispatch(OFFERS, [row]);
  assert.equal(passed.code, 0, passed.out + passed.err);
});

void test("dispatch-check without Python takes an empty repo_transfers as none", async () => {
  const assets = OFFERS.replace(
    "  pay_per_use: never\n",
    "  pay_per_use: never\n  review:\n    repo_transfers: {}\n",
  );
  const passed = await checkedDispatch(assets, []);
  assert.equal(passed.code, 0, passed.out + passed.err);
});

/** A keyed call holds as the plain one does, before the key store exists. */
async function holdsKeyed(argv: readonly string[], cwd: string, env: Env, dir: string) {
  const plain = await call(argv, cwd, env, false);
  assert.equal(plain.code, 3, plain.out + plain.err);
  const before = tree(dir);
  const keyed = await call([...argv, "--idempotency-key", "k-1"], cwd, env, false);
  assert.deepEqual(keyed, plain);
  assert.deepEqual(tree(dir), before);
  assert.ok(!before.some(([name]) => name.includes(".idempotency")));
}

const LAND_TRANSFERS = "    repo_transfers:\n      github.com/org/old: github.com/org/demo\n";

void test("a keyed land-check holds without writing", async (t) => {
  const { repo, dir, env, argv, round, rows } = landing(t, "item-7", LAND_TRANSFERS);
  rows([round("one")]);
  await holdsKeyed(argv, repo, env, dir);
});

void test("a keyed dispatch-check holds without writing", async () => {
  const { box, work, argv, env } = dispatchCheck(pull, withTransfers);
  spawnSync("git", ["init", "-q", work]);
  await holdsKeyed(argv, work, env, box.box);
});

void test("an invalid key on a holding ref is refused before any lock or forge call", async (t) => {
  const { repo, dir, env, argv, round, rows } = landing(t, target, LAND_TRANSFERS);
  rows([round("one")]);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch '${join(dir, "forge-called")}'\n`, {
    mode: 0o755,
  });
  const path = `${bin}:${process.env.PATH ?? ""}`;
  // A merge takes neither a saved forge state nor a receipt to write.
  const own = argv.filter(
    (arg, at) =>
      ![arg, argv[at - 1]].some((flag) => flag === "--forge-state" || flag === "--write-receipt"),
  );
  const merge = [...own, "--adapter", "github", "--operation", "merge"];
  const before = tree(dir);
  const bad = [...merge, "--idempotency-key", "invalid key!"];
  const refused = await call(bad, repo, { ...env, PATH: path }, false);
  assert.equal(refused.code, 1, refused.out + refused.err);
  says(refused.out, "128 character --idempotency-key");
  assert.deepEqual(tree(dir), before);
});

void test("a committed key still replays through its check and refuses other arguments", async (t) => {
  const { repo, env, argv, round, rows } = landing(t, "item-7");
  rows([round("one")]);
  const keyed = [...argv, "--idempotency-key", "k-1"];
  const first = await call(keyed, repo, env, false);
  assert.equal(first.code, 0, first.out + first.err);
  rows([round("one"), { ...round("two"), result: "findings", outcome: "findings" }]);
  const replay = await call(keyed, repo, env, false);
  assert.notEqual(replay.code, 0, replay.out);
  says(replay.out, "use a new --idempotency-key");
  rows([{ ...round("one"), repo: "demo-fork" }]);
  const other = [...keyed];
  other[other.indexOf("--risk") + 1] = "high";
  const conflict = await call(other, repo, env, false);
  assert.equal(conflict.code, 1, conflict.out + conflict.err);
  says(conflict.out, "reuse the original command and arguments");
});

void test("a keyed review-round holds without writing", async () => {
  const { box, argv, env } = reviewRound(TRANSFERS, []);
  await holdsKeyed(argv, checkout.cwd, env, box.box);
});

void test("review-round without --base names the plan reviewed on the remote's tip", async () => {
  const planned = makeRepo({ remote: "https://github.com/acme/widget.git" });
  const base = planned.git("rev-parse", "HEAD~1");
  planned.git("update-ref", "refs/remotes/origin/main", base);
  planned.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const range = { base, head: planned.git("rev-parse", "HEAD") };
  const plan = { ...foreign, repo: "widget", ref: "step-400", ...range };
  const { box, argv, env } = reviewRound("", [{ ...plan, event: "implementation" }, plan]);
  argv[2] = "github.com/acme/widget#7";
  argv[argv.indexOf("--repo-dir") + 1] = planned.cwd;
  await answersPlan(argv, planned.cwd, env, box.box);
});

void test("land-check at the review cap takes an empty repo_transfers as none", async (t) => {
  const run = async (extra: string) => {
    const { repo, env, argv, round, rows } = landing(t, "item-7", extra);
    const findings = { result: "findings", outcome: "findings" };
    rows(["one", "two", "three"].map((id) => ({ ...round(id), ...findings })));
    const answer = await call(argv, repo, env, false);
    return { code: answer.code, err: answer.err };
  };
  const plain = await run("");
  assert.equal(plain.err, "");
  assert.deepEqual(await run("    repo_transfers: {}\n"), plain);
});

void test("only a retired feature's defer maps to a hold", () => {
  const route = { assets: {}, env: {}, allowPython: false };
  const ctx = { route: { ...route, nativeAvailable: false, nodeAvailable: true }, cwd: "/" };
  const action = (command: string, reason: string): string | undefined => {
    const dispatch = holdingIdentity(() => ({ status: "defer", reason }));
    const result = dispatch(command, ["--ref", "x", "--risk", "low"], ctx);
    return result.status === "handled" ? result.stdout : undefined;
  };
  for (const reason of ["repository transfers", "cap repository transfer"])
    says(action("select", reason), "action: hold selection; ", "repo_aliases");
  says(action("land-check", "landing identity correction"), ...AFFIRM);
  for (const reason of [
    "review-cap label",
    "complex ref",
    "unnamed landing spend limit",
    "a local plan may move its rounds here",
    "local plan",
    "scope event",
    "mixed review ref spellings",
    "other rows name the pull request",
    "no remote proves the ref",
    "repo name",
  ])
    assert.equal(action("land-check", reason), undefined, reason);
  assert.equal(action("log", "repository transfers"), undefined);
});

/** A review-round on a forge that carries no item kind, answered by Python and without it. */
function otherForge() {
  const forge = makeRepo({ remote: "git@forge.example:team/example.git" });
  const range = [
    "--base",
    forge.git("rev-parse", "HEAD~1"),
    "--head",
    forge.git("rev-parse", "HEAD"),
  ];
  const argv = (ref: string, run: string, box: ReturnType<typeof makeBox>, ledger: string) =>
    ["--ref", ref, "--run-id", run, "--result", "clean", "--evidence", "checks:green"].concat(
      ["--repo-dir", forge.cwd],
      ["--assets", box.assets, "--ledger", ledger, "--now", NOW],
      range,
    );
  return { forge, argv };
}
/** The ledger's rows without their clock and minted keys. */
const written = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => ({ ...(JSON.parse(line) as Row), ts: "", idempotency_key: "" }));

void test("review-round without Python admits a second round on a non-GitHub forge ref", async () => {
  const { forge, argv } = otherForge();
  const box = makeBox("", "");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  const ref = "forge.example/team/example#7";
  for (const run of ["r1", "r2"]) {
    const python = runPython(forge.cwd, argv(ref, run, box, box.pyLedger), env);
    const alone = await call(
      ["review-round", ...argv(ref, run, box, box.tsLedger)],
      forge.cwd,
      env,
      false,
    );
    assert.equal(python.rc, 0, python.stdout + python.stderr);
    assert.equal(alone.code, 0, alone.out + alone.err);
    assert.equal(alone.out, python.stdout);
  }
  assert.deepEqual(written(box.tsLedger), written(box.pyLedger));
});

void test("review-round without Python defers when no remote proves the stored forge ref", async () => {
  const { forge, argv } = otherForge();
  const box = makeBox("", "");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  const ref = "forge.example/team/example#7";
  const first = ["review-round", ...argv(ref, "r1", box, box.tsLedger)];
  assert.equal((await call(first, forge.cwd, env, false)).code, 0);
  forge.git("remote", "set-url", "origin", "git@forge.example:team/other.git");
  const next = ["review-round", ...argv(ref, "r2", box, box.tsLedger)];
  const before = readFileSync(box.tsLedger, "utf8");
  const alone = await call(next, forge.cwd, env, false);
  assert.deepEqual([alone.code, alone.out], [1, ""], alone.err);
  assert.equal(readFileSync(box.tsLedger, "utf8"), before);
});

/** Python writes `first`, then both answer `next` on the same ledger: here Python must not be beaten. */
async function afterPython(
  remotes: readonly [string, ...string[]],
  first: string,
  next: string,
  edit: (row: Row) => Row = (row) => row,
) {
  const [origin, ...extra] = remotes;
  const forge = makeRepo({
    remote: origin,
    extraRemotes: extra.map((url, at): [string, string] => [`extra${at}`, url]),
  });
  const range = [forge.git("rev-parse", "HEAD~1"), forge.git("rev-parse", "HEAD")];
  const box = makeBox("", "");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  const argv = (ref: string, run: string, ledger: string) =>
    ["--ref", ref, "--run-id", run, "--result", "clean", "--evidence", "checks:green"].concat(
      ["--repo-dir", forge.cwd, "--assets", box.assets, "--ledger", ledger, "--now", NOW],
      ["--base", range[0] ?? "", "--head", range[1] ?? ""],
    );
  const seeded = runPython(forge.cwd, argv(first, "r1", box.pyLedger), env);
  assert.equal(seeded.rc, 0, seeded.stdout + seeded.stderr);
  const row = edit(JSON.parse(readFileSync(box.pyLedger, "utf8")) as Row);
  writeFileSync(box.tsLedger, jsonl([row]));
  const call_ = ["review-round", ...argv(next, "r2", box.tsLedger)];
  const alone = await call(call_, forge.cwd, env, false);
  assert.deepEqual([alone.code, alone.out], [1, ""], alone.out + alone.err);
  assert.equal(readFileSync(box.tsLedger, "utf8"), jsonl([row]));
}

const OTHER_FORGE = "git@forge.example:team/example.git";

void test("review-round defers on another repository whose ref cleans to the same label", () =>
  afterPython(
    ["git@forge.example:team/sub-example.git", "git@forge.example:team-sub/example.git"],
    "FORGE.example/team/sub-example#7",
    "FORGE.example/team-sub/example#7",
  ));

for (const item of ["ABC-7", "07", "0"]) {
  void test(`review-round defers on a second round of the non-numbered forge item ${item}`, () => {
    const ref = `forge.example/team/example#${item}`;
    return afterPython([OTHER_FORGE], ref, ref);
  });
}

void test("review-round defers on a stored forge round without an identity", () => {
  const ref = "forge.example/team/example#7";
  return afterPython([OTHER_FORGE], ref, ref, (row) => ({ ...row, ref_identity: undefined }));
});

/** Python writes a round as `first`; without Python `next` answers as Python does or defers. */
async function likePythonOrDefers(
  remotes: readonly [string, ...string[]],
  first: string,
  next: string,
): Promise<"same" | "defer"> {
  const [origin, ...extra] = remotes;
  const forge = makeRepo({
    remote: origin,
    extraRemotes: extra.map((url, at): [string, string] => [`extra${at}`, url]),
  });
  const range = [forge.git("rev-parse", "HEAD~1"), forge.git("rev-parse", "HEAD")];
  const box = makeBox("", "");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: box.assets };
  const argv = (ref: string, run: string, ledger: string) =>
    ["--ref", ref, "--run-id", run, "--result", "clean", "--evidence", "checks:green"].concat(
      ["--repo-dir", forge.cwd, "--assets", box.assets, "--ledger", ledger, "--now", NOW],
      ["--base", range[0] ?? "", "--head", range[1] ?? ""],
    );
  const seeded = runPython(forge.cwd, argv(first, "r1", box.pyLedger), env);
  // A spelling Python itself refuses seeds nothing, so both then start from an empty ledger.
  const before = seeded.rc === 0 ? readFileSync(box.pyLedger, "utf8") : "";
  writeFileSync(box.tsLedger, before);
  const call_ = ["review-round", ...argv(next, "r2", box.tsLedger)];
  const alone = await call(call_, forge.cwd, env, false);
  if (alone.code === 1) {
    assert.equal(alone.out, "", alone.err);
    assert.equal(readFileSync(box.tsLedger, "utf8"), before);
    return "defer";
  }
  writeFileSync(box.pyLedger, before);
  const python = runPython(forge.cwd, argv(next, "r2", box.pyLedger), env);
  const label = `${first} then ${next}`;
  assert.deepEqual([alone.code, alone.out], [python.rc, python.stdout], label);
  assert.deepEqual(written(box.tsLedger), written(box.pyLedger), label);
  return "same";
}

const SUB = "git@forge.example:team/sub-example.git";
const TWIN = "git@forge.example:team-sub/example.git";

for (const [name, remotes] of [
  ["one remote", [SUB]],
  ["two remotes", [SUB, TWIN]],
] as const) {
  void test(`review-round defers on a second round of a ref with a capital host (${name})`, async () => {
    const ref = "FORGE.example/team/sub-example#7";
    assert.equal(await likePythonOrDefers(remotes, ref, ref), "defer");
  });
}

const PLAIN = "forge.example/team/sub-example#7";
const SPELLINGS = [
  PLAIN,
  "FORGE.example/team/sub-example#7",
  "forge.example/Team/sub-example#7",
  "forge.example/team/sub-example.git#7",
  "forge.example/team/sub-example/#7",
  "forge.example/team/sub-example#7 ",
  "https://forge.example/team/sub-example#7",
  "https://forge.example/team/sub-example/pull/7",
  "ssh://git@forge.example/team/sub-example#7",
  "git@forge.example:team/sub-example#7",
  "forge.example:22/team/sub-example#7",
  "FORGE.example-team-sub-example#7",
];

void test("review-round answers every other spelling of a forge ref as Python does, or defers", async () => {
  for (const remotes of [[SUB], [SUB, TWIN]] as const)
    for (const spelling of SPELLINGS) {
      await likePythonOrDefers(remotes, spelling, spelling);
      if (spelling === PLAIN) continue;
      await likePythonOrDefers(remotes, spelling, PLAIN);
      await likePythonOrDefers(remotes, PLAIN, spelling);
    }
});

void test("review-round answers a forge ref under capital path remotes as Python does, or defers", async () => {
  const remote = "git@forge.example:Team/Sub.git";
  for (const [first, next] of [
    ["forge.example/Team/Sub#7", "forge.example/Team/Sub#7"],
    ["forge.example/team/sub#7", "forge.example/Team/Sub#7"],
    ["forge.example/Team/Sub#7", "forge.example/team/sub#7"],
  ] as const)
    await likePythonOrDefers([remote], first, next);
});
