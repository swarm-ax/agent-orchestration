import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { compileRuleCards, formatRuleCard, lookupRuleCard } from "../rule-cards/entry.ts";
import { ToolInputError } from "./ops.ts";

const root = fileURLToPath(
  new URL("../../../skills/agent-orchestration/references/", import.meta.url),
);
const suffix = ".md";
export const guideScheme = "orch://guides/";

type TopicEntry = { key: string; topics: string[] };
type GuideEntry = { key: string; markdown: string };
const topicCache = new Map<string, TopicEntry>();
const guideCache = new Map<string, GuideEntry>();

function statKey(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function cachedTopics(dir: string): string[] {
  const key = statKey(dir);
  const existing = topicCache.get(dir);
  if (key !== undefined && existing?.key === key) return existing.topics;
  const topics = readdirSync(dir)
    .filter((file) => file.endsWith(suffix) && !file.startsWith("changelog"))
    .map((file) => file.slice(0, -suffix.length))
    .sort();
  if (key !== undefined) topicCache.set(dir, { key, topics });
  return topics;
}

export const guideTopics = (dir = root): string[] => cachedTopics(dir).slice();

export function readGuide(topic: string, card?: string, dir = root): string {
  const topics = cachedTopics(dir);
  if (!topics.includes(topic))
    throw new ToolInputError(`action: pass topic as one of ${topics.join(", ")}`);
  const file = join(dir, topic + suffix);
  const key = statKey(file);
  if (key === undefined) {
    guideCache.delete(file);
    throw new ToolInputError(`action: pass topic as one of ${cachedTopics(dir).join(", ")}`);
  }
  const existing = guideCache.get(file);
  let markdown: string;
  if (existing?.key === key) {
    markdown = existing.markdown;
  } else {
    markdown = readFileSync(file, "utf8");
    guideCache.set(file, { key, markdown });
  }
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
