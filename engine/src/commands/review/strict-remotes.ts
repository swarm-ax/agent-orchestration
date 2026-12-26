// #617 CRA-5 (R2 F5): read `git remote` as raw bytes and decode strictly before any remote name
// is passed to `git remote get-url`. Actual valid UTF-8 U+FFFD bytes remain accepted.
import { spawnSync } from "node:child_process";

import { gitEnv } from "../../core/entry.ts";
import { splitLines } from "../../core/yaml.ts";
import { fetchRepositories } from "../landing/forge/remotes.ts";
import { git, type Where } from "../ledger/log-repo.ts";
export { forgeIdentity, forgeRef, type ForgeRef } from "../ledger/forge-ref.ts";
import { Defer } from "./report-text.ts";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function strictFetchedRepositories(where: Where): Set<string> {
  const kept = gitEnv(where.env);
  if (Object.keys(where.env).some((name) => name.startsWith("GIT_") && !(name in kept)))
    throw new Defer("GIT_* variables need Python");
  const listed = spawnSync("git", ["remote"], { cwd: where.cwd, env: kept, encoding: "buffer" });
  if (listed.error !== undefined || listed.status !== 0) return new Set();
  let text: string;
  try {
    text = STRICT_UTF8.decode(listed.stdout);
  } catch {
    throw new Defer("remote name is not valid UTF-8");
  }
  const names = splitLines(text);
  const found = fetchRepositories((args) => git(where, args), names);
  return new Set(found.map(([, repo]) => repo));
}
