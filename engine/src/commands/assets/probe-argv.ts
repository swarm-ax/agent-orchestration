import { strip } from "../../core/yaml.ts";
import { parseArgparse, type ArgparseSpec, type Flags } from "../shared/argv.ts";
import { parsePyFloat } from "../shared/py-argparse.ts";
import {
  deferralReason,
  deferNow,
  finish,
  finishedResult,
  type CommandResult,
} from "../shared/result.ts";
import { selectionHelp } from "../shared/selection-help.ts";

const KEY = "--idempotency-key";
const LOW = "--low-threshold";
const EXHAUSTED = "--exhausted-threshold";
const PATHS = ["--assets", "--catalog", "--ledger"];
// Registration order controls ambiguity diagnostics. The key is hidden from suggestions.
const VISIBLE = (
  "-h --help --full --assets --now --catalog --capabilities --ledger --init --provider " +
  `${LOW} ${EXHAUSTED} --available --fresh`
).split(" ");
const CAPABILITY_FLAGS = new Set(["--capabilities", "--full", "--assets", "--ledger", "--now"]);
const PROBE_SPEC: ArgparseSpec = {
  command: "probe",
  options: [...VISIBLE, KEY],
  visible: VISIBLE,
  valued: {},
  switches: ["--full", "--capabilities", "--init", "--fresh"],
  required: [],
  floats: [LOW, EXHAUSTED],
  paths: PATHS,
  complete: true,
  shortHelpClusters: true,
};

type ParsedProbe = {
  status: "parsed";
  mode: "live" | "capabilities";
  flags: Flags;
};

export type ParsedLiveProbe = {
  readonly assets: string | undefined;
  readonly catalog: string | undefined;
  readonly now: string | undefined;
  readonly available: string[] | undefined;
  readonly provider: string | undefined;
  readonly ledger: string | undefined;
  readonly init: boolean;
  readonly fresh: boolean;
  readonly full: boolean;
  readonly lowThreshold: number | undefined;
  readonly exhaustedThreshold: number | undefined;
};

/** Syntax and mode admission run before either pipeline touches caller state. */
export function inspectProbeArgv(argv: readonly string[]): ParsedProbe | CommandResult {
  try {
    const { flags, help } = parseArgparse(PROBE_SPEC, argv);
    if (help) return { status: "handled", exitCode: 0, stdout: selectionHelp.probe, stderr: "" };
    const capabilities = flags.has("--capabilities");
    if (flags.has(KEY)) deferNow("probe --idempotency-key needs Python");
    if (capabilities && [...flags.keys()].some((flag) => !CAPABILITY_FLAGS.has(flag)))
      deferNow("probe option needs argparse or the Python probe");
    return { status: "parsed", mode: capabilities ? "capabilities" : "live", flags };
  } catch (error) {
    const result = finishedResult(error);
    if (result !== undefined) return result;
    const reason = deferralReason(error);
    if (reason === undefined) throw error;
    return { status: "defer", reason };
  }
}

export function probeValue(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function parseOffers(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const pairs = raw.split(",").map(strip).filter(Boolean);
  if (raw.startsWith("@") || pairs.some((pair) => pair.indexOf(":") < 1 || pair.endsWith(":")))
    deferNow("probe --available needs discovery");
  return pairs;
}

export function liveProbeArgs(flags: Flags): ParsedLiveProbe {
  const low = probeValue(flags, LOW);
  const exhausted = probeValue(flags, EXHAUSTED);
  return {
    available: parseOffers(probeValue(flags, "--available")),
    assets: probeValue(flags, "--assets"),
    catalog: probeValue(flags, "--catalog"),
    now: probeValue(flags, "--now"),
    provider: probeValue(flags, "--provider"),
    ledger: probeValue(flags, "--ledger"),
    init: flags.has("--init"),
    fresh: flags.has("--fresh"),
    full: flags.has("--full"),
    lowThreshold: low === undefined ? undefined : parsePyFloat(low),
    exhaustedThreshold: exhausted === undefined ? undefined : parsePyFloat(exhausted),
  };
}

export function parseLiveProbeArgv(argv: readonly string[]): ParsedLiveProbe {
  const parsed = inspectProbeArgv(argv);
  if (parsed.status === "defer") deferNow(parsed.reason);
  if (parsed.status === "handled") finish(parsed);
  if (parsed.mode !== "live") deferNow("probe --capabilities needs the capability runner");
  return liveProbeArgs(parsed.flags);
}
