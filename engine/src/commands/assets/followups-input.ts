import { offeredPairs } from "../../commands-routing/inputs.ts";
import {
  guarded as guardedRouting,
  handled as handledRouting,
} from "../../commands-routing/types.ts";
import { strip } from "../../core/yaml.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { deferNow, finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import { rejectUnknown } from "./followups-read.ts";
import { detectHarness } from "./provider-aliases.ts";

export function readDiscovery(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { available: string[] | undefined; harness: string | undefined } {
  const source = { capabilities: false };
  let pairs: string[] | undefined;
  if (raw?.startsWith("@") === true) {
    const result = guardedRouting(() => {
      pairs = offeredPairs(
        raw,
        { cwd, assetsPath: "", repoRoot: "", env },
        "followups",
        undefined,
        source,
      );
      return handledRouting(0, []);
    });
    if (result.kind === "defer") finish({ status: "defer", reason: result.reason });
    if (result.exitCode !== 0)
      finish({
        status: "handled",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
  } else {
    pairs = raw?.split(",").map(strip).filter(Boolean);
  }
  const harness = detectHarness(env, source.capabilities);
  return { available: pairs, harness };
}

const refAdvisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";

function cleanRefArgs(argv: readonly string[]): {
  argv: readonly string[];
  changed: boolean;
} {
  const safe = [...argv];
  let changed = false;
  for (let i = 1; i < safe.length; i++) {
    const token = safe[i] ?? "";
    if (token === "--") break;
    const inline = token.startsWith("--ref=");
    if (token !== "--ref" && !inline) continue;
    if (!inline) i++;
    const value = inline ? token.slice(6) : safe[i];
    if (value === undefined || (!inline && value.startsWith("-"))) continue;
    let clean: string;
    try {
      clean = stripUrlCredentials(value);
    } catch {
      finish(handled(2, [], "error: invalid --ref URL; supply a valid URL without credentials\n"));
    }
    if (value === clean) continue;
    safe[i] = inline ? "--ref=" + clean : clean;
    changed = true;
  }
  return { argv: safe, changed };
}

export function withFollowupRefs(
  argv: readonly string[],
  run: (safe: readonly string[]) => CommandResult,
): CommandResult {
  const safe = cleanRefArgs(argv);
  const result = guarded(() => run(safe.argv));
  if (!safe.changed || result.status !== "handled") return result;
  return {
    status: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: refAdvisory + result.stderr,
  };
}

type Op = "add" | "done" | "rekey" | "expire" | "stale" | "restore" | "list";
export type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
const VALID_KINDS = new Set(["ui-review", "preferred-review", "resume"]);
const OPS = new Set(["--add", "--expire", "--done", "--rekey", "--stale", "--restore"]);
const BOOL = " --add --expire --on-recovery --due --full --stale ";
const VAL =
  " --assets --catalog --ledger --now --done --rekey --entry --kind --ref --needs --after --plans-dir --available --restore ";

function invalidArgument(message: string): never {
  finish(handled(2, [], `error: ${message}\naction: correct the followups arguments and retry\n`));
}

function validateFlagValue(flag: string, val: string): void {
  if (["--assets", "--catalog", "--ledger"].includes(flag) && val.trim() === "")
    invalidArgument(`${flag} requires a non-empty path`);
  if (flag === "--kind" && !VALID_KINDS.has(val)) invalidArgument("invalid --kind");
}
function readFlag(
  argv: readonly string[],
  i: number,
  vals: Map<string, string>,
  flags: Set<string>,
  ops: string[],
): number {
  const tok = argv[i] ?? "";
  const eq = tok.indexOf("=");
  const flag = eq === -1 ? tok : tok.slice(0, eq);
  if (BOOL.includes(` ${flag} `)) {
    if (eq !== -1) invalidArgument(`${flag} does not take a value`);
    flags.add(flag);
    if (OPS.has(flag)) ops.push(flag.slice(2));
    return i;
  }
  if (!VAL.includes(` ${flag} `)) deferNow(`unsupported flag ${flag}`);
  const val = eq === -1 ? argv[i + 1] : tok.slice(eq + 1);
  if (val === undefined || (eq === -1 && val.startsWith("-")))
    invalidArgument(`${flag} requires a value`);
  validateFlagValue(flag, val);
  if (flag === "--needs" && val === "") vals.delete(flag);
  else vals.set(flag, val);
  if (OPS.has(flag)) ops.push(flag.slice(2));
  return eq === -1 ? i + 1 : i;
}
export function parseArgs(argv: readonly string[]): Args {
  const unknown: string[] = [];
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const ops: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    const flag = tok.split("=")[0] ?? "";
    if (["--archive", "--all", "--provider"].includes(flag)) {
      unknown.push(tok);
      while (argv[i + 1] !== undefined && argv[i + 1]?.startsWith("-") === false)
        unknown.push(argv[++i] ?? "");
    } else i = readFlag(argv, i, vals, flags, ops);
  }
  if (new Set(ops).size > 1) invalidArgument("conflicting followups operations");
  if (unknown.length) rejectUnknown(unknown);
  const op = (ops[0] ?? "list") as Op;
  if ((op === "done" || op === "restore") && vals.get(`--${op}`) === "")
    invalidArgument(`--${op} requires a non-empty selector`);
  return { vals, flags, op };
}
