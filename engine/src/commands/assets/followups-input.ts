import { offeredPairs } from "../../commands-routing/inputs.ts";
import {
  guarded as guardedRouting,
  handled as handledRouting,
} from "../../commands-routing/types.ts";
import { strip } from "../../core/yaml.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import { detectHarness } from "./provider-aliases.ts";

export function readDiscovery(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { available: string[] | undefined; harness: string | undefined } {
  const source = { capabilities: false };
  let pairs: string[] | undefined;
  if (raw?.startsWith("@") === true) {
    const result = guardedRouting(() => {
      pairs = offeredPairs(
        raw,
        { cwd, assetsPath: "", repoRoot: "", env },
        "followups",
        undefined,
        source,
      );
      return handledRouting(0, []);
    });
    if (result.kind === "defer") finish({ status: "defer", reason: result.reason });
    if (result.exitCode !== 0)
      finish({
        status: "handled",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
  } else {
    pairs = raw?.split(",").map(strip).filter(Boolean);
  }
  const harness = detectHarness(env, source.capabilities);
  return { available: pairs, harness };
}

const refAdvisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";

function cleanRefArgs(argv: readonly string[]): {
  argv: readonly string[];
  changed: boolean;
} {
  const safe = [...argv];
  let changed = false;
  for (let i = 1; i < safe.length; i++) {
    const token = safe[i] ?? "";
    if (token === "--") break;
    const inline = token.startsWith("--ref=");
    if (token !== "--ref" && !inline) continue;
    if (!inline) i++;
    const value = inline ? token.slice(6) : safe[i];
    if (value === undefined || (!inline && value.startsWith("-"))) continue;
    let clean: string;
    try {
      clean = stripUrlCredentials(value);
    } catch {
      finish(handled(2, [], "error: invalid --ref URL; supply a valid URL without credentials\n"));
    }
    if (value === clean) continue;
    safe[i] = inline ? "--ref=" + clean : clean;
    changed = true;
  }
  return { argv: safe, changed };
}

export function withFollowupRefs(
  argv: readonly string[],
  run: (safe: readonly string[]) => CommandResult,
): CommandResult {
  const safe = cleanRefArgs(argv);
  const result = guarded(() => run(safe.argv));
  if (!safe.changed || result.status !== "handled") return result;
  return {
    status: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: refAdvisory + result.stderr,
  };
}
