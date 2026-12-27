import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runRetroCommand } from "./entry.ts";

const now = "2026-12-26T12:00:00Z";
const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const table =
  "## Current state\n\n| ID | Item | State | PR / issue | Needs owner | Note | After | Threads |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n";

function fixture(t: TestContext, enabled = true) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "backlog-plans-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "events.jsonl");
  fs.writeFileSync(assetsPath, `preferences: {priority: {enabled: ${enabled}}}\n`);
  fs.writeFileSync(ledger, "");
  fs.mkdirSync(join(cwd, "planning"));
  const env = { HOME: cwd, PATH: process.env.PATH ?? "", CODEX_THREAD_ID: "fixture" };
  const argv = [
    "--repo",
    "demo",
    "--assets",
    assetsPath,
    "--ledger",
    ledger,
    "--now",
    now,
    "--plans-dir",
    "planning",
  ];
  return {
    cwd,
    assetsPath,
    ledger,
    env,
    argv,
    write: (file: string, source: string | Buffer) => fs.writeFileSync(join(cwd, file), source),
  };
}

function parity(box: ReturnType<typeof fixture>, extra: string[], status = 0): string {
  const args = [...box.argv, ...extra];
  const expected = spawnSync("python3", [oracle, "backlog", ...args], {
    cwd: box.cwd,
    env: { ...box.env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1", PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(expected.status, status, expected.stderr);
  assert.deepEqual(runRetroCommand("backlog", args, box), {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout,
    stderr: expected.stderr,
  });
  return expected.stdout;
}

void test("all plans contribute readiness, blocking, owner interruptions and closure", (t) => {
  const box = fixture(t);
  box.write(
    "planning/a.md",
    table +
      "| base | Base | pending | example/demo#8 | no | [P2] effort=medium risk: low | | thread-a |\n" +
      "| child | Child | blocked on #8 | example/demo#9 | yes: waiting for #10 | [P1] | base | thread-b |\n" +
      "| done | Done | done | example/demo#20 | no | | | |\n" +
      "| fresh | Fresh closure | pending | example/demo#21 | no | | | |\n" +
      "| stale | Stale closure | pending | example/demo#22 | no | | | |\n" +
      '<!-- orch:paused {"item child":"waiting for example/demo#8 and example/demo#10"} -->\n',
  );
  box.write(
    "planning/b.md",
    table +
      "| other | Other | pending | example/demo#10 | no | | | |\n" +
      "| paused | Paused | pending | example/demo#11 | no | | | |\n" +
      '<!-- orch:paused {"ref example/demo#11":"waiting for example/demo#10"} -->\n',
  );
  box.write(
    "planning/c.md",
    table +
      "| closed | Closed | pending | example/demo#23 | no | | | |\n" +
      "<!-- orch:closed done -->\n",
  );
  box.write(
    "planning/ignored.log.md",
    table + "| ignored | History | pending | example/demo#24 | no | | | |\n",
  );
  box.write(
    ".forge-states.json",
    JSON.stringify({
      "example/demo": {
        "21": { state: "closed", ts: now },
        "22": { state: "merged", ts: "2026-12-01T00:00:00Z" },
      },
    }),
  );
  const rows = [20, 23].map((number) =>
    JSON.stringify({ event: "friction", repo: "demo", issue: "example/demo#" + number, ts: now }),
  );
  box.write("events.jsonl", rows.join("\n") + "\n");
  const out = parity(box, ["--full"]);
  assert.match(out, pythonRegex("#8:.*blocks 1 item"));
  assert.match(out, pythonRegex("#10:.*blocks 2 item"));
  assert.match(out, pythonRegex("#22: unverified"));
  assert.doesNotMatch(out, pythonRegex("^#2[0134]:", "m"));
});

void test("explicit path and slug use the implicit repo and filter diagnostics", (t) => {
  const box = fixture(t);
  box.write("planning/a.md", table + "| named | Named | pending | #7 | no | [P0] | | |\n");
  box.write("outside.md", table + "| outside | Outside | pending | #8 | no | [P1] | | |\n");
  box.write("planning/b.md", table + "| other | Other | pending | example/demo#9 | no | | | |\n");
  assert.match(parity(box, ["--plan", "a"]), pythonRegex("action: dispatch #7 next"));
  assert.match(parity(box, ["--plan", "./outside.md"]), pythonRegex("action: dispatch #8 next"));
});

void test("plan read errors with enabled and disabled Priority match before reading the ledger", (t) => {
  for (const enabled of [true, false]) {
    const box = fixture(t, enabled);
    box.write("planning/bad.md", Buffer.from([0xff]));
    const read = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const diagnostic = enabled
        ? pythonRegex("restore access to plan")
        : pythonRegex("unable to read backlog evidence");
      assert.match(parity(box, [], 1), diagnostic);
      assert.match(parity(box, ["--plan", "missing plan"], 1), diagnostic);
      assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

void test("range and Markdown refs use the plan repo and skip pull request URLs as candidates", (t) => {
  const box = fixture(t, false);
  box.write(
    "planning/a.md",
    "### Repository\n- example/demo\n\n" +
      table +
      "| range | Range | pending | #7-8, [PR](https://github.com/example/demo/pull/10) | no | [P3] | | |\n" +
      '<!-- orch:paused {"plan":"wait for #9","item range":"wait for #11"} -->\n',
  );
  box.write(
    "planning/b.md",
    "Repo: example/demo\n" +
      table +
      "| ready | Ready | pending | #9 | no | | | |\n" +
      "| separate | Separate | pending | #11 | no | | | |\n",
  );
  const out = parity(box, ["--full"]);
  assert.match(out, pythonRegex("#9: blocks 1 item"));
  assert.doesNotMatch(out, pythonRegex("#11: blocks"));
  assert.doesNotMatch(out, pythonRegex("^#10:", "m"));
  assert.match(parity(box, ["--plan", "a"]), pythonRegex("action: none"));
});

void test("a named external file replaces the directory plan of the same slug", (t) => {
  const box = fixture(t);
  box.write("planning/a.md", table + "| old | Old | pending | example/demo#7 | no | | | |\n");
  box.write("a.md", table + "| new | New | pending | #8 | no | | | |\n");
  const out = parity(box, ["--plan=a.md"]);
  assert.match(out, pythonRegex("action: dispatch #8 next"));
  assert.ok(!out.includes("#7"));
});
