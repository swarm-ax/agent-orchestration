import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface ParityPair {
  readonly source: string;
  readonly vendored: string;
}

interface ContractResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}

interface CheckCiRecoveryOptions {
  readonly repoRoot?: string;
  readonly pairs?: readonly ParityPair[];
  readonly contractPath?: string;
  readonly runContract?: (contractPath: string) => ContractResult;
}

const DEFAULT_PARITY_PAIRS: readonly ParityPair[] = [
  {
    source: "engine/node_modules/@swarm-ax/swarmready/dist/ci-recovery/classifier.js",
    vendored: ".github/swarmready/ci-recovery/classifier.js",
  },
  {
    source: "engine/node_modules/@swarm-ax/swarmready/dist/ci-recovery/github.js",
    vendored: ".github/swarmready/ci-recovery/github.js",
  },
  {
    source: "engine/node_modules/@swarm-ax/swarmready/LICENSE",
    vendored: ".github/swarmready/ci-recovery/LICENSE",
  },
];

const DEFAULT_CONTRACT_PATH = ".github/swarmready/ci-recovery/contract.test.mjs";

function readRequiredBytes(filePath: string, role: string): Buffer {
  try {
    return readFileSync(filePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Missing or unreadable ${role} file: ${filePath} (${detail})`, {
      cause: error,
    });
  }
}

export function checkFileParity(sourcePath: string, vendoredPath: string): void {
  const sourceBytes = readRequiredBytes(sourcePath, "package source");
  const vendoredBytes = readRequiredBytes(vendoredPath, "vendored CI recovery");
  if (!sourceBytes.equals(vendoredBytes)) {
    throw new Error(
      `Vendored CI recovery file differs from package source: ${vendoredPath} !== ${sourcePath}; sync ${vendoredPath} from ${sourcePath}.`,
    );
  }
}

function defaultRunContract(contractPath: string): ContractResult {
  const result = spawnSync(process.execPath, [contractPath], { stdio: "inherit" });
  return {
    status: result.status,
    signal: result.signal,
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

export function checkCiRecovery(options: CheckCiRecoveryOptions = {}): void {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, "../..");
  const pairs = options.pairs ?? DEFAULT_PARITY_PAIRS;
  for (const pair of pairs) {
    checkFileParity(join(repoRoot, pair.source), join(repoRoot, pair.vendored));
  }
  const contractPath = options.contractPath ?? join(repoRoot, DEFAULT_CONTRACT_PATH);
  readRequiredBytes(contractPath, "CI recovery contract test");
  const result = (options.runContract ?? defaultRunContract)(contractPath);
  if (result.error !== undefined) {
    throw new Error(
      `Failed to run CI recovery contract test ${contractPath}: ${result.error.message}`,
      { cause: result.error },
    );
  }
  if (result.signal !== null) {
    throw new Error(
      `CI recovery contract test ${contractPath} terminated by signal ${result.signal}.`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `CI recovery contract test ${contractPath} failed with exit code ${String(result.status)}.`,
    );
  }
}

if (import.meta.main) {
  try {
    checkCiRecovery();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
