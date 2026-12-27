// The child plans of `summarize` (orch_child_health.py): item counts and the forge items named.
import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { forgeRepo } from "../plans/plan-fields.ts";
import { stateKind, type Plan, type StatePrefixes } from "./board-plans.ts";
import { rowRefs } from "./child-refs.ts";
import type { Rounds } from "./child-rounds.ts";

const HECHO = pythonRegex(String.raw`^hecho(?:\W|$)`, "u");
const PARKED = pythonRegex(String.raw`^bloqueado(?:\W|$)`, "u");
const LANDED = pythonRegex(String.raw`^(?:merged|landed)(?:\W|$)`, "u");
const BATCH = 100;

export type Child = {
  plan: string;
  thread: string;
  done: number;
  open: number;
  caps: Set<string>;
  escalated: Set<string>;
  escalations: number;
  frictions: Map<string, Set<string>>;
  rounds: Map<string, Rounds>;
};
export type Ref = { child: Child; closed: boolean; parked: boolean; landed: boolean };

export function isDone(state: string, folded: StatePrefixes | undefined): boolean {
  return stateKind(state, folded) === "done" || HECHO.test(strip(state.toLowerCase()));
}

export function planRefs(
  plans: readonly Plan[],
  raw: AssetsView["raw"] | undefined,
  folded: StatePrefixes | undefined,
  recent: (ts: unknown) => boolean,
): { children: Child[]; indexed: Map<string, Ref[]>; repos: Set<string> } {
  const read = (key: string) => (raw === undefined ? undefined : preference(raw, `board.${key}`));
  const named = read("default_repo");
  const batch = read("forge_batch_size") === undefined ? BATCH : undefined;
  const fallback = typeof named === "string" ? forgeRepo(named) : undefined;
  const children: Child[] = [];
  const indexed = new Map<string, Ref[]>();
  const repos = new Set<string>();
  for (const plan of plans) {
    const child: Child = {
      plan: plan.slug,
      thread: plan.owner ?? "",
      done: 0,
      open: 0,
      caps: new Set(),
      escalated: new Set(),
      escalations: 0,
      frictions: new Map(),
      rounds: new Map(),
    };
    children.push(child);
    const refs = new Map<string, Ref>();
    for (const row of plan.rows ?? []) {
      const kind = stateKind(row.state, folded);
      const spanish = strip(row.state.toLowerCase());
      const closed = isDone(row.state, folded);
      const parked = kind === "blocked" || PARKED.test(spanish);
      const landed = LANDED.test(spanish);
      if (closed && recent(row.updated)) child.done++;
      if (!closed) child.open++;
      for (const key of rowRefs(row.ref, row.state, plan.repo ?? fallback, batch)) {
        const old = refs.get(key) ?? { child, closed: true, parked: false, landed: false };
        refs.set(key, {
          child,
          closed: old.closed && closed,
          parked: old.parked || parked,
          landed: old.landed || landed,
        });
      }
    }
    for (const [key, ref] of Array.from(refs)) {
      indexed.set(key, [...(indexed.get(key) ?? []), ref]);
      repos.add(key.slice(0, key.lastIndexOf("#")));
    }
  }
  return { children, indexed, repos };
}
