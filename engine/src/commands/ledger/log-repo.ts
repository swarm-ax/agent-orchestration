// `_log_repo` without `--repo`, for the plain cases only: a `Repo-name` in the repository policy,
// else the last segment of a credential-free `origin` URL. Everything else defers.
import { join } from "node:path";

import {
  gitEnv,
  loadPolicy,
  runGit,
  spawnTextExec,
  type Policy,
  type PolicyRead,
} from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readBounded } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

type Where = { cwd: string; env: Readonly<Record<string, string | undefined>> };

const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
const SUSPICIOUS = pythonRegex(
  String.raw`^unknown\Z|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
/** A printable ASCII path with no surrounding space, then git's newline. */
const PLAIN_PATH = pythonRegex(String.raw`^[!-~](?:[ -~]*[!-~])?\n?\Z`);
/** `https://host/...`, `ssh://git@host/...` or `git@host:...`: no password, query or escapes. */
const ORIGIN = pythonRegex(
  String.raw`^(?:https://[A-Za-z0-9.-]+/|ssh://git@[A-Za-z0-9.-]+/|git@[A-Za-z0-9.-]+:)` +
    String.raw`(?:[A-Za-z0-9_][A-Za-z0-9._-]*/)*([A-Za-z0-9][A-Za-z0-9._-]*)\Z`,
);

/** git with the caller's environment; a variable the engine would drop means Python must run it. */
export function git(where: Where, argv: readonly string[]): { code: number; stdout: string } {
  const kept = gitEnv(where.env);
  if (Object.keys(where.env).some((name) => name.startsWith("GIT_") && !(name in kept)))
    deferNow("GIT_* variables need Python");
  return runGit(spawnTextExec, argv, { cwd: where.cwd, env: where.env });
}

function toplevel(where: Where): string | undefined {
  const found = git(where, ["rev-parse", "--show-toplevel"]);
  const path = found.stdout.trim();
  // JS `trim` also strips U+FEFF and other non-ASCII space that Python's `strip` keeps.
  if (found.code === 0 && !PLAIN_PATH.test(found.stdout)) deferNow("checkout path needs Python");
  return found.code === 0 && path !== "" ? path : undefined;
}

/** The repository policy of the checkout (or of `cwd` outside one); any diagnostic defers. */
export function checkoutPolicy(where: Where): Policy {
  const root = toplevel(where) ?? where.cwd;
  const read: PolicyRead = (file) => {
    const path = join(root, file);
    if (isAbsent(path)) return undefined;
    const bytes = readBounded(path, 1024 * 1024);
    if (typeof bytes === "string" || bytes.length > 1024 * 1024) throw new Error("unreadable");
    return bytes;
  };
  const policy = loadPolicy(root, read);
  return policy.errors.length === 0 ? policy : deferNow("repository policy needs Python");
}

/** The repository key of a row when `--repo` is absent. */
function derivedRepo(where: Where): string {
  if (toplevel(where) === undefined) deferNow("repository name needs the derivation rules");
  const named = checkoutPolicy(where).fields.get("Repo-name");
  if (named !== undefined) return REPO.test(named) ? named : deferNow("Repo-name needs Python");
  const remote = git(where, ["config", "--get", "remote.origin.url"]);
  // JS `trim` strips U+FEFF; Python's `strip` keeps it.
  if (remote.stdout.includes("\ufeff")) deferNow("origin URL needs Python");
  const last = remote.code === 0 ? (ORIGIN.exec(remote.stdout.trim())?.[1] ?? "") : "";
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  return REPO.test(name) && !SUSPICIOUS.test(name)
    ? name
    : deferNow("repository name needs the derivation rules");
}

/** `--repo` as given when it is already a plain name, else the derived one. */
export function repoOf(given: string, where: Where): string {
  if (given === "") return derivedRepo(where);
  return REPO.test(given) ? given : deferNow("repository name needs the derivation rules");
}
