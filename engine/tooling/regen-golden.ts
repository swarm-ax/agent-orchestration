import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { assertCleanGoldenText, decodeUtf8Strict, runPythonOracle } from "./python-oracle.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPTS_DIR = fileURLToPath(
  new URL("../../skills/agent-orchestration/scripts/", import.meta.url),
);

const CASES = new Map<string, { fixture: string; args: string[]; input: string }>([
  [
    "rank-notes",
    {
      fixture: fileURLToPath(
        new URL("../src/commands-routing/fixtures/rank-notes.golden.json", import.meta.url),
      ),
      args: [
        "-I",
        "-c",
        "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
        SCRIPTS_DIR,
      ],
      input: JSON.stringify([
        ...Array.from({ length: 12 }, (_, i) => `pool${i}:offer: provider exhausted`),
        "pool0:second: provider exhausted",
        "advisory: quota pacing near reset: extra detail",
        ": empty label",
        "standalone",
        ...Array.from({ length: 9 }, (_, i) => `pool: reason ${i}`),
      ]),
    },
  ],
]);

function assertNoSymlinkUnderRoot(fixturePath: string, rootDir: string): void {
  const root = resolve(rootDir);
  const target = resolve(fixturePath);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`refusing to write golden outside repo root: ${fixturePath}`);
  }
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`refusing to write golden through symlink: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const dir = dirname(target);
  try {
    const realRoot = realpathSync(root);
    const realDir = realpathSync(dir);
    if (realDir !== realRoot && !realDir.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`refusing to write golden outside real repo root: ${dir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function writeGoldenAtomically(
  fixturePath: string,
  json: string,
  rootDir: string = REPO_ROOT,
  writeFn: (fd: number, content: string) => void = (fd, content) =>
    writeFileSync(fd, content, "utf8"),
): void {
  assertNoSymlinkUnderRoot(fixturePath, rootDir);
  const dir = dirname(resolve(fixturePath));
  mkdirSync(dir, { recursive: true });
  const tmp = `${fixturePath}.${String(process.pid)}.${String(Date.now())}.tmp`;
  const fd = openSync(tmp, "wx", 0o644);
  let closed = false;
  try {
    writeFn(fd, json);
    closeSync(fd);
    closed = true;
    renameSync(tmp, fixturePath);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor may already be closed.
      }
    }
    rmSync(tmp, { force: true });
    throw error;
  }
}

if (import.meta.main) {
  if (Object.hasOwn(process.env, "CI")) {
    throw new Error("regen-golden.ts is forbidden when CI is set");
  }
  const name = process.argv[2] ?? "";
  const entry = CASES.get(name);
  if (entry === undefined) {
    throw new Error(`unknown golden case: ${name || "(missing)"}`);
  }
  const text = decodeUtf8Strict(runPythonOracle(entry.args, { input: entry.input }));
  if (!text.endsWith("\n")) {
    throw new Error("python3 oracle output must end with a trailing newline");
  }
  const json = `${JSON.stringify(text.slice(0, -1).split("\n"), null, 2)}\n`;
  assertCleanGoldenText(json);
  writeGoldenAtomically(entry.fixture, json);
}
