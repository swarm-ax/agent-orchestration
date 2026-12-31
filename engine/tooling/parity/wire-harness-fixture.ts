import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../src/parity/regex.ts";
import { PORTED_COMMANDS } from "../../src/slice-router/router.ts";
import { allowsPrefix, invocation } from "../../src/slice-router/wire-root.ts";

export const allowedPrefixedCommands = () =>
  PORTED_COMMANDS.filter((command) => allowsPrefix(invocation(["--harness=demo", command], {})));

export function state(home: string) {
  // The row ID and timestamp are generated per write. Explicit receipt fingerprints are compared.
  const rowMetadata = pythonRegex(`"(ts|idempotency_key)"(: ?)"[^"]+"`, "g");
  return Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.startsWith(join(home, "home", ".git")))
      .map(({ name, parentPath }) => {
        const path = join(parentPath, name);
        const contents = path.endsWith(".lock.sqlite")
          ? "<SQLite lock>"
          : readFileSync(path, "utf8")
              .replaceAll(home, "<home>")
              .replaceAll(rowMetadata, '"$1"$2"<generated>"');
        return [path.slice(home.length + 1), contents];
      }),
  );
}
