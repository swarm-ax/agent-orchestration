import { rmSync } from "node:fs";

import { prepareHost, setUp, stageBinary, unwrapped, type Wrap } from "./must-native-host.ts";

/**
 * Known R4 exception until PR 5b: Python runs every keyed call of the binary. Both engines must share
 * one lock while Python writes receipts, and scriptc cannot pass the locked descriptor to flock(1).
 * PR 5b makes the SQLite store (src/idempotency-sqlite.ts) the only one and removes this list.
 */
export const KEYED_PYTHON: readonly string[][] = [
  ["log", "--event", "friction", "--ref", "item-7", "--note", "one line"],
  ["item", "harvest", "item-7", "--state", "in progress"],
  ["operator-turn", "acquire", "--resource", "r", "--owner", "o", "--operation", "x"],
].map((args) => [...args, "--idempotency-key", "k"]);
const REASON =
  "keyed calls stay Python's until PR 5b (#618): one lock must cover both writers, and scriptc cannot pass its descriptor to flock(1)";

/** Lines naming each keyed call that did not reach Python silently, with the host unchanged. */
export function keyedStaysPython(binary: string, wrap: Wrap = unwrapped): string[] {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    const native = wrap(stageBinary(binary, root), root);
    return KEYED_PYTHON.flatMap((args) => {
      const { run, changed } = host(native, args, env, { fallback: true });
      const { code, stdout, stderr } = run.outcome;
      if (code === 97 && !changed && stdout === "" && stderr === "") return [];
      return [
        `${args.join(" ")}: exit ${code}, not a silent fall to Python (exit 97) with the host unchanged; ${REASON}; if the binary now owns the receipts, remove the row from KEYED_PYTHON`,
      ];
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
