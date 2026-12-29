import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { skillVersion } from "../commands/ledger/harness.process.test.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type FixtureOpts = {
  workName?: string;
  useGit?: boolean;
  origin?: string;
  files?: Record<string, string>;
  home?: Record<string, string>;
};

function withFixture(
  opts: FixtureOpts,
  fn: (box: {
    base: string;
    home: string;
    work: string;
    ledger: string;
    env: Record<string, string>;
  }) => void,
): void {
  const base = mkdtempSync(join(tmpdir(), "report-o10-"));
  const home = join(base, "home");
  const work = join(base, opts.workName ?? "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  if (opts.useGit !== false) {
    spawnSync("git", ["init", "-q"], { cwd: work, env });
    if (opts.origin !== "") {
      spawnSync("git", ["remote", "add", "origin", opts.origin ?? "git@github.com:o/proj.git"], {
        cwd: work,
        env,
      });
    }
  }
  for (const [rel, body] of Object.entries(opts.files ?? {})) {
    const dest = join(work, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  for (const [rel, body] of Object.entries(opts.home ?? {})) {
    const dest = join(home, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  try {
    fn({ base, home, work, ledger: join(home, "ledger.jsonl"), env });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function runNative(box: { work: string; env: Record<string, string> }, args: readonly string[]) {
  return runLedgerMutation("report", args, {
    cwd: box.work,
    assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS ?? "",
    env: box.env,
    skillVersion,
  });
}

function runPython(box: { work: string; env: Record<string, string> }, args: readonly string[]) {
  return spawnSync("python3", ["-I", orch, "report", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
}

await test("O10: invalid Owner-language in policy falls back to default message language", () => {
  const opts: FixtureOpts = {
    files: {
      ".agents/orchestration.md":
        "# Orchestration policy\n\n- Repo-name: orchard\n- Owner-language: not_a_lang!\n",
    },
    home: { "assets.yaml": "preferences: {}\n" },
  };
  withFixture(opts, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "update"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(
      actual.stdout,
      "action: report once in the owner's message language; then run orch.py board --mine '<your-thread-id>'\n",
    );
    assert.equal(actual.stderr, "");
  });
});

await test("O10: invalid Owner-language in policy defers to valid assets owner_language", () => {
  const opts: FixtureOpts = {
    files: {
      ".agents/orchestration.md":
        "# Orchestration policy\n\n- Repo-name: orchard\n- Owner-language: 123_bad\n",
    },
    home: { "assets.yaml": "preferences: {owner_language: es}\n" },
  };
  withFixture(opts, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "update"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(
      actual.stdout,
      "action: report once in es; then run orch.py board --mine '<your-thread-id>'\n",
    );
  });
});

await test("O10: invalid Report-acks in policy falls back to assets preference or false", () => {
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
      },
      home: { "assets.yaml": "preferences: {}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: none\n");
      const row = JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Record<string, unknown>;
      assert.equal(row.silent, true);
    },
  );
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
      },
      home: { "assets.yaml": "preferences: {report_acks: true}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: report once in the owner's message language\n");
      const row = JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Record<string, unknown>;
      assert.equal(row.silent, false);
    },
  );
});

await test("O10: unrelated policy error still applies valid Owner-language and Report-acks", () => {
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Unknown-policy-key: bogus\n- Owner-language: de\n- Report-acks: true\n",
      },
      home: { "assets.yaml": "preferences: {}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: report once in de\n");
    },
  );
});

await test("O10: checkout policy without assets applies Repo-name, Owner-language and Report-acks", () => {
  withFixture(
    {
      files: {
        "AGENTS.md":
          "## Orchestration\n- Repo-name: custom\n- Report-acks: true\n- Owner-language: fr\n",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: report once in fr\n");
      const row = JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Record<string, unknown>;
      assert.equal(row.repo, "custom");
      assert.equal(row.silent, false);
    },
  );
});

await test("O10: valid rollup index suppresses duplicates in rollup and later archives", () => {
  const index = JSON.stringify({
    version: 1,
    through: "0000000000000001",
    sources: { ".archive-0000000000000001": [1, 1, 1, 1] },
  });
  const opts: FixtureOpts = {
    files: {
      ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n",
    },
    home: {
      "assets.yaml": "preferences: {}\n",
      "ledger.jsonl": "",
      "ledger.jsonl.rollup": index,
      "ledger.jsonl.rollup-0000000000000001": '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
      "ledger.jsonl.archive-0000000000000001":
        '{"event":"report","repo":"orchard","ref":"ev-old"}\n',
      "ledger.jsonl.archive-0000000000000002": '{"event":"report","repo":"orchard","ref":"ev-2"}\n',
    },
  };
  withFixture(opts, (box) => {
    const dup1 = runNative(box, ["--event", "ev-1", "--kind", "update"]);
    assert.equal(dup1.status, "handled", JSON.stringify(dup1));
    assert.equal(dup1.exitCode, 0);
    assert.equal(dup1.stdout, "action: none\n");

    const dup2 = runNative(box, ["--event", "ev-2", "--kind", "update"]);
    assert.equal(dup2.status, "handled", JSON.stringify(dup2));
    assert.equal(dup2.exitCode, 0);
    assert.equal(dup2.stdout, "action: none\n");

    // Archive covered by rollup (`<= through`) must NOT be read.
    const oldEvent = runNative(box, ["--event", "ev-old", "--kind", "update"]);
    assert.equal(oldEvent.status, "handled", JSON.stringify(oldEvent));
    assert.equal(oldEvent.exitCode, 0);
    assert.equal(
      oldEvent.stdout,
      "action: report once in the owner's message language; then run orch.py board --mine '<your-thread-id>'\n",
    );
    const written = readFileSync(box.ledger, "utf8").trim().split("\n");
    assert.equal(written.length, 1);
    assert.equal((JSON.parse(written[0] ?? "{}") as Record<string, unknown>).ref, "ev-old");
  });
});

await test("O10: orphan rollup file without index is ignored like Python", () => {
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
        "ledger.jsonl.rollup-0000000000000001": "",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev-1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: none\n");
    },
  );
});

await test("O10: corrupt rollup index exits 1 with restore-ledger action like Python", () => {
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": "{bad",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev-1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 1);
      assert.equal(actual.stdout, "action: restore ledger access to record this reporting event\n");
      assert.equal(actual.stderr, "");
    },
  );
});

await test("O10: repo resolution handles suspicious origin, non-git dir, and unresolvable dir", () => {
  // Suspicious origin falls back to directory name.
  withFixture({ origin: "git@github.com:o/wt-123.git", workName: "myrepo" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(actual.stdout, "action: none\n");
    const row = JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Record<string, unknown>;
    assert.equal(row.repo, "myrepo");
  });

  // Non-git directory falls back to directory name.
  withFixture({ useGit: false, workName: "plaindir" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(actual.stdout, "action: none\n");
    const row = JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Record<string, unknown>;
    assert.equal(row.repo, "plaindir");
  });

  // Suspicious origin AND suspicious directory returns exit 1 with canonical action.
  withFixture({ origin: "git@github.com:o/wt-123.git", workName: "wt-123" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 1);
    assert.equal(
      actual.stdout,
      "action: pass a valid --event ID and a checkout with a canonical repo name\n",
    );
    assert.equal(actual.stderr, "");
    assert.equal(existsSync(box.ledger), false);
  });
});

if (process.env.AO_ALLOW_PYTHON !== "0") {
  await test("O10 differential vs live Python on all in-scope paths", () => {
    const cases: Array<[string, FixtureOpts, string[]]> = [
      [
        "invalid Owner-language",
        {
          files: {
            ".agents/orchestration.md":
              "# Policy\n\n- Repo-name: orchard\n- Owner-language: not_a_lang!\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "update"],
      ],
      [
        "invalid Report-acks (no asset pref)",
        {
          files: {
            ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "invalid Report-acks (asset pref true)",
        {
          files: {
            ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
          },
          home: { "assets.yaml": "preferences: {report_acks: true}\n" },
        },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "policy without assets",
        {
          files: {
            "AGENTS.md": "## Orchestration\n- Report-acks: true\n- Owner-language: fr\n",
          },
        },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "policy with unrelated error",
        {
          files: {
            ".agents/orchestration.md":
              "# Policy\n\n- Repo-name: orchard\n- Unknown-policy-key: x\n- Owner-language: de\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "update"],
      ],
      [
        "rollup valid dup",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": JSON.stringify({
              version: 1,
              through: "0000000000000001",
              sources: { ".archive-0000000000000001": [1, 1, 1, 1] },
            }),
            "ledger.jsonl.rollup-0000000000000001":
              '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
          },
        },
        ["--event", "ev-1", "--kind", "update"],
      ],
      [
        "rollup orphan",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup-0000000000000001":
              '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
          },
        },
        ["--event", "ev-1", "--kind", "ack"],
      ],
      [
        "rollup corrupt index",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": "{bad",
          },
        },
        ["--event", "ev-1", "--kind", "ack"],
      ],
      [
        "suspicious origin fallback",
        { origin: "git@github.com:o/wt-123.git", workName: "myrepo" },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "non-git dir fallback",
        { useGit: false, workName: "plaindir" },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "suspicious origin and dir",
        { origin: "git@github.com:o/wt-123.git", workName: "wt-123" },
        ["--event", "e1", "--kind", "ack"],
      ],
    ];
    for (const [label, opts, args] of cases) {
      let pyRes!: ReturnType<typeof runPython>;
      let tsRes!: ReturnType<typeof runNative>;
      withFixture(opts, (box) => {
        pyRes = runPython(box, args);
      });
      withFixture(opts, (box) => {
        tsRes = runNative(box, args);
      });
      assert.equal(tsRes.status, "handled", `${label}: ${JSON.stringify(tsRes)}`);
      assert.deepEqual(
        [tsRes.exitCode, tsRes.stdout, tsRes.stderr],
        [pyRes.status, pyRes.stdout, pyRes.stderr],
        label,
      );
    }
  });
}
