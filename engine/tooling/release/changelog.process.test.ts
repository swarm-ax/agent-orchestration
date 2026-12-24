import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { planRelease } from "./plan.ts";
import {
  ARCHIVE,
  baseFiles,
  fragment,
  legacyRelease,
  LOG,
  ROOT,
  scratch,
  type Files,
} from "./scratch-repo.process.test.ts";

const oracle = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from tools.repo_versions import release_plan
try:
    version, files, paths = release_plan(sys.argv[2], sys.argv[3], consumed=json.loads(sys.argv[4]))
    print(json.dumps({"version": version, "files": files, "fragments": paths}))
except ValueError as exc:
    print(json.dumps({"error": str(exc)}))
`;

const NONE = "- No orchestrator-facing changes.";
const LOG_START = "# Orchestrator changelog\n\nIntro.\n\n## 1.2.3\n\n- Earlier.\n";
const long = (count: number) =>
  `# Orchestrator changelog\n\n## 1.2.3\n\n${Array.from({ length: count }, (_, i) => `- Line ${i}.\n`).join("")}`;

type Case = {
  name: string;
  fragments: Files;
  changelog?: string | null;
  limit?: number;
  extra?: Files;
};

const cases: Case[] = [
  {
    name: "dedupes bullets and drops the no-change bullet",
    fragments: {
      "changes/a.md": fragment("patch", "- One.", NONE),
      "changes/b.md": fragment("minor", "- One.", "- Two."),
      "changes/c.md": fragment("patch", NONE),
    },
  },
  {
    name: "keeps a lone no-change bullet",
    fragments: { "changes/a.md": fragment("patch", NONE), "changes/b.md": fragment("patch", NONE) },
  },
  {
    name: "strips blank lines and trailing spaces",
    fragments: { "changes/a.md": "---\nbump: major \t\n---\n\n- One.  \n \n\t\n- Two.\t\n\x1c" },
  },
  {
    name: "keeps CRLF changelogs and reads CRLF fragments",
    changelog: LOG_START.replaceAll("\n", "\r\n"),
    fragments: { "changes/a.md": "---\r\nbump: minor\r\n---\r\n- One.\r\n" },
  },
  {
    name: "starts a missing changelog",
    changelog: null,
    fragments: { "changes/a.md": fragment("patch", "- A.") },
  },
  {
    name: "rotates a changelog over the limit",
    changelog: long(5),
    limit: 10,
    fragments: { "changes/a.md": fragment("patch", "- A.", "- B.") },
  },
  {
    name: "refuses a section over the limit",
    changelog: long(2),
    limit: 6,
    fragments: { "changes/a.md": fragment("patch", "- A.", "- B.", "- C.") },
  },
  {
    name: "refuses an existing archive",
    changelog: long(5),
    limit: 10,
    extra: { [`${ARCHIVE}1.2.3.md`]: "old\n" },
    fragments: { "changes/a.md": fragment("patch", "- A.", "- B.") },
  },
  {
    name: "refuses a previous changelog over the archive bound",
    changelog: long(12),
    limit: 10,
    fragments: { "changes/a.md": fragment("patch", "- A.") },
  },
  {
    name: "refuses to rotate without a version heading",
    changelog: `# Orchestrator changelog\n\n## Unreleased\n\n${"- x\n".repeat(9)}`,
    limit: 10,
    fragments: { "changes/a.md": fragment("patch", "- A.") },
  },
  {
    name: "refuses a version that already has a section",
    changelog: `${LOG_START}\n## 1.2.4\n\n- Twice.\n`,
    fragments: { "changes/a.md": fragment("patch", "- A.") },
  },
  {
    name: "refuses a fragment path",
    fragments: { "changes/Bad_Name.md": fragment("patch", "- A.") },
  },
  { name: "refuses a bump", fragments: { "changes/a.md": fragment("huge", "- A.") } },
  {
    name: "refuses a placeholder",
    fragments: { "changes/a.md": fragment("patch", "- TODO later") },
  },
  {
    name: "refuses a comment",
    fragments: { "changes/a.md": fragment("patch", "- A. <!-- x -->") },
  },
  { name: "refuses a bullet", fragments: { "changes/a.md": fragment("patch", "A.") } },
  { name: "refuses an empty body", fragments: { "changes/a.md": "---\nbump: patch\n---\n\n" } },
  {
    name: "refuses an executable fragment",
    fragments: { "changes/a.md": { mode: "100755", text: fragment("patch", "- A.") } },
  },
];

function python(repo: string, cut: string, consumed: string[]): unknown {
  const args = ["-I", "-c", oracle, ROOT, repo, cut, JSON.stringify(consumed)];
  return JSON.parse(execFileSync("python3", args, { encoding: "utf8", stdio: "pipe" }));
}

function engine(repo: string, cut: string, stable: string): unknown {
  try {
    const plan = planRelease(repo, cut, stable);
    if (plan.kind !== "release") return { kind: plan.kind };
    return { version: plan.version, files: plan.files, fragments: plan.fragments };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

void test("matches the release rules of tools/repo_versions.py", async (t) => {
  for (const item of cases) {
    await t.test(item.name, (tt) => {
      const s = scratch(tt);
      const files = {
        ...baseFiles("1.2.3", item.changelog ?? LOG_START, item.limit),
        ...item.extra,
      };
      if (item.changelog === null) delete files[LOG];
      const kept = { "changes/kept.md": fragment("major", "- Kept.") };
      const prev = s.commit({ ...files, ...kept });
      const stable = s.commit(files, [prev], legacyRelease("1.2.3", prev));
      const cut = s.commit({ ...files, ...kept, ...item.fragments }, [stable]);
      const expected = python(s.repo, cut, Object.keys(item.fragments));
      assert.deepEqual(engine(s.repo, cut, stable), expected);
    });
  }
});
