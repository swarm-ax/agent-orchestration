import { pythonRegex } from "../parity/regex.ts";
import type { PlanItem, PlanState } from "./crdt.ts";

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
const urlRe = pythonRegex(
  String.raw`^https?://(?:www\.)?github\.com/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$`,
  "i",
);
const repoNumRe = pythonRegex(
  String.raw`^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)${endBound}$`,
  "u",
);
const prNumRe = pythonRegex(String.raw`^pr[-#\s]?([0-9]+)${endBound}$`, "iu");
const hashNumRe = pythonRegex(String.raw`^#([0-9]+)${endBound}$`, "u");
const sepRe = pythonRegex(String.raw`[,;\s]+`);
const mdLinkRe = pythonRegex(
  String.raw`\[[^\]]*\]\(([a-z][a-z0-9+.-]*://(?:[^()\s]+|\([^()\s]*\))+)\)`,
  "i",
);
const fullMdLinkRe = pythonRegex(String.raw`^\[[^\]]*\]\((https?://[^)\s]+)\)[.,;:]*$`, "i");
const outerUrlRe = pythonRegex(
  String.raw`(?<![\w./:@-])(?:[a-z][a-z0-9+.-]*://[^\s<>]+|[a-z0-9.-]+\.[a-z]{2,}(?::[0-9]+)?/[^\s<>]+)`,
  "i",
);
const ghRepoRefRe = pythonRegex(
  String.raw`^(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)(?:#([0-9]+))?$`,
  "i",
);
const trailingNumRe = pythonRegex(String.raw`^\s+#([0-9]+)`, "u");
const validEndRe = pythonRegex(String.raw`^${endBound}`, "u");
const repoSpacedRe = pythonRegex(
  String.raw`(?<![\w./:@-])([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)\s*#([0-9]+)${endBound}`,
  "u",
);
const pairOpen: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const markerPrefixRe = pythonRegex(String.raw`<!--\s*orch:items\b`);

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

const indentedHeadingRe = pythonRegex(String.raw`^( +)(#{1,6})([ \t]+)`);
const cellEscapeRe = pythonRegex(String.raw`\\([\\|])`);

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

const trimStartNoBomRe = pythonRegex(String.raw`^(?:(?!\ufeff)\s)+`, "u");
const trimEndNoBomRe = pythonRegex(String.raw`(?:(?!\ufeff)\s)+$`, "u");

function trimNoBom(value: string): string {
  return value.replace(trimStartNoBomRe, "").replace(trimEndNoBomRe, "");
}

function stripTrailingPunct(value: string): string {
  let end = value.length;
  while (end > 0 && ".,;:)]}>".includes(value[end - 1] ?? "")) end -= 1;
  return value.slice(0, end);
}

function stripUrlPunct(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1] ?? "";
    const open = pairOpen[ch];
    const head = raw.slice(0, end);
    if (
      ".,;:>".includes(ch) ||
      (open !== undefined && head.split(ch).length > head.split(open).length)
    ) {
      end -= 1;
    } else break;
  }
  return raw.slice(0, end);
}

function matchTrailingNum(text: string, offset: number): { num: string; end: number } | undefined {
  const t = trailingNumRe.exec(text.slice(offset));
  if (t?.[1] === undefined) return undefined;
  const end = offset + t[0].length;
  return validEndRe.test(text.slice(end)) ? { num: t[1], end } : undefined;
}

function consumeOuterUrls(text: string, out: NormalizedRef[]): string {
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    const m = outerUrlRe.exec(text.slice(pos));
    if (m === null) break;
    const start = pos + m.index;
    const rawTok = m[0];
    const matchEnd = start + rawTok.length;
    parts.push(text.slice(pos, start));
    const tok = stripUrlPunct(rawTok);
    const tokEnd = start + tok.length;
    const hadPunct = tok.length < rawTok.length;
    let consumedEnd = hadPunct ? tokEnd : matchEnd;
    const u = urlRe.exec(tok);
    if (u?.[1] !== undefined && u[2] !== undefined) {
      out.push(repoRef(u[1], u[2], tok));
    } else {
      const g = ghRepoRefRe.exec(tok);
      const trailing = hadPunct ? undefined : matchTrailingNum(text, matchEnd);
      if (g?.[1] !== undefined) {
        if (g[2] !== undefined) {
          if (validEndRe.test(text.slice(tokEnd))) out.push(repoRef(g[1], g[2], tok));
        } else if (trailing !== undefined) {
          consumedEnd = trailing.end;
          out.push(repoRef(g[1], trailing.num, text.slice(start, consumedEnd)));
        }
      } else if (trailing !== undefined) {
        consumedEnd = trailing.end;
      }
    }
    parts.push(" ");
    pos = consumedEnd;
  }
  parts.push(text.slice(pos));
  return parts.join("");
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

function normalizeRef(input: string): NormalizedRef | undefined {
  const trimmed = trimNoBom(input);
  const base = fullMdLinkRe.exec(trimmed)?.[1] ?? trimmed;
  const raw = stripTrailingPunct(base);
  if (!raw || raw === "-" || raw === "—") return undefined;
  const url = urlRe.exec(raw);
  if (url?.[1] !== undefined && url[2] !== undefined) return repoRef(url[1], url[2], raw);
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

function extractRefs(prIssue: string): NormalizedRef[] {
  const out: NormalizedRef[] = [];
  const toRepo = (m: RegExpExecArray) =>
    m[1] !== undefined && m[2] !== undefined ? repoRef(m[1], m[2], m[0]) : undefined;
  let rem = consume(
    prIssue,
    mdLinkRe,
    (m) => {
      const raw = m[1];
      return raw !== undefined && urlRe.test(stripUrlPunct(raw)) ? normalizeRef(raw) : undefined;
    },
    out,
  );
  rem = consumeOuterUrls(rem, out);
  rem = consume(rem, repoSpacedRe, toRepo, out);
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
    let hit = extractRefs(prIssue).find((c) => refsMatch(normalized, c, defaultRepo))?.raw;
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
