import { parseArgs } from "node:util";

import {
  evaluateDeltaRotation,
  evaluateOrchestratorAbuse,
  formatReviewerCalibrationTable,
  rankReviewerCandidates,
} from "./selection/entry.ts";
import type { DeltaRotationInput, ReviewerCandidate, SelectionStratum } from "./selection/entry.ts";
import type { ReviewerCalibration } from "./state-store/calibration-rollups.ts";
import { readFile } from "./tools-cli-input.ts";

const usage = [
  "Usage: reviewers <table|rank|rotation|abuse> --input FILE [--json]",
  "       reviewers rank --input FILE --stratum <high:full|high:delta|std:full|std:delta>",
  "Reads local JSON; invalid input exits 2.",
].join("\n");

function runReviewersCli(
  args: string[],
  readInput: (path: string, flag: string) => string,
): number {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") {
    if (rest.length) throw new Error("Unexpected arguments after --help");
    console.log(usage);
    return 0;
  }
  if (command === undefined || !["table", "rank", "rotation", "abuse"].includes(command))
    throw new Error("Unknown reviewers subcommand");
  const { values } = parseArgs({
    args: rest,
    options: {
      input: { type: "string" },
      ...(command === "rank" ? { stratum: { type: "string" as const } } : {}),
      ...(command === "table" ? { json: { type: "boolean" as const } } : {}),
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(usage);
    return 0;
  }
  if (values.input === undefined || values.input === "") throw new Error("Pass --input FILE");
  const stratum = values.stratum;
  if (
    command === "rank" &&
    (typeof stratum !== "string" ||
      !["high:full", "high:delta", "std:full", "std:delta"].includes(stratum))
  )
    throw new Error("--stratum must be high:full, high:delta, std:full, or std:delta");
  const input: unknown = JSON.parse(readInput(values.input, "--input"));
  output(command, input, stratum, values.json === true);
  return 0;
}

function output(command: string, input: unknown, stratum: unknown, json: boolean): void {
  if (command === "table" || command === "rank") {
    if (!Array.isArray(input)) throw new Error("--input must contain a JSON array");
    if (command === "table") {
      const table = formatReviewerCalibrationTable(input as ReviewerCalibration[]);
      console.log(json ? JSON.stringify(input) : table);
    } else {
      for (const candidate of input as unknown[]) validateCandidate(candidate);
      console.log(
        JSON.stringify(
          rankReviewerCandidates(input as ReviewerCandidate[], stratum as SelectionStratum),
        ),
      );
    }
  } else {
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("--input must contain a JSON object");
    if (command === "rotation") {
      validateRotation(input as Record<string, unknown>);
      console.log(JSON.stringify(evaluateDeltaRotation(input as DeltaRotationInput)));
    } else {
      const abuse = input as { eProcessAbuse?: unknown; threshold?: number };
      if (typeof abuse.eProcessAbuse !== "number" || !Number.isFinite(abuse.eProcessAbuse))
        throw new Error("eProcessAbuse must be a finite number");
      console.log(
        JSON.stringify(evaluateOrchestratorAbuse({ ...abuse, eProcessAbuse: abuse.eProcessAbuse })),
      );
    }
  }
}

function finite(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function validateCandidate(value: unknown): void {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("rank entries must be objects");
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    row.id.trim() === "" ||
    !finite(row.complementarityScore) ||
    !finite(row.hardDefectRecall) ||
    !Number.isInteger(row.stage) ||
    typeof row.tierEligible !== "boolean"
  )
    throw new Error(
      "rank entries require id, finite scores, integer stage and boolean tierEligible",
    );
  if (row.calibration !== undefined) {
    const calibration = row.calibration;
    if (calibration === null || typeof calibration !== "object" || Array.isArray(calibration))
      throw new Error("rank calibration must be an object");
    const data = calibration as Record<string, unknown>;
    if (!finite(data.effPrWeight) || !finite(data.overseverityNum))
      throw new Error("rank calibration requires finite effPrWeight and overseverityNum");
  }
}

function validateRotation(row: Record<string, unknown>): void {
  for (const key of ["effPrWeight", "l90Osi", "fleetMeanHardRecall"])
    if (!finite(row[key])) throw new Error(`rotation ${key} must be a finite number`);
  if (!Number.isInteger(row.currentStage))
    throw new Error("rotation currentStage must be an integer");
  for (const key of [
    "contrivedBlockOnCurrentPr",
    "alternativeAvailable",
    "alternativeQuotaCritical",
  ])
    if (typeof row[key] !== "boolean") throw new Error(`rotation ${key} must be a boolean`);
  if (row.alternativeStage !== undefined && !Number.isInteger(row.alternativeStage))
    throw new Error("rotation alternativeStage must be an integer");
  if (row.alternativeHardRecall !== undefined && !finite(row.alternativeHardRecall))
    throw new Error("rotation alternativeHardRecall must be a finite number");
}

export function runReviewers(args: string[]): number {
  try {
    return runReviewersCli(args, readFile);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error))
      .replaceAll("\r", " ")
      .replaceAll("\n", " ");
    console.error(`${message}; action: see reviewers --help`);
    return 2;
  }
}
