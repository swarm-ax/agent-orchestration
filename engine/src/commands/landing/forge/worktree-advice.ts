// `orch_worktrees.landing_advice` (B5f): what a merge adds about the head branch's worktree. Python
// reads its settings after the merge; here `advicePlan` reads them before any effect of the call,
// so that only git reads follow the merge and nothing after it defers. `retire: auto` under
// GitHub, which removes worktrees, defers there, as do a policy `Worktrees` field (its typed
// grammar is not ported), an unreadable policy, harness overlays and the hour settings, which
// Python reads as ints a JS number cannot tell from floats.
import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { preference, runGit } from "../../../core/entry.ts";
import type { Policy, YamlMap } from "../../../core/entry.ts";
import { splitLines, strip } from "../../../core/yaml.ts";
import { checkedView } from "../../../reviewer-selection/entry.ts";
import { Defer } from "../../review/report-text.ts";
import { optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { INHERITED } from "./local-git.ts";
import type { LocalGitPorts } from "./local-git.ts";

/** What `landing_advice` returns for any OSError, SubprocessError, ValueError or TypeError. */
export const INSPECT = "; inspect worktrees with orch.py worktrees";
const KEYS = new Set(["retire", "min_idle_hours", "advise_over"]);

/** What the advice reads before the merge. */
export interface AdvicePorts {
  /** `core._assets_at(core._opt_str(a, "assets") or core.def_assets())`; throws when Python
   * cannot read or parse the file. */
  readonly assets: (a: LandArgs) => YamlMap;
  /** `_selected_repo_policy(core, repo_dir, check_fs=False)` as `loadPolicy` reads it. */
  readonly policy: (repoDir: string) => Policy;
  /** `core._default_repo_dir(directory)`. */
  readonly repoDir: (directory: string) => string;
}

/** The advice's text when its settings decide it, else the checkout whose worktrees git lists. */
export type AdvicePlan = { readonly text: string } | { readonly repoDir: string };

/** `core._assets_at(...)` where the engine reads the same view. */
function assetsOf(ports: AdvicePorts, a: LandArgs): YamlMap {
  let assets: YamlMap;
  try {
    assets = ports.assets(a);
  } catch (error) {
    if (error instanceof Defer) throw error;
    throw new Defer("Python raises reading these assets");
  }
  if (assets.has("harnesses")) throw new Defer("harness overlays need Python");
  checkedView(assets);
  return assets;
}

/** `options(core, assets, policy)["retire"]` without a policy override, or null for its
 * ValueError. */
function retireOf(assets: YamlMap): string | null {
  const space = preference(assets, "worktrees");
  if (space === undefined || space === null) return "advise";
  if (!(space instanceof Map) || [...space.keys()].some((key) => !KEYS.has(key))) return null;
  const retire = space.has("retire") ? space.get("retire") : "advise";
  if (retire !== "advise" && retire !== "auto" && retire !== "off") return null;
  if (space.has("min_idle_hours") || space.has("advise_over"))
    throw new Defer("Python reads the worktree hours as ints a JS number cannot tell from floats");
  return retire;
}

/** What `landing_advice(core, a, head)` decides before its git reads; it reads, never writes. */
export function advicePlan(ports: AdvicePorts, a: LandArgs): AdvicePlan {
  const repo = optStr(a, "repo") ?? "";
  const repoDir = ports.repoDir(repo === "" ? "." : repo);
  const assets = assetsOf(ports, a);
  const policy = ports.policy(repoDir);
  if (policy.errors.length > 0) throw new Defer("Python reads this policy for the worktree advice");
  if (policy.fields.has("Worktrees") || policy.invalidFields.has("Worktrees"))
    throw new Defer("the policy's Worktrees override needs its typed grammar");
  const retire = retireOf(assets);
  if (retire === null) return { text: INSPECT };
  if (retire === "off") return { text: "" };
  if (retire === "auto" && a["adapter"] === "github")
    throw new Defer("retire: auto removes worktrees after the merge");
  return { repoDir };
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The length of the well-formed UTF-8 sequence at `at`, or 0. */
function wellFormed(bytes: Uint8Array, at: number): number {
  const lead = bytes[at] ?? 0;
  if (lead < 0x80) return 1;
  const size = lead < 0xc2 || lead > 0xf4 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  for (let next = 1; next < size; next++) {
    const byte = bytes[at + next] ?? 0;
    if (byte < (next === 1 ? low : 0x80) || byte > (next === 1 ? high : 0xbf)) return 0;
  }
  return size;
}

/** UTF-8 as Python's `errors="surrogateescape"` decodes it: a byte outside a well-formed sequence
 * becomes the lone surrogate U+DC80 + byte. */
function escaped(bytes: Uint8Array): string {
  const parts: string[] = [];
  let start = 0;
  for (let at = 0; at < bytes.length;) {
    const size = wellFormed(bytes, at);
    if (size > 0) {
      at += size;
      continue;
    }
    parts.push(
      utf8.decode(bytes.subarray(start, at)),
      String.fromCharCode(0xdc00 + (bytes[at] ?? 0)),
    );
    at += 1;
    start = at;
  }
  parts.push(utf8.decode(bytes.subarray(start)));
  return parts.join("");
}

/** `_worktree_git(repo, *args)`: its stripped stdout, or null for a failed or timed-out git. */
function worktreeGit(git: LocalGitPorts, repo: string, args: readonly string[]): string | null {
  const env = { ...git.env, GIT_OPTIONAL_LOCKS: "0" };
  const run = runGit(git.exec, args, { cwd: repo, env, keepEnv: INHERITED, timeoutMs: 2000 });
  if (run.code !== 0) return null;
  return strip(escaped(run.stdoutBytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n"));
}

/** `landing_advice(core, a, head)` after the merge, from its plan: git reads only, never a Defer. */
export function landingAdvice(
  git: LocalGitPorts,
  plan: AdvicePlan,
  a: LandArgs,
  head: string,
): string {
  if ("text" in plan) return plan.text;
  const args = ["for-each-ref", "--format=%(refname:short)", "--points-at", head, "refs/heads/"];
  const refs = worktreeGit(git, plan.repoDir, args);
  if (refs === null) return INSPECT;
  const branches = splitLines(refs);
  const [branch] = branches;
  if (branches.length !== 1 || branch === undefined) return "";
  // `branch.encode("utf-8")` raises on a byte git gave that is not UTF-8.
  if (Array.from(branch).some((char) => char >= "\udc80" && char <= "\udcff")) return INSPECT;
  const listed = worktreeGit(git, plan.repoDir, ["worktree", "list", "--porcelain", "-z"]);
  if (listed === null) return INSPECT;
  const line = "branch refs/heads/" + branch;
  if (
    !listed
      .split("\0\0")
      .slice(1)
      .some((record) => record.split("\0").includes(line))
  )
    return "";
  const words = ["orch.py", "worktrees", "--retire", "--branch", branch];
  if (a["adapter"] === "github") words.push("--adapter", "github");
  return "; from another checkout of the repository run " + words.map(shellQuote).join(" ");
}
