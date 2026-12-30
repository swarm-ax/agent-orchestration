// Literal cases for the X2 fact reader (T-G1-T-G13); the differential corpus is in
// `target-gather.process.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import {
  blankTarget,
  gatherFacts,
  gatherTarget,
  headShape,
  LandingTimeout,
  policyError,
  rangeError,
  remoteNames,
  targetReader,
} from "./entry.ts";
import type { GatherInput, TargetPorts, TipPolicy } from "./entry.ts";
import { PyOSError, PyValueError } from "./forge/errors.ts";
import { fakeGit, sha } from "./target-fake.test.ts";
import type { GitAnswers } from "./target-fake.test.ts";

const [B, H, T, F] = [sha("b"), sha("a"), sha("c"), sha("d")];
const LOADED: TipPolicy = {
  errors: [],
  invalidFields: [],
  sourceRel: ".agents/orchestration.md",
  fields: {},
  parsed: { "Repo-name": "o/r", X: 1 },
  warnings: [],
  skillHold: null,
};
const PORTS: TargetPorts = {
  lsRemote: () => null,
  tipPolicy: () => LOADED,
  readState: () => null,
  forgeRemotes: () => [],
};
const GIT: GitAnswers = {
  [`rev-parse ${H}^{commit}`]: [0, `${H}\n`],
  remote: [0, "origin\n"],
  "symbolic-ref --quiet refs/remotes/origin/HEAD": [0, "refs/remotes/origin/main\n"],
  "rev-parse refs/remotes/origin/main^{commit}": [0, `${T}\n`],
  [`merge-base --all ${T} ${H}`]: [0, `${B}\n`],
};
const reader = (
  answers: GitAnswers = {},
  ports: Partial<TargetPorts> = {},
  calls: unknown[] = [],
) => ({
  git: fakeGit({ ...GIT, ...answers }, calls),
  root: "/repo",
  ports: { ...PORTS, ...ports },
});
const input = (answers: GitAnswers = {}, ports: Partial<TargetPorts> = {}): GatherInput => ({
  ...reader(answers, ports),
  a: { head: H },
  assets: new Map() as YamlMap,
  state: null,
  snapshotTip: () => undefined,
});
const range = { head: H, base: null, baseRef: null, authority: null, detail: false };

void test("T-G4: git remote lines; failed reads defer, non-UTF-8 bytes stay surrogate-escaped", () => {
  assert.deepEqual(remoteNames(fakeGit({ remote: [0, "origin\r\nup\n\nfork\r"] }, [])), [
    "origin",
    "up",
    "fork",
  ]);
  // Python runs `git remote` without a deadline; an unreadable list is never an empty one.
  const failed = (code: number, text: string) => () =>
    remoteNames(fakeGit({ remote: [code, text] }, []));
  assert.throws(failed(128, "origin\n"), { message: "git remote exited 128" });
  assert.throws(failed(127, "No such file"), Defer);
  assert.throws(failed(124, "git timed out"), { message: "git remote timed out" });
  assert.throws(failed(124, "git timed out"), Defer);
  const mixed = Uint8Array.from([
    ..."origin\nother".split("").map((c) => c.charCodeAt(0)),
    0xff,
    0x0a,
  ]);
  assert.deepEqual(remoteNames(fakeGit({ remote: [0, mixed] }, [])), ["origin", "other\udcff"]);
  assert.deepEqual(remoteNames(fakeGit({ remote: "<undecodable>" }, [])), ["\udcff"]);
});

void test("T-G12: a --head that is not a commit is empty, other, absent, a tree or a blob", () => {
  const git = fakeGit(
    { [`cat-file -t ${T}`]: [0, "tree\n"], [`cat-file -t ${B}`]: [0, "commit\n"] },
    [],
  );
  assert.deepEqual(headShape(git, ""), ["", "empty"]);
  assert.deepEqual(headShape(git, "HEAD"), ["HEAD", "other"]);
  assert.deepEqual(headShape(git, F.toUpperCase()), [F, "absent"]);
  assert.deepEqual(headShape(git, T), [T, "tree"]);
  assert.deepEqual(headShape(git, B), [B, "other"]);
});

void test("T-G11: an explicit --base Git cannot relate to --head names the reason and the unshallow fix", () => {
  const shallow: GitAnswers = { "rev-parse --is-shallow-repository": [0, "true\n"] };
  assert.equal(rangeError(reader(), "", null, H), "--base is empty");
  assert.equal(rangeError(reader(), "x", null, H), "--base x is not a commit in this checkout");
  assert.equal(rangeError(reader({ [`merge-base --all ${B} ${H}`]: [0, `${B}\n`] }), B, B, H), "");
  assert.equal(
    rangeError(reader(shallow), B, B, H),
    `--base ${B} and --head ${H} have no unique merge base; run git -C /repo fetch --unshallow`,
  );
});

void test("_policy: the invalid fields, the post-cap override, the detail and the live base error", () => {
  const bad = { ...LOADED, errors: ["Models: bad"], invalidFields: ["Prod", "High risk"] };
  assert.equal(policyError(LOADED, true), "");
  assert.equal(policyError(bad, false), "repair High risk, Prod in repo policy");
  const cap = { ...bad, errors: ["Review-options.post_cap_fix_review: bad"] };
  const override =
    'set Review-options.post_cap_fix_review to "never" or "once" on the target and retry';
  assert.equal(policyError(cap, false), override);
  const detailed = { ...bad, fields: { "Review-options": "x".repeat(170) } };
  assert.equal(
    policyError(detailed, true),
    `repair High risk, Prod in repo policy: ${"x".repeat(159)}…`,
  );
  assert.equal(policyError(detailed, false), "repair High risk, Prod in repo policy");
  assert.equal(
    policyError({ ...bad, invalidFields: [] }, true),
    "repair live base policy: Models: bad",
  );
  assert.equal(
    policyError({ ...bad, invalidFields: [""], sourceRel: null }, false),
    "repair unreadable file in repo policy",
  );
  assert.equal(
    policyError({ ...bad, invalidFields: ["𐐀", "Ａ", "é"] }, false),
    "repair é, Ａ, 𐐀 in repo policy",
  );
});

void test("T-G6-T-G9: the branch, the tip, the ancestry and the policy of one remote", () => {
  const calls: unknown[] = [];
  const facts = gatherFacts(reader({}, {}, calls), "origin", range);
  assert.deepEqual(
    [facts.branch, facts.tip, facts.base, facts.containsBase, facts.baseOnHead, facts.containsHead],
    ["main", T, B, true, true, false],
  );
  assert.deepEqual(facts.policy, { "Repo-name": "o/r", X: 1 });
  const invalid = gatherFacts(
    reader({}, { tipPolicy: () => ({ ...LOADED, invalidFields: ["X"] }) }),
    "origin",
    range,
  );
  assert.deepEqual(invalid.policy, { "Repo-name": "o/r" });
  const named = gatherFacts(reader({ [`rev-parse ${F}^{commit}`]: [0, `${F}\n`] }), "origin", {
    ...range,
    baseRef: "main",
    authority: F,
  });
  assert.deepEqual([named.named, named.tip, named.local, named.authority], [true, F, T, F]);
  const advertised = reader(
    { "symbolic-ref --quiet refs/remotes/origin/HEAD": [1, ""] },
    { lsRemote: () => `ref: refs/heads/next\tHEAD\n${F.toUpperCase()}\tHEAD\n` },
  );
  const next = gatherFacts(advertised, "origin", range);
  assert.deepEqual([next.branch, next.authority, next.tip], ["next", F, null]);
  const unresolved = gatherFacts(reader(), "origin", { ...range, head: null, base: B });
  assert.deepEqual(
    [unresolved.containsBase, unresolved.baseOnHead, unresolved.containsHead],
    [false, true, false],
  );
  const promisor: GitAnswers = { "config --bool --get remote.origin.promisor": [0, "true\n"] };
  const missing = gatherFacts(reader(promisor, { tipPolicy: () => null }), "origin", range);
  const fix = "git -C /repo -c remote.origin.partialclonefilter= fetch --refetch origin main";
  assert.equal(missing.refetch, fix);
});

void test("T-G13: a timeout and other port errors become an unknown target; a defer propagates", () => {
  const timeout = gatherTarget(
    input(
      {},
      {
        tipPolicy: () => {
          throw new LandingTimeout("wait-checks budget expired");
        },
      },
    ),
  );
  assert.deepEqual(
    [timeout.kind, timeout.timedOut, timeout.reason],
    ["unreadable", true, "target facts timed out (wait-checks budget expired)"],
  );
  const boom = new Error("boom");
  boom.name = "RuntimeError";
  const failed = gatherTarget(
    input(
      {},
      {
        tipPolicy: () => {
          throw boom;
        },
      },
    ),
  );
  assert.deepEqual(failed.warnings, [
    "target unknown: target facts are unreadable (RuntimeError: boom), so the checkout policy applies",
  ]);
  assert.equal(failed.timedOut, false);
  const rawOnly = gatherTarget(input({ remote: "<undecodable>" }));
  assert.deepEqual([rawOnly.kind, rawOnly.remote, rawOnly.fresh], ["remote", null, false]);
  assert.ok(rawOnly.fix.includes("remote rename \"$(printf '\\377')\" remote"), rawOnly.fix);
  const withOrigin = Uint8Array.from([
    ..."origin\nother".split("").map((c) => c.charCodeAt(0)),
    0xff,
    0x0a,
  ]);
  const kept = gatherTarget(input({ remote: [0, withOrigin] }));
  assert.deepEqual([kept.remote, kept.fresh, kept.kind], ["origin", true, ""]);
});

void test("T-G: missing target objects name a refetch that restores them for full and partial clones", () => {
  for (const partial of [false, true]) {
    const promisor: GitAnswers = partial
      ? { "config --bool --get remote.origin.promisor": [0, "true\n"] }
      : {};
    const missing = gatherTarget(input(promisor, { tipPolicy: () => null }));
    assert.deepEqual(
      [missing.kind, missing.remote, missing.branch, missing.tip, missing.fresh],
      ["unreadable", "origin", "main", null, false],
    );
    assert.ok(missing.fix.includes("fetch --refetch origin main"), missing.fix);
    assert.equal(missing.fix.includes("partialclonefilter="), partial, missing.fix);
    assert.ok(missing.warnings[0]?.includes(missing.fix) === true, missing.warnings[0] ?? "");
    const restored = gatherTarget(input(promisor, { tipPolicy: () => LOADED }));
    assert.equal(restored.fresh, true);
  }
});

void test("T-G10: a contained head carries the cap policy; an explicit --base Git cannot verify is a range error", () => {
  const contained = gatherTarget(input({ [`merge-base --is-ancestor ${H} ${T}`]: [0, ""] }));
  assert.deepEqual([contained.kind, contained.capPolicy], ["head", { "Repo-name": "o/r", X: 1 }]);
  const explicit = gatherTarget({ ...input(), a: { head: H, base: "nope" } });
  assert.equal(explicit.rangeError, "--base nope is not a commit in this checkout");
});

void test("T-G3: --forge-state names the live base; with coordinates it is the snapshot tip", () => {
  const tips: string[] = [];
  const state = { head: H, target: "", base_ref: "main", base: F.toUpperCase() };
  const forge = {
    ...input({ [`rev-parse ${F}^{commit}`]: [0, `${F}\n`] }, { readState: () => state }),
  };
  const target = gatherTarget({
    ...forge,
    a: { head: H, forge_state: "/state.json", _coordinates: true },
    snapshotTip: (tip) => tips.push(tip),
  });
  assert.deepEqual([target.tip, tips], [F, [F]]);
  const stale = gatherTarget({ ...forge, a: { head: B, forge_state: "/state.json" } });
  assert.equal(stale.tip, null);
});

void test("T-G3: a --forge-state the reader cannot read is no state; any other throw goes through", () => {
  const failing = (error: unknown): GatherInput => ({
    ...input(
      {},
      {
        readState: () => {
          throw error;
        },
      },
    ),
    a: { head: H, forge_state: "/state.json" },
  });
  const none = gatherTarget({ ...input(), a: { head: H, forge_state: "/state.json" } });
  // Python's `except (ValueError, OSError, RecursionError)`; the readers defer before a RecursionError.
  for (const error of [
    new SyntaxError("Expecting value"),
    new PyValueError("x"),
    new PyOSError("gone"),
  ])
    assert.deepEqual(gatherTarget(failing(error)), none, error.constructor.name);
  const named = (name: string) => Object.assign(new Error("boom"), { name });
  for (const error of [new TypeError("boom"), named("RuntimeError"), named("OSError")]) {
    const bug = gatherTarget(failing(error));
    const reason = `target facts are unreadable (${error.name}: boom)`;
    assert.deepEqual([bug.kind, bug.reason], ["unreadable", reason]);
  }
  assert.throws(() => gatherTarget(failing(new Defer("1.0 is a float in Python"))), Defer);
  assert.throws(
    () => gatherTarget(failing("not an Error")),
    (thrown) => thrown === "not an Error",
  );
});

void test("T-G13: a Defer from any port propagates, never an unknown target", () => {
  const defer = () => {
    throw new Defer("the reader cannot answer as Python would");
  };
  const forged = { a: { head: H, ref: "o/r#7", forge_state: "/state.json" } };
  for (const ports of [{ tipPolicy: defer }, { readState: defer }, { forgeRemotes: defer }])
    assert.throws(
      () => gatherTarget({ ...input({}, ports), ...forged }),
      Defer,
      Object.keys(ports)[0],
    );
});

void test("targetReader binds the fact reader and the admission over one checkout", () => {
  const lines: string[] = [];
  const bound = targetReader({
    ...reader(),
    assets: new Map() as YamlMap,
    emit: (line) => lines.push(line),
  });
  const target = bound.gather({ head: H }, null);
  assert.deepEqual([target.remote, target.tip, target.kind], ["origin", T, ""]);
  assert.equal(bound.admit({}, { ...target, fresh: true }, {}), undefined);
  const held = bound.admit({ head: H }, blankTarget(null, H, null), { head: B });
  assert.ok(held !== undefined);
  assert.equal(held.lastReason, "target-tip-unknown");
  assert.ok(held.action?.includes(`--head ${B}`) === true, held.action ?? "");
});
