// Track integral decimal spellings without changing numeric values used by policy decisions.
const wholeDecimals = new WeakMap<object, Set<string>>();
export function markDecimal(parent: object, key: string, decimal: boolean): void {
  let keys = wholeDecimals.get(parent);
  if (decimal) {
    if (keys === undefined) wholeDecimals.set(parent, (keys = new Set()));
    keys.add(key);
  } else keys?.delete(key);
}

export function isWholeDecimal(parent: object, key: string): boolean {
  return wholeDecimals.get(parent)?.has(key) === true;
}
