#!/usr/bin/env node
/**
 * Independent public verifier for Humanity Protocol 2080 signed .mp4 files.
 * Runs completely without our API server:
 *   1. Verifies the file's signatures, 2s fMP4 hash chain, and liveness with `@hp/core` (`verifyMp4Buffer`).
 *      Refuses immediately if the file itself fails verification.
 *   2. Reads `anchoredAt(root_hash)` directly from `RootAnchorRegistry` over EVM JSON-RPC.
 *
 * Usage:
 *   node scripts/verify-public.mjs <file.mp4> --rpc <url> --contract <addr>
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const ARTIFACT_PATH = resolve(ROOT_DIR, "contracts", "RootAnchorRegistry.json");
const apiRequire = createRequire(resolve(ROOT_DIR, "apps", "api", "package.json"));

function parseArgs(argv) {
  const out = { file: null, rpc: null, contract: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--rpc" && argv[i + 1]) out.rpc = argv[++i];
    else if (token === "--contract" && argv[i + 1]) out.contract = argv[++i];
    else if (token === "--help" || token === "-h") out.help = true;
    else if (!token.startsWith("-") && !out.file) out.file = token;
  }
  return out;
}

async function loadVerifyMp4Buffer() {
  // Enable tsx ESM API so plain `node scripts/verify-public.mjs` imports @hp/core TS source directly.
  const tsxApiEntry = apiRequire.resolve("tsx/esm/api");
  const { register: registerTsx } = await import(pathToFileURL(tsxApiEntry).href);
  const unregister = registerTsx();
  const coreEntry = pathToFileURL(resolve(ROOT_DIR, "packages", "core", "index.ts")).href;
  const core = await import(coreEntry);
  return { verifyMp4Buffer: core.verifyMp4Buffer, unregister };
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help || !cli.file) {
    console.log("Usage: node scripts/verify-public.mjs <file.mp4> --rpc <url> --contract <addr>");
    process.exitCode = cli.help ? 0 : 1;
    return;
  }

  const rpcUrl = (cli.rpc ?? process.env.CHAIN_RPC_URL ?? "").trim();
  const contractRaw = (cli.contract ?? process.env.CHAIN_CONTRACT_ADDRESS ?? "").trim();

  if (!rpcUrl) {
    console.error("INVALID: missing --rpc <url> (or CHAIN_RPC_URL).");
    process.exitCode = 1;
    return;
  }

  const viem = apiRequire("viem");
  if (!contractRaw || !viem.isAddress(contractRaw)) {
    console.error("INVALID: missing or invalid --contract <address> (or CHAIN_CONTRACT_ADDRESS).");
    process.exitCode = 1;
    return;
  }

  const filePath = resolve(process.cwd(), cli.file);
  if (!existsSync(filePath)) {
    console.error(`INVALID: file not found: ${filePath}`);
    process.exitCode = 1;
    return;
  }

  // Step 1: Verify the MP4 cryptographically & physically FIRST using @hp/core verifyMp4Buffer.
  const { verifyMp4Buffer, unregister } = await loadVerifyMp4Buffer();
  try {
    const fileBytes = new Uint8Array(readFileSync(filePath));
    const verification = await verifyMp4Buffer(fileBytes);

    if (
      verification.tier !== "verified_human_original" ||
      !verification.manifest ||
      !verification.signature_valid ||
      !verification.chain_valid ||
      !verification.liveness_passed
    ) {
      console.error(`INVALID: file failed verifyMp4Buffer (tier=${verification.tier})`);
      for (const reason of verification.reasons) {
        console.error(`  - ${reason}`);
      }
      process.exitCode = 1;
      return;
    }

    // Step 2: Query public EVM registry directly without our API server.
    const rootHashHex = verification.manifest.root_hash.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(rootHashHex)) {
      console.error("INVALID: manifest root_hash is not a valid 32-byte hex digest");
      process.exitCode = 1;
      return;
    }
    const rootHashBytes32 = `0x${rootHashHex}`;

    try {
      const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8"));
      const transport = viem.http(rpcUrl, { timeout: 10_000, retryCount: 0 });
      const publicClient = viem.createPublicClient({ transport });
      const [chainId, anchoredAtSec] = await Promise.all([
        publicClient.getChainId(),
        publicClient.readContract({
          address: contractRaw,
          abi: artifact.abi,
          functionName: "anchoredAt",
          args: [rootHashBytes32],
        }),
      ]);

      if (typeof anchoredAtSec !== "bigint" || anchoredAtSec === 0n) {
        console.error(
          `INVALID: file passed verifyMp4Buffer, but root_hash ${rootHashBytes32} is NOT anchored at ${contractRaw} (chain ${chainId})`,
        );
        process.exitCode = 1;
        return;
      }

      const anchoredIso = new Date(Number(anchoredAtSec) * 1000).toISOString();
      const validChunks = verification.chunks.filter((c) => c.status === "valid").length;
      console.log("VALID");
      console.log(`Anchored at: ${anchoredIso} (unix ${anchoredAtSec.toString()})`);
      console.log(`Root hash:   ${rootHashBytes32}`);
      console.log(`Contract:    ${contractRaw} (chain ${chainId})`);
      console.log(`Captured at: ${verification.manifest.captured_at_iso}`);
      console.log(
        `Integrity:   tier=${verification.tier}, chunks=${validChunks}/${verification.chunks.length}, pq=${verification.quantum_safe ? "quantum-safe" : "classical"}`,
      );
    } catch (err) {
      console.error(`INVALID: RPC query failed (${err instanceof Error ? err.message : String(err)})`);
      process.exitCode = 1;
    }
  } finally {
    await unregister();
  }
}

await main();
