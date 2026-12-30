import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const INHERITED =
  /^review evidence: (?:equivalent patch|automatic merge|text-only delta) ([a-f0-9]{40}\.\.[a-f0-9]{40})(?: -> [a-f0-9]{40}\.\.[a-f0-9]{40})?$/gmu;

function inheritedCrossFamily(dir: string, target: string, ranges: Set<string>): boolean {
  const [repo, number] = target.slice("github.com/".length).split("#");
  let cross = false;
  try {
    // Queue planning runs without the engine sources. Load them only for inherited evidence.
    const load = createRequire(import.meta.url);
    const { isDict } = load(
      "../../src/commands/landing/forge/py-json.ts",
    ) as typeof import("../../src/commands/landing/forge/py-json.ts");
    const { reviewEntries } = load(
      "../../src/commands/review/ledger-read.ts",
    ) as typeof import("../../src/commands/review/ledger-read.ts");
    const { assetsPath } = load(
      "../../src/core/assets.ts",
    ) as typeof import("../../src/core/assets.ts");
    const path = resolve(dirname(resolve(dir, assetsPath(process.env, homedir()))), "ledger.jsonl");
    for (const [, row] of reviewEntries(path, { events: ["review-round"], strict: true })) {
      const identity = row.get("ref_identity");
      if (!isDict(identity)) continue;
      const base = row.get("base");
      const head = row.get("head");
      if (
        identity.get("authority") === "github.com" &&
        identity.get("repo_path") === repo &&
        identity.get("kind") === "pr" &&
        identity.get("item_id") === number &&
        typeof base === "string" &&
        typeof head === "string" &&
        ranges.has(`${base}..${head}`) &&
        row.get("role") === "reviewer" &&
        row.get("dirty") === false &&
        row.get("result") === "clean"
      )
        cross ||= row.get("relation") === "cross-family";
    }
  } catch {
    // The successful land-check is authoritative. Missing telemetry is conservative.
    return false;
  }
  return cross;
}

export function counters(
  output: string,
  dir: string,
  target: string,
): { rounds: number; xfam: number } {
  const summary = /^rounds=(0|[1-9]\d{0,8}) xfam=([01])$/mu.exec(output);
  if (summary) return { rounds: Number(summary[1]), xfam: Number(summary[2]) };
  const review = /^review (?:receipt|relation): (cross-family|same-family)\b/mu.exec(output);
  if (review) return { rounds: 1, xfam: Number(review[1] === "cross-family") };
  const ranges = new Set(Array.from(output.matchAll(INHERITED), (match) => match[1] ?? ""));
  if (ranges.size === 0) return { rounds: 0, xfam: 0 };
  // On equivalent ranges orch can approve without a receipt line for the current base.
  // Its range report proves a minimum of one round, while the ledger records the relation.
  return { rounds: 1, xfam: Number(inheritedCrossFamily(dir, target, ranges)) };
}
