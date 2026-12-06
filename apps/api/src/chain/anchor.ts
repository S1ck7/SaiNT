// Optional EVM public anchoring of manifest root_hash.
// Strictly server-only: CHAIN_PRIVATE_KEY is never logged, returned, or bundled into @hp/web.

import { createHash } from "node:crypto";

import type { LedgerRecord } from "@hp/schema";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  isAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadRegistryArtifact, rootHashToBytes32 } from "./registryArtifact";

export type AnchorReceipt = NonNullable<LedgerRecord["anchor"]>;

export interface AnchorConfig {
  readonly rpcUrl: string;
  readonly contractAddress: Address;
  readonly privateKey: Hex;
}

export interface AnchorLogger {
  info?(obj: Record<string, unknown>, msg: string): void;
  warn?(obj: Record<string, unknown>, msg: string): void;
}

function normalizePrivateKey(raw: string | undefined): Hex | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return `0x${hex.toLowerCase()}`;
}

/**
 * Reads D-019 anchoring config from env. Returns `null` (complete no-op) if any required
 * variable is unset or malformed so offline/unconfigured runs never fail.
 */
// SHA-256 fingerprints of the two well-known Anvil/Hardhat development keys.
const PUBLIC_DEV_KEY_FINGERPRINTS = new Set([
  "59891c96881dfbcf7d2ddc270b7813e666694fbbffe8ddd2736bf91c1b0e85d4",
  "bca4c2c0761d850f0c403a699280f70f86ab6659a611ada431019203cd66098f",
]);

export function readAnchorConfig(env: NodeJS.ProcessEnv = process.env): AnchorConfig | null {
  const rpcUrl = env.CHAIN_RPC_URL?.trim();
  const contractRaw = env.CHAIN_CONTRACT_ADDRESS?.trim();
  const privateKey = normalizePrivateKey(env.CHAIN_PRIVATE_KEY);

  if (!rpcUrl || !contractRaw || !privateKey) return null;
  // Public Anvil/Hardhat dev keys (anyone can sign with them): never accept them in production.
  if (env.NODE_ENV === "production") {
    const fingerprint = createHash("sha256").update(Buffer.from(privateKey.slice(2), "hex")).digest("hex");
    if (PUBLIC_DEV_KEY_FINGERPRINTS.has(fingerprint)) return null;
  }
  if (!/^https?:\/\//i.test(rpcUrl)) return null;
  if (!isAddress(contractRaw)) return null;

  return {
    rpcUrl,
    contractAddress: contractRaw,
    privateKey,
  };
}

/** Redacts any accidental private key occurrence from third-party error messages. */
function redactError(err: unknown, privateKey: string): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const bare = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
  return raw
    .replaceAll(privateKey, "[REDACTED]")
    .replaceAll(bare, "[REDACTED]")
    .slice(0, 300);
}

function buildChain(chainId: number, rpcUrl: string) {
  return defineChain({
    id: chainId,
    name: `hp-anchor-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

/**
 * Anchors `rootHash` on the configured RootAnchorRegistry contract and waits for mining.
 * Never logs or exposes `CHAIN_PRIVATE_KEY`.
 */
export async function anchorRootHash(
  rootHash: string,
  config: AnchorConfig | null = readAnchorConfig(),
  options: { timeoutMs?: number } = {},
): Promise<AnchorReceipt | null> {
  if (!config) return null;

  const timeoutMs = options.timeoutMs ?? 12_000;
  const artifact = loadRegistryArtifact();
  const bytes32Hash = rootHashToBytes32(rootHash);
  const transport = http(config.rpcUrl, { timeout: timeoutMs, retryCount: 0 });
  const publicClient = createPublicClient({ transport });

  const chainId = await publicClient.getChainId();
  const chain = buildChain(chainId, config.rpcUrl);
  const account = privateKeyToAccount(config.privateKey);
  const walletClient = createWalletClient({ account, chain, transport });

  const txHash = await walletClient.writeContract({
    address: config.contractAddress,
    abi: artifact.abi,
    functionName: "anchor",
    args: [bytes32Hash],
  });

  const receipt = await publicClient.waitForTransactionReceipt({
    hash: txHash,
    timeout: timeoutMs,
  });
  if (receipt.status !== "success") {
    throw new Error("Anchor transaction reverted");
  }

  const anchoredSec = (await publicClient.readContract({
    address: config.contractAddress,
    abi: artifact.abi,
    functionName: "anchoredAt",
    args: [bytes32Hash],
  })) as bigint;

  let timestampSec = Number(anchoredSec);
  if (!Number.isFinite(timestampSec) || timestampSec <= 0) {
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    timestampSec = Number(block.timestamp);
  }

  return {
    chain_id: chainId,
    contract: config.contractAddress,
    tx_hash: txHash,
    anchored_at_iso: new Date(timestampSec * 1000).toISOString(),
  };
}

/** Read-only query of `anchoredAt(rootHash)` from any EVM JSON-RPC endpoint (no private key needed). */
export async function readAnchoredRootHash(
  rpcUrl: string,
  contractAddress: Address,
  rootHash: string,
  options: { timeoutMs?: number } = {},
): Promise<{ chainId: number; anchoredAtSec: bigint; anchoredAtIso: string | null }> {
  const artifact = loadRegistryArtifact();
  const bytes32Hash = rootHashToBytes32(rootHash);
  const transport = http(rpcUrl, { timeout: options.timeoutMs ?? 10_000, retryCount: 0 });
  const publicClient = createPublicClient({ transport });

  const [chainId, anchoredAtSec] = await Promise.all([
    publicClient.getChainId(),
    publicClient.readContract({
      address: contractAddress,
      abi: artifact.abi,
      functionName: "anchoredAt",
      args: [bytes32Hash],
    }) as Promise<bigint>,
  ]);

  return {
    chainId,
    anchoredAtSec,
    anchoredAtIso: anchoredAtSec > 0n ? new Date(Number(anchoredAtSec) * 1000).toISOString() : null,
  };
}

/**
 * Manages background, non-blocking anchor jobs fired after ledger append.
 * Failures are caught and sanitized; `finalize` is never blocked or failed.
 */
export function createAnchorQueue(
  onAnchored: (sessionId: string, receipt: AnchorReceipt) => void,
  logger?: AnchorLogger,
) {
  const pending = new Set<Promise<void>>();

  function enqueue(sessionId: string, rootHash: string): void {
    const config = readAnchorConfig();
    if (!config) return;

    const job = anchorRootHash(rootHash, config)
      .then((receipt) => {
        if (!receipt) return;
        onAnchored(sessionId, receipt);
        logger?.info?.(
          {
            session_id: sessionId,
            chain_id: receipt.chain_id,
            contract: receipt.contract,
            tx_hash: receipt.tx_hash,
            anchored_at_iso: receipt.anchored_at_iso,
          },
          "Anchored root_hash on-chain",
        );
      })
      .catch((err) => {
        logger?.warn?.(
          {
            session_id: sessionId,
            contract: config.contractAddress,
            error: redactError(err, config.privateKey),
          },
          "On-chain root_hash anchor skipped (RPC error)",
        );
      })
      .finally(() => {
        pending.delete(job);
      });

    pending.add(job);
  }

  async function flush(): Promise<void> {
    await Promise.allSettled([...pending]);
  }

  return { enqueue, flush };
}
