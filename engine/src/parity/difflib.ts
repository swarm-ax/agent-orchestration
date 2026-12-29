/** `difflib.SequenceMatcher(None, a, b)`: the characters in matching blocks, without autojunk. */
function matched(a: string, b: string): number {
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
    matched(a.slice(0, atA), b.slice(0, atB)) +
    matched(a.slice(atA + best), b.slice(atB + best))
  );
}

/** `get_close_matches(word, choices, n=1)`: ratio 0.6 or better, ties to the larger string. */
export function closestMatch(
  word: string,
  choices: readonly string[],
  cutoff = 0.6,
  requireUnique = false,
): string | undefined {
  let found: [number, string] | undefined;
  let tied = false;
  for (const choice of choices) {
    const total = choice.length + word.length;
    // SequenceMatcher checks this upper bound before searching for matching blocks.
    if (total > 0 && (2 * Math.min(choice.length, word.length)) / total < cutoff) continue;
    const score = total === 0 ? 1 : (2 * matched(choice, word)) / total;
    if (score < cutoff) continue;
    if (found === undefined || score > found[0]) {
      found = [score, choice];
      tied = false;
    } else if (score === found[0]) {
      tied = true;
      if (choice > found[1]) found = [score, choice];
    }
  }
  return requireUnique && tied ? undefined : found?.[1];
}
