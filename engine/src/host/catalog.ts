// The catalog facet of the host layer: the bundled catalog merged with `catalog.local.yaml` beside
// the assets. Read only.
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { deferNow } from "../commands/shared/result.ts";
import { Defer, loadCatalog, type Catalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import type { HostInput } from "./types.ts";

const MAX_BYTES = 1024 * 1024;

export function openCatalog(input: HostInput, path?: string): Catalog {
  const assets = resolve(input.cwd, input.assetsPath);
  const local = resolve(dirname(assets), "catalog.local.yaml");
  // A pipe or device would block or be consumed: only a plain file is opened.
  try {
    const info = statSync(local, { throwIfNoEntry: false });
    if (info !== undefined && (!info.isFile() || info.size > MAX_BYTES))
      deferNow("local catalog is not a plain file");
    if (path !== undefined) {
      const file = statSync(path);
      if (!file.isFile() || file.size > MAX_BYTES) deferNow("local catalog is not a plain file");
    }
    return loadCatalog(path ?? skillFile("catalog.yaml"), assets);
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) deferNow("local catalog cannot be inspected");
    throw error;
  }
}
