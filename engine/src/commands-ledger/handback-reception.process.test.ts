import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  c,
  checkout,
  d,
  git,
  normalize,
  play,
  runCases,
  type Box,
  type Case,
  type Run,
} from "../commands/ledger/harness.process.test.ts";
import { pythonRegex } from "../parity/regex.ts";
import { storeReport } from "../receipt-archive.ts";

// Differential parity for receipt reception from adapter JSON and `~` paths, and for `--query`
// with `--repo`, `--repo-dir` and `--ledger`. Synthetic data only.
const receipt = JSON.stringify({
  STATUS: "BLOCKED",
  PR: null,
  HEAD: null,
  CHECKS: "passed",
  OBSTACLES: ["need input"],
  VERIFICATION: [],
  SUMMARY: "waiting",
});
const report = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${receipt}\n\`\`\`\n`;
const adapter = JSON.stringify({ id: 1, result: { text: report } });
const wrong = JSON.stringify([report.replace('"passed"', "7")]);

const assets = "providers:\n  - id: openai\n";
const base = {
  home: { "assets.yaml": assets },
  setup: (box: Box) => {
    checkout(box);
    git(box, "remote", "add", "origin", "git@github.com:o/proj.git");
  },
} satisfies Partial<Case>;
const run = (file: string, ...flags: string[]): Run => [
  "handback",
  "--ref",
  "task-1",
  "--report",
  file,
  ...flags,
];

const stamp = pythonRegex(String.raw`"ts": ?"[^"]*"`, "g");
/** Intake stamps the row with the current time, which the two runs cannot share. */
const stamps = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(normalize(files)).map(([name, body]) => [
      name,
      body.replaceAll(stamp, '"ts":"<ts>"'),
    ]),
  );

async function intake(spec: Case): Promise<void> {
  await test(spec.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "handback-reception-"));
    try {
      const port = play(spec, join(dir, "box"), true);
      const python = play(spec, join(dir, "box"), false);
      assert.deepEqual(port.results, python.results);
      assert.deepEqual(stamps(port.files), stamps(python.files));
      assert.ok((python.files["home/ledger.jsonl"] ?? "").includes("handback-receipt"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await intake(
  c("a blocked receipt inside adapter JSON", [run("r.json")], {
    ...base,
    work: { "r.json": adapter },
  }),
);
await intake(
  c("an invalid receipt inside adapter JSON", [run("r.json")], {
    ...base,
    work: { "r.json": wrong },
  }),
);
await intake(
  c("a sidecar receipt for adapter JSON", [run("r.json", "--receipt", "s.json")], {
    ...base,
    work: { "r.json": JSON.stringify(["STATUS: BLOCKED"]), "s.json": receipt },
  }),
);
await intake(
  c("a report and sidecar below the caller's home", [run("~/r.md", "--receipt", "~/s.json")], {
    ...base,
    home: { "assets.yaml": assets, "r.md": report, "s.json": receipt },
  }),
);
await intake(
  c("intake under --repo", [run("r.md", "--repo", "acme/orchard")], {
    ...base,
    work: { "r.md": report },
  }),
);

const blocked = { ...base, work: { "r.md": report } };
await intake(
  c(
    "intake keeps --assets in the command",
    [(box) => run("r.md", "--assets", box.assets)],
    blocked,
  ),
);
await intake(
  c("intake quotes --repo in the command", [run("r.md", "--repo", "acme orchard")], blocked),
);

const PR = "https://github.com/o/proj/pull/3";
const receipts = (file: string) => (box: Box) => {
  base.setup(box);
  const ledger = join(box.home, file);
  const pointer = storeReport(`${ledger}.receipts`, Buffer.from(report));
  const row = { event: "handback-receipt", ref: "task-1", check: "no-head", pointer };
  writeFileSync(
    ledger,
    ["proj", "orchard"].map((repo) => JSON.stringify({ ...row, repo }) + "\n").join(""),
  );
};
const query = (...flags: string[]): Run => [
  "handback",
  "--ref",
  "task-1",
  "--query",
  "summary",
  ...flags,
];
const indexless = { ...base, env: () => ({ AO_LEDGER_INDEX: "0" }) };

const by = (ref: string): Run => ["handback", "--ref", ref, "--report", "r.md"];

await runCases([
  d("intake of a ref Python would clean", [by("my item")], blocked),
  d("intake of a pull request ref", [by("PR #3")], blocked),
  d("intake of a URL ref", [by("https://github.com/o/proj/pull/3")], blocked),
  c("a report below the caller's home", [run("~/r.md", "--expect-pr")], {
    ...base,
    home: { "assets.yaml": assets, "r.md": `STATUS: DONE\nPR ${PR}, head 0123abc\n` },
  }),
  c("a missing report below the caller's home", [run("~/none.md")], { setup: base.setup }),
  c("a missing sidecar below the caller's home", [run("r.md", "--receipt", "~/none.json")], {
    ...base,
    work: { "r.md": "STATUS: DONE\n" },
  }),
  d("another user's home stays with Python", [run("~other/r.md")], base),
  d("a home spelling pathlib rewrites stays with Python", [run("./~/r.md")], base),
  c("query --repo", [query("--repo", "acme/orchard")], {
    ...indexless,
    setup: receipts("ledger.jsonl"),
  }),
  c("query --ledger", [(box) => query("--ledger", join(box.home, "other.jsonl"))], {
    ...indexless,
    setup: receipts("other.jsonl"),
  }),
  c(
    "query --ledger with the index on",
    [(box) => query("--ledger", join(box.home, "other.jsonl"))],
    {
      ...base,
      setup: receipts("other.jsonl"),
    },
  ),
  c("query --ledger that does not exist", [query("--ledger", "none.jsonl")], {
    ...indexless,
    setup: receipts("ledger.jsonl"),
  }),
  c("query --repo-dir", [query("--repo-dir", ".")], {
    ...indexless,
    setup: receipts("ledger.jsonl"),
  }),
]);

const overlay = (preferences: string): Partial<Case> => ({
  ...blocked,
  home: { "assets.yaml": `${assets}harnesses:\n  t3:\n    preferences: ${preferences}\n` },
  env: () => ({ T3CODE_THREAD_ID: "t-1" }),
});
await intake(
  c("intake under a harness overlay", [run("r.md")], overlay("{board: {language: en}}")),
);
await intake(
  c(
    "intake under a harness's early handback limit",
    [run("r.md")],
    overlay("{select: {early_handback_limit: 1}}"),
  ),
);

// In the scoped view only a boolean false disables recording. Both valid blocked receipts
// and rejected receipts still append the same receipt row under every preference spelling.
for (const value of ["false", "true", "[]", "{}", '""', "0", "0.0", "null"]) {
  const settings = overlay(`{handback: {auto_classify: ${value}}}`);
  await intake(c(`blocked receipt with auto_classify: ${value}`, [run("r.md")], settings));
}
await intake(
  c("invalid receipt with auto_classify off", [run("r.md")], {
    ...overlay("{handback: {auto_classify: false}}"),
    work: { "r.md": wrong },
  }),
);
await intake(
  c("blocked receipt from --repo-dir", [run("r.md", "--repo-dir", "worker/nested")], {
    ...blocked,
    setup: (box) => {
      base.setup(box);
      const work = join(box.work, "worker");
      mkdirSync(join(work, "nested"), { recursive: true });
      checkout({ ...box, work });
      git({ ...box, work }, "remote", "add", "origin", "git@github.com:o/worker.git");
    },
  }),
);
