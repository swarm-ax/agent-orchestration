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
const maxCachedDirs = 16;
const topicCache = new Map<string, TopicEntry>();

function dirKey(dir: string): string | undefined {
  const stat = statSync(dir, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function listedTopics(dir: string): string[] {
  const key = dirKey(dir);
  const existing = topicCache.get(dir);
  if (key !== undefined && existing?.key === key) return existing.topics;
  const topics = readdirSync(dir)
    .filter((file) => file.endsWith(suffix) && !file.startsWith("changelog"))
    .map((file) => file.slice(0, -suffix.length))
    .sort();
  if (key !== undefined) {
    if (!topicCache.has(dir) && topicCache.size >= maxCachedDirs) {
      const oldest = topicCache.keys().next().value;
      if (oldest !== undefined) topicCache.delete(oldest);
    }
    topicCache.set(dir, { key, topics });
  } else {
    topicCache.delete(dir);
  }
  return topics;
}

export const guideTopics = (dir = root): string[] => listedTopics(dir).slice();

export function readGuide(topic: string, card?: string, dir = root): string {
  const topics = listedTopics(dir);
  if (!topics.includes(topic))
    throw new ToolInputError(`action: pass topic as one of ${topics.join(", ")}`);
  const markdown = readFileSync(join(dir, topic + suffix), "utf8");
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
