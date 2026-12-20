import { pythonRegex } from "../parity/regex.ts";
export const DEFAULT_CARD_MAX_TOKENS = 150;

export type RuleCardSource = { file: string; markdown: string };
export type RuleCardOptions = { maxTokens?: number };
export type RuleCardQuery = { topic: string; harness?: string; branch?: string };

export type RuleCard = RuleCardQuery & {
  id: string;
  source: string;
  heading: string;
  body: string;
  estTokens: number;
  truncated: boolean;
};

type Section = { heading: string; lines: string[] };
type Fence = { marker: string; length: number };

const HEADING = pythonRegex(String.raw`^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$`);
const FENCE = pythonRegex(String.raw`^ {0,3}(\x60{3,}|~{3,})(.*)$`);
const CARD_TAG = pythonRegex(String.raw`<!--\s*orch:card(?=\s|-->)(.*?)-->`, "s");

function closesFence(fence: Fence, run: string, suffix: string): boolean {
  return run.startsWith(fence.marker) && run.length >= fence.length && suffix.trim() === "";
}

export function atxSections(markdown: string, deepestLevel: 2 | 3): Section[] {
  const sections: Section[] = [];
  let section: Section | undefined;
  let fence: Fence | undefined;

  for (const line of markdown.split(pythonRegex(String.raw`\r\n|\n|\r`))) {
    const [, run = "", suffix = ""] = FENCE.exec(line) ?? [];
    if (fence) {
      if (closesFence(fence, run, suffix)) {
        fence = undefined;
      }
      section?.lines.push(line);
      continue;
    }
    if (run && (!run.startsWith("`") || !suffix.includes("`"))) {
      fence = { marker: run.charAt(0), length: run.length };
      section?.lines.push(line);
      continue;
    }

    const [, hashes = "", title = ""] = HEADING.exec(line) ?? [];
    if (!hashes || hashes.length > deepestLevel) {
      section?.lines.push(line);
      continue;
    }
    section = undefined;
    if (hashes.length >= 2) {
      const heading = title.replace(pythonRegex(String.raw`(?:^|[ \t]+)#+$`), "").trim();
      section = { heading, lines: [] };
      sections.push(section);
    }
  }
  return sections;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function characterBudget(maxTokens: number): number {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
    throw new RangeError("maxTokens must be a nonnegative safe integer");
  }
  return maxTokens * 4;
}

function slug(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(pythonRegex(String.raw`[^\p{L}\p{N}]+`))
    .filter(Boolean)
    .join("-");
}

function readTag(text: string, fields: Map<string, string>): string {
  const parts = text.split(CARD_TAG);
  return parts
    .filter((part, index) => {
      if (index % 2 === 0) return true;
      for (const field of part.trim().split(pythonRegex(String.raw`\s+`))) {
        const separator = field.indexOf("=");
        if (separator > 0 && separator < field.length - 1) {
          fields.set(field.slice(0, separator), field.slice(separator + 1));
        }
      }
      return false;
    })
    .join("");
}

function compactBody(body: string, maxChars: number): string {
  if (maxChars === 0) return "";
  let prefix = body.slice(0, maxChars - 1);
  if (!prefix.isWellFormed()) prefix = prefix.slice(0, -1);
  const [, complete] = pythonRegex(String.raw`^(.*(?:\n|[.!?](?=\s)))`, "s").exec(prefix) ?? [];
  if (complete !== undefined) return complete.trimEnd() + "…";
  const end = pythonRegex(String.raw`^\s`).test(body.slice(prefix.length))
    ? -1
    : prefix.search(pythonRegex(String.raw`\s+\S*$`));
  return (end > 0 ? prefix.slice(0, end) : prefix).trimEnd() + "…";
}

function sectionCard(file: string, section: Section, maxChars: number): RuleCard | undefined {
  const fields = new Map<string, string>();
  const heading = readTag(section.heading, fields).trim().toWellFormed();
  let body = section.lines.join("\n").trim().toWellFormed();
  const leadingTags = pythonRegex(String.raw`^(?:<!--\s*orch:card(?=\s|-->).*?-->\s*)+`, "s").exec(
    body,
  );
  if (leadingTags) {
    readTag(leadingTags[0], fields);
    body = body.slice(leadingTags[0].length);
  }
  const topic = slug(fields.get("topic") ?? heading);
  if (!topic || !body) return undefined;

  const harness = fields.get("harness");
  const branch = fields.get("branch");
  const truncated = body.length > maxChars;
  if (truncated) body = compactBody(body, maxChars);
  return {
    id: `${file}#${slug(heading) || topic}`,
    topic,
    ...(harness === undefined ? {} : { harness }),
    ...(branch === undefined ? {} : { branch }),
    source: file,
    heading,
    body,
    estTokens: estimateTokens(body),
    truncated,
  };
}

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function cardOrder(left: RuleCard, right: RuleCard): number {
  return (
    order(left.topic, right.topic) ||
    order(left.harness ?? "", right.harness ?? "") ||
    order(left.branch ?? "", right.branch ?? "") ||
    order(left.id, right.id)
  );
}

export function compileRuleCards(
  sources: readonly RuleCardSource[],
  options: RuleCardOptions = {},
): RuleCard[] {
  const maxChars = characterBudget(options.maxTokens ?? DEFAULT_CARD_MAX_TOKENS);
  const cards: RuleCard[] = [];
  for (const { file, markdown } of sources) {
    for (const section of atxSections(markdown, 3)) {
      const card = sectionCard(file, section, maxChars);
      if (card) cards.push(card);
    }
  }
  cards.sort(
    (left, right) =>
      cardOrder(left, right) ||
      order(left.heading, right.heading) ||
      order(left.body, right.body) ||
      Number(left.truncated) - Number(right.truncated),
  );
  return cards.filter((card, index) => {
    const previous = cards[index - 1];
    return previous === undefined || cardOrder(previous, card) !== 0;
  });
}

function specificity(card: RuleCard): number {
  return (card.harness === undefined ? 0 : 2) + Number(card.branch !== undefined);
}

export function lookupRuleCard(cards: readonly RuleCard[], query: RuleCardQuery): RuleCard[] {
  const topic = slug(query.topic);
  return cards
    .filter(
      (card) =>
        card.topic === topic &&
        (card.harness === undefined || card.harness === query.harness) &&
        (card.branch === undefined || card.branch === query.branch),
    )
    .sort((left, right) => specificity(right) - specificity(left) || cardOrder(left, right));
}

export function formatRuleCard(card: RuleCard): string {
  return card.body ? `[${card.heading}]\n${card.body}` : `[${card.heading}]`;
}
