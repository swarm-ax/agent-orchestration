import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { parsePolicyKnownFailures } from "../assets/failure-config.ts";
import { dispatchPolicyField, parseField } from "./policy-fields.ts";
import { runPolicy } from "./policy.ts";

const valid = "ok: policy valid (1 field)";
const riskExample = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
const failuresExample = "example: Known failures: /ETIMEDOUT/ => rerun";
const defaults = (count: number) =>
  `error: ${count} problem(s); action: proceed with skill defaults for the invalid field(s) and tell the user once (converting is their call; references/repo-policy.md)`;

function run(lines: string[], args = ["--check"], dot = false, assets?: string) {
  const home = mkdtempSync(join(tmpdir(), "policy-diagnostics-"));
  try {
    const cwd = join(home, "repo");
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    const source = dot ? ".agents/orchestration.md" : "AGENTS.md";
    writeFileSync(
      join(cwd, source),
      [...(dot ? [] : ["## Orchestration"]), ...lines, ""].join("\n"),
    );
    writeFileSync(join(cwd, "risk.txt"), "");
    symlinkSync("risk.txt", join(cwd, "inside"));
    symlinkSync("../outside", join(cwd, "escape"));
    writeFileSync(join(home, "outside"), "");
    const assetsPath = join(home, "assets.yaml");
    if (assets !== undefined) writeFileSync(assetsPath, assets);
    const before = new Set(readdirSync(home, { recursive: true, encoding: "utf8" }));
    const result = runPolicy(["--repo", cwd, ...args], {
      cwd,
      assetsPath,
      env: { HOME: home, LANG: "C.UTF-8" },
    });
    assert.deepEqual(new Set(readdirSync(home, { recursive: true, encoding: "utf8" })), before);
    return result;
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}

function output(result: ReturnType<typeof run>, code: number): string {
  assert.equal(result.kind, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, code);
  assert.equal(result.stderr, "");
  return result.stdout;
}

void test("formats typed risk entries and diagnoses bad sources and globs", () => {
  const good = "- High risk: db/**; src/[ab]/*.py; source:inside; class:auth and payments";
  assert.equal(
    output(run([good], ["--check", "--full"]), 0),
    [
      "policy: AGENTS.md",
      "High risk (4):",
      "  glob: db/**",
      "  glob: src/[ab]/*.py",
      "  source: inside",
      "  class: auth and payments",
      valid,
      "",
    ].join("\n"),
  );
  const bad =
    "- High risk: source:missing; source:escape; source:bad path; /abs/**; bad***glob; empty[]glob; apps/{web,api}/**; good/**";
  assert.equal(
    output(run([bad]), 1),
    [
      "policy: AGENTS.md",
      "High risk: good/**",
      `error: High risk: source file does not exist: missing (${riskExample})`,
      `error: High risk: source path resolves outside repo: escape (${riskExample})`,
      `error: High risk: invalid repo-relative path 'bad path' in source: (${riskExample})`,
      `error: High risk: glob must be repo-relative: '/abs/**' (${riskExample})`,
      `error: High risk: invalid glob '***' in 'bad***glob' (${riskExample})`,
      `error: High risk: invalid character class in glob 'empty[]glob' (${riskExample})`,
      `error: High risk: brace expansion unsupported in 'apps/{web,api}/**'; list each glob with ';' (${riskExample})`,
      defaults(7),
      "",
    ].join("\n"),
  );
});

void test("prioritizes path glob repairs and only repairs eligible candidates", () => {
  const value = "./src/**; ././x/**; ./; ./a/[!x]; ./name:tag; ./deploy prose; a/[[!x]]";
  const out = output(run(["- High risk: " + value]), 1);
  assert.match(out, pythonRegex(String.raw`'\.\/src\/\*\*': leading \.\/ is ambiguous`));
  assert.match(out, pythonRegex(String.raw`'\.\/a\/\[!x\]': negated character class`));
  assert.deepEqual(
    out.split("\n").filter((line) => line.startsWith("action:")),
    [
      "action: in AGENTS.md, replace High risk './src/**' with 'src/**'",
      "action: in AGENTS.md, replace High risk '././x/**' with 'x/**'",
      "action: in AGENTS.md, remove High risk entry './'",
      "action: in AGENTS.md, replace High risk './a/[!x]' with 'a/[!x]'",
      "action: repair the policy globs: list the allowed characters instead of negated classes and use normalized repo-relative paths, then rerun policy --check",
    ],
  );
});

void test("warns on near matches and displays exact activation with its existing options warning", () => {
  for (const phrase of [
    "Auto-activating",
    "auto-activate",
    "autoactivating",
    "auto-activated",
    "auto_activating",
  ]) {
    const out = output(run([`- High risk: class:${phrase}; class:auth`], ["--check"], true), 0);
    assert.ok(
      out.includes(
        `warn: High risk: in .agents/orchestration.md, replace 'class:${phrase}' with 'class:auto-activating'`,
      ),
    );
  }
  const out = output(run(["- High risk: class:auto-activating"]), 0);
  assert.match(
    out,
    pythonRegex(String.raw`warning: class:auto-activating needs review\.cross_family_high_risk`),
  );
  assert.match(out, pythonRegex(String.raw`Automatic landing risk globs: rerun with --full`));
  assert.ok(!out.includes("warn: High risk:"));
});

void test("renders regex delimiters and diagnoses flags and actions", () => {
  const fields =
    String.raw`/forge (?:502|503)|runner lost/ => rerun; /lockfile;corrupt/ => \`npm ci\`; /tls\/reset/ => rerun; /a => b/ => rerun`.replaceAll(
      "\\\x60",
      "\x60",
    );
  assert.equal(
    output(run(["- Known failures: " + fields]), 0),
    `policy: AGENTS.md\nKnown failures: ${fields}\n${valid}\n`,
  );
  const bad = output(run(["- Known failures: /ok/ => restart it; /err/i => rerun"]), 1);
  assert.match(bad, pythonRegex(String.raw`must be 'rerun' or a backticked command`));
  assert.ok(
    bad.includes(`regex flags unsupported; matching is case-insensitive (${failuresExample})`),
  );
  const named = "Known failures: /(?P<key>ok)/ => rerun";
  const namedResult = run(["- " + named]);
  assert.equal(output(namedResult, 0), `policy: AGENTS.md\n${named}\n${valid}\n`);
  for (const regex of ["(unclosed", "\\N{EM DASH}"]) {
    assert.deepEqual(run([`- Known failures: /${regex}/ => rerun`]), {
      kind: "defer",
      reason: "Known failures diagnostics or Python re",
    });
  }
});

void test("rejects free text, including with the retired compatibility option", () => {
  const out = output(
    run(
      [
        "- Models: UI work → Anthropic (team preference).",
        "- High risk: auth, deploy and migrations.",
        "- Known failures: registry 502 → rerun once",
      ],
      ["--check"],
      false,
      "version: 1\ncompat:\n  legacy_orchestration_policy: true\n",
    ),
    1,
  );
  for (const key of ["Models", "High risk", "Known failures"])
    assert.ok(out.includes(`error: ${key}: free-text format is not supported`));
  assert.ok(out.endsWith(defaults(3) + "\n"));
  assert.ok(!out.includes("compat"));
});

void test("validates catalog families and Models notes in both policy layouts", () => {
  const fields = [
    "- Implement: [instructions](risk.txt)",
    "- High risk: source:risk.txt; class:auth",
    "- Models: UI work → family:anthropic (follows [UI guide](risk.txt)); SQL → family:openai",
    "- Known failures: /forge (?:502|503)|lost runner/ => rerun",
    "- Retro land: `make land PR=<n>` on the final HEAD",
  ];
  for (const dot of [false, true]) {
    const out = output(run(fields, ["--check", "--full"], dot), 0);
    assert.match(
      out,
      pythonRegex(String.raw`  UI work → family:anthropic \(follows \[UI guide\]\(risk.txt\)\)`),
    );
    assert.ok(out.includes("Retro land: `make land PR=<n>` on the final HEAD"));
    assert.ok(out.endsWith("ok: policy valid (5 fields)\n"));
  }
  const bad = output(
    run([
      "- Models: UI → family:unknown-vendor; SQL → family:openai unwrapped notes; test → family:google ([guide](missing.md))",
    ]),
    1,
  );
  assert.match(
    bad,
    pythonRegex(String.raw`unknown family 'unknown-vendor' \(known: anthropic, google, openai;`),
  );
  assert.match(bad, pythonRegex(String.raw`unexpected trailing text 'unwrapped notes'`));
  assert.match(bad, pythonRegex(String.raw`Models: broken link 'missing.md'`));
});

void test("retains the order and separate caps of glob diagnostics and repairs", () => {
  const globs = Array.from({ length: 12 }, (_, at) => `./path-${at}/**`);
  const line = "- High risk: " + [...globs, "x//**", "bad***glob"].join("; ");
  const compact = output(run([line]), 1);
  assert.match(
    compact,
    pythonRegex(
      String.raw`error: High risk: invalid glob[^\n]+\nerror: High risk: 'x\/\/\*\*': glob cannot match`,
    ),
  );
  assert.match(
    compact,
    pythonRegex(String.raw`… 3 more \(rerun with --full\)\naction: in AGENTS.md`),
  );
  assert.ok(compact.includes("action: … 2 more (rerun with --full)"));
  const full = output(run([line], ["--check", "--full"]), 1);
  assert.match(
    full,
    pythonRegex(String.raw`replace High risk '\.\/path-11\/\*\*' with 'path-11\/\*\*'`),
  );
});

void test("failure ignores free-text patterns and reports the existing note", () => {
  assert.deepEqual(parsePolicyKnownFailures("registry 502 → rerun once", "rerun"), {
    known: [],
    notes: ["repo Known failures has 1 invalid entry; run orch.py policy"],
  });
});

void test("warns on dropped keys and still checks the known ones", () => {
  const update = "update agent-orchestration using the original installation method";
  const unknown = (key: string) =>
    `warning: AGENTS.md: unknown policy key '${key}' ignored; ${update}`;
  const lines = [
    '- Review-options: {"looser_review":true,"max_rounds":2}',
    '- Retro: {"future_retro":true}',
    '- Board: {"state_prefixes":{"future-state":["new"]}}',
    '- Supervision: {"child_health":{"window_hours":3,"enabled":true}}',
  ];
  const out = output(run(lines), 0).split("\n");
  assert.deepEqual(out.slice(0, 5), [
    unknown("Review-options.looser_review"),
    unknown("Retro.future_retro"),
    unknown("Board.state_prefixes.future-state"),
    unknown("Supervision.child_health.enabled"),
    "policy: AGENTS.md",
  ]);
  assert.equal(out.at(-2), "ok: policy valid (4 fields)");
  const cap = output(run(['- Review-options: {"post_cap_fix_review":true}']), 1);
  assert.ok(cap.includes('error: set Review-options.post_cap_fix_review to "never" or "once"\n'));
  const health = output(run(['- Supervision: {"child_health":{"repeat_friction":1}}']), 1);
  assert.ok(health.includes("error: Supervision: invalid value"));
});

void test("holds nothing but warns or repairs the minimum skill version", () => {
  const later = output(run(["- Skill-version: >=99.0.0"]), 0);
  assert.match(later, pythonRegex(String.raw`^warning: AGENTS\.md requires Skill-version: >=99`));
  assert.ok(later.endsWith(valid + "\n"));
  assert.ok(!output(run(["- Skill-version: >=0.0.0"]), 0).includes("requires"));
  const bad = output(run(["- Skill-version: ~1.2.3"]), 1);
  assert.match(bad, pythonRegex(String.raw`action: edit AGENTS\.md: replace the Skill-version`));
});

void test("keeps the other commands' parsers deferring what only policy answers", () => {
  const cases: [string, string, string][] = [
    ["Board", '{"state_prefixes":{"later":["n"]}}', "unknown policy option"],
    ["Supervision", '{"child_health":{"enabled":true}}', "unknown policy option"],
    ["Surface", '{"nope":1}', "unknown policy option"],
    ["Review-options", '{"looser_review":true}', "unknown policy option"],
    ["Review-options", '{"by_harness":{"codex":{"extra":true}}}', "unknown policy option"],
    ["Priority", '{"thresholds":{"P3":1}}', "unknown policy option"],
    ["Review-options", '{"post_cap_fix_review":true}', "strict policy options"],
  ];
  for (const [key, value, message] of cases)
    for (const read of [parseField, dispatchPolicyField])
      assert.throws(() => read(key, value, "."), { message }, `${key}: ${value}`);
  // `dispatch-check` holds on the version itself, before it parses any field.
  assert.throws(() => parseField("Skill-version", ">=99.0.0", "."), {
    message: "typed policy field",
  });
  assert.deepEqual(dispatchPolicyField("Skill-version", ">=99.0.0", "."), { errors: [] });
  for (const read of [parseField, dispatchPolicyField])
    assert.deepEqual(read("Board", '{"state_prefixes":{}}', "."), { errors: [] });
});

void test("accepts an empty state prefix map and defers a HOME the lock path could escape", () => {
  assert.ok(output(run(['- Board: {"state_prefixes":{}}']), 0).endsWith(valid + "\n"));
  const home = mkdtempSync(join(tmpdir(), "policy-home-"));
  try {
    writeFileSync(join(home, "AGENTS.md"), "## Orchestration\n- Skill-version: >=99.0.0\n");
    const result = runPolicy(["--repo", home], {
      cwd: home,
      assetsPath: join(home, "assets.yaml"),
      env: { HOME: `${home}/link/..`, LANG: "C.UTF-8" },
    });
    assert.deepEqual(result, { kind: "defer", reason: "home directory needs Python" });
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
