import { pythonRegex } from "../parity/regex.ts";
import { assertNonNegativeInt, assertNonEmptyText, assertSafeAdd } from "../state-store/entry.ts";

export type Clock = { tsMs: number; counter: number; actorId: string };
type Register = { clock: Clock; value: string };
export const scalarColumns = {
  item: "Item",
  state: "State",
  prIssue: "PR / issue",
  needsOwner: "Needs owner",
  note: "Note",
  after: "After",
  updated: "Updated",
  askedAt: "Asked at",
} as const;
export type Scalar = keyof typeof scalarColumns;
type ThreadAdd = { clock: Clock; thread: string; harness: string };

export type PlanItem = {
  fields: Partial<Record<Scalar, Register>>;
  customColumns: Record<string, Register>;
  threadAdds: Record<string, ThreadAdd>;
  threadRemoves: readonly string[];
  rejectedDecisions: readonly string[];
};

export type PlanState = Record<string, PlanItem>;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareClock(a: Clock, b: Clock): number {
  return a.tsMs - b.tsMs || a.counter - b.counter || compareText(a.actorId, b.actorId);
}

export function nextClock(actorId: string, nowMs: number, ...observed: Clock[]): Clock {
  assertNonEmptyText(actorId, "actorId");
  let tsMs = assertNonNegativeInt(nowMs, "nowMs");
  let counter = -1;
  for (const clock of observed) {
    assertNonNegativeInt(clock.tsMs, "clock.tsMs");
    assertNonNegativeInt(clock.counter, "clock.counter");
    if (clock.tsMs < tsMs) continue;
    counter = clock.tsMs === tsMs ? Math.max(counter, clock.counter) : clock.counter;
    tsMs = clock.tsMs;
  }
  return { tsMs, counter: assertSafeAdd(counter, 1, "clock.counter"), actorId };
}

export function emptyItem(): PlanItem {
  return {
    fields: {},
    customColumns: {},
    threadAdds: {},
    threadRemoves: [],
    rejectedDecisions: [],
  };
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].sort();
}

function latest(a: Register, b: Register): Register {
  return (compareClock(a.clock, b.clock) || compareText(a.value, b.value)) >= 0 ? a : b;
}

function latestAdd(a: ThreadAdd, b: ThreadAdd): ThreadAdd {
  const order = compareClock(a.clock, b.clock) || compareText(a.thread, b.thread);
  return (order || compareText(a.harness, b.harness)) >= 0 ? a : b;
}

function joinMap<T>(
  a: Record<string, T>,
  b: Record<string, T>,
  join: (left: T, right: T) => T,
): Record<string, T> {
  return Object.fromEntries(
    union(Object.keys(a), Object.keys(b)).map((key) => {
      const left = Object.hasOwn(a, key) ? a[key] : undefined;
      const right = Object.hasOwn(b, key) ? b[key] : undefined;
      return [key, left === undefined ? right : right === undefined ? left : join(left, right)];
    }),
  ) as Record<string, T>;
}

function mergeItem(a: PlanItem, b: PlanItem): PlanItem {
  return {
    fields: joinMap(a.fields, b.fields, latest),
    customColumns: joinMap(a.customColumns, b.customColumns, latest),
    threadAdds: joinMap(a.threadAdds, b.threadAdds, latestAdd),
    threadRemoves: union(a.threadRemoves, b.threadRemoves),
    rejectedDecisions: union(a.rejectedDecisions, b.rejectedDecisions),
  };
}

export function mergePlanState(a: PlanState, b: PlanState): PlanState {
  return joinMap(a, b, mergeItem);
}

export function addThread(item: PlanItem, thread: string, harness: string, clock: Clock): PlanItem {
  const tag = JSON.stringify([thread, clock.tsMs, clock.counter, clock.actorId]);
  return {
    ...item,
    threadAdds: joinMap(item.threadAdds, { [tag]: { thread, harness, clock } }, latestAdd),
  };
}

export function removeThread(item: PlanItem, thread: string): PlanItem {
  const tags = Object.entries(item.threadAdds)
    .filter(([, add]) => add.thread === thread)
    .map(([tag]) => tag);
  return { ...item, threadRemoves: union(item.threadRemoves, tags) };
}

export function liveThreads(item: PlanItem): Map<string, string> {
  const removed = new Set(item.threadRemoves);
  const live = new Map<string, ThreadAdd>();
  for (const [tag, add] of Object.entries(item.threadAdds)) {
    if (removed.has(tag)) continue;
    const current = live.get(add.thread);
    live.set(add.thread, current === undefined ? add : latestAdd(current, add));
  }
  return new Map([...live.keys()].sort().map((key) => [key, live.get(key)?.harness ?? ""]));
}

export function splitIds(value: string): string[] {
  return value
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "" && id !== "-" && id !== "—");
}

const terminalState = pythonRegex(String.raw`^(?:done|hecho|finished|landed|merged|closed)\b`, "i");

export function isTerminal(state: string): boolean {
  return terminalState.test(state.trim());
}

export function normalizeRelativePath(path: string): string {
  let offset = 0;
  while (path.startsWith("./", offset)) offset += 2;
  return path.slice(offset);
}
