import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const oracle = join(root, "skills/agent-orchestration/scripts/orch.py");
const table = [
  "## Current state",
  "| ID | Item | State | PR / issue | Needs owner |",
  "| --- | --- | --- | --- | --- |",
  "| 12 | Prune | pending | #12 | |",
  "| 7 | Other | pending | #7 | |",
  "- Repo: o/r",
];
const cases: {
  name: string;
  ref: string;
  record: string;
  handled?: boolean;
  sidecar?: boolean;
  oracle?: string;
  extra?: string;
  table?: string[];
}[] = [
  {
    name: "unrelated paused item and another matching row",
    ref: "github.com/o/r#7",
    record: "item 12",
    handled: true,
  },
  { name: "unrelated paused ref", ref: "github.com/o/r#7", record: "ref o/r#12", handled: true },
  { name: "unrelated whole plan", ref: "github.com/o/r#8", record: "plan", handled: true },
  {
    name: "matching item",
    ref: "github.com/o/r#12",
    record: "item 12",
    oracle: "hold item p/12 until the owner resumes it",
  },
  {
    name: "matching ref",
    ref: "github.com/o/r#12",
    record: "ref o/r#12",
    oracle: "hold ref p/o/r#12 until the owner resumes it",
  },
  {
    name: "bare ref",
    ref: "#12",
    record: "item 12",
    oracle: "hold item p/12 until the owner resumes it",
  },
  {
    name: "bare unrelated ref and embedded digits",
    ref: "#618",
    record: "ref #1209",
    extra: "PR #1618 d61828a",
    handled: true,
  },
  {
    name: "bare matching ref",
    ref: "#618",
    record: "ref #618",
    oracle: "hold ref p/#618 until the owner resumes it",
  },
  {
    name: "bare qualified matching ref",
    ref: "#618",
    record: "ref owner/repo#618",
  },
  {
    name: "bare matching row",
    ref: "#618",
    record: "ref #1209",
    extra: "| 618 | Other | pending | #618 | |",
  },
  {
    name: "bare noncanonical pause key",
    ref: "#618",
    record: "ref https://github.com/o/r/pull/1209",
  },
  ...["#0", "#0618", "#618 ", "#618\n", "#1234567890"].map((ref) => ({
    name: `malformed bare ${JSON.stringify(ref)}`,
    ref,
    record: "ref #1209",
  })),
  // Refs that name no number and are no plain label: Python matches them by equality only.
  ...["618-dc-c", "github.com-o-r#12", "i-dad21845", "618.dc_c"].flatMap((ref) => [
    { name: `unspelled ${ref}`, ref, record: "ref #1209", handled: true },
    { name: `unspelled ${ref} beside a whole plan`, ref, record: "plan", handled: true },
    {
      name: `record ${ref}`,
      ref,
      record: `ref ${ref}`,
      oracle: `hold ref p/${ref} until the owner resumes it`,
    },
    {
      name: `row label ${ref}`,
      ref,
      record: "item x",
      table: [...table.slice(0, -1), `| x | Other | pending | ${ref} | |`, "- Repo: o/r"],
      oracle: "hold item p/x until the owner resumes it",
    },
  ]),
  {
    name: "noted opaque ref",
    ref: "618-dc-c",
    record: "ref #1209",
    extra: "Follows 618-DC-C.",
    handled: true,
  },
  {
    name: "opaque ref with a sidecar",
    ref: "618-dc-c",
    record: "ref #1209",
    sidecar: true,
  },
  {
    name: "generated ID of a table without an ID column",
    ref: "i-79403a38",
    record: "ref #12",
    table: [
      "## Current state",
      "| Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- |",
      "| Prune | pending | #12 | |",
      "- Repo: o/r",
    ],
    oracle: "hold ref p/#12 until the owner resumes it",
  },
  {
    name: "plan basename",
    ref: "p",
    record: "plan",
    oracle: "hold plan p until the owner resumes it",
  },
  { name: "sidecar", ref: "github.com/o/r#8", record: "plan", sidecar: true },
  ...[
    "GitHub.com/o/r#7",
    " github.com/o/r#7",
    "github.com/o/r#7?x=1",
    "github.com/o/r#07",
    "github.com/o/r#7 ",
  ].map((ref) => ({ name: `noncanonical ${ref}`, ref, record: "plan" })),
];

for (const spec of cases) {
  await test(`host pause: ${spec.name}`, () => {
    const box = mkdtempSync("/tmp/host-pause-");
    try {
      const home = join(box, "home");
      const work = join(box, "work");
      mkdirSync(join(home, "plans"), { recursive: true });
      mkdirSync(work);
      writeFileSync(
        join(home, "plans/p.md"),
        [
          ...(spec.table ?? table),
          spec.extra ?? "",
          `<!-- orch:paused ${JSON.stringify({ [spec.record]: "wait" })} -->`,
          "",
        ].join("\n"),
      );
      if (spec.sidecar === true) writeFileSync(join(home, "plans/p.threads.json"), "{}");
      const before = readdirSync(join(home, "plans")).map((name) => [
        name,
        readFileSync(join(home, "plans", name), "utf8"),
      ]);
      const args = [
        "--ref",
        spec.ref,
        "--selection",
        "sel-1",
        "--now",
        "2026-03-02T12:00:00+00:00",
      ];
      const env = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
      };
      const actual = runDispatchCheck(args, {
        cwd: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: work,
      });
      assert.deepEqual(readdirSync(home), ["plans"]);
      assert.deepEqual(
        readdirSync(join(home, "plans")).map((name) => [
          name,
          readFileSync(join(home, "plans", name), "utf8"),
        ]),
        before,
      );
      const expected = spawnSync("python3", [oracle, "dispatch-check", ...args], {
        cwd: work,
        env,
        encoding: "utf8",
        input: "",
        timeout: 60_000,
      });
      if (spec.handled === true) {
        assert.equal(actual.status, "handled");
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
        assert.equal(actual.exitCode, expected.status);
      } else {
        assert.equal(actual.status, "defer");
        if (spec.oracle !== undefined) assert.equal(expected.stdout, `action: ${spec.oracle}\n`);
      }
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}
