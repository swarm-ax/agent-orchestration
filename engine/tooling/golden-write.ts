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

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function assertSafeTarget(target: string, rootDir: string): void {
  const root = resolve(rootDir);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`refusing to write golden outside repo root: ${target}`);
  }
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`refusing to write golden through symlink: ${current}`);
      }
      if (current === target && !stat.isFile()) {
        throw new Error(`refusing to overwrite non-regular golden fixture: ${target}`);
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
  const target = resolve(fixturePath);
  assertSafeTarget(target, rootDir);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`;
  const fd = openSync(tmp, "wx", 0o644);
  let closed = false;
  try {
    writeFn(fd, json);
    closeSync(fd);
    closed = true;
    renameSync(tmp, target);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor may already be closed.
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `golden write failed and temp cleanup failed for ${tmp}`,
      );
    }
    throw error;
  }
}
