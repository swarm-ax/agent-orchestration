import { readFileSync } from "node:fs";

import type { YamlValue } from "../../core/yaml.ts";
import { reviewWriter } from "../review/review-append.ts";
import { appendStream } from "./ordered-store.ts";

const [path = "", layout, stream, version = "", count, limit] = process.argv.slice(2);
const split = layout === "split";
const rotateAt = Number(limit);
if (Number(count) > 1 && rotateAt === 0) {
  console.log("ready");
  readFileSync(0, "utf8");
}
for (let i = 0; i < Number(count); i++) {
  const event = stream === "usage" ? "usage" : "review-round";
  const key = event + i;
  const row = { event, i, _ledger_order: 999 };
  if (stream === "review") {
    const write = reviewWriter(
      path,
      {
        map: new Map<string, YamlValue>([
          [
            "preferences",
            new Map<string, YamlValue>([
              [
                "ledger",
                new Map<string, YamlValue>([
                  ["layout", layout ?? "single"],
                  ["rotate_bytes", rotateAt],
                ]),
              ],
            ]),
          ],
        ]),
        text: "",
      },
      { env: process.env, skillVersion: version, key: () => key, ordered: true, durable: false },
    );
    write.check();
    write(row, () => undefined, undefined, { event: "gate", i });
  } else {
    appendStream(
      path,
      { split, telemetry: true, rotateAt: 0, usageRotateAt: rotateAt, durable: false },
      () => [
        JSON.stringify({
          event,
          i,
          host_id: "h",
          idempotency_key: key,
          skill_version: version,
        }) + "\n",
      ],
    );
  }
}
