import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoKey } from "../landing/identity.ts";
import { flagStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

const REPORT_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--claim": null, "--now": null },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

export function reportInputs(argv: readonly string[]): {
  repo: string;
  claim: string | undefined;
  rawNow: string | undefined;
} {
  const flags = parseFlags(REPORT_SPEC, argv);
  const claim = flagText(flags, "--claim");
  if (claim === "") deferNow("an empty claim");
  return {
    repo: repoKey(flagText(flags, "--repo") ?? ""),
    claim,
    rawNow: flagText(flags, "--now"),
  };
}

const NAIVE_TS = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);
// Both the report and its six-hour cutoff use instants. A naive ledger stamp is UTC.
// Keep microseconds for the cutoff, but display only seconds like datetime.isoformat.
const FRACTION = pythonRegex(
  String.raw`^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})[.,]([0-9]+)(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);

export function reportTime(
  raw: string,
  rawNow: string | undefined,
): { display: string; now: number; elapsedMicros: number } {
  const match = FRACTION.exec(raw);
  const stamp = match ? (match[1] ?? "") + (match[3] ?? "") : raw;
  const display = flagStamp(NAIVE_TS.test(stamp) ? stamp + "Z" : stamp);
  const fraction = (match?.[2] ?? "").slice(0, 6).padEnd(6, "0");
  const now = rawNow === undefined ? Date.now() : Date.parse(flagStamp(rawNow));
  const elapsedMicros = (now - Date.parse(display)) * 1000 - Number(fraction);
  return { display, now, elapsedMicros };
}
