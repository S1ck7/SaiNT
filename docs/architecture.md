# SaiNT architecture

SaiNT separates a guided human check from a recording integrity workflow. The browser handles media capture and analysis and sends signed measurements and cryptographic proofs to a Fastify API.

## Data flow

```mermaid
flowchart LR
    Camera["Camera and microphone"] --> Check["Browser: guided human check"]
    Camera --> Record["Browser: WebCodecs MP4 recording"]
    Check -- "Signed measurements" --> Score["API: challenge and server scoring"]
    Score -- "Short-lived result" --> Check
    Record -- "Live fragment digests over WebSocket" --> Ledger["API: SQLite proof ledger"]
    Record -- "Hybrid-signed manifest" --> Ledger
    Record -- "MP4 with embedded proof" --> Verify["Browser: local video verification"]
    Verify -- "Proof or similarity lookup" --> Ledger
    Ledger -- "Asynchronous root hash anchor" --> Chain["Base Sepolia"]
    CLI["Public verification CLI"] --> Chain
```

## Components

| Path | Responsibility |
| --- | --- |
| [`apps/web`](../apps/web) | React product pages and camera workflow. The human check guides brightness and sound, optional phone tilt, face position and screen flash. A passed check unlocks Record and Check in that browser tab. |
| [`apps/api`](../apps/api) | Fastify issues challenges, recomputes liveness, verifies signatures, receives live fragment digests and keeps the SQLite ledger. |
| [`packages/schema`](../packages/schema) | Shared manifest, constants and REST/WebSocket types. |
| [`packages/liveness`](../packages/liveness) | Deterministic light schedule, camera tracking, and shared optical, acoustic and motion scoring. |
| [`packages/core`](../packages/core) | MP4 parsing, SHA-256 fragment chain, Ed25519 and ML-DSA-65 signatures, WebAuthn verification, and perceptual matching. |
| [`contracts`](../contracts) | Solidity registry for timestamping root hashes, with an owner-only writer and first-write-wins semantics. |
| [`scripts`](../scripts) | Local media asset preparation, bundle scan, registry deployment and independent public proof verification. |
| [`deploy`](../deploy) | Ubuntu setup, atomic web release switch, Caddy HTTPS reverse proxy and systemd services. |
| [`e2e`](../e2e) | Playwright browser checks with deterministic synthetic media and phone emulation. |

## API

| Route | Responsibility |
| --- | --- |
| `GET /api/health` | Service health. |
| `POST /api/session/init` | Starts a challenge or recording session. |
| `POST /api/captcha/verify` | Verifies signed measurements and issues a short-lived token on success. |
| `GET /api/captcha/check` | Validates the token. |
| `POST /api/demo/signup` | Consumes the verified token when the demo form is submitted. |
| `WS /ws/notarize/:sessionId` | Acknowledges live recording fragment digests in sequence. |
| `POST /api/session/finalize` | Verifies and stores a recording proof, then queues optional anchoring. |
| `GET /api/proof/:sessionId` | Returns the recorded proof and anchor receipt when available. |
| `POST /api/lookup-soft` | Looks up likely originals using video or audio fingerprints. |

The browser handles the full MP4 locally. The recording manifest holds the chunk chain and signatures. Verification can replay the hashes offline and query the ledger for the live receipts. Anchoring is asynchronous, so an unavailable RPC does not block finalization. Dev-only media tools are disabled in production.
