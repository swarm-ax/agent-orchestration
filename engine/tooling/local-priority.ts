import { getPriority, setPriority } from "node:os";

export { availableParallelism } from "node:os";

type Priority = {
  getPriority(): number;
  setPriority(pid: number, value: number): void;
};

export function lowerPriorityLocally(
  ci = process.env["CI"],
  priority: Priority = { getPriority, setPriority },
): void {
  if ((ci ?? "") !== "") return;
  try {
    priority.setPriority(0, Math.max(10, priority.getPriority()));
  } catch {
    // Priority changes may be unavailable in the host environment.
  }
}

export function localWorkerCap(workers: number, explicit?: number, ci = process.env["CI"]): number {
  return explicit ?? ((ci ?? "") === "" ? Math.min(workers, 2) : workers);
}
