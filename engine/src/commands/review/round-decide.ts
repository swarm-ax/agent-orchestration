// #617 CRA-5 redesign ("decide once, act once"): pure decideRound(args, snapshot) and the
// single non-blocking snapshot reader used by nodeRoundPorts, nodeRoundCapPorts, and the CLI.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

import { parseAssets } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { repoAliases, type Aliases } from "../landing/identity.ts";
import { plainLabel, portedRef, refIdentity } from "../ledger/attempt.ts";
import {
  forgeIdentity,
  forgeRef,
  strictFetchedRepositories,
  type ForgeRef,
} from "./strict-remotes.ts";
export { forgeIdentity, refIdentity };
import {
  CTRL,
  deferralReason,
  Defer,
  isSet,
  isStr,
  type Env,
  type RoundAssets,
  type Row,
} from "./node-round-helpers.ts";

// Local refs Python's `_claim` classifies as numbered (`#N`, `N`, `PR-N`), so `--full` prints
// `advisory: unresolved input;` on them.
const UNVERIFIED_LOCAL_FULL = pythonRegex(String.raw`^(?:#?[0-9]+|pr-[1-9][0-9]*)\Z`, "i");
// Pruning rule (CRA-5): with a forge ref, port ONLY the plain ordinary review and defer
// everything else before any FS, Git, or port work.
const FORGE_DEFER_FLAGS = [
  "cap",
  "close_and_redesign",
  "resolves",
  "base",
  "head",
  "dirty",
  "adjudicate",
  "idempotency_key",
  "forge_state",
  "brief",
  "text_only",
  "delta_from",
  "rebase_from",
  "merge_from",
  "land",
  "from_report",
] as const;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type AssetsSnapshot =
  | { readonly kind: "ok"; readonly assets: RoundAssets; readonly aliases: Aliases }
  | { readonly kind: "unusable"; readonly reason: string };

type RemotesSnapshot =
  | { readonly kind: "skipped" }
  | { readonly kind: "ok"; readonly fetched: ReadonlySet<string> }
  | { readonly kind: "unusable"; readonly reason: string };

export interface RoundSnapshot {
  readonly assets: AssetsSnapshot;
  readonly remotes: RemotesSnapshot;
}

export type RoundDecision =
  | {
      readonly kind: "port";
      readonly refKind: "blank" | "local" | "forge";
      readonly forge?: ForgeRef;
    }
  | { readonly kind: "defer"; readonly reason: string };

export function portedForgeRef(raw: string): ForgeRef | undefined {
  if (CTRL.test(raw)) return undefined;
  const trimmed = strip(raw);
  const parsed = forgeRef(trimmed);
  if (parsed === undefined || parsed.route !== undefined) return undefined;
  const path = trimmed.slice(0, trimmed.indexOf("#"));
  if (path.endsWith(".git")) return undefined;
  const slash = path.indexOf("/");
  const host = slash < 0 ? "" : path.slice(0, slash);
  if ((host.includes(".") || host.toLowerCase() === "localhost") && host !== host.toLowerCase())
    return undefined;
  return parsed;
}

export function portedLocalRef(rawRef: unknown, clean: string): string | undefined {
  const raw = isStr(rawRef) ? rawRef : clean;
  if (raw !== "" && !CTRL.test(raw) && (portedRef(raw) || plainLabel(raw, clean))) return raw;
  return undefined;
}

/** Pure syntactic ref classifier: zero FS, zero Git, zero env reads. */
export function classifyRef(a: Row): RoundDecision {
  if (!isStr(a.ref) || strip(a.ref) === "") return { kind: "port", refKind: "blank" };
  const raw = a.ref;
  const clean = cleanRef(strip(raw));
  if (clean === null) return { kind: "defer", reason: "the ref has no ledger key" };
  const forge = portedForgeRef(raw);
  if (forge !== undefined) {
    if (!isSet(a.repo_dir))
      return { kind: "defer", reason: "forge ref without --repo-dir needs Python" };
    if (a.full === true) return { kind: "defer", reason: "--full forge ref advisory needs Python" };
    for (const flag of FORGE_DEFER_FLAGS) {
      if (isSet(a[flag])) return { kind: "defer", reason: `forge ref with ${flag} needs Python` };
    }
    return { kind: "port", refKind: "forge", forge };
  }
  if (portedLocalRef(raw, clean) !== undefined) {
    if (a.full === true && UNVERIFIED_LOCAL_FULL.test(strip(raw)))
      return { kind: "defer", reason: "--full unverified identity advisory needs Python" };
    return { kind: "port", refKind: "local" };
  }
  return { kind: "defer", reason: "non-local ref_identity needs Python" };
}

/** Reads `--assets` ONCE with O_NONBLOCK + fstat regular-file check and strict UTF-8 decode. */
export function readAssetsOnce(path: string): AssetsSnapshot {
  let fd: number | undefined;
  let text = "";
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return { kind: "unusable", reason: "assets could not be read" };
  }
  if (fd !== undefined) {
    try {
      const st1 = fstatSync(fd);
      if (!st1.isFile()) return { kind: "unusable", reason: "assets file is not a regular file" };
      const bytes = readFileSync(fd);
      const st2 = fstatSync(fd);
      if (
        bytes.length !== st1.size ||
        st2.size !== st1.size ||
        st2.ino !== st1.ino ||
        st2.mtimeMs !== st1.mtimeMs
      )
        return { kind: "unusable", reason: "assets file changed during read" };
      text = STRICT_UTF8.decode(bytes);
    } catch {
      return { kind: "unusable", reason: "assets could not be read" };
    } finally {
      closeSync(fd);
    }
  }
  const loaded = parseAssets(text, path);
  if (!loaded.ok) return { kind: "unusable", reason: "assets could not be parsed" };
  try {
    return {
      kind: "ok",
      assets: { map: loaded.assets, text },
      aliases: repoAliases(loaded.assets),
    };
  } catch (error) {
    const why = error instanceof Defer ? error.message : deferralReason(error);
    return { kind: "unusable", reason: why ?? "repo_aliases could not be read" };
  }
}

/** Validates ledger bytes strictly (non-blocking) before any Git call for forge refs. */
export function checkLedgerUtf8(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : "ledger could not be read";
  }
  try {
    if (!fstatSync(fd).isFile()) return "ledger file is not a regular file";
    STRICT_UTF8.decode(readFileSync(fd));
    return undefined;
  } catch {
    return "ledger bytes are not valid UTF-8";
  } finally {
    closeSync(fd);
  }
}

/** Reads checkout fetch remotes ONCE (strict raw bytes), only for plain forge refs. */
function readRemotesOnce(decision: RoundDecision, root: string, env: Env): RemotesSnapshot {
  if (decision.kind !== "port" || decision.refKind !== "forge") return { kind: "skipped" };
  try {
    return { kind: "ok", fetched: strictFetchedRepositories({ cwd: root, env }) };
  } catch (error) {
    const why = error instanceof Defer ? error.message : deferralReason(error);
    return { kind: "unusable", reason: why ?? "fetch remotes could not be read" };
  }
}

/** Single pure decision function: port or defer(reason) from args + pre-read snapshot. */
function decideRound(args: Row, snapshot: RoundSnapshot): RoundDecision {
  const ref = classifyRef(args);
  if (ref.kind === "defer") return ref;
  if (snapshot.assets.kind === "unusable") return { kind: "defer", reason: snapshot.assets.reason };
  if (snapshot.remotes.kind === "unusable")
    return { kind: "defer", reason: snapshot.remotes.reason };
  return ref;
}

/** Resolves `_review_checkout_ref` from a pre-read fetch-remote snapshot (no extra git spawn). */
export function resolveCheckoutRef(ref: string, fetched: ReadonlySet<string>): string {
  const label = strip(ref);
  const item = parseForgeItem(label);
  if (item !== undefined && fetched.has(forgeRepoIdentity(item.repo))) return label;
  const clean = cleanRef(label);
  if (clean === null) throw new Defer("the ref has no ledger key");
  return clean;
}

export function loadSnapshot(
  args: Row,
  ap: () => string,
  root: string,
  env: Env,
  preloadedAssets?: AssetsSnapshot,
): { decision: RoundDecision; snapshot: RoundSnapshot } {
  const ref = classifyRef(args);
  if (ref.kind === "defer") {
    const snapshot: RoundSnapshot = {
      assets: { kind: "unusable", reason: ref.reason },
      remotes: { kind: "skipped" },
    };
    return { decision: ref, snapshot };
  }
  const assets = preloadedAssets ?? readAssetsOnce(ap());
  if (assets.kind === "unusable") {
    const snapshot: RoundSnapshot = { assets, remotes: { kind: "skipped" } };
    return { decision: { kind: "defer", reason: assets.reason }, snapshot };
  }
  const remotes = readRemotesOnce(ref, root, env);
  const snapshot: RoundSnapshot = { assets, remotes };
  return { decision: decideRound(args, snapshot), snapshot };
}
