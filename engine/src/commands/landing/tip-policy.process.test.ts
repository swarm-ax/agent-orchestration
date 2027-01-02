import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Deferral } from "../shared/result.ts";
import { nodePreflightFacts } from "./node-facts.ts";
import { tipField, validateTipField } from "./tip-policy-fields.ts";

const root = resolve(import.meta.dirname, "../../../..");
const script = `import json,sys
sys.path.insert(0, sys.argv[1] + '/skills/agent-orchestration/scripts')
import orch
p=orch._load_repo_policy(sys.argv[2], check_fs=False, base_tip='HEAD')
print(json.dumps(dict(parsed=p['parsed'], errors=p['errors'], warnings=p['warnings'])))`;

function compare(lines: string, expect: "valid" | "invalid" | "warning" = "valid"): void {
  const dir = mkdtempSync(join(tmpdir(), "tip-policy-"));
  try {
    writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n${lines}\n`);
    if (expect === "warning") {
      mkdirSync(join(dir, ".agents"));
      writeFileSync(join(dir, ".agents", "orchestration.md"), lines + "\n");
    }
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "policy"],
    ]) {
      const git = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const py = spawnSync("python3", ["-c", script, root, dir], {
      encoding: "utf8",
      env: { ...process.env, AO_ENGINE: "python" },
    });
    assert.equal(py.status, 0, py.stderr);
    const facts = nodePreflightFacts(
      { env: process.env, cwd: dir, out: () => {} },
      {
        repoDir: dir,
        assets: new Map(),
        emit: () => {},
        ledgerPath: join(dir, "ledger"),
      },
    );
    const expected = JSON.parse(py.stdout) as {
      parsed: unknown;
      errors: string[];
      warnings: string[];
    };
    if (expect === "warning") assert.ok(expected.warnings.length > 0, py.stdout);
    if (expect === "invalid") {
      assert.ok(expected.errors.length > 0, py.stdout);
      assert.throws(() => facts.identityPolicy("HEAD"), Deferral);
    } else assert.deepEqual(facts.identityPolicy("HEAD"), expected.parsed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("tip policy retains Python values for retro and priority fields", () => {
  compare(
    '- Retro lanes: {"default":"reviewed-pr",".github/workflows/**":"owner-decision"}\n- Retro land: `orch.py land-check --ref ITEM --risk LEVEL`\n- Retro: {"max_groups_per_day":8}\n- Priority: {"default_reach":"skill"}',
  );
  compare('- Retro lanes: {"default":"direct"}');
  compare("- Retro land: literal unvalidated without lanes");
  compare('- Retro: {"gate_manual_clear_ratio":0.5,"gate_min_resolved":2}');
  compare('- Priority: {"enabled":true}');
  compare(
    '- Retro lanes: {}\n- Retro land: echo ok\n- Retro: {}\n- Priority: {"enabled":false,"default_reach":"repo"}',
  );
});

void test("invalid and uncertain fields defer rather than accepting invalid policy", () => {
  for (const line of [
    "- Retro lanes: nope",
    '- Retro lanes: {"[":"direct"}',
    '- Retro lanes: {"default":"wrong"}',
    "- Retro lanes: {}\n- Retro land: `unterminated",
    '- Retro: {"max_groups_per_day":0}',
    "- Retro: []",
    '- Priority: {"enabled":"yes"}',
    "- Priority: []",
  ]) {
    assert.throws(() => compare(line), Deferral);
  }
});

void test("the repository policy shape matches Python at the committed tip", () => {
  compare(readFileSync(join(root, ".agents/orchestration.md"), "utf8"));
});

void test("retro lane named __proto__ survives parsing", () => {
  compare('- Retro lanes: {"__proto__":"direct","constructor":"reviewed-pr"}');
});

void test("typed tip Models matches Python with both arrows and unchecked note links", () => {
  compare(
    "- Models: interface → family:Anthropic (details (nested; note)); automation -> family:openai ([guide](absent.md)); text → family:unknown",
  );
});

for (const raw of [
  "→ family:anthropic",
  "interface → family:anthropic stray",
  "describe models in prose",
]) {
  void test(`tip Models defers Python's diagnostic for ${raw}`, () => {
    compare("- Models: " + raw, "invalid");
  });
}

void test("tip Models matches Python beside a competing policy file", () => {
  compare("- Models: interface → family:anthropic", "warning");
});

void test("tip Surface matches Python for valid options, boundaries, and combined fields", () => {
  compare(
    '- Surface: {"delegate_high_risk":true,"orchestrator_min_phases":2,"orchestrator_min_children":5,"orchestrator_min_hours":3,"orchestrator_on_stacked":false,"orchestrator_on_other_repo":true,"orchestrator_on_owner_steers":false}',
  );
  compare("- Surface: {}");
  compare('- Surface: {"orchestrator_min_phases":1,"orchestrator_min_children":2147483647}');
  compare('- Surface: {"delegate_high_risk":false,"delegate_high_risk":true}');
  compare(
    '- Surface: {"delegate_high_risk":true,"orchestrator_min_phases":4}\n- High risk: src/**\n- Land: squash merge\n- Models: interface → family:anthropic',
  );
});

void test("tip Surface reads .agents/orchestration.md natively under AO_ALLOW_PYTHON=0", () => {
  const dir = mkdtempSync(join(tmpdir(), "tip-surface-native-"));
  try {
    mkdirSync(join(dir, ".agents"));
    const lines = '- Surface: {"delegate_high_risk":true,"orchestrator_min_hours":2}\n';
    writeFileSync(join(dir, ".agents", "orchestration.md"), `## Orchestration\n${lines}`);
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "policy"],
    ]) {
      const git = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const env = { ...process.env, AO_ALLOW_PYTHON: "0" };
    const py = spawnSync("python3", ["-c", script, root, dir], {
      encoding: "utf8",
      env: { ...process.env, AO_ENGINE: "python" },
    });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as { parsed: unknown };
    const facts = nodePreflightFacts(
      { env, cwd: dir, out: () => {} },
      { repoDir: dir, assets: new Map(), emit: () => {}, ledgerPath: join(dir, "ledger") },
    );
    assert.deepEqual(facts.identityPolicy("HEAD"), expected.parsed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("tip Surface defers invalid and malformed values", () => {
  for (const raw of [
    '{"orchestrator_min_phases":0}',
    '{"orchestrator_min_phases":-1}',
    '{"orchestrator_min_phases":2147483648}',
    '{"orchestrator_min_phases":3.0}',
    '{"orchestrator_min_phases":true}',
    '{"delegate_high_risk":"yes"}',
    '{"delegate_high_risk":1}',
    "[]",
    "{bad",
  ]) {
    assert.throws(() => compare(`- Surface: ${raw}`), Deferral, raw);
  }
});

void test("Retro land preserves shlex quoting, substitutions and literal spaces", () => {
  compare('- Retro lanes: {}\n- Retro land: `  run --label "two words" "$HEAD" && echo ok  `');
  compare("- Retro lanes: {}\n- Retro land: ./check --name='café'");
  for (const command of ["'' arg", "run 'bad", "echo `invalid`"])
    compare("- Retro lanes: {}\n- Retro land: " + command, "invalid");
});

void test("every other valid tip field keeps the value Python parses", () => {
  for (const line of [
    'Context: {"refresh_tokens":null,"refresh_percent":50}',
    'Usage: {"flag_unapproved_fast":false}',
    'Release: {"notify":"none"}',
    'Supervision: {"child_health":{"window_hours":2,"unknown":1}}',
    'Tick: {"signals":["a.b"],"stall_minutes_by_work_type":{"impl":5}}',
    'Board: {"state_prefixes":{"done":["shipped"]},"nudge_timezone":"Europe/Madrid"}',
    'Refusal: {"retries":0}',
    'Ledger: {"daily_min_ratio":1.0,"daily_timezone":"local"}',
    'Priority: {"thresholds":{"P0":1.5,"unknown":3}}',
    'Review-options: {"after_cap_blocking":["security"],"by_harness":{"a":{"x":1}}}',
    'Surface: {"unknown_option":true}',
    'Merged-result env: ["CI","A_1"]',
    "Prod: infra/**; deploy/(a;b)*",
    "Review-skip: codex -> docs/**; claude->*.md",
    "Report-acks: false",
    "Rebalance: off",
    "Worker-self-review: full",
    "Prod-changes: direct-on-incident",
    "Prod-window-override: ask",
    "Skill-version: >=999999.0.0",
    "High risk: src/(a;b); ./src/[a-z]*; source:app/[id]/a..b.ts; class:keys (x; y): z",
  ])
    compare("- " + line);
});

const fieldScript = `import json, os, sys, tempfile
sys.path.insert(0, sys.argv[1] + '/skills/agent-orchestration/scripts')
import orch
def clean(v):
    if isinstance(v, list):
        return [{k: x for k, x in it.items() if k != "compiled"} if isinstance(it, dict) else it for it in v]
    return v
cases = json.loads(sys.argv[2])
out = []
for c in cases:
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, "AGENTS.md"), "w", encoding="utf-8") as fh:
            fh.write("## Orchestration\\n" + c["doc"] + "\\n")
        p = orch._load_repo_policy(d, check_fs=False)
        out.append({
            "status": "ok",
            "parsed": clean(p["parsed"].get(c["key"])),
            "warnings": p["warnings"],
            "errors": p["errors"],
            "invalidFields": sorted(p["invalid_fields"]),
        })
print(json.dumps(out))`;

void test("TC-1..TC-5 & F3/F4: validateTipField matches Python _load_repo_policy(check_fs=False)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tip-validate-"));
  try {
    const cases = [
      // TC-1: valid High risk with check_fs=False (source file does not exist)
      {
        key: "High risk",
        raw: "db/migrations/**; source:docs/a.md; class:auth",
        hasLanes: false,
        doc: "- High risk: db/migrations/**; source:docs/a.md; class:auth",
      },
      // F4: near-miss warning carries source path verbatim
      {
        key: "High risk",
        raw: "class:auto activating",
        hasLanes: false,
        doc: "- High risk: class:auto activating",
      },
      // TC-2: invalid High risk rules
      {
        key: "High risk",
        raw: "source:../escape.md",
        hasLanes: false,
        doc: "- High risk: source:../escape.md",
      },
      { key: "High risk", raw: "class:", hasLanes: false, doc: "- High risk: class:" },
      { key: "High risk", raw: "a***b", hasLanes: false, doc: "- High risk: a***b" },
      { key: "High risk", raw: "a[b", hasLanes: false, doc: "- High risk: a[b" },
      {
        key: "High risk",
        raw: "a[z-a]b",
        hasLanes: true,
        doc: "- Retro lanes: {}\n- High risk: a[z-a]b",
      },
      // F4: lexical pass + free-text discard happen BEFORE glob compilation, preserving error order.
      {
        key: "High risk",
        raw: "a[z-a]b; free text",
        hasLanes: true,
        doc: "- Retro lanes: {}\n- High risk: a[z-a]b; free text",
      },
      {
        key: "High risk",
        raw: "src/[a&&b]; free text",
        hasLanes: true,
        doc: "- Retro lanes: {}\n- High risk: src/[a&&b]; free text",
      },
      {
        key: "High risk",
        raw: "a[z-a]b; source:../escape.md",
        hasLanes: true,
        doc: "- Retro lanes: {}\n- High risk: a[z-a]b; source:../escape.md",
      },
      // TC-3 & F3: full errors and invalidFields without prefix filtering
      {
        key: "Retro",
        raw: '{"cap_exempt_severity":"bad"}',
        hasLanes: false,
        doc: '- Retro: {"cap_exempt_severity":"bad"}',
      },
      {
        key: "Review-options",
        raw: '{"post_cap_fix_review":"bad"}',
        hasLanes: false,
        doc: '- Review-options: {"post_cap_fix_review":"bad"}',
      },
      {
        key: "Review-options",
        raw: '{"cross_family_high_risk":"bogus"}',
        hasLanes: false,
        doc: '- Review-options: {"cross_family_high_risk":"bogus"}',
      },
      { key: "Review-signal", raw: "bad", hasLanes: false, doc: "- Review-signal: bad" },
      // F3: Known failures keeps valid rule object beside invalid entry, discards on free text, empty invalidFields
      {
        key: "Known failures",
        raw: "/ETIMEDOUT/ => rerun; /x/ => invalid",
        hasLanes: false,
        doc: "- Known failures: /ETIMEDOUT/ => rerun; /x/ => invalid",
      },
      {
        key: "Known failures",
        raw: "/ETIMEDOUT/ => rerun; free text",
        hasLanes: false,
        doc: "- Known failures: /ETIMEDOUT/ => rerun; free text",
      },
      { key: "Known failures", raw: "bad", hasLanes: false, doc: "- Known failures: bad" },
      // TC-4: invalid Models (missing task, trailing text, free text -> parsed == [])
      {
        key: "Models",
        raw: "→ family:anthropic",
        hasLanes: false,
        doc: "- Models: → family:anthropic",
      },
      {
        key: "Models",
        raw: "ui → family:anthropic stray",
        hasLanes: false,
        doc: "- Models: ui → family:anthropic stray",
      },
      { key: "Models", raw: "prose", hasLanes: false, doc: "- Models: prose" },
      // TC-5 (negative control): Models unknown family accepted when catalog/knownFamilies empty
      {
        key: "Models",
        raw: "ui → family:unknown",
        hasLanes: false,
        doc: "- Models: ui → family:unknown",
      },
    ];
    const py = spawnSync("python3", ["-c", fieldScript, root, JSON.stringify(cases)], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: join(dir, "home"),
        CODEX_HOME: join(dir, "codex"),
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
        AO_ENGINE: "python",
      },
    });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as {
      status: string;
      parsed: unknown;
      warnings: string[];
      errors: string[];
      invalidFields: string[];
    }[];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      assert.ok(c !== undefined);
      const actual = validateTipField(c.key, c.raw, c.hasLanes, [], { source: "AGENTS.md" });
      assert.deepEqual(actual, expected[i], `${c.key}: ${c.raw}`);
    }
    // F4: odd regex character class is surfaced as an explicit `deferred` status when surviving free-text discard.
    const oddGlob = validateTipField("High risk", "src/[a&&b]", true, [], { source: "AGENTS.md" });
    assert.equal(oddGlob.status, "deferred");
    assert.equal(oddGlob.reason, "glob class needs Python re");
    // In tipField wrapper, `src/[a&&b]; free text` defers `High risk` (not `glob class needs Python re`).
    assert.throws(
      () => tipField("High risk", "src/[a&&b]; free text", true, []),
      (err: unknown) => err instanceof Error && err.message === "High risk",
    );
    // Negative control with non-empty knownFamilies rejects family:unknown
    const rejectedUnknown = validateTipField("Models", "ui → family:unknown", false, [], {
      knownFamilies: ["anthropic"],
    });
    assert.equal(rejectedUnknown.status, "ok");
    assert.deepEqual(rejectedUnknown.parsed, []);
    assert.equal(rejectedUnknown.errors[0]?.includes("unknown family 'unknown'"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
