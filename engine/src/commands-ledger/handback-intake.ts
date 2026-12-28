/**
 * Receipt intake for `orch.py handback` when a report contains an `orch-receipt` block or a
 * `--receipt` sidecar is present. Handles the pure local outcomes (`check === "invalid"` and
 * `check === "no-head"` with `STATUS: BLOCKED` and no active implementer receipt) with zero writes
 * before every defer check passes. Everything requiring forge access, PR binding, or auto-logging
 * a `complete` row defers to Python.
 */
import { resolve } from "node:path";

import { readBounded } from "../commands/ops/files.ts";
import { Deferral } from "../commands/shared/result.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pyRepr, type YamlMap } from "../core/entry.ts";
import { intakeReceipt, parseReport, type IntakeResult } from "../receipt.ts";
import {
  localStamp,
  preference,
  prepareIntakeContext,
  prepareSeal,
  requireStorable,
  shlexQuote,
} from "./handback-intake-ctx.ts";
import { commitReceipt, scanLedger } from "./handback-intake-io.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

export { pyRepr };

export type IntakeRequest = {
  ref: string;
  report: string;
  expectPr: boolean;
  designBlock: boolean;
  runId: string;
  receipt: string;
};

const REPORT_BYTES = 256 * 1024;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function decodeStrict(bytes: Buffer): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return deferNow("receipt bytes are not valid UTF-8");
  }
}

function readSmallFile(path: string, label: string): { raw: Buffer; text: string } {
  if (path.startsWith("~") || climbs(path)) deferNow(`${label} path needs Python`);
  const bytes = readBounded(path, REPORT_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length > REPORT_BYTES)
    deferNow(`${label} present but not a small UTF-8 file`);
  return { raw: bytes, text: decodeStrict(bytes) };
}

/** The check `intakeReceipt` will reach, from the text it will read (a BOM stays in the report). */
function previewCheck(
  reportText: string,
  sidecarText: string | undefined,
  declared: string,
  request: IntakeRequest,
): "invalid" | "no-head" {
  let parsed: ReturnType<typeof parseReport>;
  try {
    parsed = parseReport(reportText, sidecarText);
  } catch (error) {
    if (error instanceof Deferral) throw error;
    return "invalid";
  }
  if (parsed === null) return deferNow("receipt block is missing");
  if (declared !== "" && declared.toUpperCase() !== parsed.STATUS) return "invalid";
  if (request.designBlock && parsed.STATUS !== "BLOCKED") return "invalid";
  if (request.expectPr && parsed.STATUS === "DONE" && parsed.PR === null) return "invalid";
  if (parsed.PR !== null || parsed.HEAD !== null)
    deferNow("receipt head verification needs Python");
  return "no-head";
}

function loadSidecar(
  env: LedgerEnv,
  sidecarPath: string,
): { raw: Buffer; text: string } | "missing" | undefined {
  if (sidecarPath === "") return undefined;
  if (!sidecarPath.startsWith("~") && isAbsent(resolve(env.cwd, sidecarPath))) return "missing";
  return readSmallFile(resolve(env.cwd, sidecarPath), "sidecar");
}

function windowHours(assets: YamlMap): number {
  const raw = preference(assets, "select.early_handback_window_hours");
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 24;
}

function formatIntake(
  result: IntakeResult,
  summary: string,
  request: IntakeRequest,
  command: string,
  firstLine: number,
): LedgerCommandResult {
  if (result.check === "invalid")
    return handled(1, [
      summary,
      "action: ask the child to correct its orch-receipt fields and rerun handback",
    ]);
  return handled(0, [
    summary,
    `advisory: ${request.ref}: complete the missing or ambiguous receipt fields`,
    `advisory: blocker at ${pyRepr(request.report)}:${firstLine}`,
    `action: ${command}`,
  ]);
}

/** `log_command` for an intake with no attributed run, quoted as `shlex.join` does. */
function logCommand(ref: string, repo: string): string {
  const flags = [
    ["--event", "complete"],
    ["--role", "implementer"],
    ["--outcome", "incomplete"],
    ["--ref", ref],
    ["--run-id", "<run-id>"],
    ["--effective", "<provider:model@effort>"],
    ["--repo", repo],
  ];
  return ["orch.py", "log", ...flags.flat()].map(shlexQuote).join(" ");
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
    deferNow("receipt intake needs environment and skill version");
  if (vars.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  if (request.runId !== "" || request.expectPr || request.designBlock)
    deferNow("receipt intake flags need Python");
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
  const report = readSmallFile(resolve(env.cwd, request.report), "report");
  const sidecar = loadSidecar(env, request.receipt);
  if (sidecar === "missing")
    return handled(1, ["action: supply a readable JSON file with --receipt and rerun handback"]);
  const preview = previewCheck(report.raw.toString("utf8"), sidecar?.text, declared, request);
  if (preview === "no-head" && declared !== "blocked")
    deferNow("non-blocked receipt intake needs Python");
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
    deferNow("receipt intake needs ledger resolution");
  const { target, seal } = prepareSeal(env, vars, skillVersion, assets);
  const command = logCommand(request.ref, repo);
  const directory = `${target.ledger}.receipts`;
  requireStorable(directory, sidecar === undefined ? [report.raw] : [report.raw, sidecar.raw]);
  const { result, summary } = commitReceipt(
    target,
    vars,
    () => {
      const archived = intakeReceipt({
        mode: "intake",
        raw: report.raw.toString("base64"),
        ...(sidecar === undefined ? {} : { sidecar: sidecar.raw.toString("base64") }),
        directory,
        checkout: root,
        expectedRepo,
        declared,
        expectPr: request.expectPr,
        designBlock: request.designBlock,
        budget: preference(assets.assets, "handback.summary_bytes"),
      });
      const { pointer, summary: text } = archived;
      if (archived.check !== preview || pointer === undefined || text === undefined)
        deferNow("unexpected receipt intake result");
      return { result: archived, pointer, summary: text };
    },
    localStamp(now),
    repo,
    request.ref,
    seal,
  );
  return formatIntake(result, summary, request, command, firstLine);
}
