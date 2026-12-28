import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { planReadyCommand } from "./ctx-cli-plan.ts";
import { stripUrlCredentials } from "./plan-catalog/ref-credentials.ts";

const orch = fileURLToPath(
  new URL("../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);

type Shape = { ready: { id: string; height: number }[]; pending: unknown[] };

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-pauses-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "assets.yaml"), "", "utf8");
  return root;
}

function python(
  root: string,
  file: string,
): { status: number | null; shape?: Shape; json: string } {
  const result = spawnSync(
    "python3",
    ["-I", orch, "item", "ready", file, "--assets", join(root, "assets.yaml"), "--json"],
    { encoding: "utf8", env: { ...process.env, _AO_HANDED_OFF: "1" } },
  );
  if (result.status !== 0) return { status: result.status, json: "" };
  const data = (JSON.parse(result.stdout) as { data: Shape }).data;
  const ready = data.ready.map(({ id, height }) => ({ id, height }));
  return { status: 0, shape: { ready, pending: data.pending }, json: result.stdout };
}

async function typescript(file: string, prefixesJson?: string): Promise<Shape | "error"> {
  const options = { file, json: true, "state-prefixes-json": prefixesJson };
  try {
    const out = JSON.parse(await planReadyCommand(options)) as Shape;
    return { ready: out.ready.map(({ id, height }) => ({ id, height })), pending: out.pending };
  } catch {
    return "error";
  }
}

const rows = [
  ["a", "pending", "acme/app#5"],
  ["b", "pending", "#6"],
  ["c", "pending", "[#7](https://github.com/acme/app/pull/7)"],
  ["d", "pending", "github.com/acme/app#8"],
  ["e", "pending", "other/lib #9"],
  ["f", "pending", ""],
  ["g", "pending", "https://tok@github.com/acme/app/issues/10?token=x"],
  ["h", "pending", "acme/app#11, acme/app#12"],
];

function plan(root: string, name: string, before: string[], body = rows, after: string[] = []) {
  const file = join(root, `${name}.md`);
  const table = body.map(([id, state, ref]) => `| ${id} | ${id} | ${state} | no |  | ${ref} |`);
  const lines = [
    "# Plan",
    "## Current state",
    ...before,
    "| ID | Item | State | Needs owner | After | PR / issue |",
    "| --- | --- | --- | --- | --- | --- |",
    ...table,
    ...after,
    "",
  ];
  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

const pause = (records: Record<string, string>) =>
  `<!-- orch:paused ${JSON.stringify(records)} -->`;

void test("plan ready matches Python for active, fenced and scoped pause records", async (t) => {
  const root = temporary(t);
  const repo = "Repo: acme/app";
  const cases: [string, string[], string[]?][] = [
    ["none", [repo]],
    ["plan", [repo, pause({ plan: "x" })]],
    ["item", [repo, pause({ "item b": "x" })]],
    ["ref-qualified", [repo, pause({ "ref acme/app#5": "x" })]],
    ["ref-upper", [repo, pause({ "ref ACME/App#5": "x" })]],
    ["ref-bare-repo", [repo, pause({ "ref #6": "x" })]],
    ["ref-bare-no-repo", [pause({ "ref #6": "x" })]],
    ["ref-link", [repo, pause({ "ref https://github.com/acme/app/pull/7": "x" })]],
    ["ref-label", [repo, pause({ "ref [#7](https://github.com/acme/app/pull/7)": "x" })]],
    ["ref-shorthand", [repo, pause({ "ref github.com/acme/app#8": "x" })]],
    ["ref-spaced", [repo, pause({ "ref other/lib #9": "x" })]],
    ["ref-credentials", [repo, pause({ "ref https://github.com/acme/app/issues/10": "x" })]],
    ["ref-multi", [repo, pause({ "ref acme/app#12": "x" })]],
    ["ref-other-repo", [pause({ "ref other/lib#6": "x", "ref acme/app#6": "y" })]],
    ["fenced-backtick", [repo, "```", pause({ plan: "x" }), "```"]],
    ["fenced-tilde", [repo, "~~~", pause({ plan: "x" }), "~~~"]],
    ["fenced-then-active", [repo, "```", pause({ plan: "x" }), "```", pause({ "item a": "x" })]],
    ["indented", [repo, `    ${pause({ plan: "x" })}`]],
    ["both", [repo, pause({ "item a": "x", "ref acme/app#8": "y" })]],
    ["malformed", [repo, "<!-- orch:paused { -->"]],
    ["bad-key", [repo, pause({ nope: "x" })]],
    ["bad-value", [repo, '<!-- orch:paused {"plan": 1} -->']],
    ["two-markers", [repo, pause({ plan: "x" }), pause({ "item a": "x" })]],
    ["trailing-text", [repo, `${pause({ plan: "x" })} tail`]],
  ];
  for (const [name, before] of cases) {
    const file = plan(root, name, before);
    const expected = python(root, file);
    const actual = await typescript(file);
    if (expected.shape === undefined) assert.equal(actual, "error", name);
    else assert.deepEqual(actual, expected.shape, name);
  }
  const outside = plan(root, "outside", [repo], rows, ["", "## Later", pause({ plan: "x" })]);
  assert.deepEqual(await typescript(outside), python(root, outside).shape);
  assert.equal(((await typescript(outside)) as Shape).ready.length, rows.length);
  const inferred = plan(
    root,
    "inferred",
    [pause({ "ref #6": "x" })],
    [
      ["a", "pending", "acme/app#5"],
      ["b", "pending", "#6"],
    ],
  );
  assert.deepEqual(await typescript(inferred), python(root, inferred).shape);
  assert.deepEqual(
    ((await typescript(inferred)) as Shape).ready.map((r) => r.id),
    ["a"],
  );
  // An astral word character before `#13` hides that ref from Python's lookbehind.
  const astral = plan(
    root,
    "astral",
    [repo, pause({ "ref #13": "x" })],
    [...rows, ["i", "pending", "\u{1d400}#13"]],
  );
  assert.deepEqual(await typescript(astral), python(root, astral).shape);
  assert.ok(((await typescript(astral)) as Shape).ready.some((r) => r.id === "i"));
});

void test("plan ready matches Python for dispatch receipts and pending reservations", async (t) => {
  const root = temporary(t);
  const states = [
    "in progress",
    "blocked",
    "needs owner",
    "pending",
    "done",
    "dropped",
    "archived",
  ];
  const body = [...states.map((state, i) => [`x${i}`, state, ""]), ["free", "pending", ""]];
  const file = plan(root, "receipts", [pause({ "item x2": "held" })], body);
  const record = (item: string, extra: object = {}) => ({
    item,
    step: `step-${item}`,
    state: "s",
    ...extra,
  });
  const key = (n: number, kind = "launch") => `${kind}-${String(n).padStart(32, "0")}`;
  const receipts = {
    [key(1)]: record("x0"),
    [key(2)]: record("x1"),
    [key(3)]: record("x2"),
    [key(4)]: record("x3"),
    [key(5)]: record("x4"),
    [key(6)]: record("x5"),
    [key(7)]: record("x6"),
    [key(8)]: record("gone"),
    [key(9)]: record("x0", { thread: "child" }),
    [key(10)]: record("x1", { retired: "item closed" }),
    [key(11, "complete")]: record("x3", { target: "t", thread: "child" }),
    [key(12, "milestone")]: record("x3", { report: true, event: {}, before: {}, changes: {} }),
  };
  writeFileSync(`${file}.dispatch.json`, JSON.stringify(receipts), "utf8");
  const expected = python(root, file);
  assert.ok(expected.shape);
  assert.deepEqual(await typescript(file), expected.shape);
  assert.deepEqual(
    expected.shape.pending.map((p) => (p as { item: string }).item),
    ["x0", "x1", "x3", "x6", "gone", "x3"],
  );
  assert.deepEqual(expected.shape.ready, [{ id: "free", height: 0 }]);
  const configured = join(root, "configured.yaml");
  writeFileSync(
    configured,
    "preferences:\n  board:\n    state_prefixes:\n      done: [archived]\n",
    "utf8",
  );
  const custom = spawnSync(
    "python3",
    ["-I", orch, "item", "ready", file, "--assets", configured, "--json"],
    { encoding: "utf8", env: { ...process.env, _AO_HANDED_OFF: "1" } },
  );
  const data = (JSON.parse(custom.stdout) as { data: Shape }).data;
  assert.deepEqual(await typescript(file, custom.stdout), {
    ready: data.ready.map(({ id, height }) => ({ id, height })),
    pending: data.pending,
  });
  assert.notDeepEqual(data.pending, expected.shape.pending);
});

void test("plan ready fails closed on malformed dispatch receipts", async (t) => {
  const root = temporary(t);
  const file = plan(root, "bad", ["Repo: acme/app"]);
  const valid = { item: "a", step: "s", state: "x" };
  const key = `launch-${"0".repeat(32)}`;
  const bad = [
    "",
    "{",
    "[]",
    "null",
    JSON.stringify({ nope: valid }),
    JSON.stringify({ [`${key}\n`]: valid }),
    JSON.stringify({ [key]: [] }),
    JSON.stringify({ [key]: { ...valid, item: 1 } }),
    JSON.stringify({ [key]: { item: "a", step: "s" } }),
    JSON.stringify({ [key]: { ...valid, thread: 1 } }),
    JSON.stringify({ [key]: { ...valid, applied: "yes" } }),
    JSON.stringify({ [key]: { ...valid, retired: "later" } }),
    JSON.stringify({ [`complete-${"1".repeat(32)}`]: { ...valid, target: "t" } }),
    JSON.stringify({ [`milestone-${"1".repeat(32)}`]: { ...valid, report: 1 } }),
  ];
  for (const text of bad) {
    writeFileSync(`${file}.dispatch.json`, text, "utf8");
    assert.equal(python(root, file).status, 1, text);
    assert.equal(await typescript(file), "error", text);
  }
  writeFileSync(
    `${file}.dispatch.json`,
    JSON.stringify({ [key]: { ...valid, extra: null } }),
    "utf8",
  );
  assert.deepEqual(await typescript(file), python(root, file).shape);
});

void test("stripUrlCredentials matches Python for credentials, routes, queries and invalid hosts", () => {
  const urls = [
    "https://user:pw@github.com/o/r/pull/5#issue",
    "https://github.com/o/r/pull/5",
    "https://github.com/o/r/pull/5/files?w=1",
    "http://tok@gitlab.com/g/p/-/issues/3?x=1",
    "https://example.com/a?access_token=1&b=2#f",
    "https://example.com/a?token=1",
    "https://github.com/a?token=1&x=2;y=3",
    "https://example.com/a?TOKEN=1;b=2&access%5Ftoken=3&c=%ZZ",
    "ssh://git@host:22/path?x=1",
    "HTTPS://Github.com/O/R/issues/1?q",
    "https://[::1/x",
    "https://row-user@[bad]/x",
    "https://pause-user@[bad]/x",
    "https://user@[127.0.0.1]/x",
    "https://user@[::1]:8080/x",
    "https://user@[::1]extra/x",
    "https://user@foo[::1]/x",
    "https://[user@::1]/x",
    "https://user@[v1.fe80::a+en1]/x",
    "https://user@[v1.]/x",
    "https://user@[vg.foo]/x",
    "https://user@[fe80::1%25eth0]/x",
    "https://user@[fe80::1%]/x",
    "https://user@[fe80::1%a%b]/x",
    "https://user@[1:2:3:4:5:6:7:8:9]/x",
    "https://user@[::g]/x",
    "https://user@[]/x",
    "  https://u@example.com/a?x=1  ",
    "plain text",
    "#42",
  ];
  const script =
    "import json,sys\nsys.path.insert(0, sys.argv[1])\nimport orch_gate_identity_refs as m\n" +
    "out = []\nfor u in json.loads(sys.argv[2]):\n    try:\n        out.append(m.strip_url_credentials(u))\n" +
    "    except ValueError:\n        out.append(None)\nprint(json.dumps(out))\n";
  const result = spawnSync("python3", ["-I", "-c", script, dirname(orch), JSON.stringify(urls)], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const expected = JSON.parse(result.stdout) as (string | null)[];
  const actual = urls.map((url) => {
    try {
      return stripUrlCredentials(url);
    } catch {
      return null;
    }
  });
  assert.deepEqual(actual, expected);
});
