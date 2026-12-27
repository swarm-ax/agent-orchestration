import { pythonRegex } from "../parity/regex.ts";
import { assertNonNegativeInt, assertPositiveInt } from "../state-store/entry.ts";
import { isTerminal, splitIds } from "./crdt.ts";
import type { PlanItem, PlanState } from "./crdt.ts";
import { needsOwner } from "./graph.ts";

export function planCompaction(
  state: PlanState,
  terminal = isTerminal,
): {
  hot: PlanState;
  archiveCount: number;
  archiveJsonl: string;
} {
  const ids = Object.keys(state).sort();
  const keep = new Set(ids.filter((id) => !terminal(state[id]?.fields.state?.value ?? "")));
  for (const id of keep) {
    for (const dependency of splitIds(state[id]?.fields.after?.value ?? "")) {
      if (Object.hasOwn(state, dependency)) keep.add(dependency);
    }
  }
  const archived = ids.filter((id) => !keep.has(id));
  return {
    hot: Object.fromEntries(Object.entries(state).filter(([id]) => keep.has(id))),
    archiveCount: archived.length,
    archiveJsonl: archived.map((id) => JSON.stringify({ id, item: state[id] }) + "\n").join(""),
  };
}

const blocked = pythonRegex(String.raw`^(?:blocked|bloqueado|needs.owner)\b`, "i");
const active = pythonRegex(String.raw`^(?:in.progress|en curso|running)\b`, "i");

function priority(item: PlanItem): number {
  const state = item.fields.state?.value.trim() ?? "";
  if (needsOwner(item) || blocked.test(state)) return 0;
  if (active.test(state)) return 1;
  return isTerminal(state) ? 3 : 2;
}

export function buildHandoffCapsule(
  state: PlanState,
  { maxBytes = 1536, archiveCount = 0 } = {},
): string {
  assertNonNegativeInt(maxBytes, "maxBytes");
  assertNonNegativeInt(archiveCount, "archiveCount");
  const entries = Object.keys(state)
    .sort()
    .flatMap((id) => {
      const item = state[id];
      return item ? [{ id, item, rank: priority(item) }] : [];
    })
    .sort((a, b) => a.rank - b.rank);
  const footer = (remaining: number) => `Remaining: ${remaining}; archived: ${archiveCount}`;
  const reserved = Buffer.byteLength(footer(entries.length));
  if (reserved > maxBytes)
    throw new RangeError(`maxBytes must allow ${reserved} bytes for the counts`);
  let result = "";
  let included = 0;
  let available = maxBytes - reserved;
  for (const entry of entries) {
    const {
      id,
      item: { fields },
    } = entry;
    const line =
      `${id} [${fields.state?.value ?? ""}] ${fields.item?.value ?? ""} ${fields.needsOwner?.value ?? ""} ${fields.prIssue?.value ?? ""} ${fields.note?.value ?? ""}`
        .trimEnd()
        .split(pythonRegex(String.raw`\s+`))
        .join(" ");
    let next = "";
    for (const ch of line) {
      const bytes = Buffer.byteLength(ch);
      if (available <= bytes) break;
      next += ch;
      available -= bytes;
    }
    if (!next) break;
    result += next + "\n";
    available -= 1;
    included += 1;
    if (next !== line) break;
  }
  return result + footer(entries.length - included);
}

export function evaluateContextKnee(
  inputTokens: number,
  kneeTokens = 180_000,
): {
  inputTokens: number;
  kneeTokens: number;
  adviseHandoff: boolean;
} {
  assertNonNegativeInt(inputTokens, "inputTokens");
  assertPositiveInt(kneeTokens, "kneeTokens");
  return { inputTokens, kneeTokens, adviseHandoff: inputTokens >= kneeTokens };
}
