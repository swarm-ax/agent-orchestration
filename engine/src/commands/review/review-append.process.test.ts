// Differential tests for inheritedRef and appendedReview against Python's
// orch_gate_identity_refs.inherited_ref, orch_review_rounds._append_review, and
// orch_review_cap.decide across every legacy row shape and sibling consumer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import {
  appendedReview,
  capTurn,
  inheritedRef,
  nodeCapDecideHooks,
  reviewWriter,
  type CapTurn,
  type DecideHooks,
  type Row,
} from "./entry.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const TEMP_ROOT = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-review-append-diff-")));
const HOME_DIR = join(TEMP_ROOT, "home");
const CODEX_HOME = join(HOME_DIR, ".codex");
const CLAUDE_CONFIG_DIR = join(HOME_DIR, ".claude");
const XDG_CONFIG_HOME = join(HOME_DIR, ".config");
const XDG_STATE_HOME = join(HOME_DIR, ".local", "state");
const XDG_CACHE_HOME = join(HOME_DIR, ".cache");
for (const dir of [
  HOME_DIR,
  CODEX_HOME,
  CLAUDE_CONFIG_DIR,
  XDG_CONFIG_HOME,
  XDG_STATE_HOME,
  XDG_CACHE_HOME,
])
  mkdirSync(dir, { recursive: true });
after(() => rmSync(TEMP_ROOT, { recursive: true, force: true }));

const CHILD_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: HOME_DIR,
  CODEX_HOME,
  CLAUDE_CONFIG_DIR,
  XDG_CONFIG_HOME,
  XDG_STATE_HOME,
  XDG_CACHE_HOME,
  AO_NO_DAEMON: "1",
  AO_HOST_ID: "host-diff-1",
  PYTHONIOENCODING: "utf-8",
};

const [NOW, A, B, C, KEY_1, KEY_2] = [
  "2026-01-01T12:30:45",
  "a".repeat(40),
  "b".repeat(40),
  "c".repeat(40),
  "1".repeat(32),
  "2".repeat(32),
];

function runPython<T>(script: string, input: unknown): T {
  const result = spawnSync("python3", ["-c", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: CHILD_ENV,
    input: JSON.stringify(input),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as T;
}

const PY_INHERITED = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
print(json.dumps([core._refs.inherited_ref(core, row) for row in json.load(sys.stdin)]))
`;

const refRow = (ref: unknown, repo: unknown = "x"): Row => ({ ref, repo });

const EDGE_ROWS: readonly (readonly [string, Row])[] = [
  // Legacy rows without ref_identity
  ["plain local", refRow("main")],
  ["branch with slash", refRow("feat/add-port")],
  ["single char", refRow("a")],
  ["dotted local", refRow("v1.2.3")],
  ["repo absent", { ref: "feat/x" }],
  ["repo null", refRow("feat/x", null)],
  ["repo empty string", refRow("feat/x", "")],
  ["repo zero", refRow("feat/x", 0)],
  ["repo false", refRow("feat/x", false)],
  // Short claims (_SHORT) and near-misses
  ["short bare number", refRow("12")],
  ["short zero", refRow("0")],
  ["short hash number", refRow("#12")],
  ["short pr-dash", refRow("PR-12")],
  ["short pr-underscore", refRow("pr_007")],
  ["short pr-space", refRow("Pr 9")],
  ["short pr-mixed-seps", refRow("PR--__  #42")],
  ["near-short no sep", refRow("pr12")],
  ["near-short trailing alpha", refRow("pr-12a")],
  ["near-short trailing dash", refRow("pr-")],
  ["near-short leading space", refRow(" 12")],
  ["near-short trailing space", refRow("12 ")],
  ["near-short trailing newline", refRow("12\n")],
  ["near-short tab sep", refRow("pr\t12")],
  ["near-short nbsp sep", refRow("pr\u00a012")],
  ["near-short unicode digits", refRow("\u0661\u0662")],
  // URL, # and https?:- claims
  ["github pr url", refRow("https://github.com/o/r/pull/1")],
  ["gitlab mr url", refRow("https://gitlab.com/g/p/-/merge_requests/5")],
  ["non-route url", refRow("https://example.com/path")],
  ["malformed ipv6 url", refRow("http://[::1")],
  ["bare scheme sep", refRow("://")],
  ["padded url", refRow(" https://github.com/o/r/pull/1 ")],
  ["path containing url", refRow("/tmp/http://example.com/a")],
  ["repo hash item", refRow("o/r#1")],
  ["repo git hash item", refRow("github.com/o/r.git#42")],
  ["bare hash", refRow("#")],
  ["hash non-item", refRow("foo# ")],
  ["path with hash", refRow("/abs/path/#1")],
  ["http-dash", refRow("http:-")],
  ["https-dash upper", refRow("HTTPS:-foo")],
  ["http-long-s-dash", refRow("http\u017f:-bar")],
  ["http-dash multiline", refRow("http:-\nsecond")],
  ["near http-dash leading space", refRow(" http:-foo")],
  ["near http-dash leading newline", refRow("\nhttp:-foo")],
  ["near ftp-dash", refRow("ftp:-foo")],
  ["near https colon", refRow("https:")],
  // 64 Unicode code-point boundary
  ["63 ascii chars", refRow("a".repeat(63))],
  ["64 ascii chars", refRow("a".repeat(64))],
  ["65 ascii chars", refRow("a".repeat(65))],
  ["32 astral chars (64 utf-16 units)", refRow("😀".repeat(32))],
  ["64 astral chars (128 utf-16 units)", refRow("😀".repeat(64))],
  ["65 astral chars", refRow("😀".repeat(65))],
  ["62 ascii + 2 astral (64 code points)", refRow("a".repeat(62) + "😀😀")],
  ["32 combining pairs (64 code points)", refRow("e\u0301".repeat(32))],
  ["64-code-point path (checked before strip)", refRow("/" + "a".repeat(63))],
  ["65-code-point path (stripped to 64)", refRow("/" + "a".repeat(64))],
  // Local path stripping (_local_identity)
  ["unix abs path", refRow("/abs/path/item")],
  ["unix abs trailing slashes", refRow("/abs/path/item///")],
  ["unix root slash", refRow("/")],
  ["mixed slashes only", refRow("///\\\\")],
  ["tilde path", refRow("~/rel/item")],
  ["bare tilde", refRow("~")],
  ["tilde trailing slash", refRow("~/")],
  ["backslash unc path", refRow("\\\\unc\\share\\item\\")],
  ["bare backslash", refRow("\\")],
  ["dot slash path", refRow("./sub/item")],
  ["dot slash only", refRow("./")],
  ["dotdot slash path", refRow("../parent/item/")],
  ["dotdot slash only", refRow("../")],
  ["windows drive backslash", refRow("C:\\dir\\item")],
  ["windows drive forward slash", refRow("c:/dir/item/")],
  ["windows drive root", refRow("Z:\\")],
  ["non-stripped dot backslash", refRow(".\\sub\\item")],
  ["non-stripped dotdot backslash", refRow("..\\parent\\item")],
  ["non-stripped digit drive", refRow("1:\\dir\\item")],
  ["non-stripped drive without slash", refRow("C:item")],
  ["non-stripped triple dot", refRow(".../foo")],
  ["non-stripped relative trailing slash", refRow("a/b/c/")],
  ["path with trailing newline", refRow("/a/b/\n")],
  ["path with newline before trailing slash", refRow("/a/b\n/")],
  ["rel path with newlines", refRow("./a\nb/c\n")],
  // Non-canonical whitespace & control chars
  ["spaces only", refRow("   ")],
  ["tabs and newlines", refRow("\tfeat/branch\n")],
  ["crlf middle", refRow("foo\r\nbar")],
  ["nul byte", refRow("foo\u0000bar")],
  ["path with control chars", refRow("/abs/\u0001ctrl\t/")],
  ["leading space before slash", refRow("  /abs/path")],
  // Existing ref_identity preserved verbatim
  ["existing local ref_identity", { ref: "PR-12", ref_identity: { version: 1, kind: "local" } }],
  ["existing null ref_identity", { ref: "main", ref_identity: null }],
  ["existing empty string ref_identity", { ref: "main", ref_identity: "" }],
  ["existing malformed number ref_identity", { ref: "main", ref_identity: 42 }],
  ["existing false ref_identity", { ref: "", ref_identity: false }],
  // Malformed rows
  ["empty row", {}],
  ["empty string ref", refRow("")],
  ["null ref", refRow(null)],
  ["number ref", refRow(7)],
  ["bool ref", refRow(true)],
  ["array ref", refRow(["main"])],
  ["object ref", refRow({ name: "main" })],
];

void test("inheritedRef matches Python inherited_ref on every edge shape and property corpus", () => {
  const fuzzRefArb = fc.oneof(
    fc.constantFrom("", "main", "PR-12", "12", "#7", "o/r#1", "http:-x", "http\u017f:-x", "/a/b/"),
    fc.string({ minLength: 0, maxLength: 70 }),
    fc
      .tuple(
        fc.constantFrom("/", "~/", "\\", "./", "../", "C:\\", "c:/", "  /", "pr-", "PR ", "http:-"),
        fc.string({ minLength: 0, maxLength: 66 }),
        fc.constantFrom("", "/", "\\", "//\\", "\n", "#1", "://x"),
      )
      .map(([prefix, mid, suffix]) => `${prefix}${mid}${suffix}`),
    fc
      .integer({ min: 30, max: 66 })
      .chain((len) => fc.constantFrom("a", "😀", "e\u0301", "/").map((unit) => unit.repeat(len))),
  );
  const fuzzRowArb: fc.Arbitrary<Row> = fc.oneof(
    fc.record({
      ref: fc.oneof(fuzzRefArb, fc.constant(null), fc.integer({ min: -5, max: 5 }), fc.boolean()),
      repo: fc.oneof(fc.constantFrom("x", "", null, 0, false), fc.string({ maxLength: 12 })),
    }),
    fc.record({ ref: fuzzRefArb }),
    fc.record({
      ref: fuzzRefArb,
      ref_identity: fc.constantFrom(null, { version: 1, kind: "kept" }, "malformed"),
    }),
  );
  const rows: readonly Row[] = [
    ...EDGE_ROWS.map(([, row]) => row),
    ...fc.sample(fuzzRowArb, { seed: 617_901, numRuns: 250 }),
  ];
  const pyResults = runPython<unknown[]>(PY_INHERITED, rows);

  for (const [index, row] of rows.entries()) {
    const label = index < EDGE_ROWS.length ? EDGE_ROWS[index]?.[0] : `fuzz#${index}`;
    const got = inheritedRef(row);
    assert.deepEqual(got, pyResults[index], `case ${label}: ${JSON.stringify(row)}`);
    if (typeof got === "object" && got !== null && !Array.isArray(got))
      assert.deepEqual(
        Object.keys(got),
        Object.keys(pyResults[index] as Record<string, unknown>),
        `key order for ${label}`,
      );
  }
});

const PY_APPEND_TRACE = String.raw`
import datetime, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
rounds = core._sibling_module("orch_review_rounds")
store = core._sibling_module("orch_store")
core._ledger.installed_skill_version = lambda: "1.2.3"

out = []
for case in json.load(sys.stdin):
    keys = list(case["keys"])
    store.uuid = types.SimpleNamespace(uuid4=lambda: types.SimpleNamespace(hex=keys.pop(0)))
    now = datetime.datetime.fromisoformat(case["now"])
    eff = dict(case["effective"])
    rounds._append_review(
        core, case["path"], eff, dict(case["previous"]), list(case["added"]), now
    )
    out.append(eff)
print(json.dumps(out))
`;

void test("appendedReview + reviewWriter matches Python on independent ledger copies (including negative control)", () => {
  const prevRow = (ref: string): Row => ({
    event: "review-round",
    run_id: "r1",
    repo: "x",
    ref,
    ts: "2025-01-01T00:00:00",
  });
  const effRow = (ref: string, result: string): Row => ({
    event: "review-round",
    run_id: "r1",
    repo: "x",
    ref,
    result,
  });
  const cases = [
    ["legacy short claim repeated turn", "PR-12", "findings", ["r0"]],
    ["legacy 64-astral-code-point ref repeated turn", "😀".repeat(64), "clean", []],
    ["legacy 32-astral-code-point ref repeated turn", "😀".repeat(32), "clean", []],
    ["legacy local path stripped repeated turn", "/abs/work/feat/", "clean", []],
    ["negative control: first turn does not inherit ref_identity", "PR-12", "clean", null],
  ] as const;

  const pyInputs = cases.map(([name, ref, result, added], index) => {
    const pyDir = join(TEMP_ROOT, `append-py-${index}`);
    const tsDir = join(TEMP_ROOT, `append-ts-${index}`);
    mkdirSync(pyDir, { recursive: true });
    mkdirSync(tsDir, { recursive: true });
    const previous = added === null ? {} : prevRow(ref);
    const seed = added === null ? "" : JSON.stringify(previous) + "\n";
    const pyPath = join(pyDir, "ledger.jsonl");
    const tsPath = join(tsDir, "ledger.jsonl");
    writeFileSync(pyPath, seed);
    writeFileSync(tsPath, seed);
    return {
      name,
      path: pyPath,
      tsPath,
      effective: effRow(ref, result),
      previous,
      added: added ?? [],
      now: NOW,
      keys: [KEY_1, KEY_2],
    };
  });

  const pyEffective = runPython<Row[]>(PY_APPEND_TRACE, pyInputs);
  for (const [index, entry] of pyInputs.entries()) {
    const { effective, row } = appendedReview(entry.effective, entry.previous, entry.added, NOW);
    const keys = [...entry.keys];
    const writer = reviewWriter(
      entry.tsPath,
      { map: new Map(), text: "" },
      { env: CHILD_ENV, skillVersion: "1.2.3", key: () => keys.shift() ?? KEY_2, durable: false },
    );
    assert.equal(
      writer(row, () => undefined),
      undefined,
      entry.name,
    );
    assert.deepEqual(effective, pyEffective[index], `effective row for ${entry.name}`);
    assert.equal(
      readFileSync(entry.tsPath, "utf8"),
      readFileSync(entry.path, "utf8"),
      `ledger bytes for ${entry.name}`,
    );
    if (Object.keys(entry.previous).length === 0)
      assert.equal(Object.hasOwn(effective, "ref_identity"), false, "negative control");
  }
});

const PY_CAP_DECIDE = String.raw`
import contextlib, datetime, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
cap = core._sibling_module("orch_review_cap")
correction = core._sibling_module("orch_review_correction")
cap_update = core._sibling_module("orch_cap_update")
router = core._sibling_module("orch_identity_shadow_router")
report = core._sibling_module("orch_review_cap_report")

out = []
for case in json.load(sys.stdin):
    appended = []
    cap.refresh_locked_scope = lambda _core: None
    cap.history = lambda _core, _path, _repo, _ref, _assets, snapshots=None: (
        list(case["rounds"]), dict(case["decision"]), {}
    )
    correction.policy = lambda _core, _a, _root, _assets, opts: dict(opts)
    router.observe_decision = lambda *_args, **_kwargs: None
    cap_update.pin_range = lambda *_args, **_kwargs: tuple(case["pin"])
    cap.redesign_rounds = lambda *_args, **_kwargs: []
    core._append_ledger = lambda _path, row: appended.append(dict(row))
    report.report_cap_decision = lambda *_args, **_kwargs: None
    cap.report_cap_decision = lambda *_args, **_kwargs: None
    ns = types.SimpleNamespace(
        text_only=False, brief=False, self_review=False, run_id=None,
        close_and_redesign=case["close"], base=case["base"], head=case["head"],
        repo=None, repo_dir=None, repo_name=None, assets=None, catalog=None, ledger=None,
        ref=case["ref"],
    )
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cap.decide(
            core, ns, "", "x", case["ref"], case["path"], {}, case["options"],
            datetime.datetime.fromisoformat(case["now"]), (),
        )
    out.append({"rc": rc, "out": buf.getvalue(), "appended": appended})
print(json.dumps(out))
`;

void test("sibling capTurn (closing, pinned range move, and negative control) matches Python decide", () => {
  const options: Row = { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" };
  const rounds: readonly Row[] = ["r1", "r2", "r3"].map((run_id) => ({
    event: "review-round",
    run_id,
    repo: "x",
    ref: "PR-12",
    result: "findings",
  }));
  const capRow = (ref: string): Row => ({
    event: "review-cap",
    repo: "x",
    ref,
    decision: "final-review",
    base: A,
    head: B,
  });
  const capCases = [
    {
      name: "closing legacy short-claim decision",
      ref: "PR-12",
      close: true,
      base: null,
      head: null,
      decision: capRow("PR-12"),
      pin: [A, B] as const,
    },
    {
      name: "closing legacy local-path decision",
      ref: "/tmp/work/item/",
      close: true,
      base: null,
      head: null,
      decision: capRow("/tmp/work/item/"),
      pin: [A, B] as const,
    },
    {
      name: "pinned range move on legacy 64-code-point decision",
      ref: "😀".repeat(64),
      close: false,
      base: C,
      head: null,
      decision: capRow("😀".repeat(64)),
      pin: [C, B] as const,
    },
    {
      name: "negative control: initial close-and-redesign without prior decision",
      ref: "PR-12",
      close: true,
      base: null,
      head: null,
      decision: {},
      pin: [A, B] as const,
    },
  ];

  const pyInputs = capCases.map((item, index) => {
    const dir = join(TEMP_ROOT, `cap-py-${index}`);
    mkdirSync(dir, { recursive: true });
    return { ...item, rounds, options, now: NOW, path: join(dir, "ledger.jsonl") };
  });
  const pyOut = runPython<{ rc: number; out: string; appended: Row[] }[]>(PY_CAP_DECIDE, pyInputs);

  for (const [index, item] of capCases.entries()) {
    const appended: Row[] = [];
    const lines: string[] = [];
    const turn: CapTurn = {
      a: {
        ref: item.ref,
        cap: true,
        close_and_redesign: item.close,
        base: item.base,
        head: item.head,
      },
      root: "",
      repo: "x",
      ref: item.ref,
      path: join(TEMP_ROOT, `cap-ts-${index}`, "ledger.jsonl"),
      assets: { map: new Map(), text: "" },
      options,
      now: NOW,
      out: {
        print: (line) => void lines.push(line),
        write: (change) => change(),
        commit: () => undefined,
      },
    };
    const hooks: DecideHooks = {
      lock: (work) => work(),
      refreshScope: () => undefined,
      history: () => ({ rounds, decision: item.decision, final: {}, snapshots: [] }),
      correctionPolicy: (opts) => opts,
      observeDecision: () => undefined,
      patchHold: () => undefined,
      updatedRangeAction: () => "",
      replayCycle: () => {
        throw new Error("unused");
      },
      projectCap: () => "",
      rangeImplementer: () => "",
      pinRange: () => item.pin,
      redesignRounds: () => [],
      cycleId: () => "cycle-1",
      append: (row, ready) => {
        ready();
        appended.push(row);
      },
    };
    const rc = capTurn(turn, hooks);
    assert.equal(rc, pyOut[index]?.rc, item.name);
    assert.deepEqual(appended, pyOut[index]?.appended, `appended cap row for ${item.name}`);
    if (Object.keys(item.decision).length === 0) {
      const first = appended[0];
      assert.ok(first !== undefined, "negative control wrote cap row");
      assert.equal(Object.hasOwn(first, "ref_identity"), false, "negative control");
    }
  }
});

void test("sibling nodeCapDecideHooks precheck does not defer on legacy non-safeRef decisions", () => {
  const dir = join(TEMP_ROOT, "node-cap-precheck");
  mkdirSync(dir, { recursive: true });
  for (const [index, ref] of ["PR-12", "/abs/work/item/", "😀".repeat(64)].entries()) {
    const ledger = join(dir, `ledger-${index}.jsonl`);
    writeFileSync(
      ledger,
      JSON.stringify({
        event: "review-cap",
        repo: "x",
        ref,
        decision: "final-review",
        base: A,
        head: B,
        ts: NOW,
      }) + "\n",
    );
    const turn: CapTurn = {
      a: { ref, cap: true, close_and_redesign: true },
      root: dir,
      repo: "x",
      ref,
      path: ledger,
      assets: { map: new Map(), text: "" },
      options: { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" },
      now: NOW,
      out: { print: () => undefined, write: (change) => change(), commit: () => undefined },
    };
    const hooks = nodeCapDecideHooks(turn, { cwd: dir, env: CHILD_ENV, print: () => undefined });
    const seen = hooks.history();
    assert.equal(seen.decision.ref, ref);
  }
});
