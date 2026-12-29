import { pythonRegex } from "../../parity/regex.ts";

const number = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const label = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_-]*\Z`);

export function invalidForgeRef(ref: string): string | undefined {
  if (ref.includes("://") || !ref.includes("#")) return undefined;
  const suffix = ref.slice(ref.indexOf("#") + 1);
  return number.test(suffix) ? undefined : suffix;
}

export function localRefAdvice(suffix: string): string {
  return label.test(suffix)
    ? `a plain local label without '#' such as '--ref ${suffix}'`
    : "a plain local label without '#'";
}
