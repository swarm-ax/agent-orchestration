/** `manifest.ts` plus the running host. Node only: `process.report` does not compile natively, so
 * the host stays out of `manifest.ts`, which the native binary carries. */
import type { Host } from "./manifest.ts";

export * from "./manifest.ts";

export function hostInfo(): Host {
  const { platform, arch } = process;
  if (platform !== "linux") return { platform, arch };
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return { platform, arch, glibc: report.header?.glibcVersionRuntime };
}
