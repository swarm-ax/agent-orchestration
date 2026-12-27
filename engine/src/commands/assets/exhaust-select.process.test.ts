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
const ORCHESTRATOR = ["--role", "orchestrator", "--coordination", "0", "--available"];
const expiredGroups = Array.from({ length: 10 }, (_, i) => `pool${i}`);
const coordinator = "gemini-pro-orchestrator-neon";
const expiredOffers = expiredGroups.map((id) => `${id}:${coordinator}`).join(",");

function fixture(yaml: string) {
  const cwd = mkdtempSync(join(tmpdir(), "exhaust-select-"));
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "ledger.jsonl");
  writeFileSync(assetsPath, yaml);
  const env = {
    AO_ENGINE: "python",
    HOME: cwd,
    TZ: "UTC",
    AO_HOST_ID: HOST,
    PATH: process.env.PATH,
  };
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
  const cases: {
    name: string;
    flags: string[];
    rc?: number;
    yaml?: string;
    provider?: string;
    message?: string;
    untouched?: boolean;
    oracleError?: string;
    oracleNeeds?: string;
    action?: string;
    defer?: boolean;
    now?: string;
  }[] = [
    ...[
      ["2026-12-25T11:00:00+00:00", false],
      ["2026-12-25T11:00:00Z", false],
      ["2026-12-25T06:00:00-05:00", true],
      ["2026-12-25", true],
    ].map(([stamp, defer]) => ({
      name: `stored model lock ${String(stamp)}`,
      flags: SELECT,
      provider: "unused",
      defer: defer === true,
      yaml:
        YAML +
        `    groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n        exhausted_models: {gpt-6-2-sol: '${String(stamp)}'}\n`,
    })),
    ...[NOW, "2026-12-25T05:00:00-05:00"].map((now) => ({
      name: `prospective model lock at ${now}`,
      flags: [...SELECT, "--model", "claude-sonnet-5-5"],
      message: "Individual quota reached; resets in 1h",
      now,
      defer: now !== NOW,
    })),
    ...["false", '"yes"'].map((value) => ({
      name: `pay_per_use ${value}`,
      flags: SELECT,
      provider: "unused",
      defer: value !== "false",
      yaml: YAML + `    pay_per_use: ${value}\n`,
    })),
    ...[
      ["named group with model list", "name: primary\n        models: [gpt-6-2-sol]", false],
      ["unnamed group", "models: [gpt-6-2-sol]", true],
      ["empty group name", "name: ''\n        models: [gpt-6-2-sol]", true],
      ["scalar group models", "name: primary\n        models: gpt-6-2-sol", true],
      ["non-string group models", "name: primary\n        models: [gpt-6-2-sol, 42]", true],
    ].map(([name, fields, defer]) => ({
      name: String(name),
      flags: SELECT,
      provider: "unused",
      defer: defer === true,
      yaml:
        YAML +
        `    groups:\n      - ${String(fields)}\n        status: exhausted\n        exhausted_until: 2026-12-25T11:00:00+00:00\n`,
    })),
    {
      name: "coordination with a trailing newline",
      flags: ["--self", "--coordination", "0\n", "--available", PAIRS],
      defer: true,
    },
    { name: "worker dispatch", flags: SELECT, rc: 0 },
    {
      name: "default service tier",
      flags: SELECT,
      rc: 0,
      yaml: YAML + "    service_tier: default\n",
    },
    ...[",,", "   ", ""].flatMap((offers) => [
      {
        name: `empty offers ${JSON.stringify(offers)} alone`,
        flags: ["--available", offers],
        rc: 0,
      },
      {
        name: `empty offers ${JSON.stringify(offers)} with worker flags`,
        flags: [...WORKER, "--available", offers],
        rc: 1,
        untouched: true,
      },
      {
        name: `empty offers ${JSON.stringify(offers)} with a schedule`,
        flags: ["--schedule", "weekly", "--available", offers],
        rc: 1,
        untouched: true,
      },
      {
        name: `empty offers ${JSON.stringify(offers)} for self`,
        flags: ["--self", "--coordination", "0", "--available", offers],
        rc: 1,
        oracleError: "error: exhaust --self requires --coordination 0|1|2 and --available",
      },
      {
        name: `empty offers ${JSON.stringify(offers)} for the orchestrator`,
        flags: ["--role", "orchestrator", "--coordination", "0", "--available", offers],
        rc: 1,
        oracleError:
          "error: exhaust --role orchestrator requires --coordination 0|1|2 and --available",
      },
    ]),
    {
      name: "reviewer dispatch",
      flags: [...SELECT, "--role", "reviewer", "--implementer", "claude-sonnet-5-5"],
      rc: 0,
    },
    {
      name: "orchestrator ladder",
      flags: [...ORCHESTRATOR, PAIRS],
      rc: 0,
    },
    {
      name: "a capped note can hide the research action when no offer meets the tier",
      flags: [...ORCHESTRATOR, expiredOffers + ",codex:unknown"],
      yaml:
        YAML +
        expiredGroups
          .map(
            (id) =>
              `  - id: ${id}\n    status: ok\n    groups: [{name: ${id}, models: [${coordinator}], status: exhausted, exhausted_until: '2026-12-25T09:00:00+00:00'}]\n`,
          )
          .join(""),
      defer: true,
      action: "no tier match: run references/research-unrated.md or ask the user",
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
    {
      name: "unique unscoped aliases debit the pool and retain the offered route",
      flags: [...WORKER, "--available", "Edge:claude-sonnet-5-5,Alt:gpt-6-2-sol"],
      provider: "EDGE",
      yaml:
        YAML.replace("id: claude", "id: claude\n    aliases: {remote: [edge]}") +
        "    aliases: [alt]\n",
      rc: 0,
    },
    { name: "no catalog match", flags: [...WORKER, "--available", "codex:unknown"], rc: 2 },
    {
      name: "quota hold with a resume follow-up",
      flags: [...WORKER, "--available", "claude:claude-sonnet-5-5"],
      rc: 4,
    },
    ...["claude", "Claude"].map((id) => ({
      name: `self hold with pool id ${id} and lowercase offer`,
      provider: id,
      yaml: YAML.replace("id: claude", `id: ${id}`),
      flags: ["--self", "--coordination", "0", "--available", "claude:claude-sonnet-5-5"],
      rc: 4,
      defer: id !== "claude",
      oracleNeeds: `provider:${id}/claude-sonnet-5-5`,
    })),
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
        entry.now ?? NOW,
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
          assert.equal(oracle.error, undefined);
          assert.notEqual(oracle.status, null);
          if (entry.rc !== undefined)
            assert.equal(oracle.status, entry.rc, oracle.stdout + oracle.stderr);
          if (entry.oracleNeeds !== undefined)
            assert.equal(snapshot(py).assets.includes(`needs: ${entry.oracleNeeds}\n`), true);
          if (entry.action !== undefined) assert.ok(oracle.stdout.includes(entry.action));
          resetWrite();
          const result = runExhaust([...argv, "--assets", ts.assetsPath], {
            ...ts,
            skillVersion: VERSION,
            durable: false,
          });
          if (entry.defer === true) {
            assert.equal(oracle.stdout.includes("action:"), true, oracle.stdout + oracle.stderr);
            assert.equal(result.status, "defer", JSON.stringify(result));
            assert.equal(writeGuard(["exhaust"]), undefined);
            assert.equal(existsSync(assetsLockPath(ts.assetsPath)), false);
            assert.deepEqual(snapshot(ts), { assets: yaml, rows: [] });
            continue;
          }
          if (entry.oracleError !== undefined) {
            assert.equal(oracle.stdout.split("\n")[0], entry.oracleError);
            assert.equal(oracle.stderr, "");
            assert.equal(result.status, "defer", JSON.stringify(result));
            assert.equal(writeGuard(["exhaust"]), undefined);
            assert.equal(existsSync(assetsLockPath(ts.assetsPath)), false);
            assert.deepEqual(snapshot(ts), { assets: yaml, rows: [] });
            assert.deepEqual(snapshot(ts), snapshot(py));
            continue;
          }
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
      "service_tier: ultrafast",
      "service_tier: bogus",
      "resets_at: 2026-12-25T11:00:00+00:00",
      "resets: weekly",
      "renews: weekly",
    ].map((field) => ({
      name: field,
      flags: SELECT,
      yaml: YAML + "    " + field + "\n",
      reason: "selection provider options need Python",
    })),
    ...[
      "status: bogus",
      "policy: bogus",
      "groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n        status: bogus",
      "groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n        policy: bogus",
      "probe: {kind: codex, home: /tmp/example}",
      "efforts: [low, low]",
      "efforts: [bogus]",
      "model_efforts: {gpt-6-2-sol: [bogus]}",
      "model_efforts: [low]",
    ].map((field) => ({
      name: `invalid provider or group option ${field}`,
      flags: SELECT,
      yaml: YAML.replace("id: codex\n    status: ok", `id: codex\n    ${field.trimEnd()}`),
      reason: "a provider needs the full check",
    })),
    ...["max_concurrent: 0", "tpm_limit: 0"].map((field) => ({
      name: field,
      flags: SELECT,
      yaml: YAML + "    " + field + "\n",
      reason: "a provider cap or manual reset needs Python",
    })),
    {
      name: "invalid tier floor outside the active tier",
      flags: SELECT,
      yaml: YAML + "preferences:\n  tier_floors: {T4: bogus}\n",
      reason: "preferences need Python",
    },
    ...["provider", "group"].map((scope) => ({
      name: `${scope} windows need pacing advisory`,
      flags: SELECT,
      yaml:
        YAML +
        "    probe: {kind: codex}\n" +
        (scope === "group"
          ? "    groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n"
          : "") +
        `${scope === "group" ? "        " : "    "}windows: [{window: 5h, used_percent: 20, resets_at: '2026-12-25T13:00:00+00:00'}]\n`,
      reason: "selection provider options need Python",
    })),
    {
      name: "group reset time",
      flags: SELECT,
      yaml:
        YAML +
        "    groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n        resets_at: 2026-12-25T11:00:00+00:00\n",
      reason: "selection provider options need Python",
    },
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

function evidence(known: boolean): string {
  const rows: object[] = [];
  for (const [i, provider] of ["codex", "claude"].entries()) {
    const model = i === 0 ? "gpt-6-2-sol" : "claude-sonnet-5-5";
    const about = {
      repo: "demo",
      ref: `item-${i}`,
      run_id: `r${i}`,
      role: "implementer",
      ...(known ? { complexity: "standard", risk: "low" } : {}),
    };
    const rung = { ...about, provider, model, effort: "low" };
    rows.push(
      { ...rung, event: "select", ts: "2026-12-23T10:00:00Z" },
      {
        ...about,
        event: "review-round",
        ts: "2026-12-23T11:00:00Z",
        implementer: model,
        implementer_run: about.run_id,
        implementer_effort: "low",
        result: i === 0 ? "findings" : "clean",
        head: `h${i}`,
        finding_classes: i === 0 ? { security: 2 } : {},
      },
      { ...rung, event: "complete", ts: "2026-12-23T12:00:00Z", outcome: "ok", findings: 0 },
    );
  }
  return rows.map((row) => JSON.stringify(row) + "\n").join("");
}

const readings = `    groups:
      - name: primary
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 5
        window: weekly
        resets_at: 2026-12-25T16:00:00+00:00
        observed_at: 2026-12-25T09:59:00+00:00
`;
for (const [note, ledger, self] of [
  ["calibration would keep", evidence(true), false],
  ["calibration coverage below minimum", evidence(false), false],
  ["quota pacing projects spare", "", false],
  ["quota pacing projects spare", "", true],
] as const) {
  await test(`single open fallback defers before lock for ${note}, self=${self}`, () => {
    const yaml = YAML + "    aliases: {t3: route}\n" + (ledger ? "" : readings);
    const [py, ts] = [fixture(yaml), fixture(yaml)];
    try {
      for (const box of [py, ts]) writeFileSync(box.ledger, ledger);
      const flags = self
        ? ["--self", "--coordination", "1"]
        : ["--complexity", "standard", "--risk", "low"];
      const argv = [
        "claude",
        "limit",
        ...flags,
        "--available",
        PAIRS,
        "--now",
        NOW,
        "--run-id",
        "r",
        "--repo",
        "demo",
      ];
      const oracle = spawnSync(
        "python3",
        ["-I", "-B", skillFile("scripts/orch.py"), "exhaust", ...argv, "--assets", py.assetsPath],
        { cwd: py.cwd, env: py.env, encoding: "utf8", timeout: 15000 },
      );
      assert.equal(oracle.status, 0, oracle.stderr);
      assert.ok(oracle.stdout.includes(note), oracle.stdout);
      resetWrite();
      const result = runExhaust(argv, { ...ts, skillVersion: VERSION, durable: false });
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.equal(writeGuard(["exhaust"]), undefined);
      assert.equal(existsSync(assetsLockPath(ts.assetsPath)), false);
      assert.equal(readFileSync(ts.assetsPath, "utf8"), yaml);
      assert.equal(readFileSync(ts.ledger, "utf8"), ledger);
    } finally {
      for (const box of [py, ts]) rmSync(box.cwd, { recursive: true, force: true });
    }
  });
}
