import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The skill files that CI selects on: a change under references/ or to SKILL.md runs only the
// tests that read them. Keep it in step with the `run_references` paths in typescript.yml.
const SKILL_FILE =
  /(?<!p)references\/|agent-orchestration\/SKILL\.md|skillFile\(\s*"(?:SKILL\.md|references\/)/u;
const RELATIVE_IMPORT = /\bfrom\s+"(\.{1,2}\/[^"]+\.ts)"/gu;

function readSource(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Test files that read the skill's references or SKILL.md, directly or through a direct import. */
export function referenceReaders(tests: readonly string[], read = readSource): string[] {
  const reads = (path: string) => SKILL_FILE.test(read(path));
  return tests.filter((test) => {
    if (reads(test)) return true;
    const imports = [...read(test).matchAll(RELATIVE_IMPORT)];
    return imports.some((match) => reads(join(dirname(test), match[1] ?? "")));
  });
}
