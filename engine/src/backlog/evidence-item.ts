import type { PriorityConfig } from "./config.ts";
import type { IssueKey, Row } from "./identity.ts";
import type { ScoreItem } from "./score.ts";
import { ageMicros } from "./timestamp.ts";

export type Review = [stamp: number, line: number, recent: boolean, full: boolean];
export const levels = ["", "low", "medium", "high"];
const priorities = ["", "P3", "P2", "P1", "P0"];
export const label = (value: unknown): string => (typeof value === "string" ? value : "");

export function metadata(item: ScoreItem, row: Row, effort = true): void {
  item.priority = Math.max(item.priority, priorities.indexOf(label(row.severity)));
  if (effort) item.effort = Math.max(item.effort, levels.indexOf(label(row.effort)));
  item.risk = Math.max(item.risk, levels.indexOf(label(row.risk)));
}

export class Decay {
  occurrences = 0;
  recurrence = 0;
  windowCount = 0;
  lastSeen: number | null = null;
  readonly closedRef: string;
  constructor(ref = "") {
    this.closedRef = ref;
  }
}

export class Item extends Decay implements ScoreItem {
  readonly ref: IssueKey;
  staleState: string;
  qualified = "";
  opened: number | null = null;
  lastSeenSource = "";
  issueReach = "";
  signatures = new Set<string>();
  seenRepos = new Set<string>();
  seenThreads = new Set<string>();
  blockedContexts = new Set<string>();
  contexts = new Map<string, Map<string | number, Review>>();
  config?: PriorityConfig;
  scope: string[] = [];
  planReady: boolean[] = [];
  repos = 0;
  threads = 0;
  blocked = 0;
  owners = 0;
  reviews: Review[][] = [];
  dispatched = false;
  ownerHeld = false;
  escalation = 0;
  priority = 0;
  effort = 0;
  risk = 0;
  filedPriority = "";
  byDesign = false;
  structuralAdded = false;
  skillReach = 0;

  constructor(ref: IssueKey, staleState: string) {
    super();
    this.ref = ref;
    this.staleState = staleState;
  }

  collectCounts(): Item {
    this.repos = this.seenRepos.size;
    this.threads = this.seenThreads.size;
    this.blocked = this.blockedContexts.size;
    this.owners = Number(this.ownerHeld);
    this.reviews = [...this.contexts.values()].map((runs) => [...runs.values()]);
    return this;
  }
}

export function ageDays(now: number, stamp: number): number {
  return ageMicros(now, stamp) / 1e6 / 86_400;
}

export function countOccurrence(
  decay: Decay,
  stamp: number,
  age: number,
  halfLife: number,
  window: number,
): void {
  decay.occurrences++;
  decay.recurrence += 2 ** (-age / halfLife);
  if (age <= window) decay.windowCount++;
  decay.lastSeen = Math.max(decay.lastSeen ?? stamp, stamp);
}
