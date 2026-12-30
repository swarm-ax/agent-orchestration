/**
 * Receipt intake for `orch.py handback` when a report contains an `orch-receipt` block or a
 * `--receipt` sidecar is present. Handles the pure local outcomes (`check === "invalid"` and
 * `check === "no-head"` with `STATUS: BLOCKED` and no active implementer receipt) with zero writes
 * before every defer check passes. Everything requiring forge access, PR binding, or auto-logging
 * a `complete` row defers to Python.
 */
import { resolve } from "node:path";

import { readBounded } from "../commands/ops/files.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pyRepr, type YamlMap } from "../core/entry.ts";
import { intakeReceipt, parseReport, type IntakeResult } from "../receipt.ts";
import {
  localStamp,
  preference,
  prepareIntakeContext,
  prepareSeal,
} from "./handback-intake-ctx.ts";
import { commitReceipt, scanLedger } from "./handback-intake-io.ts";
import {
  defer as deferFeature,
  rejectInput,
  handled,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";
import { climbs } from "./sandbox.ts";

export { pyRepr };

export type IntakeRequest = {
  ref: string;
  report: string;
  expectPr: boolean;
  designBlock: boolean;
  runId: string;
  receipt: string;
};

const REPORT_BYTES = 16 * 1024 * 1024;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function decodeStrict(bytes: Buffer): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return rejectInput("receipt bytes are not valid UTF-8");
  }
}

function readSmallFile(path: string, label: string): { raw: Buffer; text: string } {
  if (climbs(path)) rejectInput(`${label} path contains a parent segment`);
  const bytes = readBounded(path, REPORT_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length > REPORT_BYTES)
    rejectInput(`${label} is unreadable or larger than 16 MiB`);
  return { raw: bytes, text: decodeStrict(bytes) };
}

function previewCheck(
  reportText: string,
  sidecarText: string | undefined,
  declared: string,
  request: IntakeRequest,
): "invalid" | "no-head" {
  let parsed: ReturnType<typeof parseReport>;
  try {
    parsed = parseReport(reportText, sidecarText);
  } catch {
    return "invalid";
  }
  if (parsed === null) return rejectInput("receipt block is missing");
  if (declared !== "" && declared.toUpperCase() !== parsed.STATUS) return "invalid";
  if (request.designBlock && parsed.STATUS !== "BLOCKED") return "invalid";
  if (request.expectPr && parsed.STATUS === "DONE" && parsed.PR === null) return "invalid";
  if (parsed.PR !== null || parsed.HEAD !== null)
    deferFeature("receipt head verification needs Python");
  return "no-head";
}

function loadSidecar(
  env: LedgerEnv,
  sidecarPath: string,
): { raw: Buffer; text: string } | "missing" | undefined {
  if (sidecarPath === "") return undefined;
  const path = expandUser(sidecarPath, env.env?.HOME);
  if (path === undefined)
    rejectInput("cannot expand the sidecar path", "pass an absolute path to --receipt");
  const full = resolve(env.cwd, path);
  if (isAbsent(full)) return "missing";
  return readSmallFile(full, "sidecar");
}

function windowHours(assets: YamlMap): number {
  const raw = preference(assets, "select.early_handback_window_hours");
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 24;
}

function formatIntake(
  result: IntakeResult,
  summary: string,
  request: IntakeRequest,
  repo: string,
  firstLine: number,
): LedgerCommandResult {
  if (result.check === "invalid")
    return handled(1, [
      summary,
      "action: ask the child to correct its orch-receipt fields and rerun handback",
    ]);
  const command =
    `orch.py log --event complete --role implementer --outcome incomplete ` +
    `--ref ${request.ref} --run-id '<run-id>' --effective '<provider:model@effort>' --repo ${repo}`;
  return handled(0, [
    summary,
    `advisory: ${request.ref}: complete the missing or ambiguous receipt fields`,
    `advisory: blocker at ${pyRepr(request.report)}:${firstLine}`,
    `action: ${command}`,
  ]);
}

function validateIntakeEnv(
  env: LedgerEnv,
  request: IntakeRequest,
): {
  vars: Readonly<Record<string, string | undefined>>;
  skillVersion: string;
} {
  const vars = env.env;
  if (vars === undefined || env.skillVersion === undefined)
    rejectInput("receipt intake needs environment and skill version");
  if (vars.TZ !== process.env.TZ) deferFeature("TZ differs from process TZ");
  if (request.runId !== "" || request.expectPr || request.designBlock)
    deferFeature("receipt intake flags need Python");
  return { vars, skillVersion: env.skillVersion };
}

export function handbackIntake(
  env: LedgerEnv,
  request: IntakeRequest,
  declared: string,
  firstLine: number,
  expectedRepo: string,
): LedgerCommandResult {
  const { vars, skillVersion } = validateIntakeEnv(env, request);
  const { assets, root, repo, ledger } = prepareIntakeContext(env, vars);
  const reportPath = expandUser(request.report, env.env?.HOME);
  if (reportPath === undefined) deferFeature("cannot expand the report path");
  const report = readSmallFile(resolve(env.cwd, reportPath), "report");
  const sidecar = loadSidecar(env, request.receipt);
  if (sidecar === "missing")
    return handled(1, ["action: supply a readable JSON file with --receipt and rerun handback"]);
  const preview = previewCheck(report.text, sidecar?.text, declared, request);
  if (preview === "no-head" && declared !== "blocked")
    deferFeature("non-blocked receipt intake needs Python");
  const now = new Date();
  const { hasPr, hasActive } = scanLedger(
    ledger,
    request.ref,
    repo,
    assets.assets,
    now.getTime(),
    windowHours(assets.assets) * 3600 * 1000,
  );
  if (hasPr || (preview === "no-head" && hasActive))
    deferFeature("receipt intake needs ledger resolution");
  const { target, seal } = prepareSeal(env, vars, skillVersion, assets);
  const { result, summary } = commitReceipt(
    target,
    vars,
    () => {
      const archived = intakeReceipt({
        mode: "intake",
        raw: report.raw.toString("base64"),
        ...(sidecar === undefined ? {} : { sidecar: sidecar.raw.toString("base64") }),
        directory: `${target.ledger}.receipts`,
        checkout: root,
        expectedRepo,
        declared,
        expectPr: request.expectPr,
        designBlock: request.designBlock,
        budget: preference(assets.assets, "handback.summary_bytes"),
      });
      const { pointer, summary: text } = archived;
      if (archived.check !== preview || pointer === undefined || text === undefined)
        rejectInput("unexpected receipt intake result");
      return { result: archived, pointer, summary: text };
    },
    localStamp(now),
    repo,
    request.ref,
    seal,
  );
  return formatIntake(result, summary, request, repo, firstLine);
}
