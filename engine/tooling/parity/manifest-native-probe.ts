// Native scriptc probe for dirty-tree candidate_manifest_sha256 parity in review-round.
import { writeFileSync } from "node:fs";
import process from "node:process";

import { attachManifest } from "../../src/commands/review/manifest.ts";

const [repoDir = "", base = "", head = "", outPath = ""] = process.argv.slice(2);
const baseRow = { dirty: true, base, head, result: "clean" };
const written = { ...baseRow, ...attachManifest(repoDir, baseRow, process.env) };
writeFileSync(outPath, `${JSON.stringify(written)}\n`);
