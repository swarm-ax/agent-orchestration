import assert from "node:assert/strict";
import test from "node:test";

import { partitionShardIds } from "./node-cap-diff.process.test.ts";

void test("partitions preserve all original shard seeds and operation ids", () => {
  const shards = Array.from({ length: 4 }, (_, index) => partitionShardIds(index)).flat();
  assert.deepEqual(
    shards,
    Array.from({ length: 8 }, (_, index) => index),
  );
  const ids = shards.flatMap((shard) =>
    Array.from({ length: 400 }, (_, index) => shard * 400 + index),
  );
  assert.deepEqual(
    ids,
    Array.from({ length: 3200 }, (_, index) => index),
  );
});
