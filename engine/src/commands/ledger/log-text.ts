// Notes and repository names can use Unicode. Other flags flow into identifiers, paths and option parsing.
import { text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { ASCII, printable, pyPrintable, utf8Io } from "../../host/text.ts";
import { parseFlagsWith, type Rules } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";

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
  check?: (name: string, value: string) => void,
): Flags {
  const checked: Rules = {
    token: rules.token,
    value: (value, name) => {
      if (!rules.value(value, name)) return false;
      if (!ASCII.test(value)) {
        if (name !== "--note" && name !== "--repo") deferNow("non-ASCII argument");
        utf8Io(env);
        printable(value, env);
      }
      check?.(name, value);
      return true;
    },
  };
  return parseFlagsWith(checked, spec, argv);
}
