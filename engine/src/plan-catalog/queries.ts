import { pythonRegex } from "../parity/regex.ts";
import type { PlanItem, PlanState } from "./crdt.ts";
import {
  initScanMemo,
  looksLikeUrlAt,
  matchBrackets,
  normalizeLinkLabel,
  parseGitHubUrl,
  scanLinksAndUrls,
  scanMdLink,
  stripUrlPunct,
} from "./ref-scan.ts";
import type { ScannedLinkRef } from "./ref-scan.ts";

export type NormalizedRef =
  | { kind: "repo_number"; repo: string; number: string; key: string; raw: string }
  | { kind: "number"; number: string; key: string; raw: string }
  | { kind: "literal"; value: string; key: string; raw: string };

export type LookupMatch = {
  id: string;
  state: string;
  title: string;
  prIssue: string;
  matchedRef: string;
  item: PlanItem;
};

const fenceRe = pythonRegex("^ {0,3}(`{3,}|~{3,})(.*)$");
const currentRe = pythonRegex(
  String.raw`^##[ \t]+Current state(?:\s*\([^)]*\))?:?(?:[ \t]+#+)?[ \t]*$`,
  "i",
);
const currentStateTitleRe = pythonRegex(String.raw`^current state(?:\s*\(.*\))?:?$`, "i");
const sectionRe = pythonRegex(String.raw`^#{1,2}[ \t]`);
const headingRe = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*$`);
const fieldRe = pythonRegex(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?([a-z][a-z /_-]*?)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)$`,
  "i",
);
const bulletRe = pythonRegex(String.raw`^\s*[-*]\s+(.+)$`);
const forgeRepoRe = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+$`, "i");
const repoAliases = new Set(["repo", "forge repo", "repository"]);

const endBound = String.raw`(?![\p{L}\p{M}\p{N}_-]|(?!\s)\p{C}|[-–—]#?[0-9])`;
const repoNumRe = pythonRegex(
  String.raw`^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)${endBound}$`,
  "u",
);
const prNumRe = pythonRegex(String.raw`^pr[-#\s]?([0-9]+)${endBound}$`, "iu");
const hashNumRe = pythonRegex(String.raw`^#([0-9]+)${endBound}$`, "u");
const sepRe = pythonRegex(String.raw`[,;\s]+`);
const repoSpacedRe = pythonRegex(
  String.raw`(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)${endBound}`,
  "u",
);
const markerPrefixRe = pythonRegex(String.raw`<!--\s*orch:items\b`);
const linkDefRe = pythonRegex(String.raw`^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]*)>|(\S+))`, "u");
const linkDefHeadRe = pythonRegex(String.raw`^\s{0,3}\[([^\]]+)\]:\s*$`, "u");
const linkDefDestRe = pythonRegex(String.raw`^\s*(?:<([^>]*)>|(\S+))`, "u");
const indentedHeadingRe = pythonRegex(String.raw`^( +)(#{1,6})([ \t]+)`);
const cellEscapeRe = pythonRegex(String.raw`\\([\\|])`);
const trimStartNoBomRe = pythonRegex(String.raw`^(?:(?!\ufeff)\s)+`, "u");
const trimEndNoBomRe = pythonRegex(String.raw`(?:(?!\ufeff)\s)+$`, "u");

function visibleLines(text: string): string[] {
  let fence = "";
  return text.split("\n").map((raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const m = fenceRe.exec(line);
    if (fence) {
      if (
        m?.[1] !== undefined &&
        m[1][0] === fence[0] &&
        m[1].length >= fence.length &&
        (m[2]?.trim() ?? "") === ""
      ) {
        fence = "";
      }
      return "";
    }
    if (m?.[1] !== undefined) {
      fence = m[1];
      return "";
    }
    return line;
  });
}

function scanRepoValues(scan: readonly string[]): string[] {
  const values: string[] = [];
  let inRepo = false;
  let indent = -1;
  let listIndent: number | undefined;
  for (const line of scan) {
    const h = headingRe.exec(line);
    if (h?.[2] !== undefined) {
      inRepo = repoAliases.has(h[2].toLowerCase());
      indent = -1;
      listIndent = undefined;
      continue;
    }
    const depth = line.length - line.trimStart().length;
    const f = fieldRe.exec(line);
    if (f?.[1] !== undefined && repoAliases.has(f[1].toLowerCase())) {
      inRepo = true;
      indent = depth;
      listIndent = undefined;
      const v = trimNoBom(f[2] ?? "");
      if (v.length > 0) values.push(v);
    } else if (inRepo && depth > indent) {
      const b = bulletRe.exec(line);
      if (b?.[1] !== undefined) {
        listIndent ??= depth;
        if (depth === listIndent) values.push(trimNoBom(b[1]));
      }
    } else if (trimNoBom(line).length > 0 && depth <= indent) inRepo = false;
  }
  return values;
}

export function blankIndentedHeadings(text: string): string {
  const vis = visibleLines(text);
  let state: "before" | "in" | "table" | "done" = "before";
  return text
    .split("\n")
    .map((line, i) => {
      const v = vis[i] ?? "";
      if (v === "" || state === "done") return line;
      const trimmed = v.trimStart();
      if (state === "before") {
        if (v.length - trimmed.length <= 3 && currentRe.test(trimmed)) state = "in";
        return line;
      }
      if (trimmed.startsWith("|")) {
        state = "table";
        return line;
      }
      if (state === "table") {
        state = "done";
        return line;
      }
      if (sectionRe.test(v)) {
        state = "before";
        return line;
      }
      return indentedHeadingRe.test(line)
        ? line.replace(
            indentedHeadingRe,
            (_, sp: string, hashes: string, ws: string) => sp + "x".repeat(hashes.length) + ws,
          )
        : line;
    })
    .join("\n");
}

export function extractPlanRepo(text: string): string | undefined {
  const vis = visibleLines(text);
  const start = vis.findIndex((line) => currentRe.test(line));
  const next = start === -1 ? -1 : vis.findIndex((line, i) => i > start && sectionRe.test(line));
  const rawLast = scanRepoValues(
    start === -1 ? vis : vis.slice(0, next === -1 ? vis.length : next),
  ).at(-1);
  if (rawLast === undefined) return undefined;
  let a = 0;
  let b = rawLast.length;
  while (a < b && rawLast[a] === "`") a += 1;
  while (b > a && rawLast[b - 1] === "`") b -= 1;
  const last = rawLast.slice(a, b);
  if (!forgeRepoRe.test(last)) return undefined;
  const repoName = last.split("/")[1];
  return repoName !== "." && repoName !== ".." ? last.toLowerCase() : undefined;
}

function repoRef(repo: string, number: string, raw: string): NormalizedRef {
  const low = repo.toLowerCase();
  return { kind: "repo_number", repo: low, number, key: `${low}#${number}`, raw };
}

function trimNoBom(value: string): string {
  return value.replace(trimStartNoBomRe, "").replace(trimEndNoBomRe, "");
}

function stripTrailingPunct(value: string): string {
  let end = value.length;
  while (end > 0 && ".,;:)]}>".includes(value[end - 1] ?? "")) end -= 1;
  return value.slice(0, end);
}

export function decodeCellNoBom(raw: string): string {
  return trimNoBom(raw).split(cellEscapeRe).join("");
}

export function validateItemMarkersNoBom(text: string): void {
  const vis = visibleLines(text);
  for (let i = 0; i < vis.length; i += 1) {
    const line = vis[i] ?? "";
    if (!markerPrefixRe.test(line)) continue;
    const stripped = trimNoBom(line);
    if (stripped !== "<!-- orch:items:start -->" && stripped !== "<!-- orch:items:end -->") {
      throw new Error(`Invalid Items table: malformed marker on line ${i + 1}`);
    }
  }
}

export function validateSingleCurrentState(text: string): void {
  let count = 0;
  for (const line of visibleLines(text)) {
    const m = headingRe.exec(line);
    if (m?.[2] !== undefined && currentStateTitleRe.test(m[2])) {
      count += 1;
      if (count > 1) throw new Error("Invalid Items table: multiple Current state sections");
    }
  }
}

export function extractLinkDefs(text: string): Map<string, string> {
  const lines = visibleLines(text);
  const defs = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m = linkDefRe.exec(line);
    if (m?.[1] !== undefined) {
      const norm = normalizeLinkLabel(m[1]);
      const dest = m[2] ?? m[3];
      if (norm && dest !== undefined && !defs.has(norm)) defs.set(norm, dest);
      continue;
    }
    const mh = linkDefHeadRe.exec(line);
    const nextLine = lines[i + 1];
    if (mh?.[1] !== undefined && nextLine !== undefined) {
      const md = linkDefDestRe.exec(nextLine);
      const dest = md?.[1] ?? md?.[2];
      const norm = normalizeLinkLabel(mh[1]);
      if (norm && dest !== undefined && !defs.has(norm)) defs.set(norm, dest);
      if (md !== null) i += 1;
    }
  }
  return defs;
}

function normalizeMdLinkQuery(trimmed: string): NormalizedRef | undefined | false {
  if (!trimmed.startsWith("[")) return false;
  const closeB = matchBrackets(trimmed).pairs.get(0);
  if (closeB === undefined || closeB + 1 >= trimmed.length || trimmed[closeB + 1] !== "(") {
    return false;
  }
  const link = scanMdLink(trimmed, 0, closeB, initScanMemo(trimmed));
  if (
    !link.consumed ||
    link.dest === undefined ||
    stripTrailingPunct(trimmed.slice(link.end)) !== ""
  ) {
    return false;
  }
  const parsed = parseGitHubUrl(link.dest, false);
  if (parsed?.kind === "issue" || parsed?.kind === "repo_num") {
    return repoRef(parsed.repo, parsed.number, link.dest);
  }
  return link.dest
    ? {
        kind: "literal",
        value: link.dest.toLowerCase(),
        key: link.dest.toLowerCase(),
        raw: link.dest,
      }
    : undefined;
}

function normalizeRef(input: string): NormalizedRef | undefined {
  const trimmed = trimNoBom(input);
  const md = normalizeMdLinkQuery(trimmed);
  if (md !== false) return md;
  const raw = looksLikeUrlAt(trimmed, 0, trimmed.length).ok
    ? stripUrlPunct(trimmed)
    : stripTrailingPunct(trimmed);
  if (!raw || raw === "-" || raw === "—") return undefined;
  const parsed = parseGitHubUrl(raw, false);
  if (parsed?.kind === "issue" || parsed?.kind === "repo_num") {
    return repoRef(parsed.repo, parsed.number, raw);
  }
  const r = repoNumRe.exec(raw);
  if (r?.[1] !== undefined && r[2] !== undefined) return repoRef(r[1], r[2], raw);
  const p = prNumRe.exec(raw) ?? hashNumRe.exec(raw);
  if (p?.[1] !== undefined) return { kind: "number", number: p[1], key: `#${p[1]}`, raw };
  const value = raw.toLowerCase();
  return { kind: "literal", value, key: value, raw };
}

function consume(
  text: string,
  pattern: RegExp,
  toRef: (m: RegExpExecArray) => NormalizedRef | undefined,
  out: NormalizedRef[],
): string {
  let rem = text;
  for (let m = pattern.exec(rem); m !== null; m = pattern.exec(rem)) {
    const ref = toRef(m);
    if (ref !== undefined) out.push(ref);
    rem = rem.slice(0, m.index) + " " + rem.slice(m.index + m[0].length);
  }
  return rem;
}

function extractRefs(prIssue: string, linkDefs?: ReadonlyMap<string, string>): NormalizedRef[] {
  const scanned: ScannedLinkRef[] = [];
  const afterUrls = scanLinksAndUrls(prIssue, scanned, linkDefs);
  const out: NormalizedRef[] = scanned.map((s) => repoRef(s.repo, s.number, s.raw));
  const rem = consume(
    afterUrls,
    repoSpacedRe,
    (m) => (m[1] !== undefined && m[2] !== undefined ? repoRef(m[1], m[2], m[0]) : undefined),
    out,
  );
  for (const part of rem.split(sepRe)) {
    const ref = normalizeRef(part);
    if (ref !== undefined) out.push(ref);
  }
  return out;
}

function refsMatch(q: NormalizedRef, c: NormalizedRef, defaultRepo?: string): boolean {
  const low = defaultRepo === undefined ? undefined : trimNoBom(defaultRepo).toLowerCase();
  const repo = low !== undefined && low.length > 0 ? low : undefined;
  if (q.kind === "repo_number") {
    return c.kind === "repo_number"
      ? q.repo === c.repo && q.number === c.number
      : c.kind === "number" && repo !== undefined && q.repo === repo && q.number === c.number;
  }
  if (q.kind === "number") {
    return c.kind === "number"
      ? q.number === c.number
      : c.kind === "repo_number" &&
          q.number === c.number &&
          (repo === undefined || c.repo === repo);
  }
  return c.kind === "literal" && q.value === c.value;
}

export function lookupByRef(
  state: PlanState,
  ref: string,
  order: readonly string[] = Object.keys(state),
  defaultRepo?: string,
  linkDefs?: ReadonlyMap<string, string>,
): { ref: string; normalized: NormalizedRef | undefined; matches: LookupMatch[] } {
  const normalized = normalizeRef(ref);
  if (normalized === undefined) return { ref, normalized: undefined, matches: [] };
  const ids = [...new Set([...order, ...Object.keys(state)])].filter((id) =>
    Object.hasOwn(state, id),
  );
  const matches: LookupMatch[] = [];
  for (const id of ids) {
    const item = state[id];
    if (!item) continue;
    const prIssue = trimNoBom(item.fields.prIssue?.value ?? "");
    let hit = extractRefs(prIssue, linkDefs).find((c) =>
      refsMatch(normalized, c, defaultRepo),
    )?.raw;
    if (hit === undefined && normalized.kind === "literal" && id.toLowerCase() === normalized.value)
      hit = id;
    if (hit !== undefined) {
      matches.push({
        id,
        state: item.fields.state?.value.trim() ?? "",
        title: item.fields.item?.value.trim() ?? "",
        prIssue,
        matchedRef: hit,
        item,
      });
    }
  }
  return { ref, normalized, matches };
}
