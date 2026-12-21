import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { compileRuleCards, formatRuleCard, lookupRuleCard } from "../rule-cards/entry.ts";
import { ToolInputError } from "./ops.ts";

const root = fileURLToPath(
  new URL("../../../skills/agent-orchestration/references/", import.meta.url),
);
const suffix = ".md";
export const guideScheme = "orch://guides/";

export const guideTopics = (): string[] =>
  readdirSync(root)
    .filter((file) => file.endsWith(suffix) && !file.startsWith("changelog"))
    .map((file) => file.slice(0, -suffix.length))
    .sort();

export function readGuide(topic: string, card?: string): string {
  if (!guideTopics().includes(topic))
    throw new ToolInputError(`action: pass topic as one of ${guideTopics().join(", ")}`);
  const markdown = readFileSync(join(root, topic + suffix), "utf8");
  if (card === undefined) return markdown;
  const cards = lookupRuleCard(compileRuleCards([{ file: topic + suffix, markdown }]), {
    topic: card,
  });
  if (cards.length === 0)
    throw new ToolInputError(
      `action: ${topic} has no section named ${card}; omit name for the whole guide`,
    );
  return cards.map(formatRuleCard).join("\n\n");
}
