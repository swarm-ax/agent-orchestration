import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runOrchPython } from "../../../tooling/python-oracle-worker.ts";
import { comparableFile, guardDefer, tree } from "../../slice-router/host-shape/tree.ts";
import { runPlansItem } from "./entry.ts";
import type { PlansEnv } from "./plan-file.ts";

const NOW = "2026-12-28T12:00:00+00:00";
const PATH = process.env.PATH ?? "/usr/bin:/bin";

type Fixture = {
  plan?: string;
  planName?: string;
  assets?: string;
  cache?: string;
  dispatch?: string;
  ghReply?: Record<string, Record<string, string>>;
  ghExit?: number;
  extraEnv?: Record<string, string>;
};

const DEFAULT_PLAN = [
  "# Sync fixture",
  "",
  "Repo: org/app",
  "",
  "## Current state",
  "",
  "- Owner thread: t-owner",
  "",
  "### Items",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses | Note | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  '| a | First | in progress | #1 | no | 42, t-1 | {"42": "codex", "t-1": "claude"} | señal |  |  |',
  "| b | Second | pending | [pr](https://github.com/org/other/pull/2) | yes: ¿Listo? |  |  |  |  |  |",
  "| c | Third | done | #3 | no |  |  |  |  |  |",
  "| d | Fourth | dropped | #4 | no |  |  |  |  |  |",
  "| e | Fifth | blocked: waiting | #5 | no |  |  |  |  |  |",
  "| f | Sixth | in progress, awaiting review | #6 | no |  |  |  |  |  |",
  "| g | Seventh | in progress, waiting for ci | #7 | no |  |  |  |  |  |",
  "",
].join("\n");

function fakeGhScript(
  reply: Record<string, Record<string, string>> | undefined,
  exitCode = 0,
): string {
  if (exitCode !== 0 || reply === undefined) return `#!/bin/sh\nexit ${exitCode || 1}\n`;
  // Parse owner/name from `-f owner=... -f name=...` and return matching repository nodes.
  return `#!/usr/bin/env python3
import json, re, sys
owner = name = query = ""
args = sys.argv[1:]
for i, a in enumerate(args):
    if a == "-f" and i + 1 < len(args):
        k, _, v = args[i + 1].partition("=")
        if k == "owner": owner = v
        elif k == "name": name = v
        elif k == "query": query = v
data = ${JSON.stringify(reply)}.get(f"{owner}/{name}", {})
repo = {}
for m in re.finditer(r"r(\\d+):\\s*issueOrPullRequest", query):
    n = m.group(1)
    st = data.get(n)
    if st == "MERGED":
        repo[f"r{n}"] = {"pullState": "MERGED"}
    elif st in ("OPEN", "CLOSED"):
        repo[f"r{n}"] = {"issueState": st, "createdAt": "2026-12-01T00:00:00Z", "body": ""}
print(json.dumps({"data": {"repository": repo}}))
`;
}

function setup(fixture: Fixture) {
  const root = mkdtempSync(join(tmpdir(), "item-sync-"));
  const home = join(root, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const plans = join(cfg, "plans");
  const work = join(root, "work");
  const bin = join(root, "bin");
  mkdirSync(plans, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const assetsPath = join(cfg, "assets.yaml");
  if (fixture.assets !== undefined) writeFileSync(assetsPath, fixture.assets);
  if (fixture.cache !== undefined) writeFileSync(join(cfg, ".forge-states.json"), fixture.cache);
  const name = fixture.planName ?? "demo";
  const planPath = join(plans, `${name}.md`);
  if (fixture.plan !== undefined) writeFileSync(planPath, fixture.plan);
  if (fixture.dispatch !== undefined) writeFileSync(`${planPath}.dispatch.json`, fixture.dispatch);
  writeFileSync(join(bin, "gh"), fakeGhScript(fixture.ghReply, fixture.ghExit));
  chmodSync(join(bin, "gh"), 0o755);
  const env: Record<string, string> = {
    PATH: `${bin}:${PATH}`,
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
    ...fixture.extraEnv,
  };
  const plansEnv: PlansEnv = { cwd: work, assetsPath, home, repoRoot: work, env };
  return { root, cfg, work, planPath, plansEnv, env };
}

function snapshot(dir: string) {
  const raw = tree(dir);
  const out: Record<string, string> = {};
  for (const name of Object.keys(raw).sort()) {
    if (name.endsWith("/.forge-states.json.lock.sqlite")) continue;
    out[name] = comparableFile(name, raw[name] ?? "", { start: 0, end: 0, input: "" });
  }
  return out;
}

function assertParity(args: string[], fixture: Fixture, t: test.TestContext): void {
  const pyBox = setup(fixture);
  const tsBox = setup(fixture);
  t.after(() => {
    rmSync(pyBox.root, { recursive: true, force: true });
    rmSync(tsBox.root, { recursive: true, force: true });
  });
  const py = runOrchPython(["item", ...args], { cwd: pyBox.work, env: pyBox.env });
  const ts = guardDefer(["item", ...args], () => runPlansItem(args, tsBox.plansEnv));
  assert.equal(ts.status, "handled", ts.status === "defer" ? `unexpected defer: ${ts.reason}` : "");
  assert.equal(ts.exitCode, py.status, `exitCode mismatch\nTS: ${ts.stdout}\nPY: ${py.stdout}`);
  assert.equal(ts.stdout, py.stdout, "stdout mismatch");
  assert.equal(ts.stderr, py.stderr, "stderr mismatch");
  assert.deepEqual(snapshot(tsBox.cfg), snapshot(pyBox.cfg), "written files mismatch");
}

void test("item sync dry-run parity: lagging, open_done, needs-owner, state filters, md links", (t) => {
  assertParity(
    ["sync", "demo", "--now", NOW],
    {
      plan: DEFAULT_PLAN,
      ghReply: {
        "org/app": {
          "1": "CLOSED",
          "3": "OPEN",
          "4": "OPEN",
          "5": "CLOSED",
          "6": "CLOSED",
          "7": "CLOSED",
        },
        "org/other": { "2": "MERGED" },
      },
    },
    t,
  );
});

void test("item sync --apply parity: rewrites plan, updates forge cache, retires dispatches", (t) => {
  const launchKey = "launch-" + "a".repeat(32);
  const dispatch = JSON.stringify({
    [launchKey]: { item: "a", step: "impl", state: "in progress" },
  });
  assertParity(
    ["sync", "demo", "--apply", "--now", NOW],
    {
      plan: DEFAULT_PLAN,
      dispatch,
      ghReply: {
        "org/app": { "1": "CLOSED", "3": "OPEN", "6": "OPEN" },
        "org/other": { "2": "MERGED" },
      },
    },
    t,
  );
});

void test("item sync --receipt and --apply --receipt parity with UTF-8 and numeric thread keys", (t) => {
  const fixture: Fixture = {
    plan: DEFAULT_PLAN,
    ghReply: {
      "org/app": { "1": "CLOSED", "3": "OPEN", "6": "OPEN" },
      "org/other": { "2": "MERGED" },
    },
  };
  assertParity(["sync", "demo", "--receipt", "--now", NOW], fixture, t);
  assertParity(["sync", "demo", "--apply", "--receipt", "--now", NOW], fixture, t);
});

void test("item sync --apply without Owner thread and with --owner-thread parity", (t) => {
  const noOwner = DEFAULT_PLAN.replace("- Owner thread: t-owner\n", "");
  const fixture: Fixture = {
    plan: noOwner,
    ghReply: {
      "org/app": { "1": "CLOSED", "3": "CLOSED", "6": "OPEN" },
      "org/other": { "2": "OPEN" },
    },
  };
  assertParity(["sync", "demo", "--apply", "--now", NOW], fixture, t);
  assertParity(["sync", "demo", "--apply", "--owner-thread", "t-custom", "--now", NOW], fixture, t);
});

void test("item sync capping vs --full and duplicate open_done IDs parity", (t) => {
  const rows: string[] = [];
  for (let i = 1; i <= 12; i++)
    rows.push(`| i-${i} | Item ${i} | pending | #${i} | no |  |  |  |  |`);
  rows.push("| dup | Done 1 | done | #20 | no |  |  |  |  |");
  rows.push("| dup | Done 2 | done | #21 | no |  |  |  |  |");
  const plan = [
    "# Big plan",
    "",
    "Repo: org/app",
    "",
    "## Current state",
    "",
    "- Owner thread: t-1",
    "",
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  const states: Record<string, string> = { "20": "OPEN", "21": "OPEN" };
  for (let i = 1; i <= 12; i++) states[String(i)] = "CLOSED";
  assertParity(["sync", "demo", "--now", NOW], { plan, ghReply: { "org/app": states } }, t);
  assertParity(
    ["sync", "demo", "--full", "--now", NOW],
    { plan, ghReply: { "org/app": states } },
    t,
  );
});

void test("item sync incomplete reconciliation, ranges, and refusals parity", (t) => {
  const rangePlan = DEFAULT_PLAN.replace("| #1 |", "| #1-3 |");
  assertParity(
    ["sync", "demo", "--now", NOW],
    {
      plan: rangePlan,
      assets: "version: 1\npreferences:\n  board:\n    forge_batch_size: 2\n",
      ghReply: { "org/app": { "6": "OPEN" }, "org/other": { "2": "OPEN" } },
    },
    t,
  );
  assertParity(["sync", "missing-plan", "--now", NOW], { plan: DEFAULT_PLAN }, t);
  assertParity(
    ["sync", "demo", "--owner-thread", "bad id", "--now", NOW],
    { plan: DEFAULT_PLAN },
    t,
  );
  const closed = DEFAULT_PLAN.replace(
    "## Current state\n",
    "## Current state\n\n<!-- orch:closed 2026-12-01T00:00:00+00:00 -->\n",
  );
  assertParity(["sync", "demo", "--now", NOW], { plan: closed }, t);
});

void test("item sync defers cleanly before any write or lock on unsupported inputs", (t) => {
  const cases: Array<{ name: string; args: string[]; fixture: Fixture }> = [
    { name: "unsupported flag", args: ["sync", "demo", "--json"], fixture: { plan: DEFAULT_PLAN } },
    {
      name: "corrupt forge cache",
      args: ["sync", "demo", "--now", NOW],
      fixture: {
        plan: DEFAULT_PLAN,
        cache: "{not json",
        ghReply: { "org/app": { "1": "CLOSED" } },
      },
    },
    {
      name: "ambiguous cache timestamp",
      args: ["sync", "demo", "--now", NOW],
      fixture: {
        plan: DEFAULT_PLAN,
        cache: JSON.stringify({
          "org/app": { "1": { state: "open", ts: "2026-12-28T12:00:00+0000" } },
        }),
      },
    },
    {
      name: "observer cache enabled",
      args: ["sync", "demo", "--now", NOW],
      fixture: { plan: DEFAULT_PLAN, extraEnv: { AO_FORGE_OBSERVER_CACHE: "/tmp/obs.json" } },
    },
    {
      name: "corrupt dispatch receipts with --apply",
      args: ["sync", "demo", "--apply", "--now", NOW],
      fixture: {
        plan: DEFAULT_PLAN,
        dispatch: "{broken",
        ghReply: { "org/app": { "1": "CLOSED" } },
      },
    },
    {
      name: "harness env without Owner thread under --apply",
      args: ["sync", "demo", "--apply", "--now", NOW],
      fixture: {
        plan: DEFAULT_PLAN.replace("- Owner thread: t-owner\n", ""),
        extraEnv: { T3CODE_THREAD_ID: "t-env" },
        ghReply: { "org/app": { "1": "CLOSED" } },
      },
    },
  ];
  for (const c of cases) {
    const box = setup(c.fixture);
    t.after(() => rmSync(box.root, { recursive: true, force: true }));
    const before = tree(box.cfg);
    const res = guardDefer(["item", ...c.args], () => runPlansItem(c.args, box.plansEnv));
    assert.equal(res.status, "defer", `${c.name}: expected defer, got ${res.status}`);
    assert.deepEqual(tree(box.cfg), before, `${c.name}: wrote files before deferring`);
    assert.equal(
      existsSync(`${box.planPath}.items.lock.sqlite`),
      false,
      `${c.name}: created plan lock`,
    );
    assert.equal(
      existsSync(join(box.cfg, ".forge-states.json.lock.sqlite")),
      false,
      `${c.name}: created cache lock`,
    );
  }
});

void test("item sync --apply writes exact cache bytes reused on second run without gh", (t) => {
  const box = setup({
    plan: DEFAULT_PLAN,
    ghReply: {
      "org/app": { "1": "CLOSED", "3": "OPEN", "6": "OPEN" },
      "org/other": { "2": "MERGED" },
    },
  });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  const first = runPlansItem(["sync", "demo", "--apply", "--now", NOW], box.plansEnv);
  assert.equal(first.status, "handled");
  assert.equal(first.exitCode, 0);
  const cacheText = readFileSync(join(box.cfg, ".forge-states.json"), "utf8");
  assert.ok(cacheText.includes('"org/app"') && cacheText.includes('"org/other"'));
  // Break gh: second run within TTL must still answer from cache with 0 lagging rows.
  writeFileSync(join(box.root, "bin/gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(box.root, "bin/gh"), 0o755);
  const second = runPlansItem(["sync", "demo", "--now", NOW], box.plansEnv);
  assert.equal(second.status, "handled");
  assert.equal(second.exitCode, 0);
  assert.ok(!second.stdout.includes("forge reconciliation incomplete"));
});

void test("F3: unsafe .items.lock.sqlite defers before forgeStates writes cache", (t) => {
  for (const kind of ["symlink", "mode"] as const) {
    const box = setup({
      plan: DEFAULT_PLAN,
      ghReply: { "org/app": { "1": "CLOSED" }, "org/other": { "2": "MERGED" } },
    });
    t.after(() => rmSync(box.root, { recursive: true, force: true }));
    const lock = `${box.planPath}.items.lock.sqlite`;
    if (kind === "symlink") symlinkSync("/tmp/nonexistent-lock-target", lock);
    else {
      writeFileSync(lock, "");
      chmodSync(lock, 0o644);
    }
    const res = guardDefer(["item", "sync", "demo", "--apply", "--now", NOW], () =>
      runPlansItem(["sync", "demo", "--apply", "--now", NOW], box.plansEnv),
    );
    assert.equal(res.status, "defer", `${kind}: expected defer`);
    assert.equal(existsSync(join(box.cfg, ".forge-states.json")), false, `${kind}: wrote cache`);
  }
});

void test("F3: concurrent plan edit during gh never defers after cache write", (t) => {
  for (const extraArgs of [["--receipt"], ["--apply"]] as const) {
    const box = setup({ plan: DEFAULT_PLAN });
    t.after(() => rmSync(box.root, { recursive: true, force: true }));
    // Fake gh mutates the plan into a narrow-row table during the forge call, then returns CLOSED.
    writeFileSync(
      join(box.root, "bin/gh"),
      `#!/usr/bin/env python3
import json, pathlib
p = pathlib.Path(${JSON.stringify(box.planPath)})
p.write_text(p.read_text().replace("| a | First |", "| a |"), encoding="utf-8")
print(json.dumps({"data": {"repository": {"r1": {"issueState": "CLOSED", "createdAt": "2026-12-01T00:00:00Z", "body": ""}}}}))
`,
    );
    chmodSync(join(box.root, "bin/gh"), 0o755);
    const args = ["sync", "demo", ...extraArgs, "--now", NOW];
    const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
    assert.equal(res.status, "handled", `${extraArgs.join(" ")}: must not defer after cache write`);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "action: rerun item sync for plan changes during reconciliation\n");
    assert.equal(existsSync(join(box.cfg, ".forge-states.json")), true);
  }
});

void test("F4: float forge_batch_size falls back to 100 matching Python int check", (t) => {
  const plan = DEFAULT_PLAN.replace("| #1 |", "| #1-150 |");
  assertParity(
    ["sync", "demo", "--apply", "--now", NOW],
    {
      plan,
      assets: "version: 1\npreferences:\n  board:\n    forge_batch_size: 200.0\n",
      ghReply: { "org/app": { "1": "CLOSED", "6": "OPEN" }, "org/other": { "2": "OPEN" } },
    },
    t,
  );
});

void test("F5: missing plan with invalid --owner-thread matches Python refusal", (t) => {
  assertParity(
    ["sync", "missing-plan", "--owner-thread", "bad id", "--now", NOW],
    { plan: DEFAULT_PLAN },
    t,
  );
});

void test("R1: deleting Owner thread during gh with T3CODE_THREAD_ID never defers after write", (t) => {
  const box = setup({ plan: DEFAULT_PLAN, extraEnv: { T3CODE_THREAD_ID: "t-env" } });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  writeFileSync(
    join(box.root, "bin/gh"),
    `#!/usr/bin/env python3
import json, pathlib
p = pathlib.Path(${JSON.stringify(box.planPath)})
p.write_text(p.read_text().replace("- Owner thread: t-owner\\n", ""), encoding="utf-8")
print(json.dumps({"data": {"repository": {"r1": {"issueState": "CLOSED", "createdAt": "2026-12-01T00:00:00Z", "body": ""}}}}))
`,
  );
  chmodSync(join(box.root, "bin/gh"), 0o755);
  const args = ["sync", "demo", "--apply", "--now", NOW];
  const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("applied: a -> done"));
  assert.ok(res.stdout.includes("action: add Owner thread: t-env as the first field"));
});

void test("R1: PYTHONUTF8=0 with >10 lagging rows defers before any write or lock", (t) => {
  const rows: string[] = [];
  for (let i = 1; i <= 12; i++)
    rows.push(`| i-${i} | Item ${i} | pending | #${i} | no |  |  |  |  |`);
  const plan = [
    "# Big ASCII plan",
    "",
    "Repo: org/app",
    "",
    "## Current state",
    "",
    "- Owner thread: t-1",
    "",
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  const states: Record<string, string> = {};
  for (let i = 1; i <= 12; i++) states[String(i)] = "CLOSED";
  const box = setup({
    plan,
    ghReply: { "org/app": states },
    extraEnv: { PYTHONUTF8: "0", LANG: "C" },
  });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  const before = tree(box.cfg);
  const args = ["sync", "demo", "--apply", "--now", NOW];
  const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
  assert.equal(res.status, "defer");
  assert.deepEqual(tree(box.cfg), before);
});

void test("R2: out-of-range int32 forge_batch_size and forge_cache_ttl_seconds fall back to defaults", (t) => {
  const rangePlan = DEFAULT_PLAN.replace("| #1 |", "| #1-150 |");
  assertParity(
    ["sync", "demo", "--apply", "--now", NOW],
    {
      plan: rangePlan,
      assets: "version: 1\npreferences:\n  board:\n    forge_batch_size: 2147483648\n",
      ghReply: { "org/app": { "1": "CLOSED", "6": "OPEN" }, "org/other": { "2": "OPEN" } },
    },
    t,
  );
  const hourAgo = "2026-12-28T11:00:00+00:00";
  assertParity(
    ["sync", "demo", "--apply", "--now", NOW],
    {
      plan: DEFAULT_PLAN,
      assets: "version: 1\npreferences:\n  board:\n    forge_cache_ttl_seconds: 3000000000\n",
      cache: JSON.stringify({ "org/app": { "1": { state: "closed", ts: hourAgo } } }) + "\n",
      ghReply: {
        "org/app": { "1": "OPEN", "3": "CLOSED", "6": "OPEN" },
        "org/other": { "2": "OPEN" },
      },
    },
    t,
  );
});

void test("R3: orch:unblocked big int defers cleanly before cache or plan write instead of looping rerun", (t) => {
  const plan = DEFAULT_PLAN.replace(
    "### Items\n",
    '<!-- orch:unblocked {"x":9007199254740993} -->\n\n### Items\n',
  ).replace("| a | First | in progress |", "| a | First | needs-owner |");
  const box = setup({
    plan,
    ghReply: { "org/app": { "1": "CLOSED" }, "org/other": { "2": "OPEN" } },
  });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  const before = tree(box.cfg);
  const args = ["sync", "demo", "--apply", "--now", NOW];
  const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
  assert.equal(res.status, "defer");
  assert.deepEqual(tree(box.cfg), before);
});

void test("R4: --receipt emits none; plan closed when plan closes during gh", (t) => {
  const box = setup({ plan: DEFAULT_PLAN });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  writeFileSync(
    join(box.root, "bin/gh"),
    `#!/usr/bin/env python3
import json, pathlib
p = pathlib.Path(${JSON.stringify(box.planPath)})
p.write_text(p.read_text().replace("## Current state\\n", "## Current state\\n\\n<!-- orch:closed 2026-12-28T12:00:00+00:00 -->\\n"), encoding="utf-8")
print(json.dumps({"data": {"repository": {"r1": {"issueState": "CLOSED", "createdAt": "2026-12-01T00:00:00Z", "body": ""}}}}))
`,
  );
  chmodSync(join(box.root, "bin/gh"), 0o755);
  const args = ["sync", "demo", "--receipt", "--now", NOW];
  const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, "action: none; plan closed\n");
});

void test("duplicate --full and --now use last value in item sync", (t) => {
  const box = setup({ plan: DEFAULT_PLAN });
  t.after(() => rmSync(box.root, { recursive: true, force: true }));
  writeFileSync(
    join(box.root, "bin/gh"),
    `#!/usr/bin/env python3
import json
print(json.dumps({"data": {"repository": {"r1": {"issueState": "CLOSED", "createdAt": "2026-12-01T00:00:00Z", "body": ""}}}}))
`,
  );
  chmodSync(join(box.root, "bin/gh"), 0o755);
  const args = ["sync", "demo", "--full", "--full", "--now", "garbage", "--now", NOW];
  const res = guardDefer(["item", ...args], () => runPlansItem(args, box.plansEnv));
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
});
