// Characterization only. A successful or blocked answer must stay native.
// A defer must leave the ledger and receipt alone, even in the known cases
// where Git already replayed. Count replay commands independently of the exit.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow, makeAdapter, runPy } from "./node-compositor-fixture.test.ts";

function recorded(ledger: string, before: string) {
  const receipt = join(dirname(ledger), "receipt");
  const contents = readFileSync(ledger, "utf8");
  assert.ok(contents.startsWith(before), "land-check changed existing ledger rows");
  const events = contents
    .slice(before.length)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const {
        ts: _ts,
        idempotency_key: _key,
        ...event
      } = JSON.parse(line) as Record<string, unknown>;
      return event;
    });
  return {
    receipt: existsSync(receipt)
      ? (JSON.parse(readFileSync(receipt, "utf8")) as unknown)
      : undefined,
    events,
  };
}

function fixture(t: TestContext, max = 100, options: object = {}) {
  const fx = setup(
    t,
    "- Review-options: " +
      JSON.stringify({ max_rounds: max, chain_automatic_merges: false, ...options }) +
      "\n",
  );
  const { git, repo, args, env, ledger } = fx;
  const at = (sha: string) => git("checkout", "-q", "--detach", sha);
  const review = (id: string, head: string, extra = {}, base = fx.base) => ({
    ...cleanRow(ref, base, head, id),
    ...extra,
  });
  function check(rows: object[], exit: number | string, replays = 0, base = fx.base) {
    const head = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    writeFileSync(
      repo + "/../forge",
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    const dir = dirname(ledger);
    const files = new Set(readdirSync(dir));
    let calls = 0;
    // Fixed Git graph. Reuse identical queries within each temporary object store,
    // counting all requested replays even when the same tree already exists.
    const cache = new Map<string, ReturnType<Exec>>();
    const invoke = () =>
      landCheckCmd(args, {
        cwd: repo,
        env,
        exec(request) {
          if (request.args.includes("merge-tree") || request.args.includes("--remerge-diff"))
            calls++;
          if (request.file !== "git" || request.input.length > 0) return spawnUtf8Exec(request);
          const key = JSON.stringify([request.cwd, request.args, request.env]);
          const previous = cache.get(key);
          if (previous) return previous;
          const result = spawnUtf8Exec(request);
          cache.set(key, result);
          return result;
        },
      });
    const answer = args.includes("--plan-ref") ? runWithoutPython(invoke) : invoke();

    if (answer.status === "defer") {
      assert.equal(readFileSync(ledger, "utf8"), before);
      assert.equal(existsSync(repo + "/../receipt"), false);
    } else {
      const actual = recorded(ledger, before);
      for (const name of readdirSync(dir)) {
        if (!files.has(name) && (name === "receipt" || name.startsWith("ledger.jsonl.")))
          rmSync(join(dir, name), { recursive: true, force: true });
      }
      writeFileSync(ledger, before);
      const py = runPy(args, repo, env);
      assert.deepEqual(
        { answer, ...actual },
        { answer: { status: "handled", ...py }, ...recorded(ledger, before) },
      );
    }
    assert.deepEqual(
      [answer.status === "handled" ? answer.exitCode : answer.reason, calls],
      [exit, replays],
    );
  }
  return { ...fx, at, review, check };
}

void test("A3: deletion carried to another base with one delta in 65 reviews", (t) => {
  const fx = fixture(t);
  const old = fx.commit("gone");
  fx.git("rm", "gone");
  fx.git("commit", "-qm", "delete");
  const deleted = fx.git("rev-parse", "HEAD");
  fx.at(old);
  const base = fx.commit("side");
  fx.git("cherry-pick", deleted);
  fx.check(
    Array.from({ length: 65 }, (_, i) =>
      fx.review(String(i), deleted, i === 0 ? { delta_from: old } : {}, old),
    ),
    0,
    132,
    base,
  );
});

void test("B1: 65 full reviews with resolutions", (t) => {
  const fx = fixture(t);
  fx.check(
    Array.from({ length: 65 }, (_, i) => fx.review(String(i), fx.head, { resolves: [] })),
    0,
  );
});
void test("B1: 16 full findings and 16 full fixes", (t) => {
  const fx = fixture(t);
  const fixed = fx.commit("fixed");
  const ids = Array.from({ length: 16 }, (_, i) => String(i));
  fx.check(
    [
      ...ids.map((id) => fx.review(id, fx.head, findings)),
      ...ids.map((id) => fx.review("fix" + id, fixed, { resolves: [id] })),
    ],
    0,
  );
});
void test("B7: 65 plan reviews including one delta", (t) => {
  const fx = fixture(t);
  fx.args.push("--plan-ref", "plan-x");
  const last = fx.commit("last");
  const live = {
    repo: "github.com/org/demo",
    target: ref,
    base: fx.base,
    head: last,
    base_ref: "main",
  };
  const adapter = makeAdapter(
    fx.repo + "/../adapter",
    "print(" + JSON.stringify(JSON.stringify(live)) + ")",
  );
  fx.args.splice(fx.args.indexOf("--forge-state"), 2, "--adapter", adapter);
  fx.args.push("--base", fx.base, "--head", last);
  fx.check(
    [
      {
        event: "implementation",
        repo: "demo",
        ref: "plan-x",
        role: "implementer",
        model: "alpha",
        base: fx.base,
        head: last,
      },
      ...Array.from({ length: 65 }, (_, i) => ({
        ...cleanRow("plan-x", fx.base, last, String(i)),
        ...(i === 64 ? { delta_from: fx.head } : {}),
      })),
    ],
    0,
  );
});

void test("B8: scoped author on a full fix beside a merge", (t) => {
  const fx = fixture(t);
  const h1 = fx.commit("a"),
    h2 = fx.commit("b"),
    h3 = fx.commit("c"),
    h4 = fx.commit("d");
  fx.at(fx.base);
  const side = fx.commit("side");
  fx.at(h4);
  fx.git("merge", "-q", "--no-ff", side, "-m", "merge");
  fx.check(
    [
      fx.review("M", fx.git("rev-parse", "HEAD"), { resolves: [] }),
      fx.review("A", h1, findings),
      fx.review("fA", h2, { resolves: ["A"] }),
      fx.review("B", h3, findings),
      fx.review("fB", h4, { resolves: ["B"] }),
      {
        event: "implementation",
        role: "implementer",
        repo: "demo",
        model: "alpha",
        ref,
        base: h3,
        head: h4,
      },
    ],
    "full review over delta history",
  );
});

for (const [old, deltas] of [
  [5, 5],
  [4, 8],
  [6, 6],
  [4, 7],
  [5, 6],
] as const)
  void test(`B3/B4: rebuild after ${old} findings with ${deltas} deltas`, (t) => {
    const fx = fixture(t, 40);
    const rows = Array.from({ length: old }, (_, i) =>
      fx.review("p" + String(i), fx.commit("old" + String(i)), findings),
    );
    fx.at(fx.base);
    const base = fx.commit("upstream");
    let head = fx.commit("new");
    rows.push(fx.review("full", head, {}, base));
    for (let i = 1; i <= deltas; i++) {
      const delta_from = head;
      head = fx.commit("new" + String(i));
      rows.push(
        fx.review(
          String(i),
          head,
          { delta_from, ...(i % 2 ? findings : { resolves: [String(i - 1)] }) },
          base,
        ),
      );
    }
    fx.check(rows, deltas % 2 ? "contained recovery target" : 0, deltas % 2 ? 0 : old, base);
  });

for (const [shape, n] of [
  ["alternating", 6],
  ["rolling", 6],
  ["first", 8],
  ["alternating", 31],
  ["clean start", 31],
] as const)
  void test(`B2/B9: ${shape} fixes in ${n} rounds`, { timeout: 180_000 }, (t) => {
    const fx = fixture(t);
    let head = fx.head;
    const cleanStart = shape === "clean start";
    const rows = [fx.review("0", head, cleanStart ? {} : findings)];
    for (let i = 1; i < n; i++) {
      const delta_from = head;
      head = fx.commit("file" + String(i));
      const fixes =
        shape === "rolling" || (shape === "first" ? i === 1 : i % 2 === (cleanStart ? 0 : 1));
      const found = shape === "rolling" ? i < n - 1 : shape !== "first" && !fixes;
      rows.push(
        fx.review(String(i), head, {
          delta_from,
          ...(fixes ? { resolves: [String(i - 1)] } : {}),
          ...(found ? findings : {}),
        }),
      );
    }
    fx.check(
      rows,
      cleanStart ? 0 : n === 31 ? "contained recovery target" : shape === "rolling" ? 3 : 0,
    );
  });

// F8 changes a distinct file per follow-up. F9 repeatedly edits the same file.
for (const [fixes, deltas, files] of [
  [3, 2, 1],
  [3, 3, 1],
  [2, 5, 1],
  [2, 6, 1],
  [5, 6, 24],
  [3, 5, 28],
  [1, 2, 55],
  [1, 1, 85],
] as const)
  for (const alternate of files === 1 ? [true, false] : [true])
    void test(`B5/B6: ${fixes + deltas + 2} reviews, ${files} shared files, alternating=${String(alternate)}`, (t) => {
      const fx = fixture(t, 40);
      const write = (file: string, text: string) =>
        writeFileSync(fx.repo + "/" + file, text + "\n");
      function shared(first: string, last: string) {
        const middle = Array.from({ length: 20 }, (_, i) => "l" + String(i));
        for (let i = 0; i < files; i++) write("b" + String(i), [first, ...middle, last].join("\n"));
      }
      function save(label: string) {
        fx.git("add", "-A");
        fx.git("commit", "-qm", label);
        return fx.git("rev-parse", "HEAD");
      }
      fx.at(fx.base);
      shared("top", "bot");
      const old = save("seed");
      shared("top", "BR");
      write("a", "v0");
      let head = save("feat");
      const picks = [head];
      const rows = [fx.review("p0", head, findings, old)];
      for (let i = 1; i <= fixes; i++) {
        write(files === 1 && i > 1 ? "z" + String(i) : "a", "v" + String(i));
        head = save("fix" + String(i));
        picks.push(head);
        const finding =
          files === 1 ? { result: "findings", finding_classes: { "follow-up": 1 } } : findings;
        rows.push(
          fx.review(
            "p" + String(i),
            head,
            { resolves: ["p" + String(i - 1)], ...(i < fixes ? finding : {}) },
            old,
          ),
        );
      }
      fx.at(old);
      shared("UP", "bot");
      const base = save("up");
      fx.git("cherry-pick", ...picks);
      head = fx.git("rev-parse", "HEAD");
      rows.push(fx.review("full", head, {}, base));
      for (let i = 1; i <= deltas; i++) {
        const delta_from = head;
        head = fx.commit("new" + String(i));
        const extra =
          i % 2 === 0 ? { resolves: ["d" + String(i - 1)] } : i < deltas ? findings : {};
        rows.push(
          fx.review("d" + String(i), head, { delta_from, ...(alternate ? extra : {}) }, base),
        );
      }
      fx.check(rows, 0, files === 1 ? 1 : fixes, base);
    });

// Review topology of the fifteen late deferrals. A deletion forces a real
// replay across bases without depending on any private patch or identifier.
void test("cross-base findings followed by full reviews", (t) => {
  const fx = fixture(t, 20);
  const old = fx.commit("gone");
  fx.git("rm", "gone");
  fx.git("commit", "-qm", "delete");
  const first = fx.git("rev-parse", "HEAD");
  const second = fx.commit("change");
  const third = fx.commit("more");
  fx.at(old);
  const up = fx.commit("up");
  fx.git("cherry-pick", first);
  const rebased = fx.git("rev-parse", "HEAD");
  const next = fx.commit("next");
  const later = fx.commit("later");
  fx.at(up);
  const lastBase = fx.commit("up2");
  fx.git("cherry-pick", first);
  const final = fx.git("rev-parse", "HEAD");
  fx.git("cherry-pick", next);
  const carried = fx.git("rev-parse", "HEAD");

  const regression = { result: "regression", finding_classes: { "regression-vs-base": 1 } };
  const range = (base: string, head: string, extra = {}) => ({ base, head, extra });
  const original = range(old, first, findings);
  const delta = range(old, second, { ...findings, delta_from: first });
  const blocked = range(up, rebased, findings);
  const clean = range(up, rebased);
  const resolved = range(up, next, { delta_from: rebased, resolves: ["1"] });
  const laterClean = range(up, later);
  const last = range(lastBase, final);
  // Two pairs have identical row shapes. Keep the sample order for comparison.
  const cases = [
    [3, 7, [original, delta, blocked, blocked]],
    [3, 7, [original, delta, blocked]],
    [3, 7, [original, delta, blocked]],
    [3, 8, [original, range(up, rebased, regression), resolved, last]],
    [3, 9, [original, delta, range(old, third, { ...findings, delta_from: second }), clean]],
    [
      3,
      10,
      [original, blocked, range(up, next, { ...findings, delta_from: rebased }), laterClean, last],
    ],
    [3, 7, [original, delta, clean]],
    [3, 8, [original, blocked, resolved, last]],
    [
      0,
      2,
      [original, blocked, range(up, next, { ...regression, delta_from: rebased }), laterClean],
    ],
    [3, 12, [original, delta, blocked, range(lastBase, final, findings)]],
    [3, 9, [original, range(old, second, { ...regression, delta_from: first }), delta, clean]],
    [
      3,
      2,
      [original, range(old, second, { delta_from: first }), blocked, range(up, next, findings)],
    ],
    [0, 4, [original, delta, blocked, laterClean]],
    [3, 7, [original, delta, clean]],
  ] as const;
  function check(history: readonly ReturnType<typeof range>[], count: number, code: number) {
    const target = history.at(-1);
    assert.ok(target);
    // Each comparison starts without the previous Python hold or receipt.
    const dir = dirname(fx.ledger);
    for (const file of readdirSync(dir))
      if (file.startsWith("ledger.jsonl.") || file === "receipt")
        rmSync(join(dir, file), { recursive: true, force: true });
    fx.at(target.head);
    fx.check(
      history.map(({ base, head, extra }, i) => fx.review(String(i), head, extra, base)),
      code,
      count,
      target.base,
    );
  }
  for (const [code, count, history] of cases) check(history, count, code);
  check(
    [original, clean, range(up, next, { delta_from: rebased }), range(lastBase, carried)],
    6,
    0,
  );
});
type Row = Record<string, unknown>;
let state = 0;
const next = () => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2 ** 32;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;

type Fixture = ReturnType<typeof fixture>;

/** Four random steps on the branch: a commit, an empty commit, a side branch or a rebase. */
function graph({ git, commit, base, head }: Fixture) {
  const now = () => git("rev-parse", "HEAD");
  const at = (sha: string) => git("checkout", "-q", "--detach", sha);
  const [shas, bases] = [[head], [base]];
  const fork = (step: number) => {
    const here = now();
    at(pick([...bases, ...shas]));
    const side = commit("s" + String(step));
    at(here);
    if (next() < 0.8) git("merge", "-q", "--no-ff", side, "-m", "merge");
    else shas.push(side);
  };
  const rebase = () => {
    const old = base + ".." + now();
    const picks = git("rev-list", "--reverse", "--no-merges", old).split("\n");
    at(base);
    bases.push(commit("upstream"));
    git("cherry-pick", "--allow-empty", "--keep-redundant-commits", ...picks);
  };
  for (let step = 0; step < 4; step++) {
    const kind = next();
    if (kind < 0.55) commit("f" + String(step));
    else if (kind < 0.65) git("commit", "-q", "--allow-empty", "-m", "empty");
    else if (kind < 0.85) fork(step);
    else if (bases.length === 1) rebase();
    shas.push(now());
  }
  return { shas, bases, target: bases.at(-1) ?? base, tip: now() };
}
type Graph = ReturnType<typeof graph>;

function generatedRange(g: Graph, last: boolean) {
  const [near, landing] = [next() < 0.85, last && next() < 0.85];
  const base = landing ? g.target : near ? pick(g.bases) : pick([...g.bases, ...g.shas]);
  const head = last && next() < 0.85 ? g.tip : pick(g.shas);
  return { base: base === head ? (g.bases[0] ?? base) : base, head };
}
function generatedReview(g: Graph, rows: readonly Row[], last: boolean): Row {
  const { base, head } = generatedRange(g, last);
  const row: Row = cleanRow(ref, base, head, "run" + String(rows.length));
  if (next() < 0.45) {
    const kind = pick(["false-pass", "false-pass", "follow-up", "regression-vs-base"]);
    Object.assign(row, { result: "findings", finding_classes: { [kind]: 1 } });
  }
  if (rows.length > 0 && next() < 0.7) {
    const prior = pick(rows);
    row["delta_from"] = next() < 0.85 ? prior["head"] : pick(g.shas);
    if (next() < 0.8) row["base"] = prior["base"];
  }
  if (rows.length > 0 && next() < 0.6)
    row["resolves"] = rows.filter(() => next() < 0.6).map((r) => r["run_id"]);
  if (next() < 0.1) row["role"] = pick(["reviewer", "implementer"]);
  if (next() < 0.1) Object.assign(row, { model: "alpha", implementer: "alpha" });
  return row;
}
function generatedLedger(g: Graph): Row[] {
  const rows: Row[] = [];
  const count = 2 + Math.floor(next() * 5);
  while (rows.length < count) rows.push(generatedReview(g, rows, rows.length === count - 1));
  const { base, head } = pick(rows);
  const author = { event: "implementation", role: "implementer", repo: "demo", ref, base, head };
  // No receipt, one author, or two receipts that disagree.
  const models = [...pick([[], [], [], ["alpha"], ["alpha", "beta"]])];
  // land-check still defers under the lock on a conflict beside findings without any delta.
  if (rows.every((row) => row["delta_from"] === undefined)) models.splice(1);
  return [...models.map((model) => ({ ...author, model })), ...rows];
}

// Reset the original linear congruential generator at the start of each excluded
// history. Replaying these states avoids generating hundreds of unrelated repos.
for (const [seed, index, start, reason, replays] of [
  [618, 0, 618, "conflicting scope on a contributing range", 2],
  [618, 9, 1560759616, "full review over delta history", 1],
  [618, 10, 1125867660, "full review over delta history", 2],
  [618, 21, 2732111331, "conflicting scope on a contributing range", 1],
  [3429, 52, 3747834222, "conflicting scope on a contributing range", 2],
  [34290, 61, 2426896419, "multiple delta destinations", 2],
  [34290, 72, 87545398, "full review over delta history", 2],
  [34290, 80, 1793031276, "cross-base delta", 3],
  [34290, 106, 3512747268, "cross-base delta", 1],
  [34290, 196, 2337144830, "cross-base delta", 3],
  [34290, 237, 1143095951, "conflicting scope on a contributing range", 2],
  [34290, 240, 3553957015, "conflicting scope on a carried review", 2],
  [34290, 255, 4158594596, "conflicting scope on a contributing range", 2],
  [34291, 3, 4285855231, "conflicting scope on a contributing range", 3],
  [34291, 24, 3708992676, "conflicting scope on a contributing range", 2],
  [34291, 34, 3850844856, "conflicting scope on a contributing range", 3],
  [34291, 52, 1787287664, "conflicting scope on a contributing range", 2],
  [34291, 60, 2770912140, "conflicting scope on a contributing range", 2],
  [34291, 207, 2817047821, "conflicting scope on a carried review", 3],
  [34291, 230, 3544228182, "cross-base delta", 2],
] as const)
  void test(`generated replay exclusion ${seed}/${index}`, (t) => {
    state = start;
    const options = {
      max_rounds: pick([2, 6, 6]),
      chain_automatic_merges: next() < 0.3,
      block_followups_before_cap: next() < 0.5,
      ...(next() < 0.4 ? { text_only_paths: ["f1", "f2", "f3"] } : {}),
    };
    const fx = fixture(t, 6, options);
    const g = graph(fx);
    fx.check(generatedLedger(g), reason, replays, g.target);
  });
