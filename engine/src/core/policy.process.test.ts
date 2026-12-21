// Differential tests: Python policy discovery, bullet parsing and `orch.py policy` are the reference.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadPolicy, policyDecision } from "./entry.ts";
import type { PolicyFile } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const reference = String.raw`
import contextlib, io, json, os, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch

def structural(repo):
    located = orch._locate_repo_policy(repo)
    if located is None:
        return None
    source, _, lines, warnings, error = located
    if error is not None:
        return {"source": source, "fields": [], "warnings": warnings, "errors": [error], "invalid": []}
    fields, more, errors, invalid = orch._parse_policy_bullets(lines)
    return {"source": source, "fields": list(fields.items()), "warnings": warnings + more,
            "errors": errors, "invalid": sorted(invalid)}

def decision(repo):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        orch.main(["policy", "--repo", repo])
    return out.getvalue().splitlines()[-1]

print(json.dumps([[structural(repo), decision(repo)] for repo in json.load(sys.stdin)]))
`;

function python(repos: string[], assets: string): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8", AGENT_ORCHESTRATION_ASSETS: assets },
    input: JSON.stringify(repos),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

// Mirrors _read_policy_file: absent is undefined; non-regular files are read errors.
const reader = (repo: string) => (file: PolicyFile) => {
  const path = join(repo, file);
  try {
    if (!statSync(path).isFile()) throw new Error("expected a regular file");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  return readFileSync(path);
};

const run = " ".repeat(1_000_000);
const agents = (section: string) => `# Repo\n\nIntro.\n\n${section}\n## Next\n- Unknown: ignored\n`;
const fixtures: Record<string, Record<string, string | Uint8Array>> = {
  empty: {},
  "agents-section": {
    "AGENTS.md": agents(
      "## Orchestration\n- Implement: follow AGENTS.md\n```\n## Not a heading\n```\n- Review: check it\n",
    ),
  },
  "agents-heading-variants": {
    "AGENTS.md":
      "## orchestration ##\n\n- **Land**: merge queue\n- `PR`: template\n# End\n- Review: x\n",
  },
  "agents-without-section": { "AGENTS.md": "# Repo\n- Implement: x\n" },
  both: {
    ".agents/orchestration.md": "- Implement: dot\n",
    "AGENTS.md": agents("## Orchestration\n- Review: ignored\n"),
  },
  "dot-without-agents-bullets": {
    ".agents/orchestration.md": "- Implement: dot\n",
    "AGENTS.md": agents("## Orchestration\nprose only\n"),
  },
  structural: {
    ".agents/orchestration.md": [
      "\ufeffPreamble prose with High risk: ignored",
      "- Implement: café ☕ and 日本",
      "  continued line",
      "- Foo's key: value",
      "- Fo\to: tab",
      "- Implement: duplicate",
      "- Evidence:",
      "  - nested bullet",
      "+ plus bullet",
      "-malformed",
      "* Checkpoints: star bullet",
      "## Heading resets continuation",
      "  orphan indented",
      "```",
      "- Inside: fence",
      "```",
      "Trailing prose",
      "- Review signal: x",
      "",
    ].join("\r\n"),
  },
  "gate-declarations": {
    ".agents/orchestration.md":
      "Review_attest: early\n| Review-options | x |\n- Implement: x\n  Review signal: y\n",
  },
  "retro-structural": {
    ".agents/orchestration.md": [
      "High risk: before bullets",
      "- Retro lanes:",
      "- Implement: x",
      "  High risk: indented",
      "- Retro-thing: cap_exempt_severity",
      "",
    ].join("\n"),
  },
  "retro-settings": { ".agents/orchestration.md": "- Implement: x\n • Retro: {}\n" },
  "publish-mode-duplicate": {
    ".agents/orchestration.md": "- Publish-mode: ready+hold\n- Publish-mode: draft+hold\n",
  },
  "publish-mode-empty": { ".agents/orchestration.md": "- Publish-mode:\n" },
  "skill-version-empty": { ".agents/orchestration.md": "- Skill-version: \n- Implement: x\n" },
  "invalid-utf8": {
    ".agents/orchestration.md": Uint8Array.of(0x2d, 0x20, 0x50, 0x52, 0x3a, 0x20, 0xff, 0xfe, 0x0a),
  },
  "unknown-keys-cap": { ".agents/orchestration.md": "- Nope: x\n" },
  "dot-is-directory": { ".agents/orchestration.md/keep": "" },
  "agents-is-directory": { "AGENTS.md/keep": "" },
  "retro-action": { ".agents/orchestration.md": "- Implement: x\nRetro: {}\n" },
  "fence-variants": {
    "AGENTS.md":
      "## Orchestration\n~~~~\n## Inside\n~~~\n- A: x\n````\n- Implement: x\n~~~~~\n- PR: y\n",
  },
  "retro-risk-reject": {
    ".agents/orchestration.md": '- Retro lanes: {"default": "direct"}\n+ High risk: x\n',
  },
  "heading-suffixes": {
    "AGENTS.md":
      "## Orchestration#\n- A: x\n## Orchestration  #  # \n- B: y\n## Orchestration \t## \t\n- PR: z\n",
  },
  "heading-hash-run": { "AGENTS.md": "## ORCHESTRATION ###\n- PR: z\n## Orchestration\n" },
  "retro-whitespace-shapes": {
    ".agents/orchestration.md": [
      " \ufeff  Retro: preamble",
      "\ufeff\ufeffRetro: two marks",
      "\u00a0\ufeff 1. Retros = cap_exempt_severity",
      "- Implement: x",
      "\ufeff | Retro | y",
      "\u3000\ufeff\u3000- retro: z",
      "\ufeff\ufeff 2) Retro cap_exempt_severity",
      "",
    ].join("\n"),
  },
  "bullet-colon-shapes": {
    ".agents/orchestration.md": "-   : blank key\n- \t Review : spaced\n-  \t\n- PR:\tx:y\n",
  },
  // #1438 cases 1-3: 1M-space interior runs in a value, in prose and in a key.
  "interior-whitespace-runs": {
    ".agents/orchestration.md": `- PR: a${run}b\na${run}b\n- P${run}R: x\n`,
  },
};
// Python fails these on typed checks that loadPolicy does not run.
const typedInvalid: Record<string, Record<string, string>> = {
  "typed-publish-mode": { ".agents/orchestration.md": "- Publish-mode: bogus\n" },
  "typed-skill-version": { ".agents/orchestration.md": "- Skill-version: 1.0.0\n" },
  "typed-high-risk": { ".agents/orchestration.md": "- High risk: ./foo/**\n" },
  "typed-retro-cap": {
    ".agents/orchestration.md": '- Retro: {"cap_exempt_severity": "bogus"}\n',
  },
  "typed-surface": { ".agents/orchestration.md": "- Surface: h\n" },
};

void test("discovers and parses policies exactly as the Python reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-policy-"));
  try {
    const repos = [root];
    for (const [name, files] of Object.entries({ ...fixtures, ...typedInvalid })) {
      const repo = join(dir, name);
      mkdirSync(repo);
      for (const [file, data] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), data);
      }
      repos.push(repo);
    }
    const expected = python(repos, join(dir, "assets.yaml")) as [unknown, string][];
    repos.forEach((repo, index) => {
      const [structural, line] = expected[index] ?? [];
      const rerun = `orch.py policy --check --repo ${repo}`;
      const policy = loadPolicy(repo, reader(repo));
      const actual = policy.found
        ? {
            source: policy.source,
            fields: [...policy.fields],
            warnings: policy.warnings,
            errors: policy.errors,
            invalid: [...policy.invalidFields].sort(),
          }
        : null;
      assert.deepEqual(actual, structural, repo);
      const untyped = policyDecision(policy, rerun);
      if (policy.found) {
        assert.deepEqual(untyped, {
          ok: false,
          typed: false,
          line: `action: typed policy checks are not ported; run ${rerun}`,
        });
      } else {
        assert.deepEqual(untyped, { ok: true, typed: true, line });
      }
      const name = repo.slice(dir.length + 1);
      if (name in typedInvalid) {
        assert.equal(line?.startsWith("ok:"), false, repo);
      } else {
        const checked = policyDecision(
          loadPolicy(repo, reader(repo), () => []),
          rerun,
        );
        assert.equal(checked.line, line, repo);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
