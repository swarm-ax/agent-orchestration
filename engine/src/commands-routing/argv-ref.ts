import { stripRefListCredentials, stripUrlCredentials } from "../plan-catalog/ref-credentials.ts";
import type { CommandOptions } from "./argv-options.ts";

const REF_ADVISORY = "advisory: removed URL credentials or forge query/fragment from --ref\n";

function isRefFlag(flag: string, meta: Pick<CommandOptions, "ordered"> | undefined): boolean {
  if (!flag.startsWith("--r")) return false;
  if (flag === "--ref") return true;
  if (meta?.ordered.includes(flag) === true) return false;
  const matches = meta?.ordered.filter((item) => item.startsWith(flag)) ?? [];
  return matches.includes("--ref") || (matches.length === 0 && flag.startsWith("--ref"));
}

export function sanitizeRefArgs(
  meta: Pick<CommandOptions, "ordered"> | undefined,
  argv: readonly string[],
  invalid: () => never,
  list = false,
): { argv: string[]; advisory: string } {
  const out = [...argv];
  let advisory = "";
  for (let i = 0; i < out.length; i++) {
    const token = out[i] ?? "";
    if (token === "--") break;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!isRefFlag(flag, meta)) continue;
    let target = i;
    let value: string;
    if (cut >= 0) {
      value = token.slice(cut + 1);
    } else {
      i += 1;
      if (i >= out.length || (out[i] ?? "").startsWith("-")) continue;
      target = i;
      value = out[i] ?? "";
    }
    let safe: string;
    try {
      safe = list ? stripRefListCredentials(value, () => {}) : stripUrlCredentials(value);
    } catch {
      invalid();
    }
    if (safe !== value) {
      out[target] = cut >= 0 ? `${flag}=${safe}` : safe;
      advisory = REF_ADVISORY;
    }
  }
  return { argv: out, advisory };
}
