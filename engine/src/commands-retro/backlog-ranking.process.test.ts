import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runBacklog } from "./backlog.ts";

const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const now = "2026-01-15T12:00:00Z";
const stamp = "2026-01-14T12:00:00Z";
const repo = "example/widget";
const heading = "# Example\n\n## Current state\n\nRepo: example/widget\n\n";
const table =
  "| ID | Item | State | PR / issue | Needs owner | After |\n| --- | --- | --- | --- | --- | --- |\n";
const observe = (state = "open", ts = now) => ({ state, ts });
const cache = (entries: Record<string, unknown>) => JSON.stringify({ [repo]: entries });
const friction = {
  event: "friction",
  ts: stamp,
  repo: "widget",
  issue: "#8",
  ref: "work",
  thread: "thread-a",
  severity: "P1",
};
const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

function fixture(
  files: Record<string, string>,
  run: (box: { cwd: string; assetsPath: string; env: Record<string, string> }) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "backlog-parity-"));
  const cwd = join(root, "work");
  const home = join(root, "home");
  const assetsPath = join(home, ".config", "agent-orchestration", "assets.yaml");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AO_LEDGER_CACHE: "0",
    TZ: "UTC",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  try {
    mkdirSync(cwd);
    for (const [name, contents] of Object.entries(files)) {
      const path = join(name.startsWith("work/") ? root : dirname(assetsPath), name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
    const snapshot = () =>
      readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => [
        join(entry.parentPath, entry.name),
        entry.isFile() ? readFileSync(join(entry.parentPath, entry.name), "base64") : null,
      ]);
    const before = snapshot();
    run({ cwd, assetsPath, env });
    assert.deepEqual(snapshot(), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function matches(files: Record<string, string>, args: string[], stdout: string) {
  fixture(files, (box) => {
    const argv = ["--repo", repo, "--now", now, ...args];
    const expected = spawnSync("python3", [oracle, "backlog", ...argv], {
      ...box,
      timeout: 10_000,
    });
    assert.ifError(expected.error);
    assert.deepEqual(
      [expected.status, expected.stdout.toString(), expected.stderr.toString()],
      [0, stdout, ""],
    );
    const actual = guardDefer(argv, () => runBacklog(argv, box));
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, Buffer.from(actual.stdout), Buffer.from(actual.stderr)],
      [expected.status, expected.stdout, expected.stderr],
    );
  });
}

await test("qualified repository, plan candidate, direct friction and dependency", () => {
  matches(
    {
      "assets.yaml": "preferences:\n  ledger:\n    repo_aliases:\n      historical: widget\n",
      ".forge-states.json": cache({ 8: observe() }),
      "plans/example.md":
        heading +
        table +
        "| first | Fix | pending | #8 | no | |\n| after | Follow | pending | | no | first |\n",
      "ledger.jsonl": lines({ ...friction, repo: "historical" }),
    },
    [],
    "#8: P1, blocks 1 item(s)/PR(s), 1 occurrence(s), decay 0.91\naction: dispatch #8 next\n",
  );
});

await test("cap consumes notes, full preserves numeric tie order", () => {
  const nums = [12, 3, 20, 4, 9, 14, 15, 18, 7, 6, 11, 13];
  const files = {
    ".forge-states.json": cache(Object.fromEntries(nums.map((n) => [n, observe()]))),
    "ledger.jsonl": lines(
      ...nums.concat(99).map((n) => ({ ...friction, issue: `#${n}`, ts: now })),
    ),
  };
  const ranked = [...nums]
    .sort((a, b) => a - b)
    .map((n) => `#${n}: P1, 1 occurrence(s), decay 1.00, 1 repo(s), 1 thread(s)`);
  const notes =
    "note: backlog: skipped 1 without a forge observation; add issue refs to a plan and run orch.py board --reconcile\n" +
    `note: missing forge observation for ${repo}#99; run orch.py board --reconcile --now ${now}\n`;
  matches(
    files,
    [],
    notes +
      ranked.slice(0, 8).join("\n") +
      "\n… 4 more (rerun with --full)\naction: dispatch #3 next\n",
  );
  matches(files, ["--full"], notes + ranked.join("\n") + "\naction: dispatch #3 next\n");
});

await test("fresh closure is skipped and a stale open ledger candidate cannot dispatch", () => {
  matches(
    {
      ".forge-states.json": cache({ 8: observe("closed"), 9: observe("open", stamp) }),
      "ledger.jsonl": lines(friction, {
        ...friction,
        issue: "9",
        event: "failure",
        effort: "high",
      }),
    },
    [],
    "note: backlog: skipped 1 closed; add issue refs to a plan and run orch.py board --reconcile\n" +
      "#9: unverified, P1, 1 occurrence(s), decay 0.91, 1 repo(s), 1 thread(s)\naction: none\n",
  );
});

await test("qualified plan ref is ranked without a forge observation", () => {
  matches(
    {
      "plans/example.md": heading + table + "| third | Fix | blocked | example/widget#3 | no | |\n",
    },
    [],
    `note: missing forge observation for ${repo}#3; run orch.py board --reconcile --now ${now}\n` +
      "#3: 1 repo(s), 0 thread(s)\naction: none\n",
  );
});

await test("a policy-free checkout uses the native CLI route", () => {
  fixture(
    { ".forge-states.json": cache({ 8: observe() }), "ledger.jsonl": lines(friction) },
    (box) => {
      assert.equal(spawnSync("git", ["init", "--quiet"], { ...box }).status, 0);
      // The fixture takes its snapshot before this callback, so remove the synthetic checkout after use.
      try {
        const cli = new URL("../cli.ts", import.meta.url).pathname;
        const actual = spawnSync(
          process.execPath,
          [cli, "backlog", "--repo", repo, "--now", now, "--full"],
          {
            ...box,
            env: {
              ...box.env,
              AO_ENGINE: "ts",
              AO_ENGINE_RECORD: "0",
              AO_NO_DAEMON: "1",
              AO_PYTHON_CLI: join(box.cwd, "no-oracle"),
            },
            timeout: 10_000,
          },
        );
        assert.ifError(actual.error);
        assert.deepEqual(
          [actual.status, actual.stdout.toString(), actual.stderr.toString()],
          [
            0,
            "#8: P1, 1 occurrence(s), decay 0.91, 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
            "",
          ],
        );
      } finally {
        rmSync(join(box.cwd, ".git"), { recursive: true, force: true });
      }
    },
  );
});

const deferrals = [
  [
    "archives",
    { "ledger.jsonl.archive-0000000000000001": "" },
    [],
    "segmented or cached ledger needs Python",
  ],
  ["partial active line", { "ledger.jsonl": "{}" }, [], "partial ledger line needs Python"],
  [
    "signed occurrence",
    { "ledger.jsonl": lines({ ...friction, signature: "hold:land-check:example" }) },
    [],
    "friction signature or unlink needs Python",
  ],
  [
    "indirect attribution",
    { "ledger.jsonl": lines({ ...friction, issue: null }) },
    [],
    "inferred ledger attribution needs Python",
  ],
  [
    "filing",
    { "ledger.jsonl": lines({ ...friction, event: "filing" }) },
    [],
    "ledger attribution event needs Python",
  ],
  [
    "plan note",
    {
      "plans/example.md":
        heading +
        "| ID | State | PR / issue | Needs owner | Note |\n| a | pending | #1 | no | P1 |\n",
    },
    [],
    "plan note or table form needs Python",
  ],
  [
    "legacy plan listing",
    { "plans/example.md": heading, "plans/example.threads.json": "{}" },
    [],
    "plan name or thread snapshot needs Python",
  ],
  [
    "checkout policy",
    { "work/AGENTS.md": "## Orchestration\n" },
    [],
    "checkout policy or bare repository present",
  ],
  [
    "custom config",
    { "assets.yaml": "preferences:\n  backlog:\n    half_life_days: 3\n" },
    [],
    "backlog configuration needs Python",
  ],
  [
    "forge priority",
    { ".forge-states.json": cache({ 8: { ...observe(), priority_fields: { priority: "p0" } } }) },
    [],
    "forge priority fields or signatures need Python",
  ],
  ["event filter", {}, ["--event", "friction"], "flag needs argparse"],
  ["separate plan location", {}, ["--plans-dir", "other"], "flag needs argparse"],
] as const;

for (const [name, files, args, reason] of deferrals) {
  await test(`defers ${name} without side effects`, () => {
    fixture(files, (box) => {
      const argv = ["--repo", repo, "--now", now, ...args];
      assert.deepEqual(
        guardDefer(argv, () => runBacklog(argv, box)),
        { status: "defer", reason },
      );
    });
  });
}

const pending = (rows: string) => heading + table + rows;
const fresh = { ".forge-states.json": cache({ 8: observe() }) };
const distant = "2500-01-15T12:00:00Z";
const oldPull = "https:-github.com-other-repo-pull-5";
const active = "| a | Fix | pending | #8 | no | |\n";

const reviewCases = [
  [
    "F1 closed dependent",
    {
      ".forge-states.json": cache({ 8: observe(), 9: observe("closed") }),
      "plans/example.md": pending(active + "| b | Follow | pending | #9 | no | a |\n"),
    },
    repo,
    now,
    0,
    "#8: 1 repo(s), 0 thread(s)\naction: dispatch #8 next\n",
    "closed plan dependencies need Python",
  ],
  [
    "F2 successful completion reach",
    {
      ...fresh,
      "plans/example.md": pending(active),
      "ledger.jsonl": lines({ ...friction, event: "complete", outcome: "ok", thread: "extra" }),
    },
    repo,
    now,
    0,
    "#8: 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "ledger attribution event needs Python",
  ],
  [
    "F2 review-cap reach",
    {
      ...fresh,
      "plans/example.md": pending(active),
      "ledger.jsonl": lines({ ...friction, event: "review-cap", thread: "extra" }),
    },
    repo,
    now,
    0,
    "#8: 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "ledger attribution event needs Python",
  ],
  [
    "F2 model event linked by issue",
    {
      ...fresh,
      "plans/example.md": pending(active),
      "ledger.jsonl": lines({ ...friction, event: "model-open", thread: "extra" }),
    },
    repo,
    now,
    0,
    "#8: 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "ledger attribution event needs Python",
  ],
  [
    "F2 model event linked by ref",
    {
      ...fresh,
      "plans/example.md": pending(active),
      "ledger.jsonl": lines({
        ...friction,
        event: "effort-promotion",
        issue: undefined,
        ref: "#8",
        thread: "extra",
      }),
    },
    repo,
    now,
    0,
    "#8: 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "ledger attribution event needs Python",
  ],
  [
    "F3 historical issue",
    {
      ...fresh,
      "ledger.jsonl": lines({ ...friction, issue: "https:-github.com-example-widget-issues-8" }),
    },
    repo,
    now,
    0,
    "#8: P1, 1 occurrence(s), decay 0.91, 1 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "issue reference needs Python",
  ],
  [
    "F4 ambiguous basename",
    {
      ".forge-states.json": JSON.stringify({
        [repo]: { 8: observe("closed") },
        "other/widget": { 8: observe() },
      }),
      "ledger.jsonl": lines(
        { ...friction, issue: `${repo}#8` },
        { ...friction, issue: "other/widget#8" },
      ),
    },
    "widget",
    now,
    0,
    "action: none\n",
    "ambiguous forge observations need Python",
  ],
  [
    "F5 historical PR context",
    {
      ...fresh,
      "ledger.jsonl": lines({ ...friction, ref: oldPull }, { ...friction, ref: undefined }),
    },
    repo,
    now,
    0,
    "#8: P1, 2 occurrence(s), decay 1.81, 2 repo(s), 1 thread(s)\naction: dispatch #8 next\n",
    "ledger context needs Python",
  ],
  [
    "F6 future microsecond",
    {
      ".forge-states.json": cache({ 8: observe("open", distant) }),
      "ledger.jsonl": lines({ ...friction, ts: distant.replace("Z", ".000001Z") }),
    },
    repo,
    distant,
    0,
    "action: none\n",
    "fractional backlog timestamp needs Python",
  ],
  [
    "F7 configured checkout root",
    {
      "work/.git/HEAD": "ref: refs/heads/main\n",
      "work/.git/refs/heads/.keep": "",
      "work/.git/objects/.keep": "",
      "work/.git/config": "[core]\nrepositoryformatversion = 0\nworktree = ../../alternate\n",
      "work/../alternate/.agents/orchestration.md/.keep": "",
    },
    repo,
    now,
    1,
    "note: unable to read backlog evidence; check access to the assets, plans and ledger\naction: none\n",
    "checkout root configuration needs Python",
  ],
] as const;

for (const [name, files, target, at, status, stdout, reason] of reviewCases) {
  await test(`review ${name}`, () => {
    fixture(files, (box) => {
      const argv = ["--repo", target, "--now", at];
      const expected = spawnSync("python3", [oracle, "backlog", ...argv], {
        ...box,
        timeout: 10_000,
      });
      assert.ifError(expected.error);
      assert.deepEqual(
        [expected.status, expected.stdout, expected.stderr],
        [status, Buffer.from(stdout), Buffer.alloc(0)],
      );
      assert.deepEqual(
        guardDefer(argv, () => runBacklog(argv, box)),
        { status: "defer", reason },
      );
    });
  });
}

await test("an unlinked model event leaves plan reach alone", () => {
  matches(
    {
      ...fresh,
      "plans/example.md": pending(active),
      "ledger.jsonl": lines({
        ...friction,
        event: "model-open",
        issue: undefined,
        ref: "provider/model",
      }),
    },
    [],
    "#8: 1 repo(s), 0 thread(s)\naction: dispatch #8 next\n",
  );
});
