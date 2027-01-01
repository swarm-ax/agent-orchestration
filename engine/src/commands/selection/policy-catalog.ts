import { pythonRegex } from "../../parity/regex.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readDescriptor,
  statSync,
} from "../../regular-file.ts";
import { Defer, loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
import { pyJoin } from "../shared/paths.ts";
import { deferralReason } from "../shared/result.ts";
import { skillFile } from "./io.ts";
import { deferNow, modelledText, utf8, type SelectionEnv } from "./types.ts";

const longNumber = pythonRegex("[0-9]{640}");

function readCatalogText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) deferNow("catalog needs a regular file");
    const text = utf8.decode(readDescriptor(fd)).replaceAll("\r\n", "\n");
    modelledText(text);
    if (longNumber.test(text)) deferNow("catalog integer needs Python");
    return text;
  } finally {
    closeSync(fd);
  }
}

function missing(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) === undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR" || code === "ELOOP") return true;
    throw error;
  }
}

/** Ordinary policy uses an empty catalog when its base is absent. Context model lookup opens it. */
export function policyCatalog(
  given: string,
  assetsPath: string,
  env: SelectionEnv,
  allowMissing: boolean,
): Catalog {
  const base = given === "" ? skillFile("catalog.yaml", env.env) : pyJoin(env.cwd, given);
  try {
    if (allowMissing && missing(base)) return new Map();
    const catalog = loadCatalog(
      base,
      assetsPath,
      (local) => {
        try {
          return missing(local) ? undefined : readCatalogText(local);
        } catch {
          return deferNow("local catalog needs Python");
        }
      },
      given === "" ? undefined : readCatalogText,
    );
    // Ordinary policy iterates the value as written, unlike context lookup's `models or []`.
    const models = catalog.get("models");
    if (
      allowMissing &&
      models !== undefined &&
      models !== "" &&
      !Array.isArray(models) &&
      !(models instanceof Map)
    )
      deferNow("policy catalog models need Python");
    return catalog;
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    return deferNow(deferralReason(error) ?? "catalog needs Python");
  }
}
