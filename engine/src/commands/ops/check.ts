import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, type Parsed, type Spec } from "./argv.ts";
import { plainAssets } from "./check-data.ts";
import { currentGh, plainAccounts, plainPolicy, recentInstall } from "./check-host.ts";
import { hasLocalCatalog, mapping, pinned } from "./check-yaml.ts";
import { assetsFile, fromCwd, readBounded, textOf } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const SPEC: Spec = {
  command: "check",
  valued: words("--assets --now --catalog --lockfile --available --previous-discovery"),
  switches: ["--full"],
  required: [],
  paths: words("--assets --catalog --lockfile --previous-discovery"),
};
const MAX_LIST = 1 << 20;
// Update with the files; the date is the oldest catalog index plus the days before it draws a note.
const CATALOG_SHA = "82e0c58e3ac6274372b791fc672017bd47925f5fd754a3d979f05dfd7d96184c";
const EXAMPLE_SHA = "5787000acea8ba81711b880b952b27e5c8339c716ac25e6e381a2818e8898eea";
const FRESH_UNTIL = Date.parse("2026-11-20T00:00:00Z") + 89 * 86_400_000;
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);

function rejected(flag: string, bad: string): SelectionResult {
  const expected =
    flag === "--previous-discovery"
      ? "a readable discovery JSON file"
      : "comma-separated <provider>:<model-id> pairs, or @<readable file>";
  const shown = PRINTABLE.test(bad) ? bad : pyRepr(bad);
  return handled(1, [
    `error: ${flag} file ${shown}${bad.endsWith(")") ? "" : " is not readable"}`,
    `error: 1 problem(s); action: fix ${flag} (${expected}) and rerun check`,
  ]);
}

function cleanCheck({ flags }: Parsed, ctx: OpsContext): SelectionResult {
  if (flags.has("--now")) deferNow("--now needs Python");
  if (flags.has("--catalog")) deferNow("another catalog needs Python validation");
  const now = ctx.now?.() ?? Date.now();
  const full = fromCwd(ctx.cwd, assetsFile(ctx, flags.get("--assets")));
  const assets = mapping(full, "catalog and assets checks need Python", MAX_LIST);
  if (hasLocalCatalog(full)) deferNow("catalog.local.yaml needs Python");
  const catalog = pinned("catalog.yaml", CATALOG_SHA, MAX_LIST);
  const example = pinned("assets/assets.example.yaml", EXAMPLE_SHA, MAX_LIST);
  if (!plainAssets(assets, example, catalog)) deferNow("the assets file needs the full check");
  if (now >= FRESH_UNTIL) deferNow("a catalog index is stale");
  const quiet =
    ["", "python"].includes(ctx.env.AO_ENGINE ?? "") &&
    (ctx.env.AO_NATIVE ?? "") === "" &&
    plainPolicy(ctx) &&
    plainAccounts(ctx, assets.get("providers") ?? []) &&
    recentInstall(ctx, flags.get("--lockfile"), now) &&
    currentGh(ctx);
  if (!quiet) deferNow("the host has something to report");
  return handled(0, ["ok: catalog and assets valid"]);
}

export function runCheck(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult(() => {
    const parsed = parseArgs(SPEC, argv);
    const available = parsed.flags.get("--available");
    const previous = parsed.flags.get("--previous-discovery");
    if (available === undefined && previous === undefined) return cleanCheck(parsed, ctx);
    if (available === undefined || !available.startsWith("@")) {
      if (previous === undefined) return deferNow("--available pairs need Python");
      return rejected("--previous-discovery", `${previous} (requires --available @discovery.json)`);
    }
    const path = available.slice(1).trimStart();
    if (path === "") return rejected("--available", "@");
    const read = readBounded(fromCwd(ctx.cwd, path), MAX_LIST);
    const unreadable = read === "directory" || read === "error";
    const garbled = typeof read !== "string" && read.length <= MAX_LIST;
    if (unreadable || (garbled && textOf(read, MAX_LIST) === undefined))
      return rejected("--available", path);
    return deferNow("a readable discovery file continues into the full check");
  });
}
