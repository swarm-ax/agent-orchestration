// What the `identity-correction` rows of a ledger do to the identity of the rows they name:
// `resolve_bindings` and `build_scope_entry`, without moving a row to another project.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { aliasRepo } from "../landing/identity.ts";
import { derive, type Decoded, type SourceRow } from "../shared/identity-sources.ts";
import { withoutPython } from "../shared/standalone.ts";
import type { Entry } from "./ledger-read.ts";
import type { Aliases, PyObject } from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";
import * as scope from "./round-scope.ts";

export type Corrected = {
  /** The new identity of a row, by digest. `undefined`: Python no longer trusts the stored one. */
  decoded: ReadonlyMap<string, Decoded | undefined>;
  /** Rows whose correction this port does not settle. */
  unproven: ReadonlySet<string>;
};

const numeric = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const skipped = new Set<unknown>(["identity-correction", "gate", "usage", "quota-sample"]);

/** The one pull request or issue that every correction of a row names. */
function answerOf(rows: readonly PyObject[]): Decoded | undefined {
  const [first, ...others] = rows.map((row) =>
    scope.decodeRow(new Map([["ref_identity", row.get("identity") ?? null]])),
  );
  if (first === undefined || !["pr", "issue"].includes(first[0]) || !numeric.test(first[2]))
    return undefined;
  return others.every((other) => other?.join("\n") === first.join("\n")) ? first : undefined;
}

/** Whether `row` states nothing else than `answer`. `undefined`: a spelling this does not read. */
function agrees(row: PyObject, decoded: Decoded, [kind, repo, item]: Decoded) {
  const ref = row.get("ref");
  const found = typeof ref === "string" ? rawClaim(ref) : undefined;
  if (found === undefined || found[2] === "") return undefined;
  const [name, stated, number] = found;
  const fold = (text: string) => (repo.startsWith("github.com/") ? text.toLowerCase() : text);
  if (decoded[0] === "unknown" && (fold(decoded[1]) !== fold(repo) || decoded[2] !== item))
    return false;
  const path = repo.slice(repo.indexOf("/") + 1);
  const label = row.get("repo");
  const names = name.includes("/")
    ? [repo, path]
    : ["", repo.replaceAll("/", "-"), path.replaceAll("/", "-"), path.split("/").at(-1) ?? ""];
  if (typeof label === "string" && !name.includes("/")) names.push(label);
  if (!names.map(fold).includes(fold(name))) return name.includes("/") ? undefined : false;
  return number === item && (stated ?? kind) === kind;
}

type Verdict = Decoded | "kept" | "lost" | "unproven";
function verdict(
  [position, row]: Entry,
  stored: Decoded,
  asked: Entry[],
  aliases: Aliases,
): Verdict {
  const rows = asked.map(([, correction]) => correction);
  if (asked.some(([at]) => at <= position)) return "lost";
  if (rows.some((each) => each.has("rehome_from")))
    return stored[0] === "claim" ? "unproven" : "lost";
  const owner = aliasRepo(row.get("repo"), aliases) ?? "";
  const scoped = rows.every(
    (each) => !each.has("repo") || (owner !== "" && aliasRepo(each.get("repo"), aliases) === owner),
  );
  const answer = answerOf(rows);
  if (!scoped || answer === undefined) return "lost";
  const agreed = agrees(row, stored, answer);
  if (agreed === undefined) return "unproven";
  if (!agreed) return "lost";
  return stored[0] === "unknown" && row.has("ref_identity") ? answer : "kept";
}

/** What the corrections change. Nothing without Python, which takes the correction flow with it. */
export function corrections(entries: readonly Entry[], aliases: Aliases): Corrected {
  const asked = new Map<string, Entry[]>();
  for (const entry of withoutPython() ? [] : entries) {
    const digest = entry[1].get("row_digest");
    if (entry[1].get("event") !== "identity-correction" || typeof digest !== "string") continue;
    asked.set(digest, [...(asked.get(digest) ?? []), entry]);
  }
  const verdicts = new Map<string, Verdict>();
  for (const entry of asked.size > 0 ? entries : []) {
    const [, row] = entry;
    if (skipped.has(row.get("event"))) continue;
    const digest = scope.rowDigest(row);
    const found = asked.get(digest);
    const stored = scope.decodeRow(row);
    // A proven identity needs no correction, and a row without one gains none.
    if (found === undefined || (stored?.[0] !== "unknown" && stored?.[0] !== "claim")) continue;
    verdicts.set(digest, verdicts.has(digest) ? "lost" : verdict(entry, stored, found, aliases));
  }
  const decoded = new Map<string, Decoded | undefined>();
  const unproven = new Set<string>();
  for (const digest of verdicts.keys()) {
    const found = verdicts.get(digest);
    if (found === "unproven") unproven.add(digest);
    else if (found !== "kept") decoded.set(digest, found === "lost" ? undefined : found);
  }
  return { decoded, unproven };
}

/** A ledger row's identity facts, as its corrections leave them. */
export function rowSource(
  row: PyObject,
  position: number,
  digest: string,
  corrected: Corrected["decoded"] = new Map(),
): SourceRow {
  const fixed = corrected.has(digest);
  const decoded = fixed ? corrected.get(digest) : scope.decodeRow(row);
  if (
    decoded?.[0] === "legacy" &&
    Array.from(decoded[2]).length < 64 &&
    cleanRef(decoded[2]) === decoded[2]
  ) {
    const [, namespace, local_id] = decoded;
    const copy = new Map(row);
    copy.set("ref_identity", scope.asPyRow({ version: 1, kind: "local", namespace, local_id }));
    return derive(copy, () => scope.decodeRow(copy), { position, digest });
  }
  const source = derive(row, () => decoded, { position, digest });
  const { kind, item } = source.derivation;
  if (!fixed || decoded === undefined || kind.ok || kind.code !== "unverified" || !item.ok)
    return source;
  source.derivation.kind = { ok: true, value: decoded[0], source: kind.source };
  return source;
}
