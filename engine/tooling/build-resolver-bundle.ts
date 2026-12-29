import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { rolldown } from "rolldown";

const ENGINE = join(import.meta.dirname, "..");
const BUNDLE = "skills/agent-orchestration/scripts/engine-resolver.mjs";
/** Under `engine/`, so that no change to the bundle alone passes both this gate and the unit tests. */
const PIN = "engine/src/installer/engine-resolver.sha256";
const COMMAND = "node tooling/build-resolver-bundle.ts";

/** `fingerprint.ts` and its imports as one file for the oldest Node the skill launcher accepts. */
async function resolverBundle(engine = ENGINE): Promise<string> {
  const bundle = await rolldown({
    input: "src/installer/fingerprint.ts",
    cwd: engine,
    platform: "node",
    external: /^node:/u,
    // The launcher only ever runs the file, and older Node versions have no `import.meta.main`.
    transform: { target: "node18", define: { "import.meta.main": "true" } },
  });
  try {
    const { output } = await bundle.generate({
      format: "esm",
      codeSplitting: false,
      minify: false,
      sourcemap: false,
      comments: false,
      banner: `// Generated from engine/src/installer/fingerprint.ts by \`${COMMAND}\` in engine/. Do not edit.`,
    });
    const [{ code, imports, dynamicImports }, extra] = output;
    const outside = [...imports, ...dynamicImports].filter((name) => !name.startsWith("node:"));
    if (extra !== undefined || outside.length > 0)
      throw new Error(`The resolver bundle is not self-contained: ${outside.join(", ")}`);
    return code.endsWith("\n") ? code : `${code}\n`;
  } finally {
    await bundle.close();
  }
}

async function main(root: string, check: boolean): Promise<void> {
  const text = await resolverBundle();
  const pin = `${createHash("sha256").update(text).digest("hex")}\n`;
  for (const [path, expected] of [
    [BUNDLE, text],
    [PIN, pin],
  ] as const) {
    const file = join(root, path);
    if (!check) writeFileSync(file, expected);
    else if (!existsSync(file) || readFileSync(file, "utf8") !== expected)
      throw new Error(`${path} is stale; action: run ${COMMAND} in engine/ and commit both files`);
  }
}

if (import.meta.main) {
  try {
    await main(join(ENGINE, ".."), process.argv.includes("--check"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
