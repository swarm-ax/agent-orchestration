import { pyRepr } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { norm } from "../reviewer-selection/entry.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { assetsPresent } from "./assets-shape.ts";
import { blankPathOption, runDeferUserHold, runDeferVerdict } from "./defer-gate.ts";
import { badPairs, badPairsNote, offeredPairs } from "./inputs.ts";
import { requireQuietState } from "./quiet-state.ts";
import { requireRefusalHost } from "./real-host.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const DEFER: Spec = {
  command: "defer",
  usage: "usage: orch.py defer [options] [--assets F] [--catalog F] [--now ISO]",
  valued: {
    "--ref": null,
    "--role": ["implementer", "reviewer", "orchestrator"],
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--available": null,
    "--implementer": null,
    "--needs": null,
    "--after": null,
    "--pool-busy": null,
    "--pool-cap": "digits",
    "--assets": null,
    "--ledger": null,
    "--plan": null,
    "--repo": null,
    "--now": null,
  },
  switches: ["--user-hold", "--on-recovery"],
  required: ["--ref"],
};

const refuse = (problem: string, next: string): RoutingResult =>
  handled(1, ["error: " + problem, action(next)]);

type Given = {
  role: string;
  implementer: string;
  complexity: string;
  risk: string;
  coordination: string;
  available: string;
};

function orchestratorRefusal(given: Given): RoutingResult | null {
  const rerun = "rerun defer --role orchestrator with --coordination 0|1|2 and --available";
  if (given.complexity !== "" || given.risk !== "" || given.implementer !== "")
    return refuse(
      "defer --role orchestrator does not accept worker flags (--complexity/--risk/--implementer/--ui/--prefer-family/--below-tier)",
      rerun,
    );
  if (given.coordination === "" || given.available === "")
    return refuse("defer --role orchestrator requires --coordination 0|1|2 and --available", rerun);
  return null;
}

function workerRefusal(given: Given, effective: string): RoutingResult | null {
  if (given.coordination !== "")
    return refuse(
      `--coordination only applies with --role orchestrator (got --role ${effective})`,
      "rerun defer with --role orchestrator --coordination 0|1|2 (or omit --coordination)",
    );
  if (given.complexity === "" || given.risk === "" || given.available === "")
    return refuse(
      "defer requires --complexity, --risk, and --available (or --user-hold)",
      "rerun defer with --complexity, --risk, and --available (or pass --user-hold)",
    );
  if (effective === "reviewer" && given.implementer === "")
    return refuse(
      "defer --role reviewer requires --implementer <model-id>",
      "rerun defer --role reviewer with --implementer <model-id>",
    );
  if (given.role === "implementer" && given.implementer !== "")
    return refuse(
      "--implementer only applies with --role reviewer",
      "rerun defer with --role reviewer --implementer <model-id> (or omit --implementer)",
    );
  return null;
}

type Busy = { key: string; group: boolean; running: bigint };

const BUSY_NEXT = "rerun defer with --pool-busy <provider>=<N>[,<provider>/<group>=<N>]";
const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const count = pythonRegex(String.raw`^[0-9]+\Z`);

/** `_parse_pool_busy`: the entries, or the refusal of the first one that does not parse. */
function busyEntries(raw: string): Busy[] | RoutingResult {
  if (nonAscii.test(raw)) deferNow("non-ASCII pool entry");
  const entries: Busy[] = [];
  for (const token of raw.split(",").map((part) => part.trim())) {
    if (token === "") continue;
    const cut = token.indexOf("=");
    const key = token.slice(0, Math.max(cut, 0)).trim();
    const running = token.slice(cut + 1).trim();
    const invalid = (shape: string) =>
      refuse(`invalid --pool-busy entry ${pyRepr(token)} (expected ${shape})`, BUSY_NEXT);
    if (cut < 0 || key === "" || !count.test(running))
      return invalid("<provider>=<N> or <provider>/<group>=<N>");
    if (running.length > 4300) deferNow("integer text");
    const slash = key.indexOf("/");
    if (slash < 0) {
      entries.push({ key, group: false, running: BigInt(running) });
      continue;
    }
    const provider = key.slice(0, slash).trim();
    if (provider === "" || key.slice(slash + 1).trim() === "")
      return invalid("<provider>/<group>=<N>");
    entries.push({ key: provider, group: true, running: BigInt(running) });
  }
  return entries.length > 0
    ? entries
    : refuse("--pool-busy must list at least one <provider>=<N> entry", BUSY_NEXT);
}

/** Validate busy entries and collect provider-wide caps. Group and instance caps stay with Python. */
function poolLimits(
  flags: Flags,
  pairs: readonly string[],
  host: ReturnType<typeof requireRefusalHost> | undefined,
): RoutingResult | Map<string, bigint> {
  if (flags.get("--pool-busy") === "") deferNow("an empty pool flag");
  const cap = flags.get("--pool-cap");
  if (typeof cap === "string" && BigInt(cap) < 1n)
    return refuse(
      `--pool-cap must be >= 1 (got ${BigInt(cap)})`,
      "rerun defer with --pool-cap >= 1",
    );
  const raw = flags.get("--pool-busy");
  const capped = new Map<string, bigint>();
  if (typeof raw !== "string") return capped;
  const busy = busyEntries(raw);
  if (!Array.isArray(busy)) return busy;
  if (badPairs(pairs).length === 0) {
    const pool = (id: string): string => norm(host?.canonicalProvider(id) ?? id);
    const offered = new Set(pairs.map((pair) => pool(pair.slice(0, pair.indexOf(":")))));
    for (const { key, group, running } of busy) {
      if (!offered.has(pool(key)))
        return refuse(
          `--pool-busy provider ${pyRepr(key)} has no entry in --available`,
          "rerun defer with valid --pool-busy <provider>=<N>[,<provider>/<group>=<N>] matching --available and assets.yaml",
        );
      if (group) deferNow("a quota group needs the catalog match");
      const id = pool(key);
      if (running >= BigInt(typeof cap === "string" ? cap : 2) && running > (capped.get(id) ?? 0n))
        capped.set(id, running);
    }
  }
  return capped;
}

const badPath = pythonRegex(String.raw`^~|^\.\Z|/\Z|/\.\Z|(?:^|/)\.\.(?:/|\Z)`);
function pathFlag(flags: Flags, name: string): string | undefined {
  const v = flags.get(name);
  if (typeof v !== "string") return undefined;
  return badPath.test(v)
    ? deferNow(name === "--assets" ? "assets path form" : "ledger path form")
    : v;
}

function ownerHoldFlagRefusal(flags: Flags): RoutingResult | null {
  return text(flags, "--needs") !== "" ||
    text(flags, "--after") !== "" ||
    flags.has("--on-recovery")
    ? refuse(
        "--needs, --after, and --on-recovery require --user-hold",
        "rerun defer with --user-hold (or omit --needs/--after/--on-recovery)",
      )
    : null;
}

function dispatchUserHold(
  flags: Flags,
  argv: readonly string[],
  ledger: string | undefined,
  present: boolean,
  env: RoutingEnv,
): RoutingResult {
  if (flags.has("--plan")) deferNow("defer --user-hold --plan needs Python");
  const hasSelectionFlags =
    text(flags, "--complexity") !== "" ||
    text(flags, "--risk") !== "" ||
    flags.has("--coordination") ||
    text(flags, "--available") !== "" ||
    text(flags, "--implementer") !== "" ||
    text(flags, "--pool-busy") !== "";
  return runDeferUserHold(
    {
      ref: text(flags, "--ref"),
      needs: text(flags, "--needs"),
      after: flags.has("--after") ? text(flags, "--after") : undefined,
      onRecovery: flags.has("--on-recovery"),
      hasSelectionFlags,
      ledger,
      nowFlag: flags.has("--now") ? text(flags, "--now") : undefined,
      present,
      argv,
    },
    env,
  );
}

function poolCapOf(flags: Flags): number {
  const rawCap = flags.get("--pool-cap");
  if (typeof rawCap === "string" && !Number.isSafeInteger(Number(rawCap)))
    deferNow("pool cap past 2**53");
  return typeof rawCap === "string" ? Number(rawCap) : 2;
}

function refuseOrDeferForPlan(
  hasPlan: boolean,
  result: RoutingResult,
  reason: string,
): RoutingResult {
  if (hasPlan) deferNow(reason);
  return result;
}

/**
 * `orch.py defer`: argument-validation refusals, plain gate verdicts, and `--user-hold`.
 * `--plan` and unmodelled options/states defer to Python before any write.
 */
export function runDefer(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    if (blankPathOption(argv, ["--assets", "--ledger"])) deferNow("blank path");
    const flags = parseFlags(DEFER, argv);
    const assetsFlag = pathFlag(flags, "--assets");
    const ledgerFlag = pathFlag(flags, "--ledger");
    const runEnv = assetsFlag === undefined ? env : { ...env, assetsPath: assetsFlag };
    const present = assetsPresent(runEnv);
    if (!present) requireQuietState(runEnv);
    const pairs = offeredPairs(text(flags, "--available"), runEnv, "defer");
    // The pause scan, the alias view and the assets checks all come before any refusal.
    const host = present
      ? requireRefusalHost(runEnv, pairs, { pausedRef: text(flags, "--ref") })
      : undefined;
    const available = pairs.join(",");
    if (text(flags, "--ref") === "")
      return refuse("defer requires --ref <item>", "rerun defer with --ref <item>");
    if (flags.has("--user-hold")) return dispatchUserHold(flags, argv, ledgerFlag, present, runEnv);
    const hasPlan = flags.has("--plan");
    const holdFlags = ownerHoldFlagRefusal(flags);
    if (holdFlags !== null)
      return refuseOrDeferForPlan(hasPlan, holdFlags, "plan validation precedes hold flag refusal");
    const given: Given = {
      role: text(flags, "--role"),
      implementer: text(flags, "--implementer"),
      complexity: text(flags, "--complexity"),
      risk: text(flags, "--risk"),
      coordination: text(flags, "--coordination"),
      available,
    };
    const effective = given.role || (given.implementer !== "" ? "reviewer" : "implementer");
    const refusal =
      effective === "orchestrator" ? orchestratorRefusal(given) : workerRefusal(given, effective);
    if (refusal !== null)
      return refuseOrDeferForPlan(
        hasPlan,
        refusal,
        "plan validation precedes selection flag refusal",
      );
    const capped = poolLimits(flags, pairs, host);
    if (!(capped instanceof Map))
      return refuseOrDeferForPlan(hasPlan, capped, "plan validation precedes pool cap refusal");
    const bad = badPairs(pairs);
    if (bad.length > 0)
      return refuseOrDeferForPlan(
        hasPlan,
        handled(1, [
          `note: --available entries are not provider:model: ${badPairsNote(bad)}`,
          action(
            "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun select; dispatch only the model its action line names",
          ),
        ]),
        "plan validation precedes --available refusal",
      );
    if (flags.get("--implementer") === "") deferNow("empty --implementer");
    const call = {
      ...given,
      poolBusy: text(flags, "--pool-busy") || null,
      capped,
      ref: text(flags, "--ref"),
      effective,
      plan: flags.has("--plan") ? text(flags, "--plan") : undefined,
      ledger: ledgerFlag,
      nowFlag: flags.has("--now") ? text(flags, "--now") : undefined,
      poolCap: poolCapOf(flags),
      pairs,
      present,
    };
    return runDeferVerdict(call, runEnv);
  });
}
