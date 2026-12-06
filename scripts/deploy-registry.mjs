#!/usr/bin/env node
/**
 * Deploy RootAnchorRegistry to any EVM JSON-RPC endpoint (Anvil, Hardhat, Base Sepolia).
 *
 * Usage:
 *   node scripts/deploy-registry.mjs --rpc http://127.0.0.1:8545
 *   CHAIN_RPC_URL=http://127.0.0.1:8545 CHAIN_PRIVATE_KEY=0x... node scripts/deploy-registry.mjs
 *
 * Security: CHAIN_PRIVATE_KEY is never printed or logged.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const ARTIFACT_PATH = resolve(ROOT_DIR, "contracts", "RootAnchorRegistry.json");
const apiRequire = createRequire(resolve(ROOT_DIR, "apps", "api", "package.json"));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--rpc" && argv[i + 1]) args.rpc = argv[++i];
    else if (token === "--private-key" && argv[i + 1]) args.privateKey = argv[++i];
    else if (token === "--help" || token === "-h") args.help = true;
  }
  return args;
}

function normalizePrivateKey(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return `0x${hex.toLowerCase()}`;
}

function redact(msg, secret) {
  if (!secret) return msg;
  const bare = secret.startsWith("0x") ? secret.slice(2) : secret;
  return String(msg).replaceAll(secret, "[REDACTED]").replaceAll(bare, "[REDACTED]");
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    console.log("Usage: node scripts/deploy-registry.mjs --rpc <url> [--private-key <0x...>]");
    console.log("Env fallbacks: CHAIN_RPC_URL, CHAIN_PRIVATE_KEY");
    return;
  }

  const rpcUrl = (cli.rpc ?? process.env.CHAIN_RPC_URL ?? "").trim();
  const privateKey = normalizePrivateKey(cli.privateKey ?? process.env.CHAIN_PRIVATE_KEY);

  if (!rpcUrl) {
    console.error("ERROR: Missing RPC URL. Pass --rpc <url> or set CHAIN_RPC_URL.");
    process.exitCode = 1;
    return;
  }
  if (!privateKey) {
    console.error("ERROR: Missing or invalid private key. Pass --private-key or set CHAIN_PRIVATE_KEY.");
    process.exitCode = 1;
    return;
  }

  try {
    const viem = apiRequire("viem");
    const { privateKeyToAccount } = apiRequire("viem/accounts");
    const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8"));

    const transport = viem.http(rpcUrl, { timeout: 15_000, retryCount: 0 });
    const publicClient = viem.createPublicClient({ transport });
    const chainId = await publicClient.getChainId();
    const chain = viem.defineChain({
      id: chainId,
      name: `hp-anchor-${chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });

    const account = privateKeyToAccount(privateKey);
    const walletClient = viem.createWalletClient({ account, chain, transport });

    const txHash = await walletClient.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args: [],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 20_000 });
    if (receipt.status !== "success" || !receipt.contractAddress) {
      throw new Error("Deployment transaction failed or produced no contract address");
    }

    console.log(`Contract deployed: ${receipt.contractAddress}`);
    console.log(`Owner:             ${account.address}`);
    console.log(`Chain ID:          ${chainId}`);
    console.log(`Tx hash:           ${txHash}`);
    console.log("");
    console.log("Add to your root .env:");
    console.log(`CHAIN_RPC_URL=${rpcUrl}`);
    console.log(`CHAIN_CONTRACT_ADDRESS=${receipt.contractAddress}`);
    console.log("CHAIN_PRIVATE_KEY=<deployer-private-key>");
  } catch (err) {
    console.error(`ERROR: ${redact(err instanceof Error ? err.message : String(err), privateKey)}`);
    process.exitCode = 1;
  }
}

await main();
