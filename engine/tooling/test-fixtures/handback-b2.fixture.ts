import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { pythonRegex } from "../../src/parity/regex.ts";

const ts = "2026-12-30T12:00:00+00:00";
export const effective = "p:m@high";
const item = { repo: "project", ref: "item-a", ts };
export const selection = {
  ...item,
  event: "select",
  provider: "p",
  model: "m",
  effort: "high",
  complexity: "hard",
  risk: "high",
  service_tier: "default",
  quota_multiplier: 1,
  ref_identity: { version: 1, kind: "local", namespace: item.repo, local_id: item.ref },
  rubric: { size: 1, uncertainty: 2 },
};
export const binding = {
  ...item,
  event: "dispatch-check",
  result: "ok",
  effective,
  worker_run: "turn-a",
  role: "reviewer",
};
export const done = {
  ...item,
  event: "complete",
  role: "implementer",
  outcome: "incomplete",
  effective,
  run_id: "turn-old",
};
export type Row = Record<string, unknown>;
export type Case = {
  rows: readonly (Row | string)[];
  flags?: string[];
  status?: "BLOCKED" | "INCOMPLETE";
  select?: string;
  auto?: string;
  writes?: boolean;
  lock?: boolean;
  output?: RegExp;
};

type Box = {
  home: string;
  work: string;
  ledger: string;
  env: Record<string, string | undefined>;
  args: string[];
  paths: { cwd: string; assetsPath: string; env: Box["env"]; skillVersion: string };
};

export function sandbox(base: string, name: string, example: Case): Box {
  const home = join(base, name, "home");
  const work = join(base, name, "work");
  const tmp = join(base, name, "tmp");
  for (const dir of [home, work, tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const assetsPath = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    TZ: "UTC",
    AO_HOST_ID: "fixture-host",
    AO_LEDGER_INDEX: "0",
    AO_ENGINE: "python",
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
  };
  writeFileSync(
    assetsPath,
    `preferences: { select: {${example.select ?? ""}}, handback: {auto_classify: ${example.auto ?? "true"}} }\n`,
  );
  writeFileSync(join(work, "report.txt"), `STATUS: ${example.status ?? "INCOMPLETE"}\n`);
  const before = example.rows
    .map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
    .join("\n");
  if (before !== "") writeFileSync(ledger, before + "\n");
  const args = [
    "--repo",
    "project",
    "--ref",
    "item-a",
    "--report",
    "report.txt",
    "--now",
    "2026-12-30T13:00:00Z",
    ...(example.flags ?? []),
  ];
  return {
    home,
    work,
    ledger,
    env,
    args,
    paths: { cwd: work, assetsPath, env, skillVersion: "0.0.0" },
  };
}

export function snapshot(box: Box): { files: string[]; rows: Row[]; bytes: string } {
  const files = readdirSync(box.home).sort();
  const bytes = files.includes("ledger.jsonl") ? readFileSync(box.ledger, "utf8") : "";
  const rows =
    bytes !== ""
      ? bytes
          .trimEnd()
          .split("\n")
          .map((line) => {
            const row = JSON.parse(line) as Row;
            if (Object.hasOwn(row, "idempotency_key")) {
              assert.match(String(row.idempotency_key), pythonRegex(String.raw`^[a-f0-9]{32}\Z`));
              assert.match(
                String(row.skill_version),
                pythonRegex(String.raw`^[0-9]+\.[0-9]+\.[0-9]+\Z`),
              );
              delete row.idempotency_key;
              delete row.skill_version;
            }
            return row;
          })
      : [];
  return {
    files,
    rows,
    bytes: bytes
      .replaceAll(
        pythonRegex(String.raw`(?<="idempotency_key":")[0-9a-f]{32}(?=")`, "g"),
        "<generated>",
      )
      .replaceAll(
        pythonRegex(String.raw`(?<="skill_version":")[0-9]+\.[0-9]+\.[0-9]+(?=")`, "g"),
        "<skill version>",
      ),
  };
}

export function fixtureRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "handback-b2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
