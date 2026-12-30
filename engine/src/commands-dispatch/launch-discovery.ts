import { readFileSync, statSync } from "node:fs";

import { requireValidAssets } from "../commands-routing/select-host.ts";
import { detectHarness } from "../commands/assets/provider-aliases.ts";
import { pyJoin } from "../commands/shared/paths.ts";
import { loadAssets, pyRepr, strip } from "../core/entry.ts";
import { parseAvailableFileContent } from "../host/discovery.ts";
import { effectiveAssets } from "../host/harness-view.ts";
import { pyPrintable } from "../host/text.ts";
import { threadId } from "../supervision/snapshot.ts";
import { deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function offerFile(path: string, env: DispatchEnv): ReturnType<typeof parseAvailableFileContent> {
  if (path === "") return { ok: false, reason: "@" };
  const file = pyJoin(env.cwd, path);
  let text: string;
  try {
    const info = statSync(file);
    if (info.isDirectory()) return { ok: false, reason: path };
    if (!info.isFile()) deferNow("discovery path needs a regular file");
    text = utf8.decode(readFileSync(file));
  } catch (error) {
    if (error instanceof TypeError || (error as NodeJS.ErrnoException).code !== undefined)
      return { ok: false, reason: path };
    throw error;
  }
  return parseAvailableFileContent(path, text);
}

function readOptional(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function launchDiscovery(
  raw: string | undefined,
  printing: boolean,
  env: DispatchEnv,
): { available: string | undefined; capabilities: boolean } | DispatchResult {
  if (raw === undefined) return { available: undefined, capabilities: false };
  const parsed = raw.startsWith("@")
    ? offerFile(raw.slice(1).trimStart(), env)
    : { ok: true as const, pairs: raw.split(",").map(strip).filter(Boolean), capabilities: false };
  if (!parsed.ok) {
    if (parsed.defer === true) deferNow(parsed.reason);
    const shown = pyPrintable(parsed.reason) ? parsed.reason : pyRepr(parsed.reason);
    const lines = [
      `error: --available file ${shown}${parsed.reason.endsWith(")") ? "" : " is not readable"}`,
      "error: 1 problem(s); action: fix --available (comma-separated <provider>:<model-id> pairs, or @<readable file>) and rerun launch",
    ];
    return printing ? handled(1, [], lines) : handled(1, lines);
  }
  const loaded = loadAssets(env.assetsPath, readOptional, true);
  if (!loaded.ok) deferNow("launch discovery needs assets validation");
  const harness = detectHarness(env.env ?? {}, parsed.capabilities);
  // Python validates the whole file here; only a file that passes is answered natively.
  try {
    const routing = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? {}, repoRoot: "" };
    requireValidAssets(routing, harness ?? "");
  } catch {
    deferNow("launch discovery needs assets validation");
  }
  const view = effectiveAssets(loaded.assets, harness);
  return { available: view.offers(parsed.pairs).join(","), capabilities: parsed.capabilities };
}

export function coordinator(
  env: DispatchEnv,
  capabilities: boolean | undefined,
): string | undefined {
  const vars = env.env ?? {};
  const harness = detectHarness(vars, capabilities);
  const parent = strip(
    (harness === "t3"
      ? vars.T3CODE_THREAD_ID
      : harness === "codex"
        ? vars.CODEX_THREAD_ID
        : undefined) ?? "",
  );
  return threadId(parent, 200) ? parent : undefined;
}
