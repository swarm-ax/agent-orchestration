import { homedir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";

import { assetsPath } from "./core/assets.ts";

export const assets = (): string => {
  const home = process.env.HOME;
  return resolve(assetsPath(process.env, home !== undefined && home !== "" ? home : homedir()));
};
