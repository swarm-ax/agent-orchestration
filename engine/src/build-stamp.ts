import process from "node:process";

export function buildStamp(): {
  sourceHash: string;
  engineVersion: string;
  sourceTree: string;
} {
  return {
    sourceHash: process.env.COMPILED_ENGINE_SOURCE_HASH ?? "",
    engineVersion: process.env.AO_BUILD_ENGINE_VERSION ?? "",
    sourceTree: process.env.AO_BUILD_SOURCE_TREE ?? "",
  };
}
