// The `--assets` and `--now` handling `report` and `ledger-check` share.
import { blankPathOption, resolveRewrites } from "../commands/shared/blank-path.ts";
import { shellQuote } from "../supervision/text.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export { text, type Spec };
export { flagStamp } from "../commands/ledger/clock.ts";
export { SKIP_NOTE, unlocatedNow } from "../commands/ledger/common.ts";

/**
 * The parsed flags, and `env` with the assets file `--assets` names, opened as given (no `~`
 * expansion). Defers a blank path, an assets path `resolve` would rewrite, and every flag in `unported`: declared so the parser knows it,
 * but what it changes is Python's.
 */
export function parseLocated(
  spec: Spec,
  argv: readonly string[],
  env: LedgerEnv,
  unported: string,
): { flags: Flags; env: LedgerEnv; given: string } {
  if (blankPathOption(argv, ["--assets", "--ledger"])) deferNow("blank path needs Python");
  const flags = parseFlags(spec, argv);
  const found = unported.split(" ").find((name) => flags.has(name));
  if (found !== undefined) deferNow(`${found} needs Python`);
  const given = text(flags, "--assets");
  if (given.startsWith("~")) deferNow("assets path needs Python");
  const located = given === "" ? env : { ...env, assetsPath: given };
  if (resolveRewrites(located.assetsPath)) deferNow("assets path needs Python");
  return { flags, env: located, given };
}

/** The `--assets` Python repeats in a follow-up command it prints. */
export const keptAssets = (given: string): string =>
  given === "" ? "" : ` --assets ${shellQuote(given)}`;
