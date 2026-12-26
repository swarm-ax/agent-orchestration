// Whitelist tests for static shell variable/cd resolution, stdin recovery, and alias handling (#618).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { extract, orchCalls, words } from "./calls.ts";

const HOME = "/h";

void test("whitelist: whole-statement literal assignments resolve; non-literal or scoped assignments are unresolved", () => {
  assert.deepEqual(orchCalls("A=foo\nexport B='bar'; scripts/orch item $A $B", HOME), [
    { words: ["item", "foo", "bar"] },
  ]);
  for (const line of [
    "X=$(git rev-parse HEAD); scripts/orch item done $X",
    'X="$(cat f)"; scripts/orch item done $X',
    "X=`cmd`; scripts/orch item done $X",
    'X="$UNKNOWN/a"; scripts/orch item done $X',
    "X=a*; scripts/orch item done $X",
  ])
    assert.deepEqual(orchCalls(line, HOME), [{ words: ["item", "done"], skip: "variable" }], line);

  for (const line of [
    "X=a; false && X=b; scripts/orch item $X",
    "X=a; true || X=b; scripts/orch item $X",
    "X=a; X=b true; scripts/orch item $X",
    "X=a; X=b scripts/orch item $X",
    "X=a; for X in b c; do echo $X; done; scripts/orch item $X",
    "X=a; read X; scripts/orch item $X",
    "X=a; unset X; scripts/orch item $X",
    "X=a; X+=b; scripts/orch item $X",
    "X=a; X=$(echo b); scripts/orch item $X",
  ])
    assert.deepEqual(orchCalls(line, HOME), [{ words: ["item"], skip: "variable" }], line);
});

void test("whitelist: unquoted $NAME with empty, space, or glob value is unresolved", () => {
  assert.deepEqual(orchCalls('A="--plan p --json"; scripts/orch item $A', HOME), [
    { words: ["item"], skip: "variable" },
  ]);
  assert.deepEqual(orchCalls("E=; scripts/orch item $E", HOME), [
    { words: ["item"], skip: "variable" },
  ]);
  assert.deepEqual(words("item $G", HOME, { G: "a*" }), { words: ["item"], skip: "variable" });
  assert.deepEqual(orchCalls('A="a b"; E=""; scripts/orch item "$A" "$E"', HOME), [
    { words: ["item", "a b", ""] },
  ]);
});

void test("whitelist: whole-statement cd resolves; other cd, pushd, subshell or group is unresolved", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-cd-"));
  try {
    const since = Date.parse("2026-12-24T00:00:00Z");
    const at = new Date(since + 3_600_000).toISOString();
    const row = (command: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        cwd: "/base",
        message: { content: [{ type: "tool_use", input: { command } }] },
      });
    writeFileSync(
      join(top, "cd.jsonl"),
      [
        row("cd /abs/dir; scripts/orch policy"),
        row("cd rel\nscripts/orch severity"),
        row("cd $UNKNOWN; scripts/orch policy --a"),
        row('cd "$(pwd)/sub"; scripts/orch policy --b'),
        row("false && cd /x; scripts/orch policy --c"),
        row("cd /a || cd /b; scripts/orch policy --d"),
        row("pushd /x; scripts/orch policy --e"),
        row("(true; cd /x); scripts/orch policy --f"),
        row("(cd /x && scripts/orch policy --g)"),
        row("{ cd /x; scripts/orch policy --h; }"),
      ].join("\n"),
    );
    const found = extract([top], since, HOME);
    assert.deepEqual(
      found.calls.map(({ argv, cwd }) => [argv.join(" "), cwd]),
      [
        ["policy", "/abs/dir"],
        ["severity", "/base/rel"],
      ],
    );
    assert.deepEqual(
      found.skipped.map(({ argv, skip }) => [argv.join(" "), skip]),
      [
        ["policy --a", "variable"],
        ["policy --b", "variable"],
        ["policy --c", "variable"],
        ["policy --d", "variable"],
        ["policy --e", "variable"],
        ["policy --f", "variable"],
        ["policy --g", "variable"],
        ["policy --h", "variable"],
      ],
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("whitelist: heredoc by position, literal echo/printf pipe, and --report - / other stdin", () => {
  const twoIdentical = [
    "scripts/orch dispatch-check --observed - <<'EOF'",
    '{"n":1}',
    "EOF",
    "scripts/orch dispatch-check --observed - <<'EOF'",
    '{"n":2}',
    "EOF",
  ].join("\n");
  assert.deepEqual(orchCalls(twoIdentical, HOME), [
    { words: ["dispatch-check", "--observed", "-"], stdin: '{"n":1}\n' },
    { words: ["dispatch-check", "--observed", "-"], stdin: '{"n":2}\n' },
  ]);
  const twoOnOne = [
    "cat <<A >f; scripts/orch dispatch-check --observed - <<B",
    "a",
    "A",
    "b",
    "B",
  ].join("\n");
  assert.deepEqual(orchCalls(twoOnOne, HOME), [
    { words: ["dispatch-check", "--observed", "-"], skip: "variable" },
  ]);

  assert.deepEqual(orchCalls("echo '{\"r\":1}' | scripts/orch review --report -", HOME), [
    { words: ["review", "--report", "-"], stdin: '{"r":1}\n' },
  ]);
  assert.deepEqual(orchCalls("printf '%s' '{\"r\":2}' | scripts/orch review --report=-", HOME), [
    { words: ["review", "--report=-"], stdin: '{"r":2}' },
  ]);

  for (const line of [
    "scripts/orch review --report -",
    "scripts/orch review --report=-",
    "jq . f | scripts/orch review --report -",
    "cat <<'EOF' >f; scripts/orch dispatch-check --observed -\n{}\nEOF",
  ])
    assert.equal(orchCalls(line, HOME)[0]?.skip, "variable", line);
});

void test("whitelist: alias O=/path/orch.py is resolved or counted as unparsed, never dropped", () => {
  assert.deepEqual(orchCalls("O=/path/orch.py; python3 $O select --json", HOME), [
    { words: ["select", "--json"] },
  ]);
  assert.deepEqual(orchCalls('O=/s/scripts/orch.py; python3 "$O" board', HOME), [
    { words: ["board"] },
  ]);
  const unres = orchCalls("O=$(which orch.py); python3 $O select", HOME);
  assert.equal(unres.length, 1);
  assert.equal(unres[0]?.skip, "unparsed");
});

void test("whitelist: prototype-less env does not throw on Object.prototype property names", () => {
  assert.deepEqual(orchCalls("scripts/orch item $constructor", HOME), [
    { words: ["item"], skip: "variable" },
  ]);
  assert.deepEqual(orchCalls("scripts/orch item $toString", HOME), [
    { words: ["item"], skip: "variable" },
  ]);
});
