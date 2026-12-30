// What a reviewer `select` answers when one of its inputs changes while it runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  withdrawHold,
  type Answer,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const pull = "github.com/acme/orchard#7";
const sibling = "claude:claude-sonnet-5-5";
const cross = "codex:gpt-6-2-sol";
const review = [
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  pull,
  "--run-id",
  "turn-1",
  "--available",
];
const plan = `# Garden

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| seed | Seed | pending | ${pull} | no | | | | |
`;

// The contract for a change during the call: the answer is the one a fresh call gives on the
// changed inputs. Python starts after the change, on the same files, and is the oracle.
type Change = (b: Box) => void;
const at = (b: Box, file: string) => join(b.root, file);
const add =
  (file: string, data: string): Change =>
  (b) => {
    appendFileSync(at(b, file), data);
  };
const put =
  (file: string, data: string): Change =>
  (b) => {
    mkdirSync(dirname(at(b, file)), { recursive: true });
    writeFileSync(at(b, file), data);
  };
const swap =
  (file: string, from: string, to: string): Change =>
  (b) => {
    const text = readFileSync(at(b, file), "utf8");
    assert.ok(text.includes(from), text);
    writeFileSync(at(b, file), text.replace(from, to));
  };
const all =
  (...steps: Change[]): Change =>
  (b) => {
    for (const step of steps) step(b);
  };
function git(b: Box, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const r = spawnSync("git", [...identity, ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const [ledger, assets, garden] = ["home/ledger.jsonl", "home/assets.yaml", "home/plans/garden.md"];
const [policy, override] = ["work/AGENTS.md", "work/.agents/orchestration.md"];
const [config, head] = ["work/.git/config", "work/.git/HEAD"];
const rounds = (count: number) =>
  add(ledger, Array.from({ length: count }, (_, i) => jsonLine(provenRound(i))).join(""));
const own = (row: Record<string, unknown>) => {
  const { ts, repo, ref, ref_identity } = provenRound(0);
  return jsonLine({ ts, repo, ref, ref_identity, ...row });
};
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const done = (extra: Record<string, unknown> = {}) =>
  add(ledger, own({ event: "complete", outcome: "ok", run_id: "work-1", ...extra }));
const codexModel = { provider: "codex", model: "gpt-6-2-sol" };
const cooled = add(
  ledger,
  jsonLine({ event: "capacity", ts: ago(5), until: ago(-60), ...codexModel }),
);
const codexRow = (extra: string) =>
  swap(assets, "codex\n    status: ok", "codex\n    status: " + extra);
const oneRound = '- Review-options: {"max_rounds":1}\n';
const otherRemote = swap(config, "acme/orchard", "acme/other");
const commits: Change = (b) => {
  git(b, "add", "AGENTS.md");
  git(b, "commit", "-qm", "a");
  git(b, "commit", "-q", "--allow-empty", "-m", "b");
  git(b, "commit", "-q", "--allow-empty", "-m", "c");
  git(b, "branch", "older", "HEAD~2");
};
// A local plan's range that starts at the remote's tip: Python moves its rounds to this pull
// request once HEAD is past that tip, and then holds the review.
const planRange: Change = (b) => {
  commits(b);
  const range = { base: git(b, "rev-parse", "older"), head: git(b, "rev-parse", "HEAD~1") };
  const ref_identity = { version: 1, kind: "local", namespace: "orchard", local_id: "seed" };
  const row = { ref: "seed", ref_identity, ...range };
  add(ledger, own({ event: "implementation", run_id: "impl-1", ...row }))(b);
  add(ledger, jsonLine(provenRound(0, 7, undefined, row)))(b);
  put("work/.git/refs/remotes/origin/HEAD", "ref: refs/remotes/origin/main\n")(b);
};
const misfiled = jsonLine({
  ...provenRound(0),
  repo: "grove",
  ref: "PR-7",
  ref_identity: {
    version: 1,
    kind: "local",
    namespace: "grove",
    local_id: "PR-7",
    external: "unverified",
  },
});
/** The row `correct-identity` writes to move the misfiled round to this pull request. */
const correct: Change = (b) => {
  const value = JSON.parse(misfiled) as Record<string, unknown>;
  // Python hashes the row with sorted keys.
  const text = JSON.stringify(
    value,
    [...new Set([...Object.keys(value), ...Object.keys(value.ref_identity as object)])].sort(),
  );
  const { ts, ref_identity } = provenRound(1);
  const row_digest = createHash("sha256").update(text).digest("hex");
  const row = { event: "identity-correction", ts, repo: "orchard", rehome_from: "grove" };
  add(ledger, jsonLine({ ...row, row_digest, identity: ref_identity }))(b);
};

/** Native defers for exactly `reason`. Python then exits with `exit`: 0 is a dispatch, or a hold
 * of a paused plan. */
type PythonOnly = { reason: string; exit: number; paused?: true };
type Case = {
  name: string;
  change: Change;
  before?: Change;
  offer?: string;
  /** `answer`: native dispatches as Python does. `hold`: it holds as Python does, with exit 3. */
  expect: "answer" | "hold" | "wait" | PythonOnly;
  /** Native does not depend on the changed input, so it does not reread. */
  ignored?: true;
};
const both = sibling + "," + cross;
const cases: Case[] = [
  // The inputs Python's own mid-call check refuses on.
  { name: "git config", ignored: true, change: add(config, "\n# changed\n"), expect: "answer" },
  {
    name: "packed refs",
    ignored: true,
    change: put("work/.git/packed-refs", "# pack-refs with: peeled\n"),
    expect: "answer",
  },
  {
    name: "worktree config",
    change: put("work/.git/config.worktree", "# changed\n"),
    expect: "answer",
  },
  { name: "policy", change: add(policy, "\n"), expect: "answer" },
  { name: "policy override", change: put(override, "## Orchestration\n"), expect: "answer" },
  { name: "ledger", change: rounds(1), expect: "answer" },
  {
    name: "assets",
    change: add(assets, "preferences:\n  selection:\n    receipt_ttl_hours: 12\n"),
    expect: "answer",
  },
  {
    name: "assets selection preference",
    change: add(assets, "preferences:\n  selection:\n    calibration: advisory\n"),
    expect: { reason: "a selection preference", exit: 0 },
  },
  { name: "assets comment", change: add(assets, "# note\n"), expect: "answer" },
  { name: "plan text", ignored: true, change: add(garden, "\nA note.\n"), expect: "answer" },
  {
    name: "round of another item",
    change: add(
      ledger,
      own({ event: "review-round", repo: "grove", ref: "#9", ref_identity: undefined }),
    ),
    expect: "answer",
    ignored: true,
  },
  {
    name: "round of another pull request",
    change: add(ledger, jsonLine(provenRound(0, 8))),
    expect: "answer",
    ignored: true,
  },
  {
    name: "usage of the same pull request",
    change: add(ledger, own({ event: "usage" })),
    expect: "answer",
    ignored: true,
  },
  {
    name: "round of a local item",
    change: add(ledger, jsonLine({ event: "review-round", repo: "orchard", ref: "feat-x" })),
    expect: "answer",
  },
  // HEAD.
  {
    name: "HEAD blank line",
    change: add(head, "\n"),
    expect: { reason: "unsupported or changed Git checkout", exit: 0 },
  },
  {
    name: "HEAD garbage",
    change: put(head, "garbage\n"),
    expect: { reason: "repository name needs the derivation rules", exit: 0 },
  },
  { name: "HEAD unborn branch", change: put(head, "ref: refs/heads/older\n"), expect: "answer" },
  {
    name: "HEAD older branch",
    before: commits,
    change: put(head, "ref: refs/heads/older\n"),
    expect: "answer",
  },
  {
    name: "HEAD detached",
    before: commits,
    change: (b) => git(b, "checkout", "-q", "--detach", "older"),
    expect: "answer",
  },
  {
    name: "HEAD branch moved",
    before: commits,
    change: (b) => git(b, "reset", "-q", "--soft", "HEAD~1"),
    expect: "answer",
  },
  {
    name: "HEAD past the plan's base",
    before: all(planRange, (b) => {
      const tip = git(b, "rev-parse", "older") + "\n";
      put("work/.git/refs/remotes/origin/main", tip)(b);
      git(b, "branch", "newer");
      git(b, "checkout", "-q", "--detach", "older");
    }),
    change: put(head, "ref: refs/heads/newer\n"),
    expect: { reason: "a local plan may move its rounds here", exit: 3 },
  },
  {
    name: "packed refs name the plan's base",
    before: planRange,
    change: (b) => {
      const line = git(b, "rev-parse", "older") + " refs/remotes/origin/main\n";
      put("work/.git/packed-refs", "# pack-refs with: peeled fully-peeled sorted \n" + line)(b);
    },
    expect: { reason: "a local plan may move its rounds here", exit: 3 },
  },
  {
    name: "another remote",
    change: otherRemote,
    expect: { reason: "no remote proves the ref", exit: 0 },
  },
  {
    name: "another remote, one round",
    before: rounds(1),
    change: otherRemote,
    expect: { reason: "no remote proves the ref", exit: 0 },
  },
  // The providers of the assets file.
  {
    name: "avoided provider, no other",
    change: codexRow("ok\n    policy: avoid"),
    expect: { reason: "no reviewer meets the tier", exit: 3 },
  },
  {
    name: "avoided provider, other offer",
    change: codexRow("ok\n    policy: avoid"),
    offer: both,
    expect: "answer",
  },
  {
    name: "exhausted provider, no other",
    change: codexRow("exhausted"),
    expect: "wait",
  },
  {
    name: "exhausted provider, other offer",
    change: codexRow("exhausted"),
    offer: both,
    expect: "answer",
  },
  {
    name: "invalid provider policy",
    change: codexRow("ok\n    policy: conserve"),
    expect: { reason: "the assets file needs the full check", exit: 1 },
  },
  {
    name: "avoided model",
    change: add(assets, "preferences:\n  models:\n    avoid: [gpt-6-2-sol]\n"),
    expect: { reason: "no reviewer meets the tier", exit: 3 },
  },
  {
    name: "invalid assets",
    change: add(assets, "providers: 3\n"),
    expect: { reason: "YAML needs Python", exit: 1 },
  },
  // A finished run of the same pull request.
  { name: "complete", change: done(), expect: "answer" },
  { name: "complete rework", change: done({ outcome: "rework" }), expect: "answer" },
  { name: "complete after two rounds", before: rounds(2), change: done(), expect: "answer" },
  {
    name: "complete ends a cooldown",
    before: cooled,
    change: done({ ts: ago(1), ...codexModel }),
    offer: both,
    expect: "answer",
  },
  {
    name: "complete of another model in a cooldown",
    before: cooled,
    change: done({ ts: ago(1), provider: "claude", model: "claude-sonnet-5-5" }),
    offer: both,
    expect: "answer",
  },
  {
    name: "complete without identity",
    change: done({ ref_identity: undefined }),
    expect: { reason: "other rows name the pull request", exit: 0 },
  },
  // The review cap, by each input that can reach it.
  { name: "cap by rounds", before: rounds(1), change: rounds(3), expect: "hold" },
  { name: "cap by policy", before: rounds(1), change: add(policy, oneRound), expect: "hold" },
  {
    name: "cap by policy override",
    before: rounds(1),
    change: put(override, "## Orchestration\n\n- Repo-name: orchard\n" + oneRound),
    expect: "hold",
  },
  {
    name: "cap by assets",
    before: rounds(1),
    change: add(assets, "preferences:\n  review:\n    max_rounds: 1\n"),
    expect: { reason: "the assets file needs the full check", exit: 3 },
  },
  {
    name: "cap by a saved decision",
    change: add(ledger, own({ event: "review-cap", decision: "final-review" })),
    expect: "hold",
  },
  {
    name: "cap by an identity correction",
    before: all(add(policy, oneRound), add(ledger, misfiled)),
    change: correct,
    expect: { reason: "identity corrections need Python", exit: 3 },
  },
  {
    name: "another project name",
    before: rounds(1),
    change: swap(policy, "orchard", "grove"),
    expect: { reason: "other rows name the pull request", exit: 3 },
  },
  {
    name: "run ID taken",
    change: add(ledger, own({ event: "select-receipt", role: "reviewer", run_id: "turn-1" })),
    expect: { reason: "the run ID is refused", exit: 1 },
  },
  {
    name: "broken ledger row",
    change: add(ledger, '{"event":"review-round",\n'),
    expect: { reason: "ledger row needs Python", exit: 3 },
  },
  {
    name: "plan pause",
    change: add(garden, '\n<!-- orch:paused {"ref acme/orchard#7":"wait"} -->\n'),
    expect: { reason: "a plan may pause this ref", exit: 0, paused: true },
  },
];

type Native = { reason: string; answer?: Answer };
function native(b: Box, start: () => string, result: ReturnType<typeof runSelect>): Native {
  if (result.kind === "handled") {
    const { exitCode: exit, stdout, stderr } = result;
    return { reason: "", answer: taken(b, start(), { exit, stdout, stderr }) };
  }
  assert.equal(readFileSync(b.ledger, "utf8"), start(), "a deferred call wrote");
  return { reason: result.reason };
}

// `beforeLock` and `locked` change the inputs of the first attempt; `reload` changes them between
// its conflict and the reread. The retry points change them again after the first reread, and the third
// attempt answers.
const points = ["beforeLock", "locked", "reload", "retry", "retryLocked"] as const;
type Point = (typeof points)[number];
function race(b: Box, args: string[], point: Point, change: Change) {
  const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  const second = point.startsWith("retry");
  let armed = false;
  // The state after the change is the known ledger plus what the change appends to it, so a row
  // the call itself wrote before that never counts as expected.
  const known = readFileSync(b.ledger, "utf8");
  let start = known;
  let found = known;
  let [changes, reloads] = [0, 0];
  const apply = () => {
    found = readFileSync(b.ledger, "utf8");
    change(b);
    start = known + readFileSync(b.ledger, "utf8").slice(found.length);
    changes++;
  };
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = exec.call(this, sql);
    if (armed && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      armed = false;
      apply();
    }
    return result;
  };
  try {
    resetWrite();
    const result = runSelect(args, {
      ...b.env,
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0 && (second || point === "reload")) add(assets, "# force reload\n")(b);
          else if (attempt !== Number(second) || point === "reload") return;
          else if (point === "locked" || point === "retryLocked") armed = true;
          else apply();
        },
        onReload: () => {
          reloads++;
          if (point === "reload") apply();
        },
      },
    });
    // The first attempt reached its write, so the inputs before the change admit the call.
    assert.equal(changes, 1, JSON.stringify(result));
    assert.equal(found, known, "the call wrote before the change");
    return { reloads, result: native(b, () => start, result), start };
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}
function requireFresh(expect: Case["expect"], result: Native, fresh: Answer): void {
  if (typeof expect !== "string") {
    assert.deepEqual(result, { reason: expect.reason });
    assert.equal(fresh.exit, expect.exit, fresh.stdout + fresh.stderr);
    if (expect.exit !== 0) return;
  } else assert.deepEqual(result, { reason: "", answer: fresh });
  if (expect === "hold") {
    assert.equal(fresh.exit, 3, fresh.stdout + fresh.stderr);
    assert.ok(fresh.stdout.includes("action: run orch.py review-round --cap "), fresh.stdout);
    assert.deepEqual(fresh.rows, []);
    return;
  }
  if (expect === "wait") {
    assert.equal(fresh.exit, 4, fresh.stdout + fresh.stderr);
    assert.ok(fresh.stdout.includes("; follow-up recorded: schedule its wakeup"), fresh.stdout);
    assert.equal(fresh.rows.length, 1);
    return;
  }
  const paused = typeof expect !== "string" && expect.paused === true;
  assert.equal(fresh.exit, 0, fresh.stdout + fresh.stderr);
  const verb = paused ? "action: hold " : "action: dispatch reviewer ";
  assert.ok(fresh.stdout.includes(verb), fresh.stdout);
  assert.equal(fresh.rows.length, paused ? 0 : 1);
}
for (const { name, change, before, offer, expect, ignored } of cases)
  for (const point of points)
    await test(`select race: ${name} at ${point}`, () =>
      fixture((b) => {
        put(garden, plan)(b);
        mkdirSync(join(b.work, ".agents"));
        before?.(b);
        const args = [...review, offer ?? cross];
        const { reloads, result, start } = race(b, args, point, change);
        const second = point.startsWith("retry");
        const unread = ignored === true && point !== "reload" && !second;
        assert.equal(reloads, unread ? 0 : second && ignored !== true ? 2 : 1);
        resetWrite();
        if (expect === "wait") withdrawHold(b);
        assert.deepEqual(
          result,
          native(b, () => start, runSelect(args, b.env)),
        );
        if (expect === "wait") withdrawHold(b);
        const p = pythonSelect(b, args);
        const { status: exit, stdout, stderr } = p;
        requireFresh(expect, result, taken(b, start, { exit, stdout, stderr }));
      }));

const planned = [...review.map((arg) => (arg === pull ? "seed" : arg)), cross, "--plan"];
await test("tracked plan absolute path", () =>
  fixture((b) => {
    put(garden, plan.replace(pull, "#7"))(b);
    const args = [...planned, at(b, garden)];
    const result = native(b, () => "", runSelect(args, b.env));
    const { status: exit, stdout, stderr } = pythonSelect(b, args);
    requireFresh("answer", result, taken(b, "", { exit, stdout, stderr }));
  }));

for (const [name, change, reason] of [
  [
    "closed",
    add(garden, "\n<!-- orch:closed 2026-01-01 -->\n"),
    "selection plan contains orchestration metadata",
  ],
  ["receipt", put(garden + ".dispatch.json", "{"), "selection plan sidecar needs Python"],
  ["slug shadow", put("work/garden", "other"), "selection plan outside the scanned folder"],
] as const)
  await test("tracked plan changed before lock: " + name, () =>
    fixture((b) => {
      put(garden, plan.replace(pull, "#7"))(b);
      const args = [...planned, "garden"];
      const { reloads, result, start } = race(b, args, "beforeLock", change);
      assert.equal(reloads, 1);
      assert.deepEqual(result, { reason });
      const { status: exit, stdout, stderr } = pythonSelect(b, args);
      assert.equal(exit, 1);
      assert.deepEqual(taken(b, start, { exit, stdout, stderr }).rows, []);
    }),
  );

for (const ref of ["#7", pull])
  await test("tracked plan paused sibling also names " + ref, () =>
    fixture((b) => {
      const body =
        plan.replace(pull, "-").replace("seed", ref) +
        "| grow | Grow | pending | #7 | no | | | | |\n" +
        '\n<!-- orch:paused {"item grow":"wait"} -->\n';
      put(garden, body)(b);
      const args = [...planned.map((arg) => (arg === "seed" ? ref : arg)), "garden"];
      const result = native(b, () => "", runSelect(args, b.env));
      const p = pythonSelect(b, args);
      assert.equal(p.status, 0);
      assert.ok(p.stdout.includes("hold item garden/grow"));
      assert.equal(readFileSync(b.ledger, "utf8"), "");
      assert.equal(result.reason, "selection plan requires a plain item ID");
    }),
  );

for (const [name, extra] of [
  ["integer", "9".repeat(5000)],
  ["nesting", "[".repeat(1100) + "0" + "]".repeat(1100)],
] as const)
  await test("tracked plan receipt exceeds JSON limit for " + name, () =>
    fixture((b) => {
      put(garden, plan.replace(pull, "#7"))(b);
      const key = "launch-" + "a".repeat(32);
      put(
        garden + ".dispatch.json",
        `{"${key}":{"item":"seed","step":"work","state":"pending","extra":${extra}}}`,
      )(b);
      const args = [...planned, "garden"];
      const result = native(b, () => "", runSelect(args, b.env));
      const p = pythonSelect(b, args);
      // Python's nesting limit varies by runtime. Let its decoder decide past our limit.
      if (name === "nesting" && p.status === 0) {
        assert.ok(p.stdout.includes("action: dispatch"));
        assert.equal(
          taken(b, "", { exit: p.status, stdout: p.stdout, stderr: p.stderr }).rows.length,
          1,
        );
      } else {
        assert.equal(p.status, 1);
        assert.equal(readFileSync(b.ledger, "utf8"), "");
      }
      assert.equal(result.reason, "selection plan sidecar needs Python");
    }),
  );

for (const shape of ["symlink", "invalid UTF-8", "wrong extension"] as const)
  await test("tracked plan file " + shape, () =>
    fixture((b) => {
      const target = at(b, garden);
      const path = shape === "wrong extension" ? target + ".txt" : target;
      put(garden, plan.replace(pull, "#7"))(b);
      if (shape === "symlink") symlinkSync(target, target + ".alias.md");
      else if (shape === "invalid UTF-8") appendFileSync(path, new Uint8Array([255]));
      else writeFileSync(path, readFileSync(target));
      const args = [...planned, shape === "symlink" ? target + ".alias.md" : path];
      const result = native(b, () => "", runSelect(args, b.env));
      assert.equal(pythonSelect(b, args).status, shape === "invalid UTF-8" ? 1 : 0);
      assert.equal(result.reason, "selection plan path needs Python");
    }),
  );
