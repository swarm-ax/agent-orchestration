import { pythonRegex } from "../parity/regex.ts";
import { isTerminal, splitIds } from "./crdt.ts";
import type { PlanItem, PlanState } from "./crdt.ts";
import { computeGraphDepth } from "./graph.ts";

export type OverlapMode = "off" | "advisory" | "hold";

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

export type OverlapGroup = {
  key: string;
  items: string[];
};

export type ReadyItem = {
  id: string;
  title: string;
  state: string;
  depth: number;
  criticalPath: number;
  after: string[];
  prIssue: string;
};

export type PlanPauses = {
  planPaused: boolean;
  items: string[];
  refs: string[];
};

const urlRef = pythonRegex(
  String.raw`^https?://[^/]+/([^/\s]+/[^/\s]+)/(?:pull|issues)/([0-9]+)(?:[/?#].*)?$`,
  "i",
);
const repoNumberRef = pythonRegex(String.raw`^([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)#([0-9]+)$`);
const prNumberRef = pythonRegex(String.raw`^pr[-#\s]?([0-9]+)$`, "i");
const hashNumberRef = pythonRegex(String.raw`^#([0-9]+)$`);
const refSeparator = pythonRegex(String.raw`[,;\s]+`);
const markdownLink = pythonRegex(String.raw`\[[^\]]*\]\((https?://[^)\s]+)\)`);
const fullMarkdownLink = pythonRegex(String.raw`^\[[^\]]*\]\((https?://[^)\s]+)\)[.,;:]*$`);

function stripTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && ".,;:)]}>".includes(raw[end - 1] ?? "")) end -= 1;
  return raw.slice(0, end);
}

export function normalizeRef(input: string): NormalizedRef | undefined {
  const trimmed = input.trim();
  const linked = fullMarkdownLink.exec(trimmed)?.[1];
  const raw = stripTrailingPunctuation(linked ?? trimmed);
  if (!raw || raw === "-" || raw === "—") return undefined;
  const fromUrl = urlRef.exec(raw);
  if (fromUrl?.[1] !== undefined && fromUrl[2] !== undefined) {
    const repo = fromUrl[1].toLowerCase();
    const number = fromUrl[2];
    return { kind: "repo_number", repo, number, key: `${repo}#${number}`, raw };
  }
  const fromRepo = repoNumberRef.exec(raw);
  if (fromRepo?.[1] !== undefined && fromRepo[2] !== undefined) {
    const repo = fromRepo[1].toLowerCase();
    const number = fromRepo[2];
    return { kind: "repo_number", repo, number, key: `${repo}#${number}`, raw };
  }
  const fromPr = prNumberRef.exec(raw);
  if (fromPr?.[1] !== undefined) {
    const number = fromPr[1];
    return { kind: "number", number, key: `#${number}`, raw };
  }
  const fromHash = hashNumberRef.exec(raw);
  if (fromHash?.[1] !== undefined) {
    const number = fromHash[1];
    return { kind: "number", number, key: `#${number}`, raw };
  }
  const value = raw.toLowerCase();
  return { kind: "literal", value, key: value, raw };
}

function extractRefs(prIssue: string): NormalizedRef[] {
  const result: NormalizedRef[] = [];
  let remainder = prIssue;
  for (
    let match = markdownLink.exec(remainder);
    match !== null && match[1] !== undefined;
    match = markdownLink.exec(remainder)
  ) {
    const normalized = normalizeRef(match[1]);
    if (normalized !== undefined) result.push(normalized);
    remainder =
      remainder.slice(0, match.index) + " " + remainder.slice(match.index + match[0].length);
  }
  for (const part of remainder.split(refSeparator)) {
    const normalized = normalizeRef(part);
    if (normalized !== undefined) result.push(normalized);
  }
  return result;
}

const currentStateHeading = pythonRegex(String.raw`^##\s+Current state\s*$`, "i");
const nextSectionHeading = pythonRegex(String.raw`^##\s+\S`);
const repoFieldPattern = pythonRegex(
  String.raw`^(?:[-*]\s+)?(?:\*\*)?(?:repo|forge repo|repository)(?:\*\*)?:\s*(.+)$`,
  "i",
);
const forgeRepoPattern = pythonRegex(String.raw`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`);
const pauseMarkerPrefix = "<!-- orch:paused ";
const pauseMarkerSuffix = " -->";

function currentStateLines(text: string): string[] {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const start = lines.findIndex((line) => currentStateHeading.test(line.trim()));
  if (start === -1) return [];
  const next = lines.findIndex((line, index) => index > start && nextSectionHeading.test(line));
  return lines.slice(start + 1, next === -1 ? lines.length : next);
}

export function extractPlanRepo(text: string): string | undefined {
  let found: string | undefined;
  for (const line of currentStateLines(text)) {
    const match = repoFieldPattern.exec(line.trim());
    if (match?.[1] === undefined) continue;
    const candidate = match[1].trim().replaceAll("`", "").trim();
    if (forgeRepoPattern.test(candidate)) found = candidate.toLowerCase();
  }
  return found;
}

export function extractPlanPauses(text: string): PlanPauses {
  const markers = currentStateLines(text)
    .map((line) => line.trimEnd())
    .filter((line) => line.startsWith(pauseMarkerPrefix));
  if (markers.length === 0) return { planPaused: false, items: [], refs: [] };
  if (markers.length > 1) throw new Error("Multiple orch:paused markers in Current state");
  const line = markers[0] ?? "";
  if (!line.endsWith(pauseMarkerSuffix)) throw new Error("Malformed orch:paused marker");
  const raw = JSON.parse(
    line.slice(pauseMarkerPrefix.length, -pauseMarkerSuffix.length),
  ) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Malformed orch:paused payload");
  }
  let planPaused = false;
  const items: string[] = [];
  const refs: string[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") throw new Error("Malformed orch:paused reason");
    if (key === "plan") planPaused = true;
    else if (key.startsWith("item ")) items.push(key.slice(5));
    else if (key.startsWith("ref ")) refs.push(key.slice(4));
    else throw new Error("Malformed orch:paused key");
  }
  return { planPaused, items, refs };
}

function refsMatch(query: NormalizedRef, candidate: NormalizedRef, defaultRepo?: string): boolean {
  const normalizedRepo = defaultRepo?.trim().toLowerCase();
  const repo =
    normalizedRepo !== undefined && normalizedRepo.length > 0 ? normalizedRepo : undefined;
  if (query.kind === "repo_number") {
    if (candidate.kind === "repo_number")
      return query.repo === candidate.repo && query.number === candidate.number;
    return (
      candidate.kind === "number" &&
      repo !== undefined &&
      query.repo === repo &&
      query.number === candidate.number
    );
  }
  if (query.kind === "number") {
    if (candidate.kind === "number") return query.number === candidate.number;
    return (
      candidate.kind === "repo_number" &&
      query.number === candidate.number &&
      (repo === undefined || candidate.repo === repo)
    );
  }
  return candidate.kind === "literal" && query.value === candidate.value;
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
    const prIssue = item.fields.prIssue?.value.trim() ?? "";
    const candidates = extractRefs(prIssue);
    let hit = candidates.find((candidate) => refsMatch(normalized, candidate, defaultRepo))?.raw;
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

function computeCriticalHeights(state: PlanState, ids: readonly string[]): Map<string, number> {
  const idSet = new Set(ids);
  const openChildren = new Map<string, number>(ids.map((id) => [id, 0]));
  const parents = new Map<string, string[]>(ids.map((id) => [id, []]));
  const isOpen = (id: string): boolean => !isTerminal(state[id]?.fields.state?.value.trim() ?? "");

  for (const id of ids) {
    const item = state[id];
    if (!item) continue;
    const childOpen = isOpen(id);
    for (const dep of new Set(splitIds(item.fields.after?.value ?? ""))) {
      if (!idSet.has(dep)) continue;
      parents.get(id)?.push(dep);
      if (childOpen) openChildren.set(dep, (openChildren.get(dep) ?? 0) + 1);
    }
  }

  const heights = new Map<string, number>(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => (openChildren.get(id) ?? 0) === 0);
  for (const id of queue) {
    const childOpen = isOpen(id);
    const childHeight = heights.get(id) ?? 0;
    for (const parent of parents.get(id) ?? []) {
      if (childOpen) {
        heights.set(parent, Math.max(heights.get(parent) ?? 0, 1 + childHeight));
        const remaining = (openChildren.get(parent) ?? 1) - 1;
        openChildren.set(parent, remaining);
        if (remaining === 0) queue.push(parent);
      }
    }
  }
  return heights;
}

function addToGroup(map: Map<string, Set<string>>, key: string, value: string): void {
  const existing = map.get(key) ?? new Set<string>();
  existing.add(value);
  map.set(key, existing);
}

function collectOpenRefs(
  state: PlanState,
  ids: readonly string[],
): { byKey: Map<string, Set<string>>; repoKeysByNumber: Map<string, Set<string>> } {
  const byKey = new Map<string, Set<string>>();
  const repoKeysByNumber = new Map<string, Set<string>>();
  for (const id of ids) {
    const item = state[id];
    if (!item || isTerminal(item.fields.state?.value.trim() ?? "")) continue;
    for (const ref of extractRefs(item.fields.prIssue?.value ?? "")) {
      addToGroup(byKey, ref.key, id);
      if (ref.kind === "repo_number") addToGroup(repoKeysByNumber, ref.number, ref.key);
    }
  }
  return { byKey, repoKeysByNumber };
}

function mergeQualifiedRefs(
  byKey: Map<string, Set<string>>,
  repoKeysByNumber: Map<string, Set<string>>,
): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  for (const [key, itemIds] of byKey) {
    const bareNumber = hashNumberRef.exec(key)?.[1];
    const qualified = bareNumber === undefined ? undefined : repoKeysByNumber.get(bareNumber);
    const targets = qualified && qualified.size > 0 ? [...qualified] : [key];
    for (const targetKey of targets) {
      for (const id of itemIds) addToGroup(merged, targetKey, id);
    }
  }
  return merged;
}

export function findOverlaps(
  state: PlanState,
  order: readonly string[] = Object.keys(state),
  mode: OverlapMode = "advisory",
): OverlapGroup[] {
  if (mode === "off") return [];
  const ids = [...new Set([...order, ...Object.keys(state)])].filter((id) =>
    Object.hasOwn(state, id),
  );
  const { byKey, repoKeysByNumber } = collectOpenRefs(state, ids);
  const merged = mergeQualifiedRefs(byKey, repoKeysByNumber);
  const rank = new Map(ids.map((id, index) => [id, index]));
  return [...merged.entries()]
    .filter(([, itemIds]) => itemIds.size > 1)
    .map(([key, itemIds]) => ({
      key,
      items: [...itemIds].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0)),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function isItemPaused(
  id: string,
  item: PlanItem,
  pauses: PlanPauses | undefined,
  defaultRepo?: string,
): boolean {
  if (!pauses) return false;
  if (pauses.planPaused) return true;
  if (pauses.items.includes(id)) return true;
  if (pauses.refs.length === 0) return false;
  const itemRefs = extractRefs(item.fields.prIssue?.value.trim() ?? "");
  return pauses.refs.some((pauseRef) => {
    const normalized = normalizeRef(pauseRef);
    if (normalized === undefined) return false;
    return (
      (normalized.kind === "literal" && normalized.value === id.toLowerCase()) ||
      itemRefs.some((candidate) => refsMatch(normalized, candidate, defaultRepo))
    );
  });
}

export function computeReadyPlan(
  state: PlanState,
  order: readonly string[] = Object.keys(state),
  overlapMode: OverlapMode = "advisory",
  pauses?: PlanPauses,
  defaultRepo?: string,
): {
  ready: ReadyItem[];
  paused: string[];
  planPaused: boolean;
  hasCycle: boolean;
  overlapMode: OverlapMode;
  overlaps: OverlapGroup[];
  blockedByOverlap: boolean;
} {
  const ids = [...new Set([...order, ...Object.keys(state)])].filter((id) =>
    Object.hasOwn(state, id),
  );
  const graph = computeGraphDepth(state, ids);
  const heights = computeCriticalHeights(state, ids);
  const originalRank = new Map(graph.ready.map((id, index) => [id, index]));
  const paused: string[] = [];
  const ready = [...graph.ready]
    .sort((a, b) => {
      const byPath = (heights.get(b) ?? 0) - (heights.get(a) ?? 0);
      if (byPath !== 0) return byPath;
      const byDepth = (graph.depth.get(b) ?? 0) - (graph.depth.get(a) ?? 0);
      if (byDepth !== 0) return byDepth;
      return (originalRank.get(a) ?? 0) - (originalRank.get(b) ?? 0);
    })
    .flatMap((id) => {
      const item = state[id];
      if (!item) return [];
      if (isItemPaused(id, item, pauses, defaultRepo)) {
        paused.push(id);
        return [];
      }
      return [
        {
          id,
          title: item.fields.item?.value.trim() ?? "",
          state: item.fields.state?.value.trim() ?? "",
          depth: graph.depth.get(id) ?? 0,
          criticalPath: heights.get(id) ?? 0,
          after: splitIds(item.fields.after?.value ?? ""),
          prIssue: item.fields.prIssue?.value.trim() ?? "",
        },
      ];
    });
  const overlaps = findOverlaps(state, ids, overlapMode);
  return {
    ready,
    paused,
    planPaused: pauses?.planPaused === true,
    hasCycle: graph.hasCycle,
    overlapMode,
    overlaps,
    blockedByOverlap: overlapMode === "hold" && overlaps.length > 0,
  };
}
