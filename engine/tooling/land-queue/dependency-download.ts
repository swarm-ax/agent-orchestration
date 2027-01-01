import { stripVTControlCharacters } from "node:util";

import signatures from "../../../.github/swarmready/ci-recovery/signatures.json" with { type: "json" };

const SETUP = /^Run bash (?:\.\.\/)?scripts\/worktree-setup\.sh$/u;
const ONLINE_FALLBACK = "Offline install failed. Retrying with --prefer-offline.";
const PREFIX = /^\uFEFF?(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?(?:##\[error\])?/u;
const INSTALL_DEFECT =
  /\bERR_PNPM_(?:[A-Z_]*LOCKFILE[A-Z_]*|NO_MATCHING_VERSION[A-Z_]*|TARBALL_INTEGRITY|FETCH_4\d\d)\b|\bERR_PNPM_[^\r\n]*(?:: | - )4\d\d\b|\bHTTP status client error \(4\d\d\b/u;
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

type InstallFailure = "network" | "defect";

const TARBALL =
  /^[ \t]*(?:Error: )?ERR_PNPM_TARBALL_(FETCH_TARBALL|HTTP_STATUS)\b[^\n]*(?:\n[ \t]+[^\n]*|\n(?=\n))*/gmu;
const TARBALL_HTTP = /\bTarball server returned HTTP ([45])\d\d\b/u;
const TARBALL_CONNECTION =
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ERR_SOCKET_TIMEOUT|connection (?:reset|refused|closed|timed out)|truncated (?:download|response)|unexpected (?:EOF|end of (?:file|stream|body))|early EOF)\b/iu;

export function diagnoseDependencyInstall(text: string): InstallFailure | undefined {
  const lines = logLines(text);
  const terminal = lines.slice(lines.lastIndexOf(ONLINE_FALLBACK) + 1);
  if (terminal.some((line) => INSTALL_DEFECT.test(line))) return "defect";

  let tarballNetwork = false;
  for (const [diagnostic, code] of terminal.join("\n").matchAll(TARBALL)) {
    if (code === "HTTP_STATUS") {
      const statusClass = TARBALL_HTTP.exec(diagnostic)?.[1];
      if (statusClass === "4") return "defect";
      tarballNetwork ||= statusClass === "5";
    } else {
      tarballNetwork ||= TARBALL_CONNECTION.test(diagnostic);
    }
  }
  const otherNetwork = terminal.some(
    (line) =>
      !/\bERR_PNPM_TARBALL_(?:FETCH_TARBALL|HTTP_STATUS)\b/u.test(line) &&
      NETWORK.some((pattern) => pattern.test(line)),
  );
  return tarballNetwork || otherNetwork ? "network" : undefined;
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
