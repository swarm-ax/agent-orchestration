import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const VALIDATE_YML = readFileSync(join(REPO_ROOT, ".github/workflows/validate.yml"), "utf8");
const NIGHTLY_YML = readFileSync(
  join(REPO_ROOT, ".github/workflows/nightly-unit-suite.yml"),
  "utf8",
);
const MERGE_QUEUE_RULESET = JSON.parse(
  readFileSync(join(REPO_ROOT, ".github/rulesets/main-merge-queue.json"), "utf8"),
) as {
  readonly enforcement: string;
  readonly bypass_actors: readonly unknown[];
  readonly conditions: { readonly ref_name: { readonly include: readonly string[] } };
  readonly rules: readonly {
    readonly type: string;
    readonly parameters?: Record<string, unknown>;
  }[];
};

function dedent(block: string): string {
  const lines = block.split("\n");
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => /^ */u.exec(line)?.[0].length ?? 0);
  const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(minIndent)).join("\n");
}

function extractSelectionScript(): string {
  const selectionStep = VALIDATE_YML.split("      - name: Select unit tests\n")[1]?.split(
    "\n      - name: Run unit tests\n",
  )[0];
  assert.ok(
    selectionStep !== undefined && selectionStep.length > 0,
    "Select unit tests step not found",
  );
  const runBody = selectionStep.split("        run: |\n")[1];
  assert.ok(runBody !== undefined && runBody.length > 0, "selection run script not found");
  return dedent(runBody);
}

function extractReportFailureScript(): string {
  const reportJob = NIGHTLY_YML.split("\n  report-failure:\n")[1];
  assert.ok(reportJob !== undefined && reportJob.length > 0, "report-failure job not found");
  const runBody = reportJob.split("        run: |\n")[1];
  assert.ok(runBody !== undefined && runBody.length > 0, "report-failure run script not found");
  return dedent(runBody);
}

function makeTempGitRepo(): { dir: string; baseSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "ao-mg-wf-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  mkdirSync(join(dir, "tools"), { recursive: true });
  writeFileSync(
    join(dir, "tools/repo.py"),
    [
      "import json, sys",
      "args = sys.argv[1:]",
      "with open('.selector-args.json', 'w', encoding='utf-8') as f:",
      "    json.dump(args, f)",
      "if '--all' in args:",
      "    print(json.dumps({'count': 4, 'shards': ['1/4', '2/4', '3/4', '4/4'], 'ruff_free': ['2/4'], 'selectors': None}))",
      "else:",
      "    print(json.dumps({'count': 4, 'shards': ['1/4'], 'ruff_free': [], 'selectors': ['test_alpha']}))",
    ].join("\n") + "\n",
  );
  writeFileSync(join(dir, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  return { dir, baseSha: git("rev-parse", "HEAD") };
}

function commitFiles(dir: string, files: Readonly<Record<string, string>>): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "change"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function runSelectionScript(
  dir: string,
  env: Readonly<Record<string, string>>,
): { status: number; stdout: string; outputs: Record<string, string>; selectorArgs: string[] } {
  const outputPath = join(dir, ".github-output");
  writeFileSync(outputPath, "");
  const res = spawnSync("bash", ["-e", "-c", extractSelectionScript()], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env, GITHUB_OUTPUT: outputPath },
  });
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(outputPath, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const selectorArgs = JSON.parse(
    readFileSync(join(dir, ".selector-args.json"), "utf8"),
  ) as string[];
  return { status: res.status ?? 1, stdout: res.stdout + res.stderr, outputs, selectorArgs };
}

await test("validate.yml Select unit tests uses positive allowlist on merge_group and forces --all for guarded or unclassified paths", () => {
  const cases: readonly {
    readonly name: string;
    readonly files: Readonly<Record<string, string>>;
    readonly envOverride?: Readonly<Record<string, string>>;
    readonly expectMode: "--all" | "--base";
  }[] = [
    {
      name: "engine + changes uses --base",
      files: { "engine/src/commands/review/x.ts": "export const x = 1;\n", "changes/a.md": "ok\n" },
      expectMode: "--base",
    },
    {
      name: "engine + valid engine-changes marker uses --base",
      files: {
        "engine/src/commands/review/x.ts": "export const x = 1;\n",
        "skills/agent-orchestration/engine-changes/0123456789abcdef": "",
      },
      expectMode: "--base",
    },
    {
      name: "engine/contracts forces --all",
      files: { "engine/contracts/knobs-v1.json": "{}\n" },
      expectMode: "--all",
    },
    {
      name: "engine/bridge.py forces --all",
      files: { "engine/bridge.py": "pass\n" },
      expectMode: "--all",
    },
    {
      name: "valid marker + other skills file forces --all",
      files: {
        "skills/agent-orchestration/engine-changes/0123456789abcdef": "",
        "skills/agent-orchestration/SKILL.md": "updated\n",
      },
      expectMode: "--all",
    },
    {
      name: "non-hex file in engine-changes forces --all",
      files: { "skills/agent-orchestration/engine-changes/notes.md": "" },
      expectMode: "--all",
    },
    {
      name: "nested file in engine-changes forces --all",
      files: { "skills/agent-orchestration/engine-changes/0123456789abcdef/a": "" },
      expectMode: "--all",
    },
    {
      name: "skills/references change forces --all",
      files: {
        "engine/src/brief.ts": "export const b = 1;\n",
        "skills/agent-orchestration/references/review.md": "updated\n",
      },
      expectMode: "--all",
    },
    {
      name: "tools/ change forces --all",
      files: { "tools/added-comments/engine/x.json": "{}\n" },
      expectMode: "--all",
    },
    {
      name: "tests/ change forces --all",
      files: { "tests/test_sample.py": "pass\n" },
      expectMode: "--all",
    },
    {
      name: ".github/ change forces --all",
      files: { ".github/workflows/other.yml": "name: other\n" },
      expectMode: "--all",
    },
    {
      name: "missing merge_group base SHA forces --all",
      files: { "engine/src/commands/review/x.ts": "export const x = 1;\n" },
      envOverride: { AO_BASE: "" },
      expectMode: "--all",
    },
    {
      name: "non-hex ref as merge_group base forces --all",
      files: { "engine/src/commands/review/x.ts": "export const x = 1;\n" },
      envOverride: { AO_BASE: "HEAD" },
      expectMode: "--all",
    },
    {
      name: "unknown merge_group base SHA forces --all",
      files: { "engine/src/commands/review/x.ts": "export const x = 1;\n" },
      envOverride: { AO_BASE: "f".repeat(40) },
      expectMode: "--all",
    },
  ];

  for (const item of cases) {
    const { dir, baseSha } = makeTempGitRepo();
    try {
      commitFiles(dir, item.files);
      const res = runSelectionScript(dir, {
        AO_EVENT: "merge_group",
        AO_BASE: baseSha,
        ...item.envOverride,
      });
      assert.equal(res.status, 0, `${item.name}: ${res.stdout}`);
      assert.equal(res.selectorArgs[0], "unit-shards", item.name);
      assert.equal(res.selectorArgs[1], item.expectMode, item.name);
      if (item.expectMode === "--base") {
        assert.equal(res.selectorArgs[2], baseSha, item.name);
        assert.equal(res.outputs.shards, '["1/4"]', item.name);
      } else {
        assert.equal(res.outputs.shards, '["1/4","2/4","3/4","4/4"]', item.name);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("main merge queue ruleset enforces ao-land-queue required checks without bypass or merge_queue", () => {
  assert.equal(MERGE_QUEUE_RULESET.enforcement, "active");
  assert.deepEqual(MERGE_QUEUE_RULESET.bypass_actors, []);
  assert.ok(MERGE_QUEUE_RULESET.conditions.ref_name.include.includes("refs/heads/main"));
  const ruleTypes = MERGE_QUEUE_RULESET.rules.map((rule) => rule.type);
  assert.ok(ruleTypes.includes("deletion"), "deletion rule missing from main-merge-queue.json");
  assert.ok(
    ruleTypes.includes("non_fast_forward"),
    "non_fast_forward rule missing from main-merge-queue.json",
  );
  assert.ok(!ruleTypes.includes("merge_queue"), "merge_queue rule must be removed");
  const statusRule = MERGE_QUEUE_RULESET.rules.find(
    (rule) => rule.type === "required_status_checks",
  );
  assert.ok(
    statusRule?.parameters !== undefined,
    "required_status_checks rule missing from main-merge-queue.json",
  );
  assert.equal(statusRule.parameters.strict_required_status_checks_policy, false);
  assert.deepEqual(statusRule.parameters.required_status_checks, [
    { context: "ao-land-verified", integration_id: 15368 },
    { context: "ao-land-certified", integration_id: 6437517 },
  ]);
});

await test("validate.yml Select unit tests forces --all when a guarded file is renamed out of skills/", () => {
  const { dir } = makeTempGitRepo();
  try {
    const baseWithSkill = commitFiles(dir, {
      "skills/x/references/y.md": "pinned rule\n",
    });
    mkdirSync(join(dir, "docs"), { recursive: true });
    execFileSync("git", ["mv", "skills/x/references/y.md", "docs/y.md"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "rename skill ref to docs"], { cwd: dir });
    const res = runSelectionScript(dir, {
      AO_EVENT: "merge_group",
      AO_BASE: baseWithSkill,
    });
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.selectorArgs[1], "--all");
    assert.equal(res.outputs.shards, '["1/4","2/4","3/4","4/4"]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("nightly-unit-suite.yml report-failure if-condition triggers only on non-fork, non-cancelled real failure", () => {
  const reportBlock = NIGHTLY_YML.split("\n  report-failure:\n")[1] ?? "";
  const ifMatch = /^    if: \$\{\{ (.+) \}\}$/mu.exec(reportBlock);
  assert.ok(ifMatch !== null, "report-failure if-condition not found");
  assert.equal(
    ifMatch[1],
    "!cancelled() && !github.event.repository.fork && (needs.unit_selection.result != 'success' || needs.unit.result != 'success')",
  );

  const evalReportIf = (s: {
    cancelled: boolean;
    fork: boolean;
    selection: "success" | "failure" | "cancelled";
    unit: "success" | "failure" | "skipped" | "cancelled";
  }) => !s.cancelled && !s.fork && (s.selection !== "success" || s.unit !== "success");

  assert.equal(
    evalReportIf({ cancelled: false, fork: false, selection: "success", unit: "failure" }),
    true,
  );
  assert.equal(
    evalReportIf({ cancelled: false, fork: false, selection: "failure", unit: "skipped" }),
    true,
  );
  assert.equal(
    evalReportIf({ cancelled: false, fork: false, selection: "success", unit: "success" }),
    false,
  );
  assert.equal(
    evalReportIf({ cancelled: true, fork: false, selection: "success", unit: "failure" }),
    false,
  );
  assert.equal(
    evalReportIf({ cancelled: false, fork: true, selection: "success", unit: "failure" }),
    false,
  );
});

await test("nightly-unit-suite.yml enforces fork guard, minimal permissions, and exact label+title oldest-issue dedup", () => {
  assert.doesNotMatch(NIGHTLY_YML, /pull_request/u);
  assert.match(NIGHTLY_YML, /schedule:\n\s+- cron:/u);
  for (const jobName of ["unit_selection", "unit", "report-failure"]) {
    const jobBlock = NIGHTLY_YML.split(`\n  ${jobName}:\n`)[1]?.split(/\n  [\w-]+:\n/u)[0] ?? "";
    assert.match(jobBlock, /!github\.event\.repository\.fork/u, `${jobName} missing fork guard`);
  }
  assert.match(NIGHTLY_YML, /issues:\s*write/u);
  assert.doesNotMatch(NIGHTLY_YML, /actions:\s*write|contents:\s*write/u);

  const dir = mkdtempSync(join(tmpdir(), "ao-nightly-"));
  try {
    const ghPath = join(dir, "gh");
    writeFileSync(
      ghPath,
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
        'if [ "$1" = "issue" ] && [ "$2" = "list" ]; then',
        '  label=""',
        "  shift 2",
        '  while [ "$#" -gt 0 ]; do',
        '    if [ "$1" = "--label" ]; then label="$2"; shift 2; else shift; fi',
        "  done",
        '  jq -c --arg label "$label" \'[.[] | select($label == "" or any(.labels[]?; .name == $label)) | {number, title}]\' "$FAKE_ISSUES_JSON"',
        "  exit 0",
        "fi",
        'if [ "$1" = "label" ] && [ "$2" = "create" ]; then exit 0; fi',
        'if [ "$1" = "issue" ] && [ "$2" = "create" ]; then echo "https://example.invalid/issues/99"; exit 0; fi',
        'if [ "$1" = "issue" ] && [ "$2" = "comment" ]; then echo "commented"; exit 0; fi',
        "exit 1",
      ].join("\n") + "\n",
    );
    chmodSync(ghPath, 0o755);

    const script = extractReportFailureScript();
    const title = "Nightly full Python unit suite failure";
    const label = "nightly-unit-suite";
    const baseEnv = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "example/repo",
      GH_TOKEN: "dummy",
      ISSUE_TITLE: title,
      ISSUE_LABEL: label,
      RUN_URL: "https://github.com/example/repo/actions/runs/123",
      COMMIT_SHA: "a".repeat(40),
      EVENT_NAME: "schedule",
      SELECTION_RESULT: "success",
      UNIT_RESULT: "failure",
      SHARD_COUNT: "31",
    };

    const cases: readonly {
      readonly name: string;
      readonly issues: readonly {
        readonly number: number;
        readonly title: string;
        readonly labels: readonly { readonly name: string }[];
      }[];
      readonly expectAction: "create" | number;
    }[] = [
      { name: "no open issues -> create", issues: [], expectAction: "create" },
      {
        name: "label without matching title -> create",
        issues: [{ number: 10, title: "Unrelated nightly note", labels: [{ name: label }] }],
        expectAction: "create",
      },
      {
        name: "matching title without label -> create",
        issues: [{ number: 11, title, labels: [] }],
        expectAction: "create",
      },
      {
        name: "two matching issues -> comment on oldest",
        issues: [
          { number: 50, title, labels: [{ name: label }] },
          { number: 12, title, labels: [{ name: label }] },
        ],
        expectAction: 12,
      },
    ];

    for (const [idx, item] of cases.entries()) {
      const logFile = join(dir, `case-${String(idx)}.log`);
      const jsonFile = join(dir, `case-${String(idx)}.json`);
      writeFileSync(jsonFile, JSON.stringify(item.issues) + "\n");
      const res = spawnSync("bash", ["-e", "-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...baseEnv, FAKE_GH_LOG: logFile, FAKE_ISSUES_JSON: jsonFile },
      });
      assert.equal(res.status, 0, `${item.name}: ${res.stdout}${res.stderr}`);
      const calls = readFileSync(logFile, "utf8");
      if (item.expectAction === "create") {
        assert.match(calls, /^issue create /mu, item.name);
        assert.doesNotMatch(calls, /^issue comment /mu, item.name);
      } else {
        assert.match(
          calls,
          new RegExp(`^issue comment ${String(item.expectAction)} `, "mu"),
          item.name,
        );
        assert.doesNotMatch(calls, /^issue create /mu, item.name);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
