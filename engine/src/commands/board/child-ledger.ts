// Child health over the ledger: the window's rows, streamed; anything not modelled defers.
import { readFileSync } from "node:fs";

import { parseEntryLine, retention } from "../../host/ledger.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoAliases } from "../landing/identity.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { escalationThreshold } from "../review/round-inputs.ts";
import type { planRefs, Ref } from "./child-plans.ts";
import { ledgerKey } from "./child-refs.ts";
import { rememberRound, reviewCaps } from "./child-rounds.ts";

const TOKEN = "[a-z0-9][a-z0-9._/-]{0,159}";
const SIGNATURE = pythonRegex(String.raw`^${TOKEN}:${TOKEN}:${TOKEN}\Z`);
const EVENTS = ["friction", "review-cap", "review-round", "escalate"];

/** `dir` holds the ledger; `root` is the checkout whose policy sets the review options. */
export type Evidence = {
  now: string;
  dir: string;
  assetsFile: string;
  root: string;
  full: boolean;
};

type Line = { pos: number; text: string; row: Record<string, unknown>; ref: Ref; key: string };

function count({ pos, text, row, ref, key }: Line, threshold: () => number): void {
  const { child, closed, parked, landed } = ref;
  const { event, signature } = row;
  if (event === "friction" && typeof signature === "string" && SIGNATURE.test(signature)) {
    const seen = child.frictions.get(signature) ?? new Set();
    child.frictions.set(signature, seen.add(key));
  } else if (event === "review-cap" && !landed) {
    if (closed || parked || row.decision === "close-and-redesign") child.caps.add(key);
  } else if (event === "review-round") {
    const rounds = child.rounds.get(key) ?? new Map();
    child.rounds.set(key, rounds);
    rememberRound(rounds, pos, text);
  } else if (event === "escalate" && !closed) {
    const { cause, findings } = row;
    const counted = typeof findings === "number" && Number.isInteger(findings);
    if (cause === "rework" || cause === "status" || (counted && findings >= threshold())) {
      child.escalated.add(key);
      child.escalations++;
    }
  }
}

function addCaps(found: Found, outcome: ReturnType<typeof reviewCaps>): void {
  for (const child of found.children)
    for (const [key, rounds] of Array.from(child.rounds)) {
      const { atCap, redesign } = outcome(rounds);
      const eligible = (found.indexed.get(key) ?? []).filter(
        (ref) => ref.child === child && !ref.landed,
      );
      const held = atCap && eligible.some((ref) => ref.closed || ref.parked);
      if (eligible.length > 0 && (redesign || held)) child.caps.add(key);
    }
}

type Found = ReturnType<typeof planRefs>;

export function readLedger(
  found: Found,
  assets: AssetsView | undefined,
  evidence: Evidence,
  recent: (ts: unknown) => boolean,
): void {
  const map = assets?.raw ?? new Map();
  const text = assets === undefined ? "" : readFileSync(evidence.assetsFile, "utf8");
  const aliases = repoAliases(map);
  let threshold: number | undefined;
  const limit = () => (threshold ??= escalationThreshold({ map, text }));
  const keep = retention();
  const ledger = `${evidence.dir}/ledger.jsonl`;
  for (const { pos, text: read } of ledgerLines(ledger, { events: EVENTS, stable: true })) {
    // `json.loads` of bytes drops a byte order mark.
    const line = read.startsWith("\ufeff") ? read.slice(1) : read;
    const row = parseEntryLine(line, "skipMalformed");
    if (row === undefined || !EVENTS.includes(row.event as string) || !recent(row.ts)) continue;
    const key = ledgerKey(row, aliases, found.repos);
    const refs = key === undefined ? undefined : found.indexed.get(key);
    if (key === undefined || refs === undefined) continue;
    if (row.event === "review-round") keep(line.length);
    for (const ref of refs) count({ pos, text: line, row, ref, key }, limit);
  }
  addCaps(found, reviewCaps({ map, text }, evidence.root));
}
