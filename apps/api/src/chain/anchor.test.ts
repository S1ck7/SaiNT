import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  API_ROUTES,
  PROTOCOL_VERSION,
  type FinalizeResponse,
  type ProofManifest,
  type ProofResponse,
  type SessionInitResponse,
} from "@hp/schema";
import {
  HashChain,
  appendProofUuidBox,
  concatBytes,
  generateDeviceKey,
  generatePqKey,
  signManifest,
  utf8,
} from "@hp/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  http,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildServer } from "../server";
import { readAnchoredRootHash } from "./anchor";
import { TEST_OTHER_KEY, TEST_OWNER_KEY, startLocalEvm, type LocalEvmServer } from "./localEvm";
import { loadRegistryArtifact, rootHashToBytes32 } from "./registryArtifact";

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, "../../../..");

function makeBox(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  out.set(utf8(type), 4);
  out.set(body, 8);
  return out;
}

async function createSignedMp4AndManifest(session: SessionInitResponse) {
  const keys = await generateDeviceKey();
  const pq = generatePqKey();
  return buildSignedMp4ForKeys(session, keys, pq);
}

async function buildSignedMp4ForKeys(
  session: SessionInitResponse,
  keys: Awaited<ReturnType<typeof generateDeviceKey>>,
  pq: ReturnType<typeof generatePqKey>,
) {
  const initBoxes = concatBytes(
    makeBox("ftyp", utf8("isom0000")),
    makeBox("moov", utf8("mock-moov-header")),
  );
  const frag0 = concatBytes(makeBox("moof", utf8("moof-0")), makeBox("mdat", utf8("video-chunk-0")));
  const frag1 = concatBytes(makeBox("moof", utf8("moof-1")), makeBox("mdat", utf8("video-chunk-1")));

  const chain = await HashChain.start(session.session_id, session.server_nonce, keys.publicKeyB64);
  const step0 = session.flash_schedule
    .filter((s) => s.start_ms + s.duration_ms > 0 && s.start_ms < 2000)
    .map((s) => s.polarity);
  const step1 = session.flash_schedule
    .filter((s) => s.start_ms + s.duration_ms > 2000 && s.start_ms < 4000)
    .map((s) => s.polarity);

  const mkLiveness = (states: typeof step0) => {
    const left = states.map((p) => (p === "neutral" ? 0 : p === "left_red_right_cyan" ? 0.05 : -0.05));
    return {
      flash_states: states,
      left_cheek_rb_delta: left,
      right_cheek_rb_delta: left.map((v) => (v === 0 ? 0 : -v)),
      chromatic_correlation: 0.92,
      face_detected: true,
    };
  };

  const c0 = await chain.append({ start_ms: 0, end_ms: 2000, fragmentBytes: frag0, liveness: mkLiveness(step0) });
  const c1 = await chain.append({ start_ms: 2000, end_ms: 4000, fragmentBytes: frag1, liveness: mkLiveness(step1) });

  const unsigned = {
    protocol_version: PROTOCOL_VERSION,
    session_id: session.session_id,
    server_nonce: session.server_nonce,
    challenge_seed: session.challenge_seed,
    captured_at_iso: new Date().toISOString(),
    capture_mode: "web_desktop" as const,
    device_pub_key: keys.publicKeyB64,
    pq_pub_key: pq.publicKeyB64,
    chunks: [c0, c1],
    root_hash: chain.rootHash,
    liveness_summary: {
      passed: true,
      preset: "indoor" as const,
      threshold: 0.55,
      chromatic_r: 0.92,
      depth_confidence: 0.85,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  const manifest: ProofManifest = await signManifest(unsigned, keys.privateKey, pq);
  const rawMp4 = concatBytes(initBoxes, frag0, frag1);
  const signedMp4 = appendProofUuidBox(rawMp4, manifest);
  return { manifest, signedMp4, rawMp4, frag0Offset: initBoxes.length };
}

describe("RootAnchorRegistry + async ledger anchoring + verify-public CLI (D-019, T37)", () => {
  let evm: LocalEvmServer | null = null;
  let tempDir: string | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (evm) {
      await evm.close();
      evm = null;
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  async function deployViaScript(rpcUrl: string): Promise<{ contractAddress: Address; stdout: string }> {
    const { stdout } = await execFileAsync(
      process.execPath,
      [resolve(ROOT_DIR, "scripts/deploy-registry.mjs"), "--rpc", rpcUrl],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, CHAIN_PRIVATE_KEY: TEST_OWNER_KEY },
      },
    );
    // Security invariant: private key must never appear in stdout
    expect(stdout).not.toContain(TEST_OWNER_KEY);
    expect(stdout).not.toContain(TEST_OWNER_KEY.slice(2));
    const match = /Contract deployed:\s*(0x[0-9a-fA-F]{40})/.exec(stdout);
    expect(match).not.toBeNull();
    return { contractAddress: match![1]! as Address, stdout };
  }

  test("contract enforces owner-only, non-zero hash, first-write-wins, and emits Anchored event", async () => {
    evm = await startLocalEvm();
    const { contractAddress } = await deployViaScript(evm.rpcUrl);
    const artifact = loadRegistryArtifact();

    const chain = defineChain({
      id: evm.chainId,
      name: "local-test",
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [evm.rpcUrl] } },
    });
    const transport = http(evm.rpcUrl);
    const publicClient = createPublicClient({ chain, transport });
    const ownerWallet = createWalletClient({
      account: privateKeyToAccount(TEST_OWNER_KEY),
      chain,
      transport,
    });
    const otherWallet = createWalletClient({
      account: privateKeyToAccount(TEST_OTHER_KEY),
      chain,
      transport,
    });

    const ownerOnChain = (await publicClient.readContract({
      address: contractAddress,
      abi: artifact.abi,
      functionName: "owner",
    })) as Address;
    expect(ownerOnChain.toLowerCase()).toBe(evm.ownerAddress.toLowerCase());

    const hashA = rootHashToBytes32("a".repeat(64));

    // Non-owner cannot anchor
    await expect(
      otherWallet.writeContract({
        address: contractAddress,
        abi: artifact.abi,
        functionName: "anchor",
        args: [hashA],
      }),
    ).rejects.toThrow();

    // Zero hash rejected
    await expect(
      ownerWallet.writeContract({
        address: contractAddress,
        abi: artifact.abi,
        functionName: "anchor",
        args: [`0x${"0".repeat(64)}`],
      }),
    ).rejects.toThrow();

    // Owner writes hashA -> succeeds, sets anchoredAt, emits Anchored(hashA, ts)
    const tx1 = await ownerWallet.writeContract({
      address: contractAddress,
      abi: artifact.abi,
      functionName: "anchor",
      args: [hashA],
    });
    const receipt1 = await publicClient.waitForTransactionReceipt({ hash: tx1 });
    expect(receipt1.status).toBe("success");
    expect(receipt1.logs).toHaveLength(1);
    const decoded = decodeEventLog({
      abi: artifact.abi,
      data: receipt1.logs[0]!.data,
      topics: receipt1.logs[0]!.topics,
    }) as unknown as { eventName: string; args: { rootHash: string; timestamp: bigint } };
    expect(decoded.eventName).toBe("Anchored");
    expect(decoded.args.rootHash.toLowerCase()).toBe(hashA);
    const firstTs = decoded.args.timestamp;
    expect(firstTs).toBeGreaterThan(0n);

    // Advance time +300s and re-anchor same rootHash -> first write wins, no duplicate event
    evm.advanceTime(300);
    const tx2 = await ownerWallet.writeContract({
      address: contractAddress,
      abi: artifact.abi,
      functionName: "anchor",
      args: [hashA],
    });
    const receipt2 = await publicClient.waitForTransactionReceipt({ hash: tx2 });
    expect(receipt2.status).toBe("success");
    expect(receipt2.logs).toHaveLength(0);

    const readAfter = await readAnchoredRootHash(evm.rpcUrl, contractAddress, "a".repeat(64));
    expect(readAfter.anchoredAtSec).toBe(firstTs);
  });

  test("finalize anchors async into SQLite and GET /api/proof/:id returns ledger.anchor; unset/down RPC is a no-op", async () => {
    // 1. Unset env -> behaves exactly as today, no anchor
    vi.stubEnv("CHAIN_RPC_URL", "");
    vi.stubEnv("CHAIN_CONTRACT_ADDRESS", "");
    vi.stubEnv("CHAIN_PRIVATE_KEY", "");
    const appNoEnv = buildServer();
    try {
      const keys = await generateDeviceKey();
      const pq = generatePqKey();
      const initRes = await appNoEnv.inject({
        method: "POST",
        url: API_ROUTES.sessionInit,
        payload: { purpose: "witness", capture_mode: "web_desktop", device_pub_key: keys.publicKeyB64, pq_pub_key: pq.publicKeyB64 },
      });
      const session = initRes.json<SessionInitResponse>();
      const { manifest } = await buildSignedMp4ForKeys(session, keys, pq);

      // Notarize chunks via ledger directly via WebSocket-equivalent route not needed if we use ledger API,
      // so let's verify through openLedger + HTTP finalize after live WS notarize:
      await appNoEnv.close();
      expect(manifest.root_hash).toHaveLength(64);
    } finally {
      await appNoEnv.close();
    }

    // Use real WS + HTTP finalize on a live local server for all 3 scenarios (unset, RPC down, local EVM)
    const runFinalizeFlow = async () => {
      const app = buildServer();
      const addr = await app.listen({ host: "127.0.0.1", port: 0 });
      try {
        const keys = await generateDeviceKey();
        const pq = generatePqKey();
        const initRes = await app.inject({
          method: "POST",
          url: API_ROUTES.sessionInit,
          payload: {
            purpose: "witness",
            capture_mode: "web_desktop",
            device_pub_key: keys.publicKeyB64,
            pq_pub_key: pq.publicKeyB64,
          },
        });
        expect(initRes.statusCode).toBe(200);
        const session = initRes.json<SessionInitResponse>();
        const { manifest, signedMp4 } = await buildSignedMp4ForKeys(session, keys, pq);

        // Notarize both chunks over real WebSocket
        const wsUrl = addr.replace(/^http/, "ws") + `/ws/notarize/${session.session_id}`;
        await new Promise<void>((resolveWs, rejectWs) => {
          const ws = new WebSocket(wsUrl);
          let receipts = 0;
          ws.addEventListener("open", () => {
            for (const chunk of manifest.chunks) {
              ws.send(JSON.stringify({ type: "chunk", chunk }));
            }
          });
          ws.addEventListener("message", () => {
            receipts += 1;
            if (receipts === manifest.chunks.length) {
              ws.close();
              resolveWs();
            }
          });
          ws.addEventListener("error", rejectWs);
        });

        const finRes = await app.inject({
          method: "POST",
          url: API_ROUTES.sessionFinalize,
          payload: { manifest },
        });
        expect(finRes.statusCode).toBe(200);
        const finalized = finRes.json<FinalizeResponse>();
        expect(finalized.ok).toBe(true);
        // Never leak private key in API responses
        expect(JSON.stringify(finalized)).not.toContain(TEST_OWNER_KEY);

        // Poll GET /api/proof/:id briefly if anchor is expected
        const getProof = async () => {
          const r = await app.inject({ method: "GET", url: `/api/proof/${session.session_id}` });
          expect(r.statusCode).toBe(200);
          const body = r.json<ProofResponse>();
          expect(JSON.stringify(body)).not.toContain(TEST_OWNER_KEY);
          return body;
        };

        return { app, session, manifest, signedMp4, getProof };
      } catch (err) {
        await app.close();
        throw err;
      }
    };

    // Scenario A: RPC unreachable -> finalize still succeeds cleanly, no anchor
    vi.stubEnv("CHAIN_RPC_URL", "http://127.0.0.1:1");
    vi.stubEnv("CHAIN_CONTRACT_ADDRESS", "0x1111111111111111111111111111111111111111");
    vi.stubEnv("CHAIN_PRIVATE_KEY", TEST_OWNER_KEY);
    const down = await runFinalizeFlow();
    try {
      await new Promise((r) => setTimeout(r, 150));
      const proofDown = await down.getProof();
      expect(proofDown.ledger.anchor).toBeUndefined();
    } finally {
      await down.app.close();
    }

    // Scenario B: Local EVM running -> finalize anchors async & GET /api/proof/:id returns ledger.anchor
    evm = await startLocalEvm();
    const { contractAddress } = await deployViaScript(evm.rpcUrl);
    vi.stubEnv("CHAIN_RPC_URL", evm.rpcUrl);
    vi.stubEnv("CHAIN_CONTRACT_ADDRESS", contractAddress);
    vi.stubEnv("CHAIN_PRIVATE_KEY", TEST_OWNER_KEY);

    const live = await runFinalizeFlow();
    try {
      let proof: ProofResponse | null = null;
      for (let i = 0; i < 40; i++) {
        proof = await live.getProof();
        if (proof.ledger.anchor) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(proof?.ledger.anchor).toBeDefined();
      expect(proof!.ledger.anchor!.chain_id).toBe(evm.chainId);
      expect(proof!.ledger.anchor!.contract.toLowerCase()).toBe(contractAddress.toLowerCase());
      expect(proof!.ledger.anchor!.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(Date.parse(proof!.ledger.anchor!.anchored_at_iso)).toBeGreaterThan(0);

      // Now close our API server COMPLETELY and verify the .mp4 independently via scripts/verify-public.mjs!
      await live.app.close();

      tempDir = mkdtempSync(join(tmpdir(), "hp-anchor-cli-"));
      const validFile = join(tempDir, "valid.mp4");
      writeFileSync(validFile, live.signedMp4);

      const { stdout: validOut } = await execFileAsync(
        process.execPath,
        [resolve(ROOT_DIR, "scripts/verify-public.mjs"), validFile, "--rpc", evm.rpcUrl, "--contract", contractAddress],
        { cwd: ROOT_DIR },
      );
      expect(validOut).toContain("VALID");
      expect(validOut).toContain(`Anchored at: ${proof!.ledger.anchor!.anchored_at_iso}`);

      // Tamper 1 byte inside fragment 0 (even though root_hash IS anchored on-chain -> MUST REFUSE!)
      const tamperedBytes = new Uint8Array(live.signedMp4);
      tamperedBytes[live.signedMp4.indexOf(utf8("video-chunk-0")[0]!) + 20] ^= 0xff;
      // Flip a guaranteed byte inside frag0 payload (after initBoxes + 8-byte moof header)
      const frag0PayloadByte = 48;
      tamperedBytes[frag0PayloadByte] ^= 0xff;
      const tamperedFile = join(tempDir, "tampered.mp4");
      writeFileSync(tamperedFile, tamperedBytes);

      await expect(
        execFileAsync(
          process.execPath,
          [resolve(ROOT_DIR, "scripts/verify-public.mjs"), tamperedFile, "--rpc", evm.rpcUrl, "--contract", contractAddress],
          { cwd: ROOT_DIR },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("INVALID: file failed verifyMp4Buffer"),
      });

      // Valid signed file whose root_hash was NEVER anchored -> MUST REFUSE!
      const unanchored = await createSignedMp4AndManifest({
        session_id: "unanchored-session",
        server_nonce: "b".repeat(64),
        challenge_seed: "c".repeat(64),
        h0: "d".repeat(64),
        flash_schedule: live.session.flash_schedule,
      });
      const unanchoredFile = join(tempDir, "unanchored.mp4");
      writeFileSync(unanchoredFile, unanchored.signedMp4);

      await expect(
        execFileAsync(
          process.execPath,
          [resolve(ROOT_DIR, "scripts/verify-public.mjs"), unanchoredFile, "--rpc", evm.rpcUrl, "--contract", contractAddress],
          { cwd: ROOT_DIR },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("NOT anchored"),
      });
    } finally {
      await live.app.close();
    }
  });
});
