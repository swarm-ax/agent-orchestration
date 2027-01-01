import { stripVTControlCharacters } from "node:util";

import signatures from "../../../.github/swarmready/ci-recovery/signatures.json" with { type: "json" };

const SETUP = /^Run bash (?:\.\.\/)?scripts\/worktree-setup\.sh$/u;
const ONLINE_FALLBACK = "Offline install failed. Retrying with --prefer-offline.";
const PREFIX = /^\uFEFF?(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?(?:##\[error\])?/u;
const INSTALL_DEFECT =
  /\bERR_PNPM_(?:[A-Z_]*LOCKFILE[A-Z_]*|NO_MATCHING_VERSION[A-Z_]*|FETCH_4\d\d)\b|\bERR_PNPM_[^\r\n]*(?:: | - )4\d\d\b|\bHTTP status client error \(4\d\d\b/u;
const NETWORK = signatures
  .filter(({ id }) => id.startsWith("pnpm-"))
  .map(({ pattern }) => new RegExp(pattern, "u"));

export function isDependencyInstall({ name }: { name: string }): boolean {
  return SETUP.test(name) || name === "Install engine dependencies for source hash";
}

const logLines = (text: string): string[] =>
  stripVTControlCharacters(text)
    .split(/\r?\n/u)
    .map((line) => line.replace(PREFIX, ""));

export function hasDependencyDownloadError(text: string): boolean {
  const lines = logLines(text);
  const terminal = lines.slice(lines.lastIndexOf(ONLINE_FALLBACK) + 1);
  return (
    !terminal.some((line) => INSTALL_DEFECT.test(line)) &&
    terminal.some((line) => NETWORK.some((pattern) => pattern.test(line)))
  );
}

export function dependencyInstallOutput(log: string): string {
  const lines = logLines(log);
  const setup = lines.findLastIndex((line) => {
    const prefix = "##[group]";
    return line.startsWith(prefix) && SETUP.test(line.slice(prefix.length));
  });
  if (setup < 0) return "";
  const output = lines.indexOf("##[endgroup]", setup + 1);
  if (output < 0) return "";
  const end = lines.findIndex(
    (line, index) =>
      index > output && (line.startsWith("##[group]Run ") || line === "Post job cleanup."),
  );
  return lines.slice(output + 1, end < 0 ? undefined : end).join("\n");
}
