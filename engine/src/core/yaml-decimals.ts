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

const exactIntegers = new WeakMap<object, Map<string, bigint>>();

export function markExactInteger(parent: object, key: string, value: bigint | undefined): void {
  let slots = exactIntegers.get(parent);
  if (value !== undefined) {
    if (slots === undefined) exactIntegers.set(parent, (slots = new Map<string, bigint>()));
    slots.set(key, value);
  } else slots?.delete(key);
}

export function exactInteger(parent: object, key: string): bigint | undefined {
  return exactIntegers.get(parent)?.get(key);
}

export function copyNumberSpelling(target: object, key: string, source: object): void {
  markDecimal(target, key, isWholeDecimal(source, key));
  markExactInteger(target, key, exactInteger(source, key));
}
