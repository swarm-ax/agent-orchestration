// The denial index in orch_gate_identity_sources._discover, for printable ASCII
// without percent escapes. Only positive decimal item keys can meet this request.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";

const ROUTES = "pull-requests|pulls?|merge_requests|issues";
const TAIL = pythonRegex("/(" + ROUTES + ")/(?:[./]+)?([^/?#]+)", "ig");
const FLAT = pythonRegex("(?=-(" + ROUTES + ")-)", "ig");
const FLAT_NAV = pythonRegex(
  String.raw`^([0-9]+)-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview)\Z`,
);
const TOKEN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const SHORT = pythonRegex(String.raw`^(pr[-_ #]+)?([0-9]+)\Z`, "i");
const NAV = pythonRegex(
  String.raw`^(?:/(?:files|commits|changes|diffs|checks|overview)(?:/[a-fA-F0-9]+)?)?/?\Z`,
);
const END = pythonRegex("/(?:" + ROUTES + ")/?\\Z");
const PATH = pythonRegex(String.raw`^(?:/|\./|\.\./|~|\\|[A-Za-z]:[/\\])`);
const PRIVATE = pythonRegex(String.raw`^(?:[/~]|[A-Za-z]:[/\\]|\.)`);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const ZERO = pythonRegex("^0+");
const DOTS = pythonRegex("^[./]+");
const SLASH = pythonRegex(String.raw`[/\\]`);
const TRAILING = pythonRegex(String.raw`[/\\]+\Z`);

function token(text: string): string | undefined {
  if (!TOKEN.test(text)) return undefined;
  return DIGITS.test(text) ? text.replace(ZERO, "") || "0" : text;
}
function web(path: string, match: RegExpMatchArray): boolean {
  if (!path.startsWith("https://") && !path.startsWith("http://")) return false;
  const prefix = path.slice(0, match.index);
  const repo = (prefix.endsWith("/-") ? prefix.slice(0, -2) : prefix).slice(
    path.indexOf("://") + 3,
  );
  return (
    !repo.split("/").some((s) => s === "" || s === "." || s === "..") &&
    NAV.test(path.slice((match.index ?? 0) + match[0].length)) &&
    match[0].split("/").length === 3 &&
    !path.includes("@")
  );
}
function spelling(raw: string) {
  const hash = raw.indexOf("#");
  const path = (hash < 0 ? raw : raw.slice(0, hash)).split("?")[0] ?? "";
  const routes = [...path.matchAll(TAIL)];
  const first = routes[0];
  if (first)
    return {
      shape: routes.length === 1 && web(path, first) ? "web" : "candidate",
      parts: routes.map((m) => m[2] ?? ""),
    };
  if (hash >= 0)
    return {
      shape: path.includes("://") || path.includes("@") ? "transport" : "hash",
      parts: [(raw.slice(hash + 1).split("?")[0] ?? "").replace(DOTS, "")],
    };
  return bareLabel(raw, path);
}

function bareLabel(raw: string, path: string) {
  const short = SHORT.exec(raw);
  if (short) return { shape: short[1] !== undefined ? "pr" : "short", parts: [short[2] ?? ""] };
  const flat = [...path.matchAll(FLAT)].at(-1);
  if (flat) {
    const tail = path.slice(flat.index + (flat[1]?.length ?? 0) + 2);
    if (TOKEN.test(tail)) return { shape: "flattened", parts: [FLAT_NAV.exec(tail)?.[1] ?? tail] };
  }
  if (raw.includes("://") || raw.includes("@") || raw.includes("?") || END.test(raw))
    return { shape: "candidate", parts: [] };
  const local = PATH.test(raw) ? (raw.replace(TRAILING, "").split(SLASH).at(-1) ?? "") : raw;
  return { shape: "local", parts: [local] };
}

function publicLabel(text: string, shape: string, parts: string[]) {
  if (shape === "local") return parts[0];
  if (shape === "web") return text.split("?")[0]?.split("#")[0];
  if (shape === "candidate" || shape === "transport" || PRIVATE.test(text)) return undefined;
  return text;
}

function addSpellings(spells: Set<string>, value: string | undefined) {
  if (
    value !== undefined &&
    value.trim() !== "" &&
    value !== "item" &&
    !value.includes("@") &&
    !value.includes("?")
  ) {
    spells.add(value.toLowerCase());
    const key = cleanRef(value);
    if (key !== null && key.length < 64 && key !== "item") spells.add(key.toLowerCase());
  }
}

export function discover(
  ref: string,
  id: Record<string, unknown>,
): { items: Set<string>; spells: Set<string>; shape: string } {
  const items = new Set<string>();
  const spells = new Set<string>();
  function observe(text: string, legacy = false, truncated = false) {
    const { shape, parts } = spelling(text);
    // A 64-character prefix cannot meet a short request. Also inspect
    // the uncut interpretation in case this was a lossless label.
    if (truncated) return shape;
    const value = publicLabel(text, shape, parts);
    addSpellings(spells, value);
    for (const part of parts) {
      if (shape === "local" && legacy && Boolean(id["local_id"])) continue;
      const item = token(part) ?? (shape === "local" ? part : undefined);
      if (item !== undefined && item.trim() !== "" && item !== "item") items.add(item);
    }
    return shape;
  }
  if (ref.length === 64) observe(ref, true, true);
  const shape = observe(ref, true);
  const { claim, local_id, item_id } = id;
  if (
    typeof claim === "string" &&
    (claim.includes("#") || claim.search(TAIL) >= 0 || claim.search(FLAT) >= 0)
  )
    observe(claim);
  if (typeof local_id === "string" && local_id) observe(local_id);
  const item = typeof item_id === "string" ? token(item_id) : undefined;
  if (item !== undefined && item !== "item") items.add(item);
  return { items, spells, shape };
}
