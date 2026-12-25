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

function dedent(block: string): string {
  const lines = block.split("\n");
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => /^ */u.exec(line)?.[0].length ?? 0);
  const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(minIndent)).join("\n");
}

function extractSelectionScript(): string {
  const selectionJob = VALIDATE_YML.split("\n  unit_selection:\n")[1]?.split("\n  unit:\n")[0];
  assert.ok(selectionJob !== undefined && selectionJob.length > 0, "unit_selection job not found");
  const runBody = selectionJob.split("        run: |\n")[1];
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
      "    print(json.dumps({'count': 4, 'shards': ['1/4', '2/4', '3/4', '4/4'], 'ruff_free': ['2/4']}))",
      "else:",
      "    print(json.dumps({'count': 4, 'shards': ['1/4'], 'ruff_free': []}))",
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

await test("validate.yml unit_selection uses PR selector for engine/changes on merge_group and forces --all for guarded prefixes or missing base", () => {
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

await test("nightly-unit-suite.yml enforces fork guard, minimal permissions, and single tracking issue open/comment behavior", () => {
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
        '  cat "$FAKE_ISSUES_JSON"',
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
    const baseEnv = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "example/repo",
      GH_TOKEN: "dummy",
      ISSUE_TITLE: "Nightly full Python unit suite failure",
      ISSUE_LABEL: "nightly-unit-suite",
      RUN_URL: "https://github.com/example/repo/actions/runs/123",
      COMMIT_SHA: "a".repeat(40),
      EVENT_NAME: "schedule",
      SELECTION_RESULT: "success",
      UNIT_RESULT: "failure",
      SHARD_COUNT: "31",
    };

    const logCreate = join(dir, "create.log");
    const emptyJson = join(dir, "empty.json");
    writeFileSync(emptyJson, "[]\n");
    const rCreate = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...baseEnv, FAKE_GH_LOG: logCreate, FAKE_ISSUES_JSON: emptyJson },
    });
    assert.equal(rCreate.status, 0, rCreate.stdout + rCreate.stderr);
    const createCalls = readFileSync(logCreate, "utf8");
    assert.match(createCalls, /^issue create /mu);
    assert.doesNotMatch(createCalls, /^issue comment /mu);

    const logComment = join(dir, "comment.log");
    const existingJson = join(dir, "existing.json");
    writeFileSync(
      existingJson,
      JSON.stringify([{ number: 777, title: "Nightly full Python unit suite failure" }]) + "\n",
    );
    const rComment = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...baseEnv, FAKE_GH_LOG: logComment, FAKE_ISSUES_JSON: existingJson },
    });
    assert.equal(rComment.status, 0, rComment.stdout + rComment.stderr);
    const commentCalls = readFileSync(logComment, "utf8");
    assert.match(commentCalls, /^issue comment 777 /mu);
    assert.doesNotMatch(commentCalls, /^issue create /mu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
