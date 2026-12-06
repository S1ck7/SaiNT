import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Abi, Hex } from "viem";

export interface RegistryArtifact {
  readonly contractName: string;
  readonly solcVersion: string;
  readonly evmVersion: string;
  readonly abi: Abi;
  readonly bytecode: Hex;
  readonly deployedBytecode: Hex;
}

const ARTIFACT_PATH = resolve(import.meta.dirname, "../../../../contracts/RootAnchorRegistry.json");

let cachedArtifact: RegistryArtifact | null = null;

export function loadRegistryArtifact(): RegistryArtifact {
  if (!cachedArtifact) {
    cachedArtifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8")) as RegistryArtifact;
  }
  return cachedArtifact;
}

/** Converts a 64-char hex SHA-256 root_hash (with or without 0x) into a canonical EVM bytes32 Hex. */
export function rootHashToBytes32(rootHash: string): Hex {
  const clean = rootHash.startsWith("0x") || rootHash.startsWith("0X") ? rootHash.slice(2) : rootHash;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("Invalid root_hash: expected 64 hex characters");
  }
  return `0x${clean.toLowerCase()}`;
}
