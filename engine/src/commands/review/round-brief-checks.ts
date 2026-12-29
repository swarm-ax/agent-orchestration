import { shown } from "../../supervision/text.ts";
import { nodeGhContext } from "../landing/entry-p9a.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { passedGithubChecks, pyDumps } from "../landing/forge/entry.ts";
import type { NodeRoundOptions } from "./node-round-ports.ts";
import { pythonRegex } from "./round-adapters.ts";

export function briefChecks(
  ctx: Pick<NodeRoundOptions, "cwd" | "env">,
  ref: string,
  head: string,
): string[] {
  const item = parseForgeItem(ref);
  let unavailable: string | null = `non-GitHub PR ref ${shown(ref, 120)}`;
  if (
    item?.repo.startsWith("github.com/") === true &&
    pythonRegex("^[0-9]+\\Z").test(item.itemId)
  ) {
    const [checks, problem] = passedGithubChecks(nodeGhContext(ctx), item, head);
    if (problem === null)
      return [
        "passed CI checks: " + "[" + checks.map((name) => pyDumps(name)).join(", ") + "]",
        "action: include the reviewed head, passed CI checks, and the suite setting in the reviewer brief",
      ];
    unavailable = problem;
  }
  return [
    `advisory: CI read unavailable (${unavailable})`,
    "action: have the reviewer run the suites in VERIFICATION; include the reviewed head in the brief",
  ];
}
