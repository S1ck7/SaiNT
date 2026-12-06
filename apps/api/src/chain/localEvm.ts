// In-process local EVM JSON-RPC node backed by @ethereumjs/vm for automated D-019 tests.
// Executes real compiled Solidity bytecode over real HTTP JSON-RPC so viem & CLI scripts
// exercise the exact same wire protocol as Anvil / Hardhat / Base Sepolia without external binaries.

import http from "node:http";
import type { AddressInfo } from "node:net";
import { createBlock } from "@ethereumjs/block";
import { Hardfork, Mainnet, createCustomCommon } from "@ethereumjs/common";
import { createTxFromRLP } from "@ethereumjs/tx";
import { Account, Address, bytesToHex, hexToBytes } from "@ethereumjs/util";
import { createVM, runTx } from "@ethereumjs/vm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/** Ephemeral keys funded only in the in-memory test EVM. */
export const TEST_OWNER_KEY = generatePrivateKey();
export const TEST_OTHER_KEY = generatePrivateKey();

interface StoredReceipt {
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  blockNumber: string;
  from: string;
  to: string | null;
  cumulativeGasUsed: string;
  gasUsed: string;
  effectiveGasPrice: string;
  contractAddress: string | null;
  logs: Array<{
    address: string;
    topics: string[];
    data: string;
    blockNumber: string;
    transactionHash: string;
    transactionIndex: string;
    blockHash: string;
    logIndex: string;
    removed: boolean;
  }>;
  logsBloom: string;
  status: string;
  type: string;
}

interface StoredBlock {
  number: bigint;
  hash: string;
  timestamp: bigint;
}

function toHexQty(n: bigint | number): string {
  return `0x${BigInt(n).toString(16)}`;
}

function normalizeHex(input: string | undefined): `0x${string}` {
  if (!input || input === "0x") return "0x";
  return (input.startsWith("0x") ? input : `0x${input}`) as `0x${string}`;
}

export interface LocalEvmServer {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly ownerAddress: `0x${string}`;
  readonly otherAddress: `0x${string}`;
  advanceTime(seconds: number): void;
  close(): Promise<void>;
}

export async function startLocalEvm(chainId = 31337): Promise<LocalEvmServer> {
  const common = createCustomCommon({ chainId }, Mainnet, { hardfork: Hardfork.Paris });
  const vm = await createVM({ common });

  const owner = privateKeyToAccount(TEST_OWNER_KEY);
  const other = privateKeyToAccount(TEST_OTHER_KEY);
  const initialBalance = 100n * 10n ** 18n;

  for (const addrHex of [owner.address, other.address]) {
    const addr = new Address(hexToBytes(addrHex));
    await vm.stateManager.putAccount(addr, new Account(0n, initialBalance));
  }

  let blockNumber = 0n;
  let currentTimestamp = BigInt(Math.floor(Date.now() / 1000));
  const blocks = new Map<bigint, StoredBlock>();
  const receipts = new Map<string, StoredReceipt>();

  const makeBlockHash = (num: bigint) =>
    `0x${num.toString(16).padStart(64, "0")}`;

  blocks.set(0n, { number: 0n, hash: makeBlockHash(0n), timestamp: currentTimestamp });

  const handleRpc = async (method: string, params: unknown[] = []): Promise<unknown> => {
    switch (method) {
      case "eth_chainId":
      case "net_version":
        return method === "net_version" ? String(chainId) : toHexQty(chainId);

      case "eth_blockNumber":
        return toHexQty(blockNumber);

      case "eth_gasPrice":
        return toHexQty(1_000_000_000n); // 1 gwei

      case "eth_maxPriorityFeePerGas":
        return toHexQty(1_000_000_000n);

      case "eth_getTransactionCount": {
        const addrHex = String(params[0] ?? "") as `0x${string}`;
        const acc = await vm.stateManager.getAccount(new Address(hexToBytes(addrHex)));
        return toHexQty(acc?.nonce ?? 0n);
      }

      case "eth_getBalance": {
        const addrHex = String(params[0] ?? "") as `0x${string}`;
        const acc = await vm.stateManager.getAccount(new Address(hexToBytes(addrHex)));
        return toHexQty(acc?.balance ?? 0n);
      }

      case "eth_getCode": {
        const addrHex = String(params[0] ?? "") as `0x${string}`;
        const code = await vm.stateManager.getCode(new Address(hexToBytes(addrHex)));
        return bytesToHex(code);
      }

      case "eth_getBlockByNumber": {
        const tag = String(params[0] ?? "latest");
        const num = tag === "latest" || tag === "pending" ? blockNumber : BigInt(tag);
        const blk = blocks.get(num) ?? blocks.get(blockNumber)!;
        return {
          number: toHexQty(blk.number),
          hash: blk.hash,
          parentHash: makeBlockHash(blk.number > 0n ? blk.number - 1n : 0n),
          timestamp: toHexQty(blk.timestamp),
          gasLimit: toHexQty(30_000_000n),
          gasUsed: toHexQty(0n),
          baseFeePerGas: toHexQty(1_000_000_000n),
          transactions: [],
        };
      }

      case "eth_estimateGas": {
        const txReq = (params[0] ?? {}) as Record<string, string | undefined>;
        await vm.stateManager.checkpoint();
        try {
          const res = await vm.evm.runCall({
            caller: txReq.from ? new Address(hexToBytes(normalizeHex(txReq.from))) : undefined,
            to: txReq.to ? new Address(hexToBytes(normalizeHex(txReq.to))) : undefined,
            data: hexToBytes(normalizeHex(txReq.data ?? txReq.input)),
            value: txReq.value ? BigInt(txReq.value) : 0n,
            gasLimit: 5_000_000n,
          });
          if (res.execResult.exceptionError) {
            const revertData = bytesToHex(res.execResult.returnValue);
            const err = new Error(
              `Execution reverted: ${res.execResult.exceptionError.error}`,
            ) as Error & { code?: number; data?: string };
            err.code = 3;
            err.data = revertData;
            throw err;
          }
          return toHexQty(res.execResult.executionGasUsed + 100_000n);
        } finally {
          await vm.stateManager.revert();
        }
      }

      case "eth_call": {
        const txReq = (params[0] ?? {}) as Record<string, string | undefined>;
        await vm.stateManager.checkpoint();
        try {
          const res = await vm.evm.runCall({
            caller: txReq.from ? new Address(hexToBytes(normalizeHex(txReq.from))) : undefined,
            to: txReq.to ? new Address(hexToBytes(normalizeHex(txReq.to))) : undefined,
            data: hexToBytes(normalizeHex(txReq.data ?? txReq.input)),
            value: txReq.value ? BigInt(txReq.value) : 0n,
            gasLimit: 5_000_000n,
          });
          if (res.execResult.exceptionError) {
            const err = new Error(
              `Execution reverted: ${res.execResult.exceptionError.error}`,
            ) as Error & { code?: number; data?: string };
            err.code = 3;
            err.data = bytesToHex(res.execResult.returnValue);
            throw err;
          }
          return bytesToHex(res.execResult.returnValue);
        } finally {
          await vm.stateManager.revert();
        }
      }

      case "eth_sendRawTransaction": {
        const rawHex = normalizeHex(String(params[0] ?? ""));
        const tx = createTxFromRLP(hexToBytes(rawHex), { common });
        blockNumber += 1n;
        const block = createBlock(
          {
            header: {
              number: blockNumber,
              timestamp: currentTimestamp,
              gasLimit: 30_000_000n,
              baseFeePerGas: 1_000_000_000n,
            },
          },
          { common },
        );

        const result = await runTx(vm, { tx, block, skipBlockGasLimitValidation: true });
        const txHash = bytesToHex(tx.hash());
        const bHash = makeBlockHash(blockNumber);
        blocks.set(blockNumber, { number: blockNumber, hash: bHash, timestamp: currentTimestamp });

        const rawLogs = result.execResult.logs ?? [];
        const formattedLogs = rawLogs.map((log, idx) => ({
          address: bytesToHex(log[0]),
          topics: log[1].map((t) => bytesToHex(t)),
          data: bytesToHex(log[2]),
          blockNumber: toHexQty(blockNumber),
          transactionHash: txHash,
          transactionIndex: "0x0",
          blockHash: bHash,
          logIndex: toHexQty(idx),
          removed: false,
        }));

        const status = result.execResult.exceptionError ? "0x0" : "0x1";
        receipts.set(txHash, {
          transactionHash: txHash,
          transactionIndex: "0x0",
          blockHash: bHash,
          blockNumber: toHexQty(blockNumber),
          from: tx.getSenderAddress().toString(),
          to: tx.to ? tx.to.toString() : null,
          cumulativeGasUsed: toHexQty(result.totalGasSpent),
          gasUsed: toHexQty(result.totalGasSpent),
          effectiveGasPrice: toHexQty(1_000_000_000n),
          contractAddress: result.createdAddress ? result.createdAddress.toString() : null,
          logs: formattedLogs,
          logsBloom: `0x${"0".repeat(512)}`,
          status,
          type: toHexQty(tx.type),
        });
        return txHash;
      }

      case "eth_getTransactionReceipt": {
        const hash = String(params[0] ?? "").toLowerCase();
        return receipts.get(hash) ?? null;
      }

      default:
        throw new Error(`Unsupported JSON-RPC method: ${method}`);
    }
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const isBatch = Array.isArray(parsed);
        const list = isBatch ? parsed : [parsed];
        const responses = [];
        for (const item of list) {
          try {
            const result = await handleRpc(item.method, item.params);
            responses.push({ jsonrpc: "2.0", id: item.id, result });
          } catch (err) {
            const rpcErr = err as Error & { code?: number; data?: string };
            responses.push({
              jsonrpc: "2.0",
              id: item.id,
              error: {
                code: rpcErr.code ?? -32000,
                message: rpcErr.message || "RPC error",
                ...(rpcErr.data ? { data: rpcErr.data } : {}),
              },
            });
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(isBatch ? responses : responses[0]));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    rpcUrl: `http://127.0.0.1:${port}`,
    chainId,
    ownerAddress: owner.address,
    otherAddress: other.address,
    advanceTime(seconds: number) {
      currentTimestamp += BigInt(Math.max(1, Math.round(seconds)));
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
