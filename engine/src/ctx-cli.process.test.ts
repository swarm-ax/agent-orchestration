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

void test("plan lookup, ready and sync expose by-ref queries, critical-path order, overlap and rollback", (t) => {
  const root = temporary(t);
  const path = join(root, "wave.md");
  const db = join(root, "wave.sqlite");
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

  const synced = JSON.parse(output("plan", "sync", "--file", path, "--db", db, "--json")) as {
    status: string;
    mode: string;
  };
  assert.equal(synced.status, "synced");
  assert.equal(synced.mode, "structured");
  assert.ok(readFileSync(path, "utf8").includes("<!-- orch:items:start -->"));
  assert.ok(readFileSync(path, "utf8").includes("keep me"));

  const rolledBack = JSON.parse(
    output("plan", "sync", "--file", path, "--db", db, "--rollback", "--json"),
  ) as { status: string; mode: string; reason: string };
  assert.equal(rolledBack.status, "deferred");
  assert.equal(rolledBack.mode, "markdown");
  assert.ok(rolledBack.reason.includes("rollback"));

  const resumed = JSON.parse(
    output("plan", "sync", "--file", path, "--db", db, "--resume-structured", "--json"),
  ) as { status: string; mode: string };
  assert.equal(resumed.status, "synced");
  assert.equal(resumed.mode, "structured");

  // Diverged table causes --rollback to exit 2 (rejected, not false-pass 0).
  const validText = readFileSync(path, "utf8");
  writeFileSync(path, validText.replace("Standalone", "Manual edit"));
  const rejectedDiverged = run("plan", "sync", "--file", path, "--db", db, "--rollback", "--json");
  assert.equal(rejectedDiverged.status, 2);

  // Malformed marker causes --rollback to exit 2 (rejected, not false-pass 0).
  writeFileSync(path, validText.replace("<!-- orch:items:end -->", "<!-- orch:items:broken -->"));
  const rejectedMalformed = run("plan", "sync", "--file", path, "--db", db, "--rollback", "--json");
  assert.equal(rejectedMalformed.status, 2);

  // Repeating --rollback while rollback IS active still rejects corrupt markers with exit 2.
  writeFileSync(path, validText);
  assert.equal(run("plan", "sync", "--file", path, "--db", db, "--rollback", "--json").status, 0);
  writeFileSync(path, validText.replace("<!-- orch:items:end -->", "<!-- orch:items:broken -->"));
  const rejectedRepeatRollback = run(
    "plan",
    "sync",
    "--file",
    path,
    "--db",
    db,
    "--rollback",
    "--json",
  );
  assert.equal(rejectedRepeatRollback.status, 2);
});
