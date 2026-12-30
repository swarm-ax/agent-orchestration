// `derive` and `compare_sources` of orch_gate_identity_sources.py, with the facts of
// orch_gate_contract.py they build. Pure observations for the identity shadow: discovery never
// establishes proof.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { PyTypeError, PyValueError } from "../landing/forge/errors.ts";
import { isPrintableText, pyNonblank } from "../landing/forge/forge-text.ts";
import { isDict, type PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { addSpellings, namesRoute, safeText, spelling, token } from "./identity-spelling.ts";

type Failure =
  | "missing"
  | "malformed"
  | "truncated"
  | "unverified"
  | "ambiguous"
  | "contradictory"
  | "inapplicable";
type Source = {
  shape: string;
  position: number | undefined;
  digest: string | undefined;
};
type Valid = { ok: true; value: string; source: Source };
type Failed = {
  ok: false;
  code: Failure;
  source: Source;
  safeHint: string | undefined;
};
export type Fact = Valid | Failed;
export type Derivation = {
  project: Fact;
  namespace: Fact;
  authority: Fact;
  path: Fact;
  item: Fact;
  kind: Fact;
  route: Fact;
  witnesses: readonly Valid[];
};
export type SourceRow = {
  project: string | undefined;
  keys: readonly string[];
  derivation: Derivation;
};
/** What the strict decoder proved: domain, location and identifier. */
export type Decoded = readonly [string, string, string];
export type Origin = {
  raw?: string | undefined;
  position?: number | undefined;
  digest?: string | undefined;
};
export type SameItem = "same" | "distinct" | "unresolved";

const AUTH = pythonRegex(String.raw`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\Z`);
const PATH = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+\Z`);
const NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const ENCODED = pythonRegex("%3([0-9])", "g");

const valid = (value: string, source: Source): Valid => ({ ok: true, value, source });
const failed = (code: Failure, source: Source, safeHint?: string): Failed => ({
  ok: false,
  code,
  source,
  safeHint,
});
const clean = (value: string): string => cleanRef(value) ?? "item";

/** The `IdentityValue` rules, for the one value no earlier check has read: a proof's route. */
function identityValue(value: unknown): string {
  if (typeof value !== "string") throw new PyTypeError("invalid gate fact: value");
  if (!pyNonblank(value)) throw new PyValueError("empty identity or control character");
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const line = code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029;
    if (line || (code > 159 && pyNonblank(char) && !isPrintableText(char)))
      throw new PyValueError("invalid identity line or format character");
  }
  return value;
}

type Discovery = {
  keys: Set<string>;
  witnesses: Valid[];
  routes: Set<string>;
  invalid: boolean;
};
type Labels = {
  data: PyObject;
  label: string;
  source: Source;
  stored: boolean;
  cut: boolean;
};

/** `_discover`: build the denial index before decoding any proof. */
function discover({ data, label, source, stored, cut }: Labels): Discovery {
  const { shape: origin, position, digest } = source;
  const seen: Discovery = {
    keys: new Set(),
    witnesses: [],
    routes: new Set(),
    invalid: false,
  };
  const witness = (value: string | undefined, src: Source) => {
    if (value !== undefined && value !== "item" && safeText(value)) {
      seen.witnesses.push(valid(value, src));
      seen.keys.add("item:" + value);
    }
  };
  const observe = (text: string, field: string, truncated = false) => {
    const read = spelling(text);
    const { shape, route, parts } = read;
    const src = { shape: field + "." + shape, position, digest };
    if (route !== undefined) seen.routes.add(route);
    if (
      shape === "candidate" ||
      shape === "transport" ||
      (shape === "flattened" && !(stored && field === origin && pyTruthy(data.get("proof")))) ||
      parts.length > 1 ||
      !isPrintableText(text)
    )
      seen.invalid = true;
    addSpellings(seen.keys, clean, text, read, truncated);
    if (truncated) return;
    for (const part of parts) {
      if (shape === "local") {
        // A stored display projection cannot contradict its lossless local ID.
        if (field !== "legacy" || !pyTruthy(data.get("local_id")))
          witness(token(part) ?? part, src);
      } else {
        const value = part.replaceAll(ENCODED, "$1");
        const identified = token(value);
        witness(identified, src);
        if (value !== part || identified === undefined) seen.invalid = true;
      }
    }
  };
  observe(label, origin, cut);
  for (const field of ["claim", "local_id"]) {
    const value = data.get(field);
    if (
      typeof value === "string" &&
      value &&
      (field === "local_id" || value.includes("#") || namesRoute(value))
    )
      observe(value, field);
  }
  const item = data.get("item_id");
  if (typeof item === "string") witness(token(item), { shape: "item_id", position, digest });
  return seen;
}

type Components = Pick<Derivation, "namespace" | "authority" | "path" | "item" | "kind" | "route">;
type Proved = {
  decoded: Decoded | undefined;
  data: PyObject;
  schema: Source;
  code: Failure;
  hint: string | undefined;
  route: Fact;
};

type Location = Pick<Proved, "data" | "schema" | "hint"> & {
  facts: Components;
  decoded: Decoded;
};

function localComponents({ decoded, schema, hint, facts }: Location): void {
  const [domain, location, identifier] = decoded;
  if (!safeText(location) || !safeText(identifier) || spelling(identifier).shape !== "local")
    return;
  facts.authority = facts.path = failed("inapplicable", schema);
  if ((domain !== "legacy" || !identifier.includes("-")) && hint === identifier) {
    facts.namespace = valid(location, schema);
    facts.item = valid(identifier, schema);
    facts.kind = valid("local", schema);
  }
}

function place(facts: Components, host: string, repo: string, source: Source): void {
  if (AUTH.test(host) && !host.includes("..")) facts.authority = valid(host, source);
  if (PATH.test(repo) && !repo.split("/").some((part) => part === "." || part === ".."))
    facts.path = valid(repo, source);
}

function forgeComponents({ decoded, data, schema, hint, facts }: Location): void {
  const [domain, location, identifier] = decoded;
  const stated = data.get("proof");
  const proof: PyObject = isDict(stated) ? stated : new Map();
  const slash = location.indexOf("/");
  const host = slash < 0 ? location : location.slice(0, slash);
  const repo = slash < 0 ? "" : location.slice(slash + 1);
  let shape = proof.size > 0 ? "fetch" : "legacy";
  if (proof.has("adapter")) shape = "live";
  const src = { shape, position: schema.position, digest: schema.digest };
  place(facts, host, repo, src);
  if (hint === identifier && NUMBER.test(identifier)) facts.item = valid(identifier, schema);
  const named = proof.get("route");
  const hasRoute = pyTruthy(named);
  if (hasRoute) {
    if (facts.route.ok && facts.route.value !== named) {
      facts.kind = failed("contradictory", src);
      return;
    }
    facts.route = valid(identityValue(named), src);
  }
  const known = hasRoute || domain === "github" || host === "github.com" || proof.size === 0;
  if (domain !== "unknown" && known) facts.kind = valid(domain === "github" ? "pr" : domain, src);
}

/** `_components`. */
function components({ decoded, data, schema, code, hint, route }: Proved): Components {
  const missing = failed(code, schema);
  const facts: Components = {
    namespace: missing,
    authority: missing,
    path: missing,
    item: failed(code, schema, hint),
    kind: missing,
    route,
  };
  if (!decoded || code !== "unverified") return facts;
  const [domain] = decoded;
  const location = { decoded, data, schema, hint, facts };
  if (domain === "local" || domain === "legacy") localComponents(location);
  else if (["pr", "issue", "unknown", "github"].includes(domain)) forgeComponents(location);
  return facts;
}

/** `sorted(keys)`: Python orders text by code point, not by UTF-16 code unit. */
function byCodePoint(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let at = 0; at < a.length && at < b.length; at++) {
    const difference = (a[at]?.codePointAt(0) ?? 0) - (b[at]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

type Verdict = {
  decoded: Decoded | undefined;
  malformed: boolean;
};
type Stated = {
  data: PyObject;
  versioned: boolean;
  stored: boolean;
  label: string;
  decoded: Decoded | undefined;
};

/** Whether the row's own versioned fact, or its stored label, disagrees with the decoder. */
function judge({ data, versioned, stored, label, decoded }: Stated): Verdict {
  if (stored && decoded && decoded[0] === "local" && clean(decoded[2]) !== label)
    return { decoded: undefined, malformed: true };
  const unproven = versioned && !decoded;
  const malformed = unproven && (data.get("kind") !== "unverified" || data.get("version") !== 1);
  return { decoded, malformed };
}

type Observed = {
  values: number;
  routes: readonly string[];
  cut: boolean;
  hint: string | undefined;
  invalid: boolean;
  malformed: boolean;
};

function failure({ values, routes, cut, hint, invalid, malformed }: Observed): Failure {
  if (values > 1 || routes.length > 1) return "contradictory";
  if (malformed || invalid) return "malformed";
  if (cut && hint === undefined) return "truncated";
  return values === 0 ? "missing" : "unverified";
}

function routeFact(
  routes: readonly string[],
  malformed: boolean,
  source: Source,
  schema: Source,
): Fact {
  const only = routes.length === 1 ? routes[0] : undefined;
  if (malformed) return failed(routes.length > 1 ? "ambiguous" : "malformed", schema, only);
  if (only !== undefined) return valid(only, source);
  return failed(routes.length > 0 ? "ambiguous" : "missing", source);
}

/** The item an undecoded short or URL spelling states by itself. */
function spelledItem(label: string, hint: string, witnessed: Source): Valid | undefined {
  const { shape, parts } = spelling(label);
  const short = shape === "web" || shape === "pr" || shape === "short" || shape === "hash";
  if (short && parts.length === 1 && parts[0] === hint && NUMBER.test(hint))
    return valid(hint, witnessed);
  return undefined;
}

function hintedKind(kind: Fact, witnesses: readonly Valid[], schema: Source): Fact {
  if (kind.ok || !witnesses.some((each) => each.source.shape.endsWith(".pr"))) return kind;
  return failed(kind.code, schema, "pr");
}

/** Take decoded proof from the existing strict decoder, never from label similarity. */
export function derive(
  row: PyObject,
  decode: () => Decoded | undefined,
  { raw, position, digest }: Origin = {},
): SourceRow {
  const stored = raw === undefined;
  const fact = row.get("ref_identity");
  const data: PyObject = isDict(fact) ? fact : new Map();
  const stated = stored ? row.get("ref") : raw;
  const label = typeof stated === "string" ? stated : "";
  const cut = stored && Array.from(label).length === 64;
  const source = { shape: stored ? "legacy" : "input", position, digest };
  const schema = { shape: stored ? "stored" : "input", position, digest };
  const seen = discover({ data, label, source, stored, cut });
  const versioned = row.has("ref_identity");
  const { decoded, malformed } = judge({ data, versioned, stored, label, decoded: decode() });
  const repo = row.get("repo");
  const project = safeText(repo) ? repo : undefined;
  const { witnesses, invalid } = seen;
  const values = new Set(witnesses.map((each) => each.value)).size;
  const hint = values === 1 ? witnesses[0]?.value : undefined;
  const routes = Array.from(seen.routes);
  const code = failure({ values, routes, cut, hint, invalid, malformed });
  const route = routeFact(routes, malformed, source, schema);
  const facts = components({ decoded, data, schema, code, hint, route });
  if (!decoded && code === "unverified" && !cut && hint !== undefined)
    facts.item = spelledItem(label, hint, witnesses[0]?.source ?? schema) ?? facts.item;
  facts.kind = hintedKind(facts.kind, witnesses, schema);
  return {
    project,
    keys: Array.from(seen.keys).sort(byCodePoint),
    derivation: {
      project: project === undefined ? failed("missing", source) : valid(project, source),
      ...facts,
      witnesses,
    },
  };
}

/** `Derivation.complete`. */
export function complete({ project, item, kind, namespace, authority, path }: Derivation): boolean {
  const location = kind.ok && kind.value === "local" ? [namespace] : [authority, path];
  return [project, item, kind, ...location].every((field) => field.ok);
}

/** Only complete observations can demonstrate separation. No permission result. */
export function compareSources(left: SourceRow, right: SourceRow): SameItem {
  const a = left.derivation;
  const b = right.derivation;
  if (left.keys.some((key) => key.startsWith("spelling:") && right.keys.includes(key)))
    return "unresolved";
  if (complete(a) && complete(b) && a.item.ok && b.item.ok) {
    const hosts = a.authority.ok && b.authority.ok && a.authority.value !== b.authority.value;
    if (a.item.value !== b.item.value || hosts) return "distinct";
  }
  return "unresolved";
}
