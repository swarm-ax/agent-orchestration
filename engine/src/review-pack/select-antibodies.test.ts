import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import { briefStream } from "../brief.ts";
import { selectPathAntibodies, type PathAntibody } from "./antibodies.ts";

const antibody = (
  path: string,
  invariant: string,
  weight: number,
  recordedAtMs = 100,
): PathAntibody => ({
  path,
  invariant,
  weight,
  recordedAtMs,
});

const baseCompile = {
  mode: "compile",
  text: [
    "GOAL: update routing telemetry",
    "CONTEXT / KNOWN FACTS: synthetic test fixture",
    "VERIFICATION: run unit tests",
  ].join("\n\n"),
  role: "implementer",
  header: ["OWNER_LANGUAGE: English", "SERVICE_TIER: standard"],
  selection: "codex:gpt-6-2-sol@high",
  waitTable: "| Harness | Wait (over 1 min) |\n| codex | wait |",
  harness: "codex",
  acks: false,
  ref: "#618",
  paths: ["engine/src/commands-routing/record-rows.ts"],
  reviewRequired: true,
  policy: { Land: "Follow land-check." },
};

void test("selectPathAntibodies rejects control characters, colons, traversal, and absolute paths", () => {
  const records: PathAntibody[] = [
    antibody("src", "valid", 1),
    antibody("src\ncontrol", "newline", 50),
    antibody("src\tcontrol", "tab", 50),
    antibody("src:colon", "colon", 50),
    antibody("src/../src", "traversal", 50),
    antibody("/src", "absolute", 50),
    antibody("src\\child", "backslash", 50),
    antibody("\u200bsrc", "zero-width", 50),
    antibody("\u0378src", "unassigned-cn", 50),
    antibody("src/\ufdd0nonchar", "noncharacter-cn", 50),
  ];
  assert.equal(selectPathAntibodies(records, ["src/file.ts"], 100), "valid");
  assert.equal(selectPathAntibodies(records, ["src\ncontrol/file.ts"], 100), "");
  assert.equal(selectPathAntibodies(records, ["src:colon/file.ts"], 100), "");
  assert.equal(selectPathAntibodies(records, ["\u0378src/file.ts"], 100), "");
  assert.equal(selectPathAntibodies(records, ["src/\ufdd0nonchar/file.ts"], 100), "");
  assert.equal(
    selectPathAntibodies([antibody("my dir", "spaced", 1)], ["my dir/file.ts"], 100),
    "spaced",
  );
});

void test("selectPathAntibodies keeps dot-prefixed tilde literal and obeys segment boundaries", () => {
  const records: PathAntibody[] = [
    antibody("~synthetic", "tilde literal", 2),
    antibody("src/co", "partial segment", 100),
    antibody("src/core", "directory match", 3),
    antibody("src/core/a.ts", "exact match", 5),
  ];
  assert.equal(selectPathAntibodies(records, ["./~synthetic/file.ts"], 100), "tilde literal");
  assert.equal(
    selectPathAntibodies(records, ["src/core/a.ts"], 100),
    "exact match | directory match",
  );
});

void test("selectPathAntibodies deduplicates invariants, caps at 3, and stays within 120 UTF-8 bytes", () => {
  const records: PathAntibody[] = [
    antibody("src", "dup\r\n  invariant", 10),
    antibody("src/a.ts", "dup invariant", 2),
    antibody("src", "second-" + "界".repeat(60), 5),
    antibody("src", "third-" + "🚀".repeat(60), 3),
    antibody("src", "fourth-dropped", 2),
  ];
  const result = selectPathAntibodies(records, ["src/a.ts"], 100);
  assert.ok(result.isWellFormed());
  assert.ok(Buffer.byteLength(result, "utf8") <= 120);
  const parts = result.split(" | ");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "dup invariant");
  assert.ok(!result.includes("fourth-dropped"));
  for (const part of parts) assert.equal(part, part.trimEnd());
});

void test("compileBrief emits PATH ANTIBODIES in Zone B for all roles and omits when paths are empty", () => {
  const antibodies = [antibody("engine/src/commands-routing", "preserve mask omission", 4, 100)];
  for (const role of ["implementer", "reviewer", "orchestrator"] as const) {
    const reply = briefStream(JSON.stringify({ ...baseCompile, role, antibodies, nowMs: 100 }));
    assert.ok("brief" in reply, JSON.stringify(reply));
    assert.ok(
      reply.brief.includes("PATH ANTIBODIES: preserve mask omission"),
      `${role}: missing PATH ANTIBODIES`,
    );
    assert.ok(reply.brief.indexOf("PATHS:") < reply.brief.indexOf("PATH ANTIBODIES:"));
    assert.ok(reply.brief.indexOf("PATH ANTIBODIES:") < reply.brief.indexOf("GOAL:"));
  }

  const noPaths = briefStream(
    JSON.stringify({ ...baseCompile, paths: [], antibodies, nowMs: 100 }),
  );
  assert.ok("brief" in noPaths);
  assert.ok(!noPaths.brief.includes("PATH ANTIBODIES:"));
});
