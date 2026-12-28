// `VersionObservation` against orch_gate_version_io.py over real repositories and a wrapped git.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnExec } from "../../core/entry.ts";
import { reviewGit } from "../review/refs.ts";
import { VersionObservation } from "./entry-l4b.ts";
import type { ObservedTarget } from "./entry-l4b.ts";
import {
  attempt,
  oracle,
  pick,
  random,
  repository,
  type Env,
  type Repo,
} from "./version-fixture.process.test.ts";

type Row = Record<string, unknown>;
type Call = {
  op: "transition" | "preserves" | "read" | "record";
  row: Row;
  prior: Row;
  target?: ObservedTarget | undefined;
  /** The target of the row itself, and its base when already known. */
  at?: [string, string, string | null] | undefined;
  resolved?: string;
  subject?: string;
  root?: string;
  allowRewrite?: boolean;
};
const SUBJECT = "github.com/team/example#7";
const PYTHON = `
from types import SimpleNamespace
bridge = load("orch_gate_version_io")
def run(call):
    target = SimpleNamespace(**call["target"]) if call.get("target") else None
    obs = bridge.VersionObservation(core, call["root"], call["subject"], target)
    row, prior = call["row"], call["prior"]
    if call["op"] == "transition": return obs.transition(prior, row.get("base"), row.get("head"))
    if call["op"] == "preserves": return obs.preserves((prior["base"], prior["head"]), (row["base"], row["head"]))
    obs.load_objects(row, prior)
    at = obs.v.VersionTarget(*call["at"]) if call.get("at") else None
    new = obs.read(row, obs.v.VersionSource("manual", row["run_id"]), target=at, resolved=call.get("resolved"))
    if call["op"] == "read" or isinstance(new, obs.v.Unavailable): return new
    return obs.compare(prior, new, allow_rewrite=bool(call.get("allowRewrite")))
out = [attempt(lambda: run(call)) for call in data]
`;
function native(call: Call, root: string, env: Env): unknown {
  const git = reviewGit(spawnExec, { cwd: root, env, keepEnv: Object.keys(env) });
  const obs = new VersionObservation(git, root, call.subject ?? SUBJECT, call.target);
  const { row, prior, op } = call;
  if (op === "transition") return obs.transition(prior, row.base, row.head);
  if (op === "preserves")
    return obs.preserves([prior.base, prior.head] as never, [row.base, row.head] as never);
  obs.loadObjects(row, prior);
  const at = call.at ? { ref: call.at[0], tip: call.at[1], remote: call.at[2] } : null;
  const source = { kind: "manual", identifier: row.run_id as string } as const;
  const now = obs.read(row, source, at, call.resolved);
  return op === "read" || now.tag === "unavailable"
    ? now
    : obs.compare(prior, now, call.allowRewrite ? { allowRewrite: true } : undefined);
}
type Shown = {
  kind?: string;
  missing?: string;
  error?: { missing: string } | null;
  raises?: string;
};
/** Both answers for each call; `check` compares them. */
function answers(repo: Repo, calls: readonly Call[], env: Env) {
  const sent = calls.map((c) => ({
    ...c,
    root: c.root ?? repo.root,
    subject: c.subject ?? SUBJECT,
  }));
  const python = oracle(PYTHON, sent, env) as Shown[];
  assert.equal(python.length, calls.length);
  return calls.map((call, i) => ({
    actual: attempt(() => native(call, call.root ?? repo.root, env)),
    expected: python[i],
  }));
}
function agree(repo: Repo, call: Call, env: Env = repo.env): Shown {
  const [answer] = answers(repo, [call], env);
  assert.ok(answer?.expected !== undefined);
  assert.deepEqual(answer.actual, answer.expected, JSON.stringify(call));
  return answer.expected;
}
function deferred(repo: Repo, call: Call, reason: string, env: Env = repo.env): Shown {
  const [answer] = answers(repo, [call], env);
  assert.deepEqual(answer?.actual, { defer: reason });
  assert.ok(answer.expected);
  return answer.expected;
}

const LINES = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
/** main: base -> tip; feature: head on base, `rebased` on tip with the same change. */
function graph(t: TestContext) {
  const repo = repository(t);
  const { commit } = repo;
  const root = commit({ a: LINES, z: "0\n" });
  const base = commit({ a: LINES, z: "1\n" }, root);
  const head = commit({ a: LINES + "fix\n", z: "1\n" }, base);
  const tip = commit({ a: LINES, z: "2\n" }, base);
  const rebased = commit({ a: LINES + "fix\n", z: "2\n" }, tip);
  const changed = commit({ a: LINES + "other\n", z: "2\n" }, tip);
  const amended = commit({ a: LINES + "fix\n", z: "1\n" }, base);
  const row = (b: unknown, h: unknown, more: Row = {}): Row => ({
    base: b,
    head: h,
    run_id: "run",
    ...more,
  });
  return { ...repo, repo, base, head, tip, rebased, changed, amended, first: root, row };
}

void test("a transition keeps, updates or changes the reviewed patch", (t) => {
  const g = graph(t);
  const { row, base, head, tip, rebased, changed, amended } = g;
  const conflicting = g.commit({ a: "x\n", z: "1\n" }, base);
  const conflictHead = g.commit({ a: LINES.replace("1", "0"), z: "1\n" }, conflicting);
  const table: [Row, Row, string][] = [
    [row(base, head), row(base, head), "identical"],
    [row(base, head), row(base, amended), "identical"],
    [row(base, head), row(base, tip), "patch-changed"],
    [row(base, head), row(tip, rebased), "base-update-preserving-patch"],
    [row(base, head), row(tip, changed), "patch-changed"],
    [row(tip, rebased), row(base, head), "patch-changed"],
    [row(base, head), row(conflicting, conflictHead), "patch-changed"],
  ];
  for (const [prior, now, kind] of table) {
    assert.equal(agree(g.repo, { op: "transition", row: now, prior }).kind, kind);
    const kept = agree(g.repo, { op: "preserves", row: now, prior }) as unknown;
    assert.equal(kept, kind === "identical" || kind.startsWith("base-update"));
  }
  const patch = (id: string) => ({ patch_id: id, version_diff: "nonempty" });
  for (const [a, b] of [
    ["same", "same"],
    ["same", "other"],
    ["", "same"],
  ] as const)
    for (const [b2, h2] of [
      [base, amended],
      [tip, rebased],
    ])
      agree(g.repo, {
        op: "record",
        row: row(b2, h2, patch(b)),
        prior: row(base, head, patch(a)),
      });
});

void test("merge commits and criss-cross histories compare as in Python", (t) => {
  const g = graph(t);
  const { row, base, head, tip } = g;
  const files = { a: LINES + "fix\n", z: "2\n" };
  const merged = g.commit(files, head, tip);
  const left = g.commit(files, tip, head);
  const right = g.commit(files, head, tip);
  const [x, y] = [g.commit({ ...files, l: "l\n" }, left), g.commit({ ...files, r: "r\n" }, right)];
  const call = (now: Row): Call => ({ op: "transition", row: now, prior: row(base, head) });
  assert.equal(agree(g.repo, call(row(tip, merged))).kind, "base-update-preserving-patch");
  const crossed = agree(g.repo, call(row(x, y)));
  assert.equal(crossed.error?.missing, "unique merge-base");
  const island = g.commit({ q: "q\n" });
  const unrelated = agree(g.repo, call(row(island, g.commit({ q: "r\n" }, island))));
  assert.equal(unrelated.kind, "patch-changed");
  assert.equal(agree(g.repo, call(row(island, head))).error?.missing, "unique merge-base");
});

void test("only exact commit objects are versions", (t) => {
  const g = graph(t);
  const { row, base, head } = g;
  g.run(["tag", "-am", "note", "note", head]);
  const wrong = [
    g.run(["rev-parse", "note"]),
    g.run(["rev-parse", head + "^{tree}"]),
    g.blob("blob\n"),
    "a".repeat(40),
    "b".repeat(64),
  ];
  const [good, target] = [row(base, head), row(base, head)];
  for (const oid of wrong)
    for (const call of [
      { row: row(oid, head), prior: good },
      { row: row(base, oid), prior: good },
      { row: target, prior: row(base, oid) },
      { row: target, prior: row(oid, head) },
    ])
      assert.equal(agree(g.repo, { op: "transition", ...call }).error?.missing, "reviewed commits");
  for (const text of ["HEAD", head.toUpperCase(), head.slice(0, 12), "", null, head + "\n"])
    assert.equal(
      agree(g.repo, { op: "transition", row: target, prior: row(base, text) }).error?.missing,
      "full commit IDs",
    );
  // A replacement ref never changes what a reviewed ID names.
  g.run(["replace", head, g.tip]);
  assert.equal(agree(g.repo, { op: "transition", row: target, prior: good }).kind, "identical");
});

void test("missing objects name the exact fetch", (t) => {
  const g = graph(t);
  const { row, base, head } = g;
  const prior = row(base, "c".repeat(40));
  const shallow = join(g.dir, "shallow copy");
  g.run(["update-ref", "refs/heads/main", head]);
  g.run(["clone", "-q", "--depth", "1", "file://" + g.root, shallow]);
  const target = (remote: string | null, branch: string | null): ObservedTarget => ({
    tip: base,
    remote,
    branch,
  });
  const recoveries = new Set<unknown>();
  for (const root of [g.root, shallow])
    for (const subject of [SUBJECT, "forge.example/team/example#7", "plain"])
      for (const item of [
        undefined,
        target(null, "main"),
        target("up", "it's"),
        target("up", null),
      ])
        recoveries.add(
          JSON.stringify(
            agree(g.repo, {
              op: "transition",
              row: row(base, head),
              prior,
              root,
              subject,
              target: item,
            }),
          ),
        );
  assert.ok(recoveries.size === 6);
});

void test("a range is read with its target, known base and recorded hashes", (t) => {
  const g = graph(t);
  const { base, head, tip, rebased } = g;
  const hashes: Row[] = [
    {},
    { patch_id: "p", version_diff: "nonempty" },
    { patch_id: null, version_diff: null },
  ];
  for (const more of hashes)
    for (const at of [undefined, ["main", tip, "origin"], ["main", tip, null]] as const)
      for (const [b, h] of [
        [base, head],
        [tip, head],
        [tip, rebased],
      ])
        for (const known of [{}, { resolved: base }]) {
          const row = g.row(b, h, more);
          agree(g.repo, { op: "read", row, prior: row, at: at && [...at], ...known });
        }
  // An empty known base is no base, so disjoint histories have none.
  const island = g.commit({ q: "q\n" });
  const apart = g.row(island, head);
  const none = agree(g.repo, { op: "read", row: apart, prior: apart, resolved: "" });
  assert.equal(none.missing, "unique merge-base");
  // Land-check never records a round, so the two recorder entry points refuse by name.
  const git = reviewGit(spawnExec, { cwd: g.root, env: g.env, keepEnv: Object.keys(g.env) });
  const obs = new VersionObservation(git, g.root, SUBJECT);
  assert.throws(() => obs.current(), { message: "recorded version range" });
  assert.throws(() => obs.adapterRange(), { message: "adapter version range" });
});

void test("a historical target is read, moved, retargeted or malformed", (t) => {
  const g = graph(t);
  const { base, head, tip, rebased } = g;
  const kinds = [
    [undefined, "base-update-preserving-patch"],
    [null, "base-update-preserving-patch"],
    [["main", base, "origin"], "base-update-preserving-patch"],
    [["main", tip, null], "base-update-preserving-patch"],
    [["old", base, "origin"], "patch-changed"],
    [["main", base], "unknown"],
    [["main", 1, null], "unknown"],
    [["main", base, 1], "unknown"],
    ["main", "unknown"],
    [{ ref: "main" }, "unknown"],
  ] as const;
  for (const [recorded, kind] of kinds) {
    const prior = g.row(base, head, recorded === undefined ? {} : { version_target: recorded });
    const call: Call = {
      op: "record",
      row: g.row(tip, rebased),
      prior,
      at: ["main", tip, "origin"],
    };
    assert.equal(agree(g.repo, call).kind, kind);
  }
});

void test("an older or failing git replays, holds or reports as in Python", (t) => {
  const g = graph(t);
  const { row, base, head, tip, rebased, amended } = g;
  const call: Call = { op: "transition", row: row(tip, rebased), prior: row(base, head) };
  const on = (words: string, then: string) => `case " $* " in *"${words}"*) ${then};; esac`;
  const tree = g.run(["rev-parse", rebased + "^{tree}"]);
  // Answers each batch line itself: `commit` for a commit, and the rebased tree for a tree.
  const named = (commit: string) =>
    `while read -r n; do case "$n" in *tree*) echo "${tree} tree";; *) echo ${commit} commit;; esac; done`;
  const table: [string, string, string | undefined][] = [
    ["explicit", on("--merge-base=", "exit 129"), undefined],
    ["none", on(" merge-tree ", "exit 129"), "ort replay"],
    ["failed", on(" merge-tree ", "echo no; exit 128"), "ort replay tree"],
    ["fatal", on(" merge-tree ", "echo fatal; exit 1"), "ort replay tree"],
    ["empty", on(" merge-tree ", "exit 0"), "ort replay tree"],
    ["noise", on(" merge-tree ", `echo ${tree}; echo more; exit 0`), "ort replay tree"],
    ["blob", on(" merge-tree ", `echo ${g.blob("b")}; exit 0`), "ort replay tree"],
    ["plain", on(" merge-tree ", `echo ${tree}; exit 0`), undefined],
    ["conflict", on(" merge-tree ", `echo ${tree}; echo x; exit 1`), "changed"],
    ["ancestry", on("--is-ancestor", "exit 128"), "base ancestry"],
    ["merge base", on("--all", "exit 1"), "unique merge-base"],
    ["batch", on("--batch-check", "exit 1"), "reviewed commits"],
    ["short batch", on("--batch-check", "cat >/dev/null; exit 0"), "reviewed commits"],
    ["long batch", on("--batch-check", `${named('"$n"')}; echo; exit 0`), "reviewed commits"],
    ["other commit", on("--batch-check", `${named(amended)}; exit 0`), "reviewed commits"],
    ["same commits", on("--batch-check", `${named('"$n"')}; exit 0`), undefined],
  ];
  for (const [name, body, missing] of table) {
    const shown = agree(g.repo, call, g.shim(name, body));
    assert.equal(
      shown.error?.missing ?? (shown.kind === "patch-changed" ? "changed" : undefined),
      missing,
      name,
    );
  }
  // Without --merge-base git picks the base itself, so a base that is not the merge base holds.
  const body = [
    on("--merge-base=", "exit 129"),
    on(` --all ${tip} ${head} `, `echo ${amended}; exit 0`),
  ].join("\n");
  const held = agree(g.repo, call, g.shim("implicit", body));
  assert.equal(held.error?.missing, "explicit merge-base replay");
});

void test("inputs Python cannot answer defer by name", (t) => {
  const g = graph(t);
  const { row, base, head } = g;
  const good = row(base, head);
  const table: [Call, string, string?][] = [
    [
      { op: "record", row: { head, run_id: "r" }, prior: good },
      "missing receipt field",
      "KeyError",
    ],
    [
      { op: "record", row: { base, run_id: "r" }, prior: good },
      "missing receipt field",
      "KeyError",
    ],
    [{ op: "record", row: good, prior: { base, head } }, "missing receipt field", "KeyError"],
    [{ op: "transition", row: good, prior: { base } }, "missing receipt field", "KeyError"],
    [{ op: "transition", row: row(base, 7), prior: good }, "non-string version endpoint"],
    [
      { op: "record", row: good, prior: row(base, head, { run_id: 7 }) },
      "malformed version receipt",
    ],
    [
      { op: "record", row: row(base, head, { patch_id: 7 }), prior: good },
      "malformed version receipt",
    ],
    [
      { op: "record", row: good, prior: row(base, head, { version_diff: [] }) },
      "malformed version receipt",
    ],
  ];
  for (const [call, reason, raises] of table) {
    const python = deferred(g.repo, call, reason);
    if (raises !== undefined) assert.equal(python.raises, raises, JSON.stringify(call));
  }
});

void test("Git output that is not UTF-8 defers", (t) => {
  const g = graph(t);
  const { row, base, head, tip } = g;
  const name = "caf\u00e9";
  const from = g.commit({ [name]: "0\n" }, base);
  const old = g.commit({ [name]: "1\n" }, from);
  const next = g.commit({ [name]: "2\n" }, from);
  const now = g.commit({ [name]: "3\n" }, next);
  g.run(["config", "core.quotePath", "false"]);
  const conflict: Call = { op: "transition", row: row(next, now), prior: row(from, old) };
  assert.equal(deferred(g.repo, conflict, "non-utf8 git output").kind, "unknown");
  const call: Call = { op: "transition", row: row(base, tip), prior: row(base, head) };
  for (const [words, code] of [
    ["--batch-check", 0],
    ["--all", 0],
    ["--batch-check", 1],
  ] as const) {
    const body = `case " $* " in *" ${words}"*) cat >/dev/null; printf '\\377' ${code ? ">&2" : ""}; exit ${code};; esac`;
    deferred(g.repo, call, "non-utf8 git output", g.shim(`bytes${words}${code}`, body));
  }
});

void test("a git that times out defers instead of reporting missing objects", (t) => {
  const g = graph(t);
  const late = () => ({
    code: 124,
    stdoutBytes: new Uint8Array(),
    stdout: "",
    stderr: "",
    text: "",
  });
  const obs = new VersionObservation(late, g.root, SUBJECT);
  assert.deepEqual(
    attempt(() => obs.transition(g.row(g.base, g.head), g.base, g.head)),
    { defer: "git timed out" },
  );
});

type Range = readonly [string, string];
/** A random graph of edits, merges, amends and rebases over three small files. */
function history(repo: Repo, next: () => number) {
  type Files = Record<string, string>;
  type Node = { id: string; files: Files; parent: string };
  const edit = (files: Files): Files => {
    const name = pick(next, ["a", "b", "c"]);
    const lines = (files[name] ?? LINES).split("\n");
    lines[Math.floor(next() * 9)] = String(Math.floor(next() * 3));
    return { ...files, [name]: lines.join("\n") };
  };
  const nodes: Node[] = [];
  const add = (files: Files, ...parents: string[]): Node => {
    const id = repo.commit(files, ...parents);
    const node = { id, files, parent: parents[0] ?? id };
    nodes.push(node);
    return node;
  };
  add({ a: LINES, b: LINES, c: LINES });
  const twins: [Range, Range][] = [];
  for (let i = 0; i < 14; i++) {
    const parent = pick(next, nodes.slice(-6));
    const other = pick(next, nodes);
    const kind = next();
    const files = kind < 0.15 ? parent.files : edit(kind < 0.3 ? other.files : parent.files);
    if (kind > 0.75 && other !== parent) add(files, parent.id, other.id);
    else add(files, parent.id);
  }
  for (let i = 0; i < 5; i++) {
    const old = pick(next, nodes);
    const amended = add(next() < 0.8 ? old.files : edit(old.files), old.parent);
    twins.push([
      [old.parent, old.id],
      [amended.parent, amended.id],
    ]);
    // The same file added on a base and on its descendant, as a rebase writes it.
    const later = add(edit(old.files), old.id);
    const [left, right] = [old, later].map((n) => add({ ...n.files, d: "new\n" }, n.id));
    if (left && right)
      twins.push([
        [left.parent, left.id],
        [right.parent, right.id],
      ]);
  }
  return { nodes: nodes.map(({ id, parent }) => [parent, id] as const), twins };
}

void test("seeded commit graphs compare as in Python", (t) => {
  const next = random(4617);
  const total = Number(process.env.AO_L4B_GRAPH_COUNT ?? 2);
  const kinds = new Map<string, number>();
  for (let g = 0; g < total; g++) {
    const repo = repository(t);
    const { nodes, twins } = history(repo, next);
    const ids = nodes.map(([, id]) => id);
    repo.run(["tag", "-am", "x", "x", pick(next, ids)]);
    const odd = [repo.run(["rev-parse", "x"]), repo.blob("x"), "e".repeat(40)];
    const range = (): Range => {
      const [parent, id] = pick(next, nodes);
      return next() < 0.7 ? [parent, id] : [pick(next, ids), id];
    };
    const row = ([base, head]: Range): Row => ({
      base: next() < 0.06 ? pick(next, odd) : base,
      head: next() < 0.06 ? pick(next, odd) : head,
      run_id: "run",
      ...(next() < 0.5 ? { patch_id: pick(next, ["p", "q"]) } : {}),
    });
    const calls: Call[] = Array.from({ length: 30 }, () => {
      const [old, now] = next() < 0.5 ? pick(next, twins) : [range(), range()];
      const prior = row(old);
      const tip = pick(next, ids);
      if (next() < 0.4) prior.version_target = [pick(next, ["main", "old"]), tip, null];
      return {
        op: pick(next, ["transition", "preserves", "record", "record"] as const),
        row: row(now),
        prior,
        target:
          next() < 0.4 ? undefined : { tip, branch: "main", remote: pick(next, ["up", null]) },
        at: next() < 0.5 ? undefined : ["main", tip, null],
      };
    });
    for (const [i, answer] of answers(repo, calls, repo.env).entries()) {
      const { actual, expected } = answer;
      assert.deepEqual(actual, expected, JSON.stringify(calls[i]));
      const kind = expected?.kind ?? JSON.stringify(expected).slice(0, 8);
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    rmSync(repo.dir, { recursive: true, force: true });
  }
  for (const kind of ["identical", "patch-changed", "base-update-preserving-patch", "unknown"])
    assert.ok((kinds.get(kind) ?? 0) > 0, `${kind} ${JSON.stringify([...kinds])}`);
  t.diagnostic(JSON.stringify([...kinds]));
});

void test("base rewrite with allowRewrite matches Python across stacked, rollback, disjoint and error cases", (t) => {
  const repo = repository(t);
  const { commit } = repo;
  const root = commit({ a: LINES, p: "0\n", z: "0\n" });
  const parent1 = commit({ a: LINES, p: "1\n", z: "0\n" }, root);
  const parent2 = commit({ a: LINES, p: "2\n", z: "0\n" }, parent1);
  const child = commit({ a: LINES + "child\n", p: "2\n", z: "0\n" }, parent2);
  // Squash of parent + unrelated main change
  const squashed = commit({ a: LINES, p: "2\n", z: "1\n" }, root);
  const rebased = commit({ a: LINES + "child\n", p: "2\n", z: "1\n" }, squashed);
  const edited = commit({ a: LINES + "child!\n", p: "2\n", z: "1\n" }, squashed);
  // Overlapping conflict / modified tree on non-ancestor
  const overlapBase = commit({ a: "other\n", p: "2\n", z: "0\n" }, root);
  const overlapHead = commit({ a: LINES + "child\n", p: "2\n", z: "0\n" }, overlapBase);
  // 2-parent merge of parent (forward=True)
  const mainSide = commit({ a: LINES, p: "0\n", z: "2\n" }, root);
  const mergedBase = commit({ a: LINES, p: "2\n", z: "2\n" }, mainSide, parent2);
  const mergedChild = commit({ a: LINES + "child\n", p: "2\n", z: "2\n" }, mergedBase);
  // Rollback onto root (new.base < old.base)
  const rolledHead = commit({ a: LINES + "child\n", p: "0\n", z: "0\n" }, root);
  // Disjoint orphan base
  const orphanBase = commit({ a: LINES, p: "2\n", z: "0\n" });
  const orphanHead = commit({ a: LINES + "child\n", p: "2\n", z: "0\n" }, orphanBase);
  const row = (b: string, h: string, more: Row = {}): Row => ({ base: b, head: h, run_id: "r", ...more });
  const prior = row(parent2, child);
  const priorTargeted = row(parent2, child, { version_target: ["feat/parent", parent2, null] });
  const cases: [string, Call, string][] = [
    ["squash rewrite opt-in", { op: "record", row: row(squashed, rebased), prior, allowRewrite: true }, "base-rewrite-preserving-patch"],
    ["squash rewrite default", { op: "record", row: row(squashed, rebased), prior }, "patch-changed"],
    ["retarget squash opt-in", { op: "record", row: row(squashed, rebased), prior: priorTargeted, at: ["main", squashed, null], allowRewrite: true }, "base-rewrite-preserving-patch"],
    ["retarget squash default", { op: "record", row: row(squashed, rebased), prior: priorTargeted, at: ["main", squashed, null] }, "patch-changed"],
    ["retarget merge opt-in", { op: "record", row: row(mergedBase, mergedChild), prior: priorTargeted, at: ["main", mergedBase, null], allowRewrite: true }, "base-rewrite-preserving-patch"],
    ["retarget merge default", { op: "record", row: row(mergedBase, mergedChild), prior: priorTargeted, at: ["main", mergedBase, null] }, "patch-changed"],
    ["rollback", { op: "record", row: row(root, rolledHead), prior, allowRewrite: true }, "patch-changed"],
    ["disjoint", { op: "record", row: row(orphanBase, orphanHead), prior, allowRewrite: true }, "patch-changed"],
    ["overlap", { op: "record", row: row(overlapBase, overlapHead), prior, allowRewrite: true }, "patch-changed"],
    ["1-byte edit", { op: "record", row: row(squashed, edited), prior, allowRewrite: true }, "patch-changed"],
  ];
  for (const [name, call, expected] of cases) {
    assert.equal(agree(repo, call).kind, expected, name);
  }
  assert.equal(agree(repo, { op: "preserves", row: row(squashed, rebased), prior }), false);
  // Fail-closed rc=129 on --merge-base for non-ancestor base and git errors
  const on = (words: string, then: string) => `case " $* " in *"${words}"*) ${then};; esac`;
  const rc129 = agree(
    repo,
    { op: "record", row: row(squashed, rebased), prior, allowRewrite: true },
    repo.shim("no-merge-base", on("--merge-base=", "exit 129")),
  );
  assert.equal(rc129.error?.missing, "explicit merge-base replay");
  const missing = agree(repo, {
    op: "record",
    row: row(squashed, rebased),
    prior: row("a".repeat(40), child),
    allowRewrite: true,
  });
  assert.equal(missing.error?.missing, "reviewed commits");
  const errRev = agree(
    repo,
    { op: "record", row: row(squashed, rebased), prior, allowRewrite: true },
    repo.shim("ancestry-err", on(`--is-ancestor ${squashed} ${parent2}`, "exit 128")),
  );
  assert.equal(errRev.error?.missing, "base ancestry");
  const errCommon = agree(
    repo,
    { op: "record", row: row(squashed, rebased), prior, allowRewrite: true },
    repo.shim("common-err", on(`merge-base ${parent2} ${squashed}`, "exit 128")),
  );
  assert.equal(errCommon.error?.missing, "base ancestry");
});
