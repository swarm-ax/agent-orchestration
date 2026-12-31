import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { engineFile } from "./engine-paths.ts";

await test("only engine-paths.ts resolves a path beside the code", () => {
  const source = engineFile("src");
  const beside = ["url", "dirname", "filename"].map((key) => "import.meta." + key);
  beside.push("__dirname", "__filename");
  const found = readdirSync(source, { recursive: true, encoding: "utf8" }).filter((name) => {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".fixture.ts"))
      return false;
    const text = readFileSync(`${source}/${name}`, "utf8");
    return !name.includes("fixtures/") && beside.some((word) => text.includes(word));
  });
  assert.deepEqual(
    found,
    ["engine-paths.ts"],
    "action: resolve the file with engineFile() (checkout only), selfEntry() or skillFile(); " +
      "the downloaded bundle has nothing beside it",
  );
});
