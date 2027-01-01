import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import { loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { resolveRewrites } from "../shared/blank-path.ts";
import { deferNow } from "../shared/result.ts";
import type { LedgerMutationEnv } from "./common.ts";

/** Read a catalog without opening a named pipe in blocking mode. */
function readCatalogText(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) deferNow("catalog is not a regular file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(readFileSync(fd))
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n");
  } catch {
    return deferNow("catalog file needs Python");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function logCatalog(flags: Flags, env: LedgerMutationEnv): () => Catalog {
  let loaded: Catalog | undefined;
  return () => {
    if (loaded !== undefined) return loaded;
    const catalog = text(flags, "--catalog");
    if (resolveRewrites(catalog)) deferNow("catalog path needs Python");
    const path = catalog === "" ? skillFile("catalog.yaml") : resolve(env.cwd, catalog);
    const assets = resolve(env.cwd, env.assetsPath);
    loaded = loadCatalog(
      path,
      assets,
      (local) => (existsSync(local) ? readCatalogText(local) : undefined),
      readCatalogText,
    );
    return loaded;
  };
}
