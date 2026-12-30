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

type GuideEntry = { key: string; markdown: string };
type TopicEntry = { key: string; topics: string[]; guides: Map<string, GuideEntry> };
const maxCachedDirs = 16;
const maxCachedGuides = 64;
const topicCache = new Map<string, TopicEntry>();

function statKey(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function cachedDir(dir: string): TopicEntry | undefined {
  const key = statKey(dir);
  const existing = topicCache.get(dir);
  if (key !== undefined && existing?.key === key) return existing;
  const topics = readdirSync(dir)
    .filter((file) => file.endsWith(suffix) && !file.startsWith("changelog"))
    .map((file) => file.slice(0, -suffix.length))
    .sort();
  if (key === undefined) {
    topicCache.delete(dir);
    return undefined;
  }
  const guides = existing?.guides ?? new Map<string, GuideEntry>();
  if (existing !== undefined) {
    const allowed = new Set(topics);
    for (const name of guides.keys()) if (!allowed.has(name)) guides.delete(name);
  } else if (topicCache.size >= maxCachedDirs) {
    const oldest = topicCache.keys().next().value;
    if (oldest !== undefined) topicCache.delete(oldest);
  }
  const entry: TopicEntry = { key, topics, guides };
  topicCache.set(dir, entry);
  return entry;
}

function listedTopics(dir: string): string[] {
  const entry = cachedDir(dir);
  if (entry !== undefined) return entry.topics;
  return readdirSync(dir)
    .filter((file) => file.endsWith(suffix) && !file.startsWith("changelog"))
    .map((file) => file.slice(0, -suffix.length))
    .sort();
}

export const guideTopics = (dir = root): string[] => listedTopics(dir).slice();

export function readGuide(topic: string, card?: string, dir = root): string {
  const entry = cachedDir(dir);
  const topics = entry !== undefined ? entry.topics : listedTopics(dir);
  if (!topics.includes(topic))
    throw new ToolInputError(`action: pass topic as one of ${topics.join(", ")}`);
  const file = join(dir, topic + suffix);
  const key = statKey(file);
  let markdown: string;
  if (key === undefined) {
    entry?.guides.delete(topic);
    // Keep base readFileSync error (e.g. ENOENT on a dangling symlink) for listed topics.
    markdown = readFileSync(file, "utf8");
  } else {
    const existing = entry?.guides.get(topic);
    if (existing?.key === key) {
      markdown = existing.markdown;
    } else {
      markdown = readFileSync(file, "utf8");
      if (entry !== undefined) {
        if (!entry.guides.has(topic) && entry.guides.size >= maxCachedGuides) {
          const oldest = entry.guides.keys().next().value;
          if (oldest !== undefined) entry.guides.delete(oldest);
        }
        entry.guides.set(topic, { key, markdown });
      }
    }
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
