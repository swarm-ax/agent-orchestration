// The `TargetReader` land-check uses (X2): `gatherTarget` and `admitTarget` over one checkout.
import type { YamlMap } from "../../core/yaml.ts";
import type { TargetReader } from "./ports.ts";
import { admitTarget } from "./target-admit.ts";
import type { FactReader } from "./target-facts.ts";
import { gatherTarget } from "./target-gather.ts";

export function targetReader(
  reader: FactReader & { readonly assets: YamlMap; readonly emit: (line: string) => void },
): TargetReader {
  const { git, root: repoDir, emit } = reader;
  return {
    // Land-check never sets `a._coordinates`, so no snapshot tip is recorded.
    gather: (a, state) => gatherTarget({ ...reader, a, state, snapshotTip: () => undefined }),
    admit: (a, target, replay) => admitTarget({ a, target, replay, repoDir, git, emit }),
  };
}
