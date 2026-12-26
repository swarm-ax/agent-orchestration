import { pyRepr } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { norm } from "../reviewer-selection/entry.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { assetsPresent } from "./assets-shape.ts";
import { runDeferVerdict } from "./defer-gate.ts";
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
    "--repo": null,
    "--now": null,
  },
  switches: ["--on-recovery"],
  required: ["--ref"],
};

const refuse = (problem: string, next: string): RoutingResult =>
  handled(1, ["error: " + problem, action(next)]);
const badAvail = (bad: readonly string[]): RoutingResult =>
  handled(1, [
    `note: --available entries are not provider:model: ${badPairsNote(bad)}`,
    action(
      "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun select; dispatch only the model its action line names",
    ),
  ]);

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

type Busy = { key: string; group: boolean };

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
      entries.push({ key, group: false });
      continue;
    }
    const provider = key.slice(0, slash).trim();
    if (provider === "" || key.slice(slash + 1).trim() === "")
      return invalid("<provider>/<group>=<N>");
    entries.push({ key: provider, group: true });
  }
  return entries.length > 0
    ? entries
    : refuse("--pool-busy must list at least one <provider>=<N> entry", BUSY_NEXT);
}

/** `_defer_pool_limits`, then `_pool_cap_filter` up to its first provider that no offer names. */
function poolRefusal(
  flags: Flags,
  pairs: readonly string[],
  host: ReturnType<typeof requireRefusalHost> | undefined,
): RoutingResult | null {
  if (flags.get("--pool-busy") === "") deferNow("an empty pool flag");
  const cap = flags.get("--pool-cap");
  if (typeof cap === "string" && BigInt(cap) < 1n)
    return refuse(
      `--pool-cap must be >= 1 (got ${BigInt(cap)})`,
      "rerun defer with --pool-cap >= 1",
    );
  const raw = flags.get("--pool-busy");
  if (typeof raw !== "string") return null;
  const busy = busyEntries(raw);
  if (!Array.isArray(busy)) return busy;
  if (host !== undefined && badPairs(pairs).length === 0) {
    const pool = (id: string): string => norm(host.canonicalProvider(id));
    const offered = new Set(pairs.map((pair) => pool(pair.slice(0, pair.indexOf(":")))));
    for (const { key, group } of busy) {
      if (!offered.has(pool(key)))
        return refuse(
          `--pool-busy provider ${pyRepr(key)} has no entry in --available`,
          "rerun defer with valid --pool-busy <provider>=<N>[,<provider>/<group>=<N>] matching --available and assets.yaml",
        );
      if (group) deferNow("a quota group needs the catalog match");
    }
  }
  return deferNow("pool caps need Python");
}

// Exact 29 Unicode code points where Python 3 `str.isspace()` is true (excludes U+FEFF).
const PY_SPACE =
  "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
function isPyBlank(value: string): boolean {
  for (const ch of value) if (!PY_SPACE.includes(ch)) return false;
  return true;
}

function pathFlag(flags: Flags, name: string, checkAssets: boolean): string | undefined {
  const value = flags.get(name);
  if (typeof value !== "string") return undefined;
  const bad =
    isPyBlank(value) ||
    value.startsWith("~") ||
    (checkAssets && (value.endsWith("/") || value.split("/").includes("..")));
  return bad ? deferNow(`${name.slice(2)} path form`) : value;
}

function callFrom(
  flags: Flags,
  given: Given,
  effective: string,
  pairs: readonly string[],
  present: boolean,
  ledger: string | undefined,
): Parameters<typeof runDeferVerdict>[0] {
  const rawCap = flags.get("--pool-cap");
  if (typeof rawCap === "string" && !Number.isSafeInteger(Number(rawCap)))
    deferNow("pool cap past 2**53");
  return {
    ref: text(flags, "--ref"),
    role: given.role,
    effective,
    complexity: given.complexity,
    risk: given.risk,
    coordination: given.coordination,
    implementer: given.implementer,
    ledger,
    nowFlag: flags.has("--now") ? text(flags, "--now") : undefined,
    poolCap: typeof rawCap === "string" ? Number(rawCap) : 2,
    pairs,
    present,
  };
}

/**
 * `orch.py defer`: argument-validation refusals and plain gate verdicts. `--user-hold` (slice B),
 * `--plan` and unmodelled options/states defer to Python before any write.
 */
export function runDefer(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const flags = parseFlags(DEFER, argv);
    const assetsFlag = pathFlag(flags, "--assets", true);
    const ledgerFlag = pathFlag(flags, "--ledger", false);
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
    if (
      text(flags, "--needs") !== "" ||
      text(flags, "--after") !== "" ||
      flags.has("--on-recovery")
    )
      return refuse(
        "--needs, --after, and --on-recovery require --user-hold",
        "rerun defer with --user-hold (or omit --needs/--after/--on-recovery)",
      );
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
    if (refusal !== null) return refusal;
    const pooled = poolRefusal(flags, pairs, host);
    if (pooled !== null) return pooled;
    const bad = badPairs(pairs);
    if (bad.length > 0) return badAvail(bad);
    return runDeferVerdict(callFrom(flags, given, effective, pairs, present, ledgerFlag), runEnv);
  });
}
