// `log`'s flags: printable ASCII, plus punctuation and symbols in a `--note`. Such a character is
// neither a letter, a digit nor whitespace to Python or Node, so the redaction rules read it alike.
import { text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { NOTE_TEXT, utf8Output } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Rules } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";

export { text, type Flags, type Spec };

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

const rules: Rules = {
  token: (token) => {
    if (!NOTE_TEXT.test(token)) deferNow("non-ASCII argument");
  },
  value: (value) => value !== "" && NOTE_TEXT.test(value),
};

export function parseLog(
  spec: Spec,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Flags {
  const flags = parseFlagsWith(rules, spec, argv);
  for (const name of flags.keys())
    if (!PRINTABLE.test(text(flags, name)) && (name !== "--note" || !utf8Output(env)))
      deferNow("non-ASCII argument");
  return flags;
}
