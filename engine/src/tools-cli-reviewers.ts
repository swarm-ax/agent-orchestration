import { parseArgs } from "node:util";

import {
  evaluateDeltaRotation,
  evaluateOrchestratorAbuse,
  formatReviewerCalibrationTable,
  rankReviewerCandidates,
} from "./selection/entry.ts";
import type { DeltaRotationInput, ReviewerCandidate, SelectionStratum } from "./selection/entry.ts";
import type { ReviewerCalibration } from "./state-store/calibration-rollups.ts";
import { readFile } from "./tools-cli.ts";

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
      console.log(
        json
          ? JSON.stringify(input)
          : formatReviewerCalibrationTable(input as ReviewerCalibration[]),
      );
    } else
      console.log(
        JSON.stringify(
          rankReviewerCandidates(input as ReviewerCandidate[], stratum as SelectionStratum),
        ),
      );
  } else {
    if (input === null || typeof input !== "object" || Array.isArray(input))
      throw new Error("--input must contain a JSON object");
    if (command === "rotation")
      console.log(JSON.stringify(evaluateDeltaRotation(input as DeltaRotationInput)));
    else {
      const abuse = input as { eProcessAbuse?: unknown; threshold?: number };
      if (typeof abuse.eProcessAbuse !== "number" || !Number.isFinite(abuse.eProcessAbuse))
        throw new Error("eProcessAbuse must be a finite number");
      console.log(
        JSON.stringify(evaluateOrchestratorAbuse({ ...abuse, eProcessAbuse: abuse.eProcessAbuse })),
      );
    }
  }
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
