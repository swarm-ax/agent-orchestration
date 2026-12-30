import { PLAN_LINE_MAX, width } from "../../supervision/text.ts";
import { filingProposal } from "./friction-signal.ts";

export type Proposal = readonly [label: string, closedRef: string | null];

/** `_board_decision`'s last part: the filing proposal, in the room the other parts leave. */
export function withProposal(
  parts: readonly string[],
  proposal: Proposal | null | undefined,
  full: boolean,
): readonly string[] {
  if (proposal === null || proposal === undefined) return parts;
  const used = parts.reduce((sum, part) => sum + width(part) + 2, "action: ".length);
  const text = filingProposal(proposal[0], proposal[1] ?? "", PLAN_LINE_MAX - used, full);
  return text === "" ? parts : [...parts, text];
}
