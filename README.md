# SaiNT

SaiNT uses light physics for camera-based human checks and gives recordings a portable, tamper-evident proof.

[Try the live demo](https://id.sick7.tech) · [Read the architecture](docs/architecture.md) · [Download an example MP4](fixtures/portrait-smoke.mp4)

![SaiNT sign-up and human check on the live site](docs/images/live-desktop.png)

## Try it

1. **Pass the human check.** Start on the [sign-up page](https://id.sick7.tech/) or open Record or Check directly. The guided flow checks screen brightness and sound together, offers a tilt step on phones with motion sensors, then guides face placement and runs the red/cyan flash.
2. **Record.** Open [Record](https://id.sick7.tech/record) in the same tab. Record with the full-screen preview and download the MP4. The preview has no flashing side lights while filming.
3. **Check a file.** Open [Check](https://id.sick7.tech/check) in the same tab and choose a video. SaiNT reports whether the embedded proof verifies, where an edit appears, or whether the video resembles a previously verified upload. A blockchain explorer link appears when the proof has a supported public anchor.

<table>
  <tr><th>Guided check</th><th>Record</th><th>Verification result</th></tr>
  <tr>
    <td><img src="docs/images/live-phone-guide.png" alt="Face placement guide on the live SaiNT site" width="220"></td>
    <td><img src="docs/images/live-phone-record.jpg" alt="Mobile recording controls on the live SaiNT site" width="220"></td>
    <td><img src="docs/images/live-phone-check.jpg" alt="Integrity verdict and timeline for a smoke-test recording" width="220"></td>
  </tr>
</table>

These screenshots are from the live site in Chromium phone emulation. The verdict example uses synthetic smoke-test footage and demonstrates the integrity check.

## How it works

![Idealized comparison of red and cyan reflections on a three-dimensional face and a flat surface](docs/images/light-physics.png)

- **Human check.** A server-seeded red/cyan pattern lights opposite sides of the face. The browser samples cheek colour changes, signs the measurements, and sends them to the API. The API recomputes the score. Acoustic loopback and phone motion provide supplementary evidence and are advisory in the live demo.
- **Video integrity.** WebCodecs produces fragmented MP4. SaiNT hashes each fragment, links it to the previous fragment, and sends live chunk digests over WebSocket. A manifest signed with Ed25519 and ML-DSA-65 is embedded in the MP4.
- **Portable verification.** The checker verifies the file locally and can look up the ledger proof. Similarity fingerprints can identify a likely original after a re-encode. A similarity match is an indication of provenance and does not restore the original signatures.
- **Public timestamps.** The live service can anchor the manifest root on Base Sepolia. The public transaction carries a root hash and its timestamp, while the video stays on the device.

## Architecture and stack

| Layer | Implementation |
| --- | --- |
| Browser | React, TypeScript, Vite, Tailwind CSS, WebCodecs, MediaPipe |
| API | Node.js, Fastify, WebSocket, SQLite |
| Shared packages | MP4 parsing, hashing, signatures, liveness scoring, API contracts |
| Public anchor | Solidity registry on Base Sepolia, with viem for chain access |
| Deployment | Ubuntu, Caddy, systemd |

See the [data-flow diagram and module map](docs/architecture.md) and the [deployment guide](deploy/README.md).

## Run locally

Use Node.js 22.12 or later and pnpm 11.25.0, pinned in `package.json`. Install FFmpeg and ffprobe for the local media tests.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [localhost:5173](http://localhost:5173) in Chrome. Vite forwards API and WebSocket requests to Fastify on port 3001. Copy `.env.example` to `.env` to set optional local settings.

## Tests

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm check:bundle
pnpm e2e
```

Playwright uses synthetic media. The [browser-test guide](e2e/README.md) explains the local suite and the live smoke checks. The [example recording](fixtures/portrait-smoke.mp4) is a small, synthetic clip captured by the production smoke test. Use it to see the verifier and public anchor without recording yourself.

### Verify the public timestamp

```sh
node scripts/verify-public.mjs fixtures/portrait-smoke.mp4 \
  --rpc https://sepolia.base.org \
  --contract 0x01bc7423789568b34c5b4996b7e105fcc9e7d4ac
```

## Security and privacy

Camera frames and raw microphone audio stay in the browser in the product flows. The API receives derived, signed challenge measurements, chunk digests, and the proof manifest. An optional soft match sends derived fingerprints. JavaScript, WASM and the MediaPipe model are served from the application origin. Production credentials are configured separately on the server.

## Known limitations

- A browser can provide a manipulated camera feed. Flat reflective surfaces can sometimes fool the optical check. Poor lighting and camera behaviour can also make a genuine user fail.
- The recording page uses a tab-scoped client-side gate. The recording proof covers integrity and provenance. It cannot establish the identity of the person recording, what happened before capture, or whether a real person appears throughout a clip.
- Re-encoding can remove proof metadata. Soft matching is approximate, and the MP4 initialization segment sits outside the per-fragment hash chain.
- Base Sepolia is a test network. A public anchor helps verify when a digest existed. Its availability depends on the network and RPC provider.

## Team

Silviu · Alex · Mihai
