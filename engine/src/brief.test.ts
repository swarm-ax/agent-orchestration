import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { briefStream } from "./brief.ts";
import { pythonRegex } from "./parity/regex.ts";

const inputs =
  "GOAL: Fix the parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run parser tests.";
const waitTable = readFileSync(
  new URL("../../skills/agent-orchestration/references/harnesses.md", import.meta.url),
  "utf8",
);
const fixture = {
  mode: "compile",
  text: inputs,
  role: "implementer",
  header: ["SERVICE_TIER: default", "OWNER_LANGUAGE: es"],
  selection: "pool-a:engine-a@high",
  waitTable,
  harness: "t3",
  acks: false,
  ref: "EX-23",
  paths: [],
  reviewRequired: true,
  policy: {},
} as const;
const review = {
  head: "b".repeat(40),
  checks: ["lint"],
  rerun: false,
  command: "orch.py review-round --brief --ref EX-23 --head " + "b".repeat(40),
  blocking: ["security"],
  rounds: [
    {
      base: "a".repeat(40),
      head: "c".repeat(40),
      result: "findings",
      finding_classes: { security: 1 },
    },
  ],
};

function compileBrief(request: object) {
  const reply = briefStream(JSON.stringify(request));
  if ("error" in reply) throw new Error(reply.error);
  assert.ok("brief" in reply);
  return reply;
}

function checkBrief(text: string, role: string) {
  const reply = briefStream(JSON.stringify({ mode: "check", text, role }));
  assert.ok("missing" in reply);
  return reply.missing;
}

const common = [
  "GOAL",
  "CONTEXT / KNOWN FACTS",
  "VERIFICATION",
  "OWNER_LANGUAGE",
  "ACKS",
  "SELECTION",
  "SERVICE_TIER",
  "CONSTRAINTS",
  "WAITING",
  "REPORT",
  "IF BLOCKED",
];
const byRole = {
  implementer: [...common, "PUBLISH_MODE", "LANDING", "WORKER_SELF_REVIEW", "SELF_REVIEW_CAP"],
  orchestrator: [...common, "PUBLISH_MODE", "LANDING"],
  reviewer: [
    ...common,
    "REVIEWED HEAD",
    "PRIOR FINDINGS",
    "REVIEWED RANGES",
    "REVIEW VERIFICATION",
    "REVIEW FINDINGS",
    "DELTA BLOCKING CLASSES",
    "VERDICT",
  ],
} as const;

for (const role of ["implementer", "reviewer", "orchestrator"] as const) {
  void test(`lint checks each mandatory field for ${role}`, () => {
    const { brief } = compileBrief({
      ...fixture,
      role,
      ...(role === "reviewer" ? { review } : {}),
    });
    assert.deepEqual(checkBrief(brief, role), []);
    for (const field of byRole[role]) {
      const without = brief
        .split("\n")
        .filter((line) => !line.startsWith(field + ":"))
        .join("\n");
      assert.deepEqual(checkBrief(without, role), [field], field);
    }
  });
}

void test("compile defaults hold publication and preserve the bytes hashed in the receipt", () => {
  const { brief, brief_sha } = compileBrief(fixture);
  assert.ok(brief.includes("PUBLISH_MODE: ready+hold"));
  assert.ok(brief.includes("WORKER_SELF_REVIEW: cheap"));
  assert.ok(brief.includes("OWNER_LANGUAGE: es"));
  assert.ok(brief.includes("`t3_background_wait`"));
  assert.ok(brief.includes("DOC REVIEW: If editing or reviewing agent-facing docs"));
  for (const pruned of ["PHASE:", "REVIEWED HEAD:"]) assert.ok(!brief.includes(pruned));
  assert.equal(brief_sha, createHash("sha256").update(brief).digest("hex"));
  assert.deepEqual(compileBrief(fixture), { brief, brief_sha });
});

void test("compile applies explicit policy, path, stage and harness options", () => {
  const { brief } = compileBrief({
    ...fixture,
    harness: "Claude Code",
    phase: "prepare",
    paths: ["docs/AGENTS.md"],
    acks: true,
    selfReview: "none",
    publishMode: "queue-on-publish",
    reviewRequired: true,
    policy: { Implement: "Follow the parser guide", Land: "Use the repository adapter" },
  });
  for (const expected of [
    "PUBLISH_MODE: ready+hold",
    "WORKER_SELF_REVIEW: none",
    "Follow the parser guide",
    "Use the repository adapter",
    "ACKS: Report",
    "DOC REVIEW:",
    "PHASE: Preparation",
    "`Bash`",
  ])
    assert.ok(brief.includes(expected), expected);
  assert.ok(!brief.includes("SELF_REVIEW_CAP:"));
});

void test("compile includes review ranges and recorded findings; unknown harnesses use a blocking wait", () => {
  const { brief } = compileBrief({
    ...fixture,
    role: "reviewer",
    review,
    harness: "another harness",
  });
  for (const expected of [
    review.head,
    review.command,
    "c".repeat(40),
    "security=1",
    "lint",
    "One blocking command",
  ]) {
    assert.ok(brief.includes(expected), expected);
  }
  assert.ok(!brief.includes("PUBLISH_MODE:"));
  assert.ok(!brief.includes("WORKER_SELF_REVIEW:"));
});

void test("compiler rejects duplicate or foreign blocks and ignores headings in fenced examples", () => {
  assert.throws(
    () => compileBrief({ ...fixture, text: inputs + "\nGOAL: another" }),
    pythonRegex("keep one GOAL"),
  );
  assert.throws(
    () => compileBrief({ ...fixture, text: inputs + "\nPUBLISH_MODE: queue" }),
    pythonRegex("indent or quote a literal PUBLISH_MODE"),
  );
  assert.throws(
    () => compileBrief({ ...fixture, text: "GOAL: x\n```\nCONTEXT / KNOWN FACTS: sample\n```" }),
    pythonRegex("add a non-empty CONTEXT"),
  );
});

void test("keeps pasted workspace and uppercase context labels", () => {
  const text = inputs.replace(
    "CONTEXT / KNOWN FACTS: Quotes fail.",
    [
      "WORKSPACE: use the supplied checkout",
      "CONTEXT / KNOWN FACTS: Quotes fail.",
      "PR: the existing pull request",
      "**IMPORTANT:** Keep the public contract.",
    ].join("\n"),
  );
  const { brief } = compileBrief({ ...fixture, text });
  assert.ok(brief.includes("WORKSPACE: use the supplied checkout"));
  assert.ok(
    brief.includes("PR: the existing pull request\n**IMPORTANT:** Keep the public contract."),
  );
});

void test("repo verification defaults and coordinator milestones preserve overrides", () => {
  const policy = { Verification: "Run make verify", Review: "Follow the doc-review loop" };
  const text = inputs.split("\n").slice(0, 2).join("\n");
  const { brief } = compileBrief({
    ...fixture,
    text,
    policy,
    paths: ["src/**"],
    parent: "thread-123",
  });
  assert.ok(brief.includes("VERIFICATION: Run make verify"));
  assert.ok(brief.includes("COORDINATOR: thread-123"));
  const explicit = compileBrief({
    ...fixture,
    text: inputs,
    policy,
    role: "reviewer",
    review,
    paths: ["src/**"],
  });
  assert.ok(explicit.brief.includes("VERIFICATION: Run parser tests."));
  assert.ok(!explicit.brief.includes("DOC REVIEW:"));
  const inherited = compileBrief({ ...fixture, text, policy, role: "reviewer", review });
  assert.ok(inherited.brief.includes("\nVERIFICATION: Run make verify\n"));
});

void test("review history is evidence and a reviewer still needs a verification command", () => {
  const text = inputs.split("\n").slice(0, 2).join("\n");
  const vacantReview = { ...review, checks: [], rounds: [] };
  for (const record of [vacantReview, review]) {
    const req = { ...fixture, text, role: "reviewer", review: record };
    assert.throws(() => compileBrief(req), pythonRegex("add a non-empty VERIFICATION: block"));
    assert.throws(
      () => compileBrief({ ...req, policy: { Verification: "   " } }),
      pythonRegex("add a non-empty VERIFICATION: block"),
    );
  }
});

void test("rejects a preamble and preserves it when moved into known facts", () => {
  const preamble = "The parser lives in src/parse.py.";
  assert.throws(
    () => compileBrief({ ...fixture, text: preamble + "\n\n" + inputs }),
    pythonRegex("move text before the first field into CONTEXT / KNOWN FACTS: and rerun launch"),
  );
  const text = inputs.replace("Quotes fail.", "Quotes fail.\n" + preamble);
  const payload = compileBrief({ ...fixture, text });
  assert.ok(payload.brief.includes(preamble));
  assert.equal(payload.brief_sha, createHash("sha256").update(payload.brief).digest("hex"));
});

void test("explains how to quote generated headings inside known facts", () => {
  const text = inputs.replace("Quotes fail.", "Quotes fail.\nVERDICT: findings");
  assert.throws(
    () => compileBrief({ ...fixture, text }),
    pythonRegex("indent or quote a literal VERDICT: line inside CONTEXT / KNOWN FACTS:"),
  );
  const { brief } = compileBrief({ ...fixture, text: text.replace("VERDICT:", "> VERDICT:") });
  assert.ok(brief.includes("Quotes fail.\n> VERDICT: findings"));
});

void test("accepts the legacy report, landing constraints, and reviewer-only blocks", () => {
  const manual = common
    .map((field) =>
      field === "REPORT" ? "REPORT (short, required): STATUS first" : `${field}: example`,
    )
    .join("\n");
  assert.deepEqual(
    checkBrief(manual + "\nPUBLISH_MODE: ready+hold\nWORKER_SELF_REVIEW: none", "implementer"),
    [],
  );
  const legacy =
    manual + "\n" + Array.from({ length: 4 }, () => "REVIEWER ONLY: example").join("\n");
  assert.deepEqual(checkBrief(legacy, "reviewer"), []);
});

void test("report lint checks whole receipt fields and exempts reviewer verdicts", () => {
  const report = compileBrief({ ...fixture, role: "implementer" }).brief;
  assert.deepEqual(checkBrief(report.replace("PR (full URL", "PRIOR (full URL"), "implementer"), [
    "REPORT (orch-receipt schema)",
  ]);
  const reviewer = compileBrief({ ...fixture, role: "reviewer", review }).brief;
  assert.ok(reviewer.includes("REPORT: Start with VERDICT."));
  assert.deepEqual(checkBrief(reviewer, "reviewer"), []);
});

void test("Zone A prefix is byte-identical across different tasks sharing repo policy, role, and harness", () => {
  const shared = {
    ...fixture,
    policy: { Implement: "Follow repo guide", Land: "Use landing queue" },
    paths: ["src/**"],
  };
  const staticHeaders = [
    "SERVICE_TIER: default",
    "OWNER_LANGUAGE: es",
    "supervision: standard",
    "verify: run unit suite",
    "escalate on (scope change)",
    "escalation cap: 2",
  ];
  const first = compileBrief({
    ...shared,
    header: [
      ...staticHeaders,
      "workspace: /tmp/ws-1",
      "rubric: 1/1/1",
      "resume: turn-1",
      "phase close or handback: stop after PR",
      "deg_line: degraded=false",
    ],
    text: "WORKSPACE: /tmp/ws-1\nGOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run parser tests.",
    selection: "pool-a:engine-a@high",
    paths: ["src/parser.ts"],
  }).brief;
  const second = compileBrief({
    ...shared,
    header: [
      ...staticHeaders,
      "workspace: /tmp/ws-2",
      "rubric: 2/1/2",
      "resume: turn-4",
      "phase close or handback: stop after tests",
      "deg_line: degraded=true",
    ],
    text: "WORKSPACE: /tmp/ws-2\nGOAL: Fix lexer.\nCONTEXT / KNOWN FACTS: Escapes fail.\nVERIFICATION: Run lexer tests.",
    selection: "pool-b:engine-b@medium",
    paths: ["src/lexer.ts"],
  }).brief;
  const zoneA = (text: string) => {
    const start = text.indexOf("\nIF BLOCKED:");
    assert.ok(start > 0);
    const end = text.indexOf("\n\n", start);
    return text.slice(0, end === -1 ? text.length : end);
  };
  assert.equal(zoneA(first), zoneA(second));
  assert.ok(first.indexOf("IF BLOCKED:") < first.indexOf("WORKSPACE:"));
  assert.ok(first.indexOf("WORKSPACE:") < first.indexOf("workspace: /tmp/ws-1"));
  assert.ok(first.indexOf("workspace: /tmp/ws-1") < first.indexOf("PATHS:"));
  assert.ok(first.indexOf("PATHS:") < first.indexOf("SELF_REVIEW_CAP:"));
  assert.ok(first.indexOf("SELF_REVIEW_CAP:") < first.indexOf("rubric: 1/1/1"));
  assert.ok(first.indexOf("rubric: 1/1/1") < first.indexOf("GOAL:"));
  assert.ok(first.indexOf("GOAL:") < first.indexOf("SELECTION:"));
});

void test("explicit non-doc paths suppress DOC REVIEW even when policy mentions doc-review; doc paths include it", () => {
  const policy = { Review: "Follow the doc-review loop", Implement: "Follow writing-for-agents" };
  const nonDoc = compileBrief({
    ...fixture,
    policy,
    paths: ["src/**"],
  }).brief;
  assert.ok(!nonDoc.includes("DOC REVIEW:"));
  for (const docPaths of [["skills/foo/SKILL.md"], ["docs/AGENTS.md"]]) {
    const withDocs = compileBrief({ ...fixture, policy, paths: docPaths }).brief;
    assert.ok(withDocs.includes("DOC REVIEW: Apply"), docPaths.join(","));
  }
  const explicitFalse = compileBrief({
    ...fixture,
    policy,
    paths: ["docs/AGENTS.md"],
    docs: false,
  }).brief;
  assert.ok(!explicitFalse.includes("DOC REVIEW:"));
});

void test("checkBrief accepts both old and new section orders", () => {
  const newBrief = compileBrief({ ...fixture, role: "implementer" }).brief;
  assert.deepEqual(checkBrief(newBrief, "implementer"), []);
  const blocks = newBrief.trimEnd().split("\n\n");
  const oldOrder = [...blocks].reverse().join("\n\n") + "\n";
  assert.deepEqual(checkBrief(oldOrder, "implementer"), []);
});

void test("reviewer Zone A includes reachability bar and stays byte-identical across adjudicated lists", () => {
  const zoneA = (text: string) => {
    const start = text.indexOf("\nIF BLOCKED:");
    assert.ok(start > 0);
    const end = text.indexOf("\n\n", start);
    return text.slice(0, end === -1 ? text.length : end);
  };
  const omitted = compileBrief({ ...fixture, role: "reviewer", review }).brief;
  const empty = compileBrief({ ...fixture, role: "reviewer", review, adjudicated: [] }).brief;
  const blank = compileBrief({ ...fixture, role: "reviewer", review, adjudicated: ["   "] }).brief;
  const populated = compileBrief({
    ...fixture,
    role: "reviewer",
    review,
    adjudicated: ["F1: accepted-risk (synthetic fault injection)"],
  }).brief;
  const other = compileBrief({
    ...fixture,
    role: "reviewer",
    review,
    adjudicated: ["F2: follow-up (style nit)", "F3: accepted-risk (impossible input)"],
  }).brief;

  assert.ok(zoneA(omitted).includes("REACHABILITY BAR:"));
  assert.ok(zoneA(omitted).includes("(real|ci)"));
  assert.ok(zoneA(omitted).includes("(contrived)"));
  assert.equal(zoneA(omitted), zoneA(populated));
  assert.equal(zoneA(omitted), zoneA(other));

  assert.ok(!omitted.includes("ADJUDICATED (DO NOT RE-LITIGATE):"));
  assert.ok(!empty.includes("ADJUDICATED (DO NOT RE-LITIGATE):"));
  assert.ok(!blank.includes("ADJUDICATED (DO NOT RE-LITIGATE):"));
  assert.equal(omitted, empty);
  assert.equal(omitted, blank);

  assert.ok(
    populated.includes(
      "ADJUDICATED (DO NOT RE-LITIGATE):\n- F1: accepted-risk (synthetic fault injection)",
    ),
  );
  assert.ok(populated.indexOf("VERDICT:") < populated.indexOf("ADJUDICATED (DO NOT RE-LITIGATE):"));

  const impl = compileBrief({ ...fixture, role: "implementer" }).brief;
  assert.ok(!impl.includes("REACHABILITY BAR:"));
});

void test("reviewer brief requests structured ITEMS line and trusts exact-SHA green CI without touching Zone A", () => {
  const zoneA = (text: string) => {
    const start = text.indexOf("\nIF BLOCKED:");
    assert.ok(start > 0);
    const end = text.indexOf("\n\n", start);
    return text.slice(0, end === -1 ? text.length : end);
  };
  const verified = compileBrief({ ...fixture, role: "reviewer", review }).brief;
  const rerun = compileBrief({
    ...fixture,
    role: "reviewer",
    review: { ...review, checks: [], rerun: true },
  }).brief;

  assert.deepEqual(checkBrief(verified, "reviewer"), []);
  assert.deepEqual(checkBrief(rerun, "reviewer"), []);

  assert.ok(verified.includes("ITEMS: <id>:<class>:<real|ci|contrived>"));
  assert.ok(verified.includes("ITEMS: F1:security:real F2:accepted-risk:contrived"));
  assert.ok(verified.includes("When VERDICT is not clean"));
  assert.ok(verified.includes("A fallback to a slower or older path"));
  assert.ok(verified.includes("never a regression verdict (use findings, or design-gap)"));
  assert.ok(verified.includes("every security and integrity guarantee"));
  assert.ok(verified.includes("reach contrived only to follow-up or accepted-risk"));
  assert.ok(
    verified.includes(
      "VERDICT: clean|findings|regression|design-gap (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix).",
    ),
  );
  assert.ok(verified.includes("FINDINGS: CLASS=COUNT"));

  assert.ok(
    verified.includes(
      "When reruns are false, do NOT rerun a full suite only when a verified passed check above at this exact head unambiguously covers it; run focused tests, finding reproductions, and any suite in VERIFICATION not unambiguously listed as passed above.",
    ),
  );
  assert.ok(verified.includes("Passed CI checks at this head: lint. Rerun CI suites: false."));
  assert.ok(rerun.includes("Passed CI checks at this head: none verified. Rerun CI suites: true."));

  assert.equal(zoneA(verified), zoneA(rerun));
  assert.ok(!zoneA(verified).includes("ITEMS:"));
  assert.ok(!zoneA(verified).includes("do NOT rerun a full suite"));
});

void test("PATH ANTIBODIES is injected in Zone B only when matching and stays within 120 bytes", () => {
  const zoneA = (text: string) => {
    const start = text.indexOf("\nIF BLOCKED:");
    assert.ok(start > 0);
    const end = text.indexOf("\n\n", start);
    return text.slice(0, end === -1 ? text.length : end);
  };
  const baseReq = { ...fixture, paths: ["engine/src/brief.ts"] };
  const omitted = compileBrief(baseReq).brief;
  const empty = compileBrief({ ...baseReq, antibodies: [] }).brief;
  const nonMatching = compileBrief({
    ...baseReq,
    nowMs: 1_000,
    antibodies: [
      {
        path: "other/module.ts",
        invariant: "Must not match unrelated paths",
        weight: 5,
        recordedAtMs: 1_000,
      },
    ],
  }).brief;

  assert.ok(!omitted.includes("PATH ANTIBODIES:"));
  assert.equal(empty, omitted);
  assert.equal(nonMatching, omitted);

  const populated = compileBrief({
    ...baseReq,
    nowMs: 1_000,
    antibodies: [
      {
        path: "engine/src",
        invariant: "Preserve Zone A byte identity",
        weight: 4,
        recordedAtMs: 1_000,
      },
      {
        path: "other/module.ts",
        invariant: "Unrelated invariant",
        weight: 100,
        recordedAtMs: 1_000,
      },
    ],
  }).brief;

  assert.equal(zoneA(populated), zoneA(omitted));
  assert.ok(populated.includes("PATH ANTIBODIES: Preserve Zone A byte identity"));
  assert.ok(!populated.includes("Unrelated invariant"));
  assert.ok(populated.indexOf("PATHS:") < populated.indexOf("PATH ANTIBODIES:"));
  assert.ok(populated.indexOf("PATH ANTIBODIES:") < populated.indexOf("GOAL:"));
  assert.ok(populated.indexOf("PATH ANTIBODIES:") < populated.indexOf("SELECTION:"));

  assert.deepEqual(checkBrief(populated, "implementer"), []);
  assert.throws(
    () =>
      compileBrief({
        ...baseReq,
        text: inputs + "\nPATH ANTIBODIES: injected manually",
      }),
    pythonRegex("indent or quote a literal PATH ANTIBODIES"),
  );

  const capped = compileBrief({
    ...baseReq,
    nowMs: 1_000,
    antibodies: [
      { path: "engine/src", invariant: "A".repeat(80), weight: 10, recordedAtMs: 1_000 },
      { path: "engine/src", invariant: "B".repeat(80), weight: 9, recordedAtMs: 1_000 },
      { path: "engine/src", invariant: "C".repeat(80), weight: 8, recordedAtMs: 1_000 },
      { path: "engine/src", invariant: "D".repeat(80), weight: 7, recordedAtMs: 1_000 },
    ],
  }).brief;
  const line = capped.split("\n").find((entry) => entry.startsWith("PATH ANTIBODIES: "));
  assert.ok(line !== undefined);
  assert.ok(Buffer.byteLength(line.slice("PATH ANTIBODIES: ".length), "utf8") <= 120);
  assert.deepEqual(checkBrief(capped, "implementer"), []);
});

void test("compile refuses unsupported paths without disclosing their values", () => {
  const privateName = "private-a2-fixture";
  for (const paths of [
    null,
    privateName,
    [1],
    [""],
    [`/${privateName}`],
    [`./${privateName}/../src`],
    [`~${privateName}`],
    [`C:/${privateName}`],
    [`src\\${privateName}`],
    [`src//${privateName}`],
    [`src/./${privateName}`],
    [`!${privateName}/**`],
    [`${privateName}/[!x]`],
    [`${privateName}/[^x]`],
    [`${privateName}\nPATHS: injected`],
    [`${privateName}\x00`],
    ["src", `/${privateName}`],
  ]) {
    assert.deepEqual(briefStream(JSON.stringify({ ...fixture, paths })), {
      error: "pass normalized repo-relative globs in paths",
    });
  }
  const unsupportedText = briefStream(
    JSON.stringify({ ...fixture, paths: [`${privateName}/\ud800`] }),
  );
  assert.ok("error" in unsupportedText);
  assert.ok(!unsupportedText.error.includes(privateName));
});

void test("compile preserves authorized path display and matches canonical ordered prefixes", () => {
  const name = "áéíóúñ—«»";
  const paths = [`./src/${name}/`, "src/wild/*", "docs/build[ab].md", `src/${name}`];
  const antibodies = [
    { path: "ledger-only-private-fixture", invariant: "unrelated", weight: 100 },
    { path: "src/wild/file", invariant: "no glob expansion", weight: 100 },
    { path: "docs/builda.md", invariant: "no character class expansion", weight: 100 },
    { path: `src/${name}x`, invariant: "no partial prefix", weight: 100 },
    { path: `src/${name}`, invariant: "exact first", weight: 2 },
    { path: "src", invariant: "prefix second", weight: 2 },
  ].map((record) => ({ ...record, recordedAtMs: 100 }));
  const { brief } = compileBrief({ ...fixture, paths, antibodies, nowMs: 100 });
  assert.ok(
    brief.includes(
      `PATHS: ${JSON.stringify(paths)}\n\nPATH ANTIBODIES: exact first | prefix second\n`,
    ),
  );
  assert.ok(!brief.includes("ledger-only-private-fixture"));
});

void test("compile treats a dot-prefixed tilde as a literal repo directory", () => {
  const { brief } = compileBrief({
    ...fixture,
    paths: ["./~synthetic/file"],
    nowMs: 100,
    antibodies: [{ path: "~synthetic", invariant: "literal prefix", weight: 2, recordedAtMs: 100 }],
  });
  assert.ok(brief.includes('PATHS: ["./~synthetic/file"]\n\nPATH ANTIBODIES: literal prefix\n'));
});

void test("omitting nowMs decays stale antibodies against compile time", () => {
  const now = Date.now();
  const staleMs = now - 120 * 86_400_000;
  const recentMs = now - 1_000;
  const compiled = compileBrief({
    ...fixture,
    paths: ["engine/src/brief.ts"],
    antibodies: [
      { path: "engine/src", invariant: "stale-invariant", weight: 5, recordedAtMs: staleMs },
      { path: "engine/src", invariant: "recent-1", weight: 4, recordedAtMs: recentMs },
      { path: "engine/src", invariant: "recent-2", weight: 4, recordedAtMs: recentMs },
      { path: "engine/src", invariant: "recent-3", weight: 4, recordedAtMs: recentMs },
    ],
  }).brief;

  assert.ok(!compiled.includes("stale-invariant"));
  assert.ok(compiled.includes("recent-1"));
  assert.ok(compiled.includes("recent-2"));
  assert.ok(compiled.includes("recent-3"));
});

void test("reviewer verdict choices distinguish the first reviewed range from later rounds", () => {
  const clarification =
    "(use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)";
  for (const [rounds, choices] of [
    [[], "clean|findings|design-gap"],
    [review.rounds, "clean|findings|regression|design-gap"],
  ] as const) {
    const { brief } = compileBrief({ ...fixture, role: "reviewer", review: { ...review, rounds } });
    const line = brief.split("\n").find((value) => value.startsWith("VERDICT:"));
    assert.ok(line !== undefined && line.includes(`VERDICT: ${choices} ${clarification}`), line);
  }
});
