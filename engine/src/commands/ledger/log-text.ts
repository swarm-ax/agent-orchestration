// Only the note can use opaque text. Other flags flow into identifiers, paths and option parsing.
import { text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { ASCII, printable, pyPrintable, utf8Io } from "../../host/text.ts";
import { parseFlagsWith, type Rules } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import { safeNote } from "./attempt.ts";
import { cleanNote } from "./note.ts";

export { text, type Flags, type Spec };

const rules: Rules = {
  token: (token) => {
    if (!pyPrintable(token)) deferNow("non-printable argument");
  },
  value: (value) => value !== "" && pyPrintable(value),
};

export function parseLog(
  spec: Spec,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Flags {
  const flags = parseFlagsWith(rules, spec, argv);
  for (const name of flags.keys()) {
    const value = text(flags, name);
    if (ASCII.test(value)) continue;
    if (name !== "--note") deferNow("non-ASCII argument");
    utf8Io(env);
    printable(value, env);
  }
  if (text(flags, "--event") === "revert" && flags.has("--note")) {
    const note = text(flags, "--note");
    if (!(ASCII.test(note) ? safeNote(note) : cleanNote(note).note === note))
      deferNow("note needs the redaction rules");
  }
  return flags;
}
