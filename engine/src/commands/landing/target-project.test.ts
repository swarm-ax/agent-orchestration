// Literal cases for the pure decisions of `orch_gate_target` (X2: T-C, T-P, T-H, T-R, T-F, T-A, T-S);
// the differential corpus is in `target-project.process.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import {
  admitTarget,
  blankTarget,
  follow,
  holdSteps,
  LandingError,
  projectHead,
  projectRemote,
  projectTarget,
  promoteTarget,
  remoteChoice,
} from "./entry.ts";
import type { LandArgs, Target, TargetFacts } from "./entry.ts";
import { fakeGit, sha } from "./target-fake.test.ts";
import type { GitAnswers } from "./target-fake.test.ts";

const [B, H, T, D] = [sha("b"), sha("a"), sha("c"), sha("d")];
const FACTS: TargetFacts = {
  remote: "origin",
  branch: "main",
  named: false,
  tip: T,
  base: B,
  containsBase: true,
  containsHead: false,
  baseOnHead: true,
  policy: { Mark: "origin" },
  error: "",
  local: T,
  authority: null,
  compatibilityWarnings: [],
  skillHold: null,
  refetch: "",
};
const FETCH = "git -C /repo fetch origin main";
const at = (f: Partial<TargetFacts>) => projectTarget({ ...FACTS, ...f }, H, "/repo");

void test("T-C: the URL match, the preference, then origin or the sole remote", () => {
  assert.deepEqual(remoteChoice(["origin", "up"], null, ["up"]), ["up", false]);
  assert.deepEqual(remoteChoice(["up", "fork"], "fork", ["up", "fork"]), ["fork", false]);
  assert.deepEqual(remoteChoice(["up", "fork"], "x", ["up", "fork"]), [null, false]);
  assert.deepEqual(remoteChoice(["origin", "up"], "up", []), ["up", false]);
  assert.deepEqual(remoteChoice(["origin", "up"], null, []), ["origin", true]);
  assert.deepEqual(remoteChoice(["up"], null, []), ["up", true]);
  assert.deepEqual(remoteChoice(["up", "fork"], null, []), [null, true]);
});

void test("T-P1-T-P6: an unknown, unfetched, contained or unreadable tip", () => {
  const unknown = projectTarget({ ...FACTS, branch: null }, H, "/my repo");
  assert.equal(unknown.kind, "default");
  assert.equal(
    unknown.setup,
    "cd '/my repo' && git fetch origin && git remote set-head origin --auto",
  );
  assert.equal(
    unknown.fix,
    "git -C '/my repo' fetch origin && git -C '/my repo' remote set-head origin --auto",
  );
  const fetch = at({ tip: null });
  assert.deepEqual([fetch.kind, fetch.fix, fetch.setup, fetch.tip], ["fetch", FETCH, FETCH, null]);
  const moved = at({ containsHead: true, authority: D, skillHold: "s" });
  assert.deepEqual(
    [moved.kind, moved.fix, moved.adapter, moved.skillHold],
    ["head", FETCH, false, "s"],
  );
  const named = at({ containsHead: true, named: true });
  assert.deepEqual([named.fix, named.adapter], ["", true]);
  assert.ok(
    at({ containsHead: true }).warnings[0]?.endsWith(", or rerun with --adapter github") === true,
  );
  const unreadable = at({ refetch: "git -C /repo fetch origin x" });
  assert.deepEqual([unreadable.kind, unreadable.tip], ["unreadable", null]);
});

void test("T-P7-T-P9: a readable tip is stale, moved or fresh", () => {
  const stale = at({ containsBase: false, error: "repair X", compatibilityWarnings: ["w1"] });
  assert.deepEqual(
    [stale.kind, stale.fresh, stale.tip, stale.error],
    ["stale", false, T, "repair X"],
  );
  assert.deepEqual(stale.warnings.slice(0, 2), ["w1", "repair X"]);
  assert.ok(
    at({ containsBase: false, baseOnHead: false }).warnings[0]?.endsWith(
      "checkout policy applies",
    ) === true,
  );
  const moved = at({ authority: D });
  assert.deepEqual([moved.kind, moved.fresh, moved.moved], ["moved", true, true]);
  assert.equal(moved.reason, "local origin/main differs from the target tip dddddddddddd");
  assert.equal(at({ authority: D, local: null }).reason, "target origin/main is not fetched");
  const fresh = at({ authority: T.toUpperCase(), policy: { "Prod-remote": "up" } });
  assert.deepEqual(
    [fresh.kind, fresh.fresh, fresh.moved, fresh.policy],
    ["", true, false, { "Prod-remote": "up" }],
  );
  assert.equal(at({ authority: "é".repeat(40) }).kind, "moved");
});

void test("T-H: a --head that is not a commit", () => {
  assert.equal(projectHead("origin", "/repo", "", "empty").reason, "--head is empty");
  const tree = projectHead("origin", "/repo", "t", "tree");
  assert.equal(tree.ask, "commit that tree");
  assert.ok(tree.resolve.includes(`"$commit^{tree}")" = t && echo "$commit")`));
  assert.equal(
    projectHead("origin", "/repo", "b", "blob").reason,
    "--head b is a blob, not a commit",
  );
  assert.equal(projectHead("origin", "/repo", D, "absent").fix, `git -C /repo fetch origin ${D}`);
  const other = projectHead("origin", "/repo", "x", "other");
  assert.equal(
    other.resolve,
    "REVIEW_HEAD=$(git -C /repo rev-parse --verify --end-of-options 'x^{commit}')",
  );
});

const remote = (input: Partial<Parameters<typeof projectRemote>[0]>) =>
  projectRemote({
    names: ["origin"],
    preferred: null,
    matches: [],
    facts: new Map([["origin", FACTS]]),
    head: H,
    root: "/repo",
    ...input,
  });
const asTarget = (value: Target | string): Target => {
  assert.equal(typeof value, "object");
  return value as Target;
};
const withProd = (name: string, f: Partial<TargetFacts> = {}): TargetFacts => ({
  ...FACTS,
  policy: { "Prod-remote": name },
  ...f,
});

void test("T-R0-T-R5: no remote, no choice, a bad name, an unresolved head, missing facts", () => {
  const none = asTarget(remote({ names: [], preferred: "up", repo: "github.com/o/r" }));
  assert.equal(none.kind, "no-remote");
  assert.equal(none.warnings[0], "preferences.prod_remote up is absent, skipping it");
  assert.ok(none.setup.includes("git remote add forge https://github.com/o/r.git"));
  assert.equal(asTarget(remote({ names: [] })).setup, "");
  const choice = asTarget(remote({ names: ["up", "fork"] }));
  assert.equal(choice.reason, "set preferences.prod_remote to one of up, fork");
  for (const names of [["up", "\ud800"], ["\ud800"]]) {
    const invalid = asTarget(remote({ names }));
    assert.equal(invalid.fresh, false);
    assert.ok(invalid.reason.includes("rename the remote"));
  }
  assert.equal(asTarget(remote({ unresolved: ["x", "other"] })).kind, "unresolved");
  assert.equal(remote({ facts: new Map() }), "origin");
});

void test("T-R: a non-UTF-8 remote name keeps other remotes and names an exact rename fix", () => {
  const bad = "other\udcff";
  assert.equal(remote({ names: ["origin", bad], facts: new Map() }), "origin");
  const sole = asTarget(remote({ names: [bad], root: "a checkout" }));
  assert.deepEqual([sole.kind, sole.remote, sole.fresh], ["remote", null, false]);
  assert.equal(sole.fix, "git -C 'a checkout' remote rename \"$(printf 'other\\377')\" other");
  const warning = sole.warnings[0] ?? "";
  assert.ok(warning.includes("the name of remote other\\xff is not valid UTF-8"), warning);
  assert.ok(warning.includes(sole.fix), warning);
  const collide = asTarget(remote({ names: [bad, "other"], matches: [bad], root: "a checkout" }));
  assert.equal(collide.fix.split(" ").at(-1), "other-2");
  const ambiguous = asTarget(remote({ names: ["upstream", bad], root: "/r" }));
  assert.equal(ambiguous.reason, "set preferences.prod_remote to one of upstream, other\\xff");
});

void test("T-R6-T-R10: the anchored remote's Prod-remote redirect", () => {
  const facts = (entries: [string, TargetFacts][]) => new Map(entries);
  const absent = asTarget(remote({ facts: facts([["origin", withProd("up")]]) }));
  assert.equal(absent.warnings[0], "Prod-remote up is absent, using origin");
  const names = ["origin", "up"];
  assert.equal(remote({ names, facts: facts([["origin", withProd("up")]]) }), "up");
  const unconfirmed = asTarget(
    remote({
      names,
      facts: facts([
        ["origin", withProd("up")],
        ["up", { ...FACTS, remote: "up" }],
      ]),
    }),
  );
  assert.equal(
    unconfirmed.reason,
    "origin redirects to unconfirmed up; set preferences.prod_remote",
  );
  const confirmed = asTarget(
    remote({
      names,
      facts: facts([
        ["origin", withProd("up")],
        ["up", withProd("up", { remote: "up" })],
      ]),
    }),
  );
  assert.deepEqual([confirmed.remote, confirmed.fresh], ["up", true]);
  const preferred = remote({
    names,
    preferred: "origin",
    facts: facts([["origin", withProd("up")]]),
  });
  assert.equal(asTarget(preferred).remote, "origin");
  const invalid = asTarget(
    remote({ facts: facts([["origin", { ...FACTS, policy: { "Prod-remote": 3 } }]]) }),
  );
  assert.equal(invalid.fresh, false);
  assert.equal(invalid.reason, "repair Prod-remote in repo policy");
});

void test("T-F: the redirected target keeps the anchor's warnings, error and move", () => {
  const anchor = {
    ...blankTarget("origin", H, B),
    branch: "main",
    error: "e",
    warnings: ["w", "e"],
  };
  const chosen = { ...blankTarget("up", H, B), warnings: ["c"], skillHold: "" };
  const kept = follow({ ...anchor, skillHold: "s" }, chosen, "up");
  assert.deepEqual(
    [kept.warnings, kept.error, kept.skillHold],
    [["w", "e at origin/main", "c"], "e at origin/main", "s"],
  );
  const moved = follow(
    { ...anchor, moved: true, fix: "f", reason: "r" },
    { ...chosen, adapter: true },
    "up",
  );
  assert.deepEqual(
    [moved.kind, moved.moved, moved.adapter, moved.fix],
    ["moved", true, false, "f"],
  );
  assert.equal(moved.reason, "r (its Prod-remote chose up)");
  assert.equal(follow({ ...anchor, kind: "stale" }, chosen, "up").kind, "moved");
  assert.equal(
    follow({ ...anchor, remote: null, branch: null }, chosen, "up").error,
    "e at None/None",
  );
});

const ARGS: LandArgs = { risk: "low", ref: "PR-1", repo: "/repo", base: B, head: H };
const RETRY = `orch.py land-check --repo /repo --ref PR-1 --risk low --base ${B} --head ${H}`;
const TARGET: Target = {
  ...blankTarget("origin", H, B),
  branch: "main",
  tip: T,
  kind: "fetch",
  reason: "target origin/main is not fetched",
  fix: FETCH,
};
function admit(target: Partial<Target>, a: LandArgs = ARGS, git: GitAnswers = {}) {
  const lines: string[] = [];
  const calls: unknown[] = [];
  const stop = admitTarget({
    a,
    target: { ...TARGET, ...target },
    replay: ARGS,
    repoDir: "/repo",
    git: fakeGit(git, calls),
    emit: (line) => lines.push(line),
  });
  return { stop, lines, calls };
}
const action = (target: Partial<Target>, a?: LandArgs) => admit(target, a).stop?.action;

void test("T-A1: a fresh target admits unless it moved without a fetch or queue pin", () => {
  assert.equal(admit({ fresh: true }).stop, undefined);
  assert.equal(admit({ fresh: true, moved: true }).stop?.recorded, "target-tip-unknown");
  assert.equal(
    admit({ fresh: true, moved: true }, { ...ARGS, _auto_fetched_commits: [T] }).stop,
    undefined,
  );
  assert.equal(
    admit({ fresh: true, moved: true }, { ...ARGS, _queue_base_invariant: T }).stop,
    undefined,
  );
  assert.throws(
    () => admit({ fresh: true, moved: true }, { ...ARGS, _auto_fetched_commits: T }),
    Defer,
  );
});

void test("T-A2-T-A3: an unresolved head and an unreadable tip", () => {
  const head = '--head "${REVIEW_HEAD:?set REVIEW_HEAD to the reviewed commit SHA}"';
  const resolve = action({ kind: "unresolved", reason: "r", fix: "", resolve: "R" });
  assert.equal(
    resolve,
    `hold landing; r; run R && orch.py land-check --repo /repo --ref PR-1 --risk low --base ${B} ${head}`,
  );
  const asked = action({ kind: "unresolved", reason: "r", fix: "", ask: "commit that tree" });
  assert.ok(asked?.startsWith("hold landing; r; commit that tree, then run orch.py") === true);
  assert.equal(
    action({ kind: "unresolved", reason: "r" }),
    `hold landing; r; run ${FETCH} && ${RETRY}`,
  );
  const late = admit({ kind: "unreadable", timedOut: true }).stop;
  assert.deepEqual(
    [late?.recorded, late?.action],
    ["checks-pending", "hold landing; wait-checks budget expired"],
  );
  assert.equal(
    action({ kind: "unreadable", reason: "r", fix: "" }),
    `hold landing; r; run ${RETRY}`,
  );
});

void test("T-A4-T-A5: a stale tip raises; a missing remote needs a checkout", () => {
  const stale = () => admit({ kind: "stale" }, { ...ARGS, plan: true });
  assert.throws(stale, (error) => {
    assert.ok(error instanceof LandingError);
    assert.ok(
      error.message.startsWith(
        `cannot verify --base as an ancestor of the fetched tip; run ${FETCH}`,
      ),
    );
    assert.ok(
      error.message.endsWith(
        `--plan --ref PR-1 --risk low --repo /repo --head ${H} --base "$(git -C /repo merge-base origin/main ${H})"`,
      ),
    );
    return true;
  });
  const named = { ...ARGS, repo_name: "repo-a" };
  assert.throws(
    () => admit({ kind: "no-remote" }, named),
    new LandingError("pass a git checkout with --repo-dir"),
  );
  const checkout = admit({ kind: "no-remote", reason: "r" }, named, {
    "rev-parse --git-dir": [0, ".git\n"],
  });
  assert.deepEqual(checkout.lines, ["hold landing; r"]);
  assert.ok(
    checkout.stop?.action?.startsWith("add an origin remote for the target repository") === true,
  );
});

void test("T-A6-T-A8: remote holds and the setup-then-retry tail", () => {
  const adapter = "rerun with --adapter github to read the live base branch";
  assert.equal(
    action({ kind: "head", reason: "r", fix: "", adapter: true }),
    `hold landing; r; ${adapter}`,
  );
  const fixed = admit({ kind: "moved", reason: "r", adapter: true });
  assert.deepEqual(fixed.lines, [`alternative: ${adapter}`]);
  assert.equal(fixed.stop?.action, `hold landing; r; run ${FETCH}, then run ${RETRY}`);
  const tail = admit({ kind: "default", setup: "s" });
  assert.equal(tail.stop?.action, `(s) && ${RETRY}`);
  assert.ok(
    tail.lines[0]?.includes("fetching the default branch, or rerun with --adapter github") === true,
  );
  const long = admit({ kind: "fetch", setup: "x".repeat(300) });
  assert.equal(long.stop?.action, "run the setup command above, then the retry command above");
  assert.deepEqual(long.lines.slice(1), [`setup: (${"x".repeat(300)})`, `retry: ${RETRY}`]);
});

void test("T-S: long hold steps print their commands on their own lines", () => {
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  assert.equal(holdSteps(emit, "r", "s", "t").action, "hold landing; r; run s && t");
  assert.equal(holdSteps(emit, "r", "", "t", "ask").action, "hold landing; r; ask, then run t");
  const edge = "x".repeat(320) + "\u{1D11E}";
  assert.equal(holdSteps(emit, "r", "", edge).action, `hold landing; r; run ${edge}`);
  const long = "y".repeat(340);
  assert.equal(
    holdSteps(emit, "r", "", long).action,
    "hold landing; r; run the retry command above",
  );
  assert.deepEqual(lines, [`retry: ${long}`]);
  const steps = holdSteps(emit, "r", "s", long).action;
  assert.equal(
    steps,
    "hold landing; r; run the setup command above and, only if it succeeds, the retry command above",
  );
  assert.deepEqual(lines.slice(1), ["setup: s", `retry: ${long}`]);
});

void test("promoteTarget: a discarded target policy never promotes", () => {
  const target: Target = {
    ...blankTarget("origin", H, B),
    tip: T,
    fresh: true,
    policy: { "High risk": [{ kind: "glob", value: "index.txt" }] },
  };
  for (const discarded of [
    { ...target, error: "repair Review-options in repo policy" },
    { ...target, rangeError: `--base ${B} and --head ${H} have no unique merge base` },
  ]) {
    const a: LandArgs = { risk: "low" };
    const lines: string[] = [];
    const calls: unknown[] = [];
    assert.equal(
      promoteTarget(a, discarded, fakeGit({}, calls), B, H, (line) => lines.push(line)),
      false,
    );
    assert.deepEqual([a["risk"], lines, calls], ["low", [], []]);
  }
});

void test("promoteTarget: an unclassified diff counts as high risk and warns", () => {
  const target: Target = {
    ...blankTarget("origin", H, B),
    tip: T,
    fresh: true,
    policy: { "High risk": [{ kind: "glob", value: "index.txt" }] },
  };
  const osError = Object.assign(new Error("git is missing"), { name: "OSError" });
  const cases = [
    {
      name: "undecodable",
      git: fakeGit({ diff: "<undecodable>" }, []),
      detail: "not valid UTF-8",
    },
    {
      name: "git-failed",
      git: fakeGit({ diff: [128, "fatal: bad object\n"] }, []),
      detail: "git cannot read the committed diff",
    },
    {
      name: "os-error",
      git: () => {
        throw osError;
      },
      detail: "OSError: git is missing",
    },
  ];
  for (const item of cases) {
    const a: LandArgs = { risk: "low" };
    const lines: string[] = [];
    assert.equal(
      promoteTarget(a, target, item.git, B, H, (line) => lines.push(line)),
      true,
      item.name,
    );
    assert.equal(a["risk"], "high", item.name);
    const out = lines.join("\n");
    assert.ok(out.includes("cannot classify the reviewed diff with target High risk rules"), out);
    assert.ok(out.includes(item.detail), out);
    assert.ok(!out.includes("risk promoted"), out);
  }
  const a: LandArgs = { risk: "low" };
  const lines: string[] = [];
  const matched = fakeGit(
    { diff: [0, `:100644 100644 ${sha("1")} ${sha("2")} M\0index.txt\0`] },
    [],
  );
  assert.equal(
    promoteTarget(a, target, matched, B, H, (line) => lines.push(line)),
    true,
  );
  assert.deepEqual(
    [a["risk"], lines],
    ["high", ["risk promoted to high by target High risk rules"]],
  );
});
