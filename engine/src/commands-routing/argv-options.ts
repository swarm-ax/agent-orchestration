import { deferNow } from "./types.ts";

export type CommandOptions = {
  ordered: readonly string[];
  visible: readonly string[];
  paths: readonly string[];
};

const words = (text: string): readonly string[] => text.split(" ");

// Exact option registration order, visibility, and path options from `orch_cli.build_parser`.
export const COMMAND_OPTIONS: Readonly<Record<string, CommandOptions>> = {
  select: {
    ordered: words(
      "--help --full --assets --now --catalog --surface-rule --base --head --final-review --repo-dir --run-id --rubric --repo --plan --plans-dir --ledger --role --complexity --risk --coordination --available --override --reason --ui --prefer-family --fallback --below-tier --ref --fail-on-low --implementer --phase --current --paths --exclude-provider --idempotency-key",
    ),
    visible: words(
      "--help --full --assets --catalog --surface-rule --run-id --rubric --role --complexity --risk --coordination --available --override --reason --fallback --below-tier --ref --fail-on-low --implementer --phase --current --paths",
    ),
    paths: words("--assets --catalog --repo-dir --plan --plans-dir --ledger --paths"),
  },
  defer: {
    ordered: words(
      "--help --full --assets --now --catalog --repo --plan --ledger --ref --role --complexity --risk --coordination --available --implementer --ui --prefer-family --below-tier --user-hold --needs --after --on-recovery --pool-busy --pool-cap --idempotency-key",
    ),
    visible: words(
      "--help --full --repo --ref --role --complexity --risk --coordination --available --implementer --ui --prefer-family --below-tier --user-hold --needs --after --on-recovery --pool-busy --pool-cap",
    ),
    paths: words("--assets --catalog --plan --ledger"),
  },
  escalate: {
    ordered: words(
      "--help --full --assets --now --catalog --repo-name --role --ref --current --cause --available --findings --complexity --risk --coordination --implementer --dry-run --run-id --approved --to --ledger --idempotency-key",
    ),
    visible: words(
      "--help --full --assets --now --catalog --repo-name --role --ref --current --cause --available --findings --complexity --risk --coordination --implementer --dry-run --run-id --to --ledger",
    ),
    paths: words("--assets --catalog --ledger"),
  },
};

const asciiSpace = " \t\n\v\f\r\x1c\x1d\x1e\x1f";

export function pyStripAscii(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && asciiSpace.includes(value[start] ?? "")) start++;
  while (end > start && asciiSpace.includes(value[end - 1] ?? "")) end--;
  return value.slice(start, end);
}

/** `difflib.SequenceMatcher(None, a, b)` matching character count without autojunk. */
function matchedChars(a: string, b: string): number {
  let best = 0;
  let [atA, atB] = [0, 0];
  let runs = new Map<number, number>();
  for (let i = 0; i < a.length; i++) {
    const next = new Map<number, number>();
    for (let j = 0; j < b.length; j++) {
      if (a[i] !== b[j]) continue;
      const size = (runs.get(j - 1) ?? 0) + 1;
      next.set(j, size);
      if (size > best) [best, atA, atB] = [size, i - size + 1, j - size + 1];
    }
    runs = next;
  }
  if (best === 0) return 0;
  return (
    best +
    matchedChars(a.slice(0, atA), b.slice(0, atB)) +
    matchedChars(a.slice(atA + best), b.slice(atB + best))
  );
}

export function closeMatches(
  word: string,
  choices: readonly string[],
  limit: number,
  cutoff: number,
): { choice: string; ratio: number }[] {
  // From 200 characters on, CPython's SequenceMatcher discards popular characters.
  if (word.length >= 200) deferNow("invalid choice");
  const scored: { choice: string; ratio: number }[] = [];
  for (const choice of choices) {
    const total = choice.length + word.length;
    const ratio = total === 0 ? 1 : (2 * matchedChars(choice, word)) / total;
    if (ratio >= cutoff) scored.push({ choice, ratio });
  }
  scored.sort(
    (a, b) => b.ratio - a.ratio || (a.choice > b.choice ? -1 : a.choice < b.choice ? 1 : 0),
  );
  return scored.slice(0, limit);
}

export function uniqueCloseChoice(value: string, choices: readonly string[]): string | undefined {
  const matches = closeMatches(value, choices, 2, 0.6);
  if (matches.length === 2 && matches[0]?.ratio === matches[1]?.ratio) return undefined;
  return matches[0]?.choice;
}
