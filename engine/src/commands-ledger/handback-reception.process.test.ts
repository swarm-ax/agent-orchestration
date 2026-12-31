import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

async function intake(spec: Case, expectedCheck?: string): Promise<void> {
  await test(spec.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "handback-reception-"));
    try {
      const port = play(spec, join(dir, "box"), true);
      const python = play(spec, join(dir, "box"), false);
      assert.deepEqual(port.results, python.results);
      if (expectedCheck !== undefined) {
        assert.ok(
          (port.results[0]?.stdout ?? "").includes('"check":"' + expectedCheck + '"'),
          port.results[0]?.stdout,
        );
        assert.equal(port.files["work/calls"]?.split("pr view").length, 2);
      }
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

// B1 routes                         Answer / defer                  Never
// DONE, ESCALATE, rejected          Archive and deduplicate by run    Complete or verify twice
// BLOCKED/INCOMPLETE, manual        Archive then show next action    Write a completion
// Automatic completion             Defer the whole operation        Lock, archive or append
// Direct PR or ledger binding       Direct > same run > latest       Probe a mismatched PR
// Missing sidecar or marker only    Refuse / defer respectively      Create the archive or lock
const done = JSON.parse(receipt) as Record<string, unknown>;
done.STATUS = "DONE";
const head = "a".repeat(40);
const block = (fields: Record<string, unknown>) =>
  "\x60\x60\x60orch-receipt\n" + JSON.stringify({ ...done, ...fields }) + "\n\x60\x60\x60\n";
const delivery = { ...base, work: { "r.md": block({}) } };
const submit = (...flags: string[]) => run("r.md", ...flags);
const turn = submit("--run-id", "r1");
await intake(
  c(
    "DONE without a leading status, retry and distinct run",
    [turn, turn, submit("--run-id", "r2")],
    delivery,
  ),
);
await intake(c("expect-pr rejects missing PR", [submit("--expect-pr")], delivery));
await intake(c("design rejects DONE", [submit("--design-block")], delivery));
await intake(c("design needs fields", [submit("--design-block")], blocked));
await intake(
  c("unmarked report with sidecar", [submit("--receipt", "s")], {
    ...base,
    work: { "r.md": "result", s: JSON.stringify(done) },
  }),
);
for (const STATUS of ["ESCALATE", "INCOMPLETE"]) {
  await intake(c(STATUS, [turn], { ...base, work: { "r.md": block({ STATUS }) } }));
}
for (const ref of ["my item", "PR #3", PR, "github.com/o/proj#3", "o/proj#3", "#3"]) {
  await intake(c("receipt ref " + ref, [by(ref)], delivery));
  await intake(c("blocked ref " + ref, [by(ref)], blocked));
}
for (const flags of [[], ["--repo-dir", "."]]) {
  await intake(
    c("checkout mismatch " + flags.join(" "), [submit(...flags)], {
      ...base,
      work: { "r.md": block({ HEAD: head }) },
    }),
  );
}
const bound = (row: string) => ({
  ...delivery,
  home: { ...base.home, "ledger.jsonl": row + "\n" },
});
const recorded = {
  repo: "proj",
  ref: "task-1",
  event: "dispatch",
  run_id: "r1",
  pr: PR,
  pr_url: PR,
};
for (const field of ["repo", "ref", "event", "run_id", "pr", "pr_url", "check"]) {
  for (const value of ["[]", "{}", '""', "0", "0.0", "null"]) {
    const row = {
      ...recorded,
      ...(field === "pr_url" ? { pr: null } : {}),
      ...(field === "check" ? { event: "handback-receipt" } : {}),
      [field]: "EMPTY",
    };
    await intake(
      c(
        "binding " + field + " " + value,
        [turn],
        bound(JSON.stringify(row).replace('"EMPTY"', value)),
      ),
    );
  }
}

await intake(
  c("verify the worker checkout, not the caller", [submit("--repo-dir", "worker/nested")], {
    ...base,
    setup: (box) => {
      base.setup(box);
      const work = join(box.work, "worker");
      mkdirSync(join(work, "nested"), { recursive: true });
      checkout({ ...box, work });
      git({ ...box, work }, "commit", "--allow-empty", "-m", "two");
      git({ ...box, work }, "remote", "add", "origin", "git@github.com:o/worker.git");
      const HEAD = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: work,
        encoding: "utf8",
      }).trim();
      writeFileSync(join(box.work, "r.md"), block({ HEAD }));
    },
  }),
);
for (const state of ["OPEN", "CLOSED", "unavailable", "mismatch"]) {
  const other = { ...recorded, run_id: "other", pr: PR + "1" };
  await intake(
    c("matching run wins over newest PR: " + state, [submit("--run-id", "r1", "--expect-pr")], {
      ...bound([recorded, other].map((row) => JSON.stringify(row)).join("\n")),
      work: { "r.md": block({ HEAD: head, PR }) },
      env: (box) => ({ PATH: box.home + ":" + (process.env.PATH ?? "") }),
      setup: (box) => {
        base.setup(box);
        const result = JSON.stringify({
          headRefOid: state === "mismatch" ? "b".repeat(40) : head,
          state,
        });
        writeFileSync(
          join(box.home, "gh"),
          '#!/bin/sh\necho "$@" >> calls\n' +
            (state === "unavailable" ? "exit 1" : "echo '" + result + "'") +
            "\n",
          { mode: 0o700 },
        );
      },
    }),
    state === "OPEN"
      ? "forge"
      : state === "CLOSED"
        ? "closed-pr"
        : state === "mismatch"
          ? "head-mismatch"
          : "unavailable",
  );
}

for (const repo of ["legacy", " legacy\t"]) {
  await intake(
    c("inherit the active run through alias " + JSON.stringify(repo), [submit()], {
      ...blocked,
      home: {
        "assets.yaml": assets + "preferences:\n  ledger:\n    repo_aliases:\n      legacy: proj\n",
      },
      setup: (box) => {
        base.setup(box);
        const row = {
          event: "select",
          ref: "task-1",
          role: "implementer",
          run_id: "selected-run",
          repo,
          ts: new Date(Date.now() - 1000).toISOString(),
        };
        writeFileSync(join(box.home, "ledger.jsonl"), JSON.stringify(row) + "\n");
      },
    }),
  );
}
await intake(
  c("wrong repository stops before forge lookup", [submit("--expect-pr")], {
    ...base,
    work: { "r.md": block({ HEAD: head, PR: PR.replace("/o/", "/foreign/") }) },
  }),
);
