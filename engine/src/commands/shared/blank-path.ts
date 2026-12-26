import { strip } from "../../core/yaml.ts";

/** Defer even ambiguous argv: Python decides parse order and its exact refusal. */
export function blankPathOption(argv: readonly string[], names: readonly string[]): boolean {
  return argv.some((token, at) => {
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    const value = cut < 0 ? argv[at + 1] : token.slice(cut + 1);
    return names.includes(name) && value !== undefined && strip(value) === "";
  });
}
