import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "./parity/regex.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-ctx-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function output(...args: string[]): string {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function sessionArgs(dir: string, session: string): string[] {
  return ["--dir", dir, "--session", session, "--json"];
}

void test("ctx persists private sessions, clears one session and prunes expired entries", (t) => {
  const dir = join(temporary(t), "sessions");
  const a = sessionArgs(dir, "../session-a");
  const b = sessionArgs(dir, "session-b");
  const bound = JSON.parse(
    output("ctx", "bind", ...a, "--repo", "org/repo", "--available", "b/m,a/vendor/model"),
  ) as { path: string; context: unknown };
  assert.match(bound.path.slice(dir.length), pythonRegex(String.raw`^/[0-9a-f]{64}\.json$`));
  assert.equal(statSync(bound.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(output("ctx", "show", ...a)), bound.context);
  assert.equal(output("ctx", "show", ...b), "null\n");
  output("ctx", "bind", ...b, "--ttl-seconds", "0");
  assert.equal(output("ctx", "show", ...b), "null\n");
  assert.equal(output("ctx", "prune", "--dir", dir, "--json"), '{"pruned":1}\n');
  assert.deepEqual(readdirSync(dir), [bound.path.slice(dir.length + 1)]);
  assert.equal(output("ctx", "clear", ...a), '{"cleared":true}\n');
  assert.equal(output("ctx", "clear", ...a), '{"cleared":false}\n');
});

void test("schema shows bound values, offers help and rejects unknown commands and unsafe paths", (t) => {
  const dir = temporary(t);
  chmodSync(dir, 0o700);
  const args = ["schema", "ctx-bind", "--compact", "--dir", dir, "--session", "one"];
  assert.doesNotMatch(output(...args), pythonRegex(String.raw`"value":`));
  output(
    "ctx",
    "bind",
    ...sessionArgs(dir, "one"),
    "--active-item",
    "A",
    "--plan",
    join(dir, "p.md"),
  );
  assert.match(
    output(...args),
    pythonRegex(
      String.raw`"activeItem":\{"flag":"--active-item","from":"activeItem","type":"string","value":"A"\}`,
    ),
  );
  assert.match(output("schema", "plan-compact"), pythonRegex(String.raw`<plan.md>`));
  assert.match(output("ctx", "-h"), pythonRegex(String.raw`ctx bind`));
  assert.match(output("plan", "capsule", "--help"), pythonRegex(String.raw`--max-bytes`));
  for (const invalid of [
    ["schema", "__proto__"],
    ["ctx", "show", "--session", "one", "--dir", "relative"],
    ["ctx", "bind", ...sessionArgs(dir, "one"), "--plan", "relative"],
    ["ctx", "prune", "--unknown"],
  ]) {
    const result = run(...invalid);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, pythonRegex(String.raw`^[^\n]+; action: [^\n]+\n$`));
  }
  const alias = join(dir, "alias");
  symlinkSync(dir, alias);
  assert.equal(run("ctx", "prune", "--dir", alias + "/").status, 2);
});

void test("existing plan commands and group help still reach the Python CLI", () => {
  for (const action of [[], ["close"], ["reopen"]]) {
    const help = output("plan", ...action, "--help");
    assert.ok(help.includes("usage: orch.py plan"));
    assert.ok(help.includes("{close,reopen}"));
    assert.ok(help.includes("--note NOTE"));
  }
});

function writePlan(root: string): string {
  const path = join(root, "example.md");
  writeFileSync(
    path,
    [
      "# Example",
      "## Current state",
      "| ID | Item | State |",
      "| --- | --- | --- |",
      "| A | " + "🧪".repeat(500) + " | pending |",
      "| B | Finished | done |",
      "",
    ].join("\n"),
  );
  return path;
}

void test("capsule is deterministic, UTF-8 safe, bounded and includes the optional token advisory", (t) => {
  const path = writePlan(temporary(t));
  const args = ["plan", "capsule", path];
  const capsule = output(...args);
  assert.equal(output(...args), capsule);
  assert.ok(Buffer.byteLength(capsule) <= 1536);
  assert.doesNotMatch(capsule, pythonRegex(String.raw`�`));
  assert.match(capsule, pythonRegex(String.raw`archived: 1$`));
  const result = JSON.parse(
    output(...args, "--max-bytes", "75", "--input-tokens", "200", "--knee-tokens", "200", "--json"),
  ) as { capsule: string; advisory: unknown };
  assert.ok(Buffer.byteLength(result.capsule) <= 75);
  assert.deepEqual(result.advisory, { adviseHandoff: true, inputTokens: 200, kneeTokens: 200 });
});

void test("compaction previews counts and atomically replaces a separate archive", (t) => {
  const root = temporary(t);
  const path = writePlan(root);
  const archive = join(root, "example.archive.jsonl");
  const source = readFileSync(path);
  const args = ["plan", "compact", path, "--json"];
  const preview = output(...args, "--dry-run");
  assert.deepEqual(JSON.parse(preview), { archivePath: archive, archived: 1, kept: 1 });
  assert.equal(existsSync(archive), false);
  writeFileSync(archive, "old archive");
  const inode = statSync(archive).ino;
  assert.equal(output(...args), preview);
  assert.notEqual(statSync(archive).ino, inode);
  assert.match(readFileSync(archive, "utf8"), pythonRegex(String.raw`^\{"id":"B",.*\}\n$`));
  assert.deepEqual(readdirSync(root).sort(), ["example.archive.jsonl", "example.md"]);
  assert.equal(run(...args, "--archive", path).status, 2);
  const alias = join(root, "alias.jsonl");
  symlinkSync(path, alias);
  assert.equal(run(...args, "--archive", alias).status, 2);
  assert.deepEqual(readFileSync(path), source);
});

void test("Markdown projection restores exact mode under a restrictive umask", (t) => {
  const path = writePlan(temporary(t));
  chmodSync(path, 0o2775);
  const entry = new URL("./plan-catalog/entry.ts", import.meta.url).href;
  const source = `
    import { dirname, basename, join } from "node:path";
    import { PlanCatalog } from ${JSON.stringify(entry)};
    const path = process.argv[1];
    process.umask(0o077);
    const catalog = new PlanCatalog(dirname(path), join(dirname(path), "catalog.sqlite"));
    try {
      const result = catalog.sync(basename(path));
      if (result.status !== "synced") throw new Error(result.reason);
    } finally {
      catalog.close();
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source, path], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(path).mode & 0o7777, 0o2775);
});

void test("plan lookup and ready expose by-ref queries, critical-path order and overlap modes", (t) => {
  const root = temporary(t);
  const path = join(root, "wave.md");
  writeFileSync(
    path,
    [
      "# Wave",
      "## Current state",
      "| ID | Item | State | PR / issue | After | Needs owner |",
      "| --- | --- | --- | --- | --- | --- |",
      "| leaf | Standalone | pending | org/repo#42 |  | no |",
      "| head | Chain head | pending | #42 |  | no |",
      "| tail | Chain tail | pending | #99 | head | no |",
      "",
      "## Notes",
      "keep me",
      "",
    ].join("\n"),
  );

  const lookup = JSON.parse(
    output("plan", "lookup", "--file", path, "--ref", "PR-42", "--json"),
  ) as { normalized: string; matches: Array<{ id: string }> };
  assert.equal(lookup.normalized, "#42");
  assert.deepEqual(
    lookup.matches.map((match) => match.id),
    ["leaf", "head"],
  );

  const mdLookup = JSON.parse(
    output(
      "plan",
      "lookup",
      "--file",
      path,
      "--ref",
      "[#42](https://github.com/org/repo/pull/42)",
      "--json",
    ),
  ) as { normalized: string; matches: Array<{ id: string }> };
  assert.equal(mdLookup.normalized, "org/repo#42");
  assert.deepEqual(
    mdLookup.matches.map((match) => match.id),
    ["leaf"],
  );

  const ready = JSON.parse(
    output("plan", "ready", "--file", path, "--overlap", "advisory", "--json"),
  ) as {
    ready: Array<{ id: string }>;
    overlaps: Array<{ key: string; items: string[] }>;
    blockedByOverlap: boolean;
  };
  assert.deepEqual(
    ready.ready.map((entry) => entry.id),
    ["head", "leaf"],
  );
  assert.deepEqual(ready.overlaps, [{ key: "org/repo#42", items: ["leaf", "head"] }]);
  assert.equal(ready.blockedByOverlap, false);

  const held = run("plan", "ready", "--file", path, "--overlap", "hold", "--json");
  assert.equal(held.status, 2);
  assert.equal((JSON.parse(held.stdout) as { blockedByOverlap: boolean }).blockedByOverlap, true);
});

void test("plan lookup enforces Repo: scoping on cross-repo short refs and plan ready respects orch:paused", (t) => {
  const root = temporary(t);
  const scopedPath = join(root, "scoped.md");
  writeFileSync(
    scopedPath,
    [
      "# Scoped wave",
      "## Current state",
      "Repo: acme/alpha",
      "| ID | Item | State | PR / issue | After | Needs owner |",
      "| --- | --- | --- | --- | --- | --- |",
      "| local-row | Local item | pending | #42 |  | no |",
      "| open-row | Open item | pending | #99 |  | no |",
      "",
      '<!-- orch:paused {"item local-row": "Owner requests a pause"} -->',
      "",
    ].join("\n"),
  );

  const wrongRepo = JSON.parse(
    output("plan", "lookup", "--file", scopedPath, "--ref", "other/beta#42", "--json"),
  ) as { matches: Array<{ id: string }> };
  assert.deepEqual(wrongRepo.matches, []);

  const rightRepo = JSON.parse(
    output("plan", "lookup", "--file", scopedPath, "--ref", "acme/alpha#42", "--json"),
  ) as { matches: Array<{ id: string }> };
  assert.deepEqual(
    rightRepo.matches.map((match) => match.id),
    ["local-row"],
  );

  const unscopedPath = join(root, "unscoped.md");
  writeFileSync(
    unscopedPath,
    [
      "# Unscoped wave",
      "## Current state",
      "| ID | Item | State | PR / issue | After | Needs owner |",
      "| --- | --- | --- | --- | --- | --- |",
      "| bare-row | Bare item | pending | #42 |  | no |",
      "",
    ].join("\n"),
  );
  const unscoped = JSON.parse(
    output("plan", "lookup", "--file", unscopedPath, "--ref", "other/beta#42", "--json"),
  ) as { matches: Array<{ id: string }> };
  assert.deepEqual(unscoped.matches, []);

  const readyItemPaused = JSON.parse(output("plan", "ready", "--file", scopedPath, "--json")) as {
    ready: Array<{ id: string }>;
    paused: string[];
    planPaused: boolean;
  };
  assert.deepEqual(
    readyItemPaused.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(readyItemPaused.paused, ["local-row"]);
  assert.equal(readyItemPaused.planPaused, false);

  writeFileSync(
    scopedPath,
    readFileSync(scopedPath, "utf8").replace(
      '<!-- orch:paused {"item local-row": "Owner requests a pause"} -->',
      '<!-- orch:paused {"plan": "Freeze everything"} -->',
    ),
  );
  const readyPlanPaused = JSON.parse(output("plan", "ready", "--file", scopedPath, "--json")) as {
    ready: Array<{ id: string }>;
    paused: string[];
    planPaused: boolean;
  };
  assert.deepEqual(readyPlanPaused.ready, []);
  assert.equal(readyPlanPaused.planPaused, true);

  const fencedInvalidPausePath = join(root, "fenced-invalid-pause.md");
  writeFileSync(
    fencedInvalidPausePath,
    [
      "# Plan with fenced example",
      "## Current state (rewrite in place)",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| open-row | Open | pending | #1 | no |",
      "| paused-row | Paused | pending | github.com/acme/alpha#42 | no |",
      "",
      "```md",
      "<!-- orch:paused [oops -->",
      "```",
      '<!-- orch:paused {"ref acme/alpha#42": "Owner requests a pause"} -->',
      "",
    ].join("\n"),
  );
  const capsuleRes = run("plan", "capsule", fencedInvalidPausePath, "--json");
  assert.equal(capsuleRes.status, 0, capsuleRes.stderr);
  const compactRes = run("plan", "compact", fencedInvalidPausePath, "--dry-run", "--json");
  assert.equal(compactRes.status, 0, compactRes.stderr);
  const readySuffixed = JSON.parse(
    output("plan", "ready", "--file", fencedInvalidPausePath, "--json"),
  ) as { ready: Array<{ id: string }>; paused: string[] };
  assert.deepEqual(
    readySuffixed.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(readySuffixed.paused, ["paused-row"]);

  const indentedCurrentPath = join(root, "indented-current.md");
  writeFileSync(
    indentedCurrentPath,
    [
      "# Indented heading",
      "  ## Current state",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| paused-row | Paused | pending | #1 | no |",
      '<!-- orch:paused {"item paused-row": "Owner pause"} -->',
      "",
    ].join("\n"),
  );
  assert.notEqual(run("plan", "ready", "--file", indentedCurrentPath, "--json").status, 0);
  writeFileSync(
    indentedCurrentPath,
    readFileSync(indentedCurrentPath, "utf8").replace(
      '{"item paused-row": "Owner pause"}',
      '{"plan": "Owner pause"}',
    ),
  );
  assert.notEqual(run("plan", "ready", "--file", indentedCurrentPath, "--json").status, 0);

  const indentedSubPath = join(root, "indented-sub.md");
  writeFileSync(
    indentedSubPath,
    [
      "# Indented subheading inside Current state",
      "## Current state",
      "  ## Later",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| open-row | Open | pending | #1 | no |",
      "| paused-row | Paused | pending | #2 | no |",
      '<!-- orch:paused {"item paused-row": "Owner pause"} -->',
      "",
    ].join("\n"),
  );
  const indentedSubReady = JSON.parse(
    output("plan", "ready", "--file", indentedSubPath, "--json"),
  ) as { ready: Array<{ id: string }>; paused: string[] };
  assert.deepEqual(
    indentedSubReady.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(indentedSubReady.paused, ["paused-row"]);

  assert.equal(run("plan", "capsule", indentedCurrentPath, "--json").status, 0);
  assert.equal(run("plan", "compact", indentedCurrentPath, "--dry-run", "--json").status, 0);

  const reservedPath = join(root, "reserved.md");
  writeFileSync(
    reservedPath,
    [
      "# Reserved plan",
      "## Current state",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| reserved-row | Reserved | pending | #1 | no |",
      "| open-row | Open | pending | #2 | no |",
      "| retired-row | Retired | pending | #3 | no |",
      "",
    ].join("\n"),
  );
  writeFileSync(
    `${reservedPath}.dispatch.json`,
    JSON.stringify({
      "launch-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
      },
      "launch-fedcba9876543210fedcba9876543210": {
        item: "retired-row",
        step: "old-step",
        state: "pending",
        retired: "no child found",
      },
    }),
  );
  const reservedReady = JSON.parse(output("plan", "ready", "--file", reservedPath, "--json")) as {
    ready: Array<{ id: string }>;
    reserved: Array<{ key: string; item: string; step: string }>;
  };
  assert.deepEqual(
    reservedReady.ready.map((entry) => entry.id),
    ["open-row", "retired-row"],
  );
  assert.deepEqual(reservedReady.reserved, [
    {
      key: "launch-0123456789abcdef0123456789abcdef",
      item: "reserved-row",
      step: "review-step",
    },
  ]);

  const badReceipts: Array<Record<string, unknown>> = [
    {
      "launch-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
        thread: null,
      },
    },
    {
      "launch-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
        retired: false,
      },
    },
    {
      "launch-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
        repo: 123,
      },
    },
    {
      "launch-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
        applied: "yes",
      },
    },
    {
      "complete-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
        thread: "t1",
      },
    },
    {
      "milestone-0123456789abcdef0123456789abcdef": {
        item: "reserved-row",
        step: "review-step",
        state: "pending",
      },
    },
  ];
  for (const payload of badReceipts) {
    writeFileSync(`${reservedPath}.dispatch.json`, JSON.stringify(payload));
    assert.equal(run("plan", "ready", "--file", reservedPath, "--json").status, 2);
  }

  const activeReservedPath = join(root, "active-reserved.md");
  writeFileSync(
    activeReservedPath,
    [
      "# Active reserved",
      "## Current state",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| prog-row | In progress | in progress | #1 | no |",
      "| block-row | Blocked | blocked | #2 | no |",
      "| done-row | Done | done | #3 | no |",
      "| drop-row | Dropped | dropped | #5 | no |",
      "| comp-row | Completed | completed | #6 | no |",
      "| cancel-row | Cancelled | cancelled | #7 | no |",
      "| abort-row | Aborted | aborted | #8 | no |",
      "| paused-row | Paused | in progress | #4 | no |",
      '<!-- orch:paused {"ref #4": "Owner pause"} -->',
      "",
    ].join("\n"),
  );
  writeFileSync(
    `${activeReservedPath}.dispatch.json`,
    JSON.stringify({
      "launch-11111111111111111111111111111111": {
        item: "prog-row",
        step: "review-step",
        state: "pending",
      },
      "launch-22222222222222222222222222222222": {
        item: "block-row",
        step: "retry-step",
        state: "pending",
      },
      "launch-33333333333333333333333333333333": {
        item: "done-row",
        step: "done-step",
        state: "pending",
      },
      "launch-55555555555555555555555555555555": {
        item: "drop-row",
        step: "drop-step",
        state: "pending",
      },
      "launch-66666666666666666666666666666666": {
        item: "comp-row",
        step: "comp-step",
        state: "pending",
      },
      "launch-77777777777777777777777777777777": {
        item: "cancel-row",
        step: "cancel-step",
        state: "pending",
      },
      "launch-88888888888888888888888888888888": {
        item: "abort-row",
        step: "abort-step",
        state: "pending",
      },
      "launch-44444444444444444444444444444444": {
        item: "paused-row",
        step: "paused-step",
        state: "pending",
      },
    }),
  );
  const activeReady = JSON.parse(
    output("plan", "ready", "--file", activeReservedPath, "--json"),
  ) as {
    ready: Array<{ id: string }>;
    reserved: Array<{ item: string }>;
  };
  assert.deepEqual(activeReady.ready, []);
  assert.deepEqual(
    activeReady.reserved.map((entry) => entry.item),
    ["prog-row", "block-row"],
  );
});
