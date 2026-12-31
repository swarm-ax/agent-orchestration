// `--requested`, `--effective` and `--surface-rule`: the rungs a `log` attempt records, what a
// mismatch between them says, and the surface a rule decides.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import { refuse } from "../../commands-ledger/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { loadCatalog, norm, resolver, type Catalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { parsePme } from "../review/ledger-fields.ts";
import { resolveRewrites } from "../shared/blank-path.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { logStamp, type LedgerMutationEnv } from "./common.ts";

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

/** Read a catalog without opening a named pipe in blocking mode. */
function readCatalogText(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) deferNow("catalog is not a regular file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(readFileSync(fd))
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n");
  } catch {
    return deferNow("catalog file needs Python");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function logCatalog(flags: Flags, env: LedgerMutationEnv): () => Catalog {
  let loaded: Catalog | undefined;
  return () => {
    if (loaded !== undefined) return loaded;
    const catalog = text(flags, "--catalog");
    if (resolveRewrites(catalog)) deferNow("catalog path needs Python");
    const path = catalog === "" ? skillFile("catalog.yaml") : resolve(env.cwd, catalog);
    const assets = resolve(env.cwd, env.assetsPath);
    loaded = loadCatalog(
      path,
      assets,
      (local) => (existsSync(local) ? readCatalogText(local) : undefined),
      readCatalogText,
    );
    return loaded;
  };
}

export function canonicalLogRung(
  value: string,
  catalog: Catalog,
  unknown = false,
): string | undefined {
  const resolved = resolver(catalog);
  const parsed = parsePme(value, unknown);
  if (parsed === undefined) return undefined;
  const [provider, spelled, effort] = parsed;
  const [model] = resolved(spelled, false, true);
  const routed = spelled.includes("/") || spelled.includes(":");
  let name = routed || resolved(spelled, true, true)[0] !== undefined ? spelled : norm(spelled);
  if (model !== undefined) {
    const id = model.get("id");
    if (typeof id !== "string") return deferNow("a model has no string id");
    const aliases = model.get("aliases");
    const lower = spelled.toLowerCase();
    const declared =
      Array.isArray(aliases) &&
      aliases.some((alias) => typeof alias === "string" && alias.toLowerCase() === lower);
    name = routed && declared && lower !== id.toLowerCase() ? spelled : id;
  }
  // The row and the warning would need Python's escapes and output encoding.
  if (!PRINTABLE.test(name)) deferNow("a catalog model id that is not ASCII");
  return `${provider}:${name}@${effort}`;
}

export type Rungs = {
  requested: string | undefined;
  effective: string | undefined;
  mismatch: boolean;
  warning: string | undefined;
  refusal: CommandResult | undefined;
};

/** One rung flag, canonical; a value Python cannot read is refused with its flag. */
function rungOf(
  flags: Flags,
  catalog: () => Catalog,
  flag: "--requested" | "--effective",
  unknown: boolean,
): { value?: string; refusal?: CommandResult } {
  const given = text(flags, flag);
  if (given === "") return {};
  const value = canonicalLogRung(given, catalog(), unknown);
  if (value !== undefined) return { value };
  const expected = "provider:model@effort or provider/model @ effort";
  const invalid = `error: invalid ${flag}: ${given} (expected ${expected})`;
  return {
    refusal: handled(1, [invalid, `action: rerun log with ${flag} provider:model@effort`]),
  };
}

const model = (rung: string): string => rung.slice(0, rung.lastIndexOf("@"));

/**
 * `--requested` and `--effective` as `_log_attempt_rungs` stores them. `inherited` is the select's
 * effective rung, which an orchestrator's complete copies when it names none.
 */
export function rungsOf(
  flags: Flags,
  catalog: () => Catalog,
  role: string,
  inherited: string,
): Rungs {
  const asked = rungOf(flags, catalog, "--requested", false);
  const seen =
    asked.refusal === undefined
      ? rungOf(flags, catalog, "--effective", role === "orchestrator")
      : {};
  const requested = asked.value;
  const effective = seen.value ?? (inherited === "" ? undefined : inherited);
  const mismatch =
    requested !== undefined &&
    effective !== undefined &&
    effective !== requested &&
    (!effective.endsWith("@unknown") || model(effective) !== model(requested));
  const warning = mismatch
    ? `warning: effective ${effective} differs from requested ${requested}; check the thread settings`
    : undefined;
  return { requested, effective, mismatch, warning, refusal: asked.refusal ?? seen.refusal };
}

/** `orch_gate_policy.CONVERSATION_RULES`; every other rule decides `subagent`. */
const CONVERSATION = ["owner-steers", "other-repo", "stacked", "phases", "children", "hours"];
export const SURFACE_RULES: readonly string[] = [...CONVERSATION, "bounded-work", "harness"];

/** The flags with the surface `--surface-rule` decides: a select's, never against `--surface`. */
export function applySurfaceRule(flags: Flags, env: LedgerMutationEnv, event: string): Flags {
  const rule = text(flags, "--surface-rule");
  if (rule === "") return flags;
  const surface = CONVERSATION.includes(rule) ? "conversation" : "subagent";
  const given = text(flags, "--surface");
  if (event !== "select" || (given !== "" && given !== surface)) {
    // Python checks the tier first; only these two it always accepts.
    if (!["", "default", "ultrafast"].includes(text(flags, "--service-tier")))
      deferNow("service tier needs Python");
    logStamp(flags, env);
    refuse("use --surface-rule with a matching --surface on log --event select");
  }
  return new Map(flags).set("--surface", surface);
}
