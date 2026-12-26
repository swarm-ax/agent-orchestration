import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { skillFile } from "../../skill-dir.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust } from "./exhaust.ts";
import { assetsLockPath } from "./lock.ts";

const NOW = "2026-12-25T10:00:00+00:00";
const HOST = "0123456789abcdef0123456789abcdef";
const VERSION = readFileSync(skillFile("SKILL.md"), "utf8")
  .split("\n")
  .find((line) => line.startsWith('  version: "'))
  ?.split('"')[1];
if (VERSION === undefined) throw new Error("Missing skill version");

const YAML = `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
`;
const PAIRS = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const WORKER = ["--complexity", "trivial", "--risk", "low"];
const SELECT = [...WORKER, "--available", PAIRS];

function fixture(yaml: string) {
  const cwd = mkdtempSync(join(tmpdir(), "exhaust-select-"));
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "ledger.jsonl");
  writeFileSync(assetsPath, yaml);
  const env = { HOME: cwd, TZ: "UTC", AO_HOST_ID: HOST, PATH: process.env.PATH };
  return { cwd, assetsPath, ledger, env };
}

function snapshot(root: ReturnType<typeof fixture>) {
  const assets = readFileSync(root.assetsPath, "utf8");
  const rows = !existsSync(root.ledger)
    ? []
    : readFileSync(root.ledger, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const row = JSON.parse(line) as Record<string, unknown>;
          // Independently allocated in the two runs.
          delete row.idempotency_key;
          return row;
        });
  return { assets, rows };
}

await test("exhaust redirects like the isolated Python oracle", async (t) => {
  const cases = [
    { name: "worker dispatch", flags: SELECT, rc: 0 },
    {
      name: "reviewer dispatch",
      flags: [...SELECT, "--role", "reviewer", "--implementer", "claude-sonnet-5-5"],
      rc: 0,
    },
    {
      name: "orchestrator ladder",
      flags: ["--role", "orchestrator", "--coordination", "0", "--available", PAIRS],
      rc: 0,
    },
    { name: "self switch", flags: ["--self", "--coordination", "0", "--available", PAIRS], rc: 0 },
    {
      name: "manual reset fallback",
      flags: SELECT,
      rc: 3,
      yaml: YAML.replace("id: claude", "id: claude\n    manual_reset: true"),
    },
    {
      name: "capacity fallback and replay",
      flags: [...SELECT, "--model", "claude-sonnet-5-5"],
      message: "503 Service Unavailable",
      rc: 0,
    },
    { name: "no catalog match", flags: [...WORKER, "--available", "codex:unknown"], rc: 2 },
    {
      name: "quota hold with a resume follow-up",
      flags: [...WORKER, "--available", "claude:claude-sonnet-5-5"],
      rc: 4,
    },
    {
      name: "self hold with a supervision schedule",
      flags: [
        "--self",
        "--coordination",
        "0",
        "--available",
        "claude:claude-sonnet-5-5",
        "--schedule",
        "weekly",
      ],
      rc: 4,
    },
    {
      name: "invalid available",
      flags: [...WORKER, "--available", "codex"],
      rc: 1,
      untouched: true,
    },
    {
      name: "resume retains the reset timestamp offset",
      flags: [...WORKER, "--available", "codex:gpt-6-2-sol"],
      yaml: YAML.replace(
        "id: codex\n    status: ok",
        "id: codex\n    status: exhausted\n    exhausted_until: 2026-12-25T06:00:00-05:00",
      ),
      rc: 4,
    },
    { name: "incomplete worker flags", flags: ["--complexity", "trivial"], rc: 1, untouched: true },
    { name: "schedule without self", flags: ["--schedule", "weekly"], rc: 1, untouched: true },
    {
      name: "group lookup by model",
      flags: ["--group", "gpt-6-2-sol"],
      provider: "codex",
      yaml: YAML + "    groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n",
      rc: 0,
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, () => {
      const yaml = entry.yaml ?? YAML;
      const [py, ts] = [fixture(yaml), fixture(yaml)];
      const argv = [
        entry.provider ?? "claude",
        entry.message ?? "resets in 1h",
        ...entry.flags,
        "--now",
        NOW,
        "--run-id",
        "same-run",
        "--repo",
        "demo",
      ];
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const oracle = spawnSync(
            "python3",
            [
              "-I",
              "-B",
              skillFile("scripts/orch.py"),
              "exhaust",
              ...argv,
              "--assets",
              py.assetsPath,
            ],
            {
              cwd: py.cwd,
              env: py.env,
              encoding: "utf8",
              timeout: 15_000,
            },
          );
          assert.equal(oracle.status, entry.rc, oracle.stdout + oracle.stderr);
          resetWrite();
          const result = runExhaust([...argv, "--assets", ts.assetsPath], {
            ...ts,
            skillVersion: VERSION,
            durable: false,
          });
          assert.equal(result.status, "handled", JSON.stringify(result));
          assert.equal(result.exitCode, oracle.status);
          assert.equal(result.stdout, oracle.stdout);
          assert.equal(result.stderr, oracle.stderr);
          assert.deepEqual(snapshot(ts), snapshot(py));
          if (entry.untouched === true) {
            assert.equal(writeGuard(["exhaust"]), undefined);
            assert.equal(existsSync(assetsLockPath(ts.assetsPath)), false);
            assert.deepEqual(snapshot(ts), { assets: yaml, rows: [] });
          }
        }
      } finally {
        for (const dir of [py.cwd, ts.cwd]) rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

await test("unsupported selection inputs defer before acquiring a write lock", async (t) => {
  const cases: {
    name: string;
    flags: string[];
    reason?: string;
    yaml?: string;
    ledger?: string;
  }[] = [
    ...[
      "https://example.invalid/p?tab=files#diff",
      "https://sample:secret@example.invalid/p",
      "http://[::1",
    ].map((ref) => ({
      name: `URL ref ${ref}`,
      flags: [...SELECT, "--ref", ref],
      reason: "--ref URL needs Python",
    })),
    {
      name: "URL ref without selection",
      flags: ["--ref=https://example.invalid/p"],
      reason: "--ref URL needs Python",
    },
    {
      name: "available file",
      flags: [...WORKER, "--available", "  @offers.txt"],
      reason: "--available @file needs Python",
    },
    ...[
      "service_tier: fast",
      "service_tier: fast-when-approved",
      "resets_at: 2026-12-25T11:00:00+00:00",
      "resets: weekly",
      "renews: weekly",
    ].map((field) => ({
      name: field,
      flags: SELECT,
      yaml: YAML + "    " + field + "\n",
      reason: "selection provider options need Python",
    })),
    {
      name: "invalid ledger JSON",
      flags: SELECT,
      ledger: "{\n",
      reason: "selection history needs Python",
    },
    {
      name: "routing deferral",
      flags: [...WORKER, "--available", "codex:display name"],
      reason: "model display name needs the catalog",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, () => {
      const yaml = entry.yaml ?? YAML;
      const root = fixture(yaml);
      try {
        if (entry.ledger !== undefined) writeFileSync(root.ledger, entry.ledger);
        resetWrite();
        const result = runExhaust(
          [
            "claude",
            "resets in 1h",
            ...entry.flags,
            "--now",
            NOW,
            "--run-id",
            "test",
            "--repo",
            "demo",
          ],
          {
            ...root,
            skillVersion: VERSION,
            durable: false,
          },
        );
        assert.equal(result.status, "defer", JSON.stringify(result));
        if (entry.reason !== undefined) assert.equal(result.reason, entry.reason);
        assert.equal(writeGuard(["exhaust"]), undefined);
        assert.equal(existsSync(assetsLockPath(root.assetsPath)), false);
        assert.equal(readFileSync(root.assetsPath, "utf8"), yaml);
        assert.equal(
          existsSync(root.ledger) ? readFileSync(root.ledger, "utf8") : undefined,
          entry.ledger,
        );
      } finally {
        rmSync(root.cwd, { recursive: true, force: true });
      }
    });
  }
});

await test("blank ledger lines do not prevent a selection", () => {
  const root = fixture(YAML);
  try {
    writeFileSync(root.ledger, "  \n");
    resetWrite();
    const result = runExhaust(
      ["claude", "resets in 1h", ...SELECT, "--now", NOW, "--run-id", "test", "--repo", "demo"],
      {
        ...root,
        skillVersion: VERSION,
        durable: false,
      },
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
  } finally {
    rmSync(root.cwd, { recursive: true, force: true });
  }
});

await test("an explicit empty offer list is refused without writing", () => {
  const root = fixture(YAML);
  try {
    const cases = [
      ...[",,", "   ", ""].map((offers) => [...WORKER, "--available", offers]),
      ["--self", "--coordination", "0", "--available", ",,"],
      ["--role", "orchestrator", "--coordination", "0", "--available", ",,"],
    ];
    for (const flags of cases) {
      resetWrite();
      const result = runExhaust(
        ["claude", "resets in 1h", ...flags, "--now", NOW, "--repo", "demo"],
        {
          ...root,
          skillVersion: VERSION,
          durable: false,
        },
      );
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.equal(
        result.stdout.startsWith(
          "error: exhaust selection arguments require --complexity, --risk, and --available\n",
        ),
        true,
      );
      assert.equal(writeGuard(["exhaust"]), undefined);
      assert.deepEqual(snapshot(root), { assets: YAML, rows: [] });
      assert.equal(existsSync(assetsLockPath(root.assetsPath)), false);
    }
  } finally {
    rmSync(root.cwd, { recursive: true, force: true });
  }
});
