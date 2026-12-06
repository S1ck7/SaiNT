<div align="center">

<img src="apps/web/public/saint-logo-180.png" alt="SaiNT logo" width="104">

<h1>SaiNT</h1>

<strong>Verify a live camera session and give the recording a proof anyone can check.</strong>

<br><br>

[![Live demo](https://img.shields.io/badge/%E2%96%B6%20live%20demo-open-e11d48?style=for-the-badge&labelColor=111114)](https://id.sick7.tech/)
[![Sample recording](https://img.shields.io/badge/sample%20recording-MP4-0284c7?style=for-the-badge&labelColor=111114)](fixtures/portrait-smoke.mp4)

![TypeScript](https://img.shields.io/badge/TypeScript-React-111114?style=flat-square&logo=typescript&logoColor=38bdf8)
![Tests](https://img.shields.io/badge/tests-223%20passing-16744b?style=flat-square)
![Anchor](https://img.shields.io/badge/anchor-Base%20Sepolia-0284c7?style=flat-square)

**Team SICK7** · Silviu, Alex and Mihai

</div>

---

> [!NOTE]
> The video stays on the device. The public timestamp anchors a hash of the recording's proof.

## Contents

1. [The challenge](#-the-challenge)
2. [Our approach](#-our-approach)
3. [See it in action](#-see-it-in-action)
4. [How it works](#-how-it-works)
5. [Quick start](#-quick-start)
6. [Testing and verification](#-testing-and-verification)
7. [Repository structure](#-repository-structure)
8. [Honest limits](#-honest-limits)

---

## 🟥 The challenge

A sign-up form needs evidence that a person is present. A viewer needs to know whether a recording changed after capture. SaiNT gives each check its own proof.

---

## 🟥 Our approach

1. **Check presence.** A guided red/cyan flash measures how the face reflects a fresh light pattern.
2. **Seal the recording.** Each MP4 fragment is hash-linked during capture. A signed manifest travels inside the exported file.
3. **Verify the file.** The checker verifies the signatures and fragment hashes locally, and can look up a public timestamp.

---

## 🟥 See it in action

**[Open the live demo](https://id.sick7.tech/)** and pass the guided human check. In the same tab, open [Record](https://id.sick7.tech/record), download your MP4, then open it in [Check](https://id.sick7.tech/check). You can also try the [sample recording](fixtures/portrait-smoke.mp4).

<div align="center">
<img src="docs/images/live-desktop.png" alt="SaiNT sign-up and guided human check on the live site" width="95%">
</div>

<table>
  <tr><th>Guided check</th><th>Record</th><th>Verification result</th></tr>
  <tr>
    <td><img src="docs/images/live-phone-guide.png" alt="Face placement guide" width="210"></td>
    <td><img src="docs/images/live-phone-record.jpg" alt="Mobile recording controls" width="210"></td>
    <td><img src="docs/images/live-phone-check.jpg" alt="Integrity verdict and fragment timeline" width="210"></td>
  </tr>
</table>

<sub>Captured from the live site in Chromium phone emulation. The verdict uses synthetic test footage.</sub>

---

## 🟥 How it works

<div align="center">
<img src="docs/images/light-physics.png" alt="Red and cyan light reflect differently from a three-dimensional face and a flat surface" width="78%">
</div>

| Stage | What SaiNT checks |
|---|---|
| Human check | MediaPipe tracks regions on both cheeks during a server-seeded flash. The browser signs the measurements, and the Fastify API recomputes the score. Sound and phone tilt are advisory. |
| Recording | WebCodecs produces fragmented MP4. The browser sends fragment digests over WebSocket and embeds a manifest signed with Ed25519 and ML-DSA-65. |
| Verification | The file is checked locally. A mismatch can identify the edited fragment. Derived fingerprints can suggest a likely original after a re-encode. |
| Public anchor | A Solidity registry on Base Sepolia timestamps the manifest root. The API also keeps a SQLite proof ledger. |

Camera frames and raw microphone audio stay in the browser. The API receives derived challenge measurements, fragment digests and the proof manifest. An optional soft match sends derived fingerprints. See the [architecture and data flows](docs/architecture.md).

---

## 🟥 Quick start

Use **Node.js 22.12+** and **pnpm 11.25.0**. Install FFmpeg and ffprobe for media tests.

```sh
git clone https://github.com/sucheasilviu/SaiNT.git
cd SaiNT
pnpm install --frozen-lockfile
pnpm dev
```

Open [localhost:5173](http://localhost:5173) in Chrome. Vite proxies the API and WebSocket to Fastify on port 3001. See [`.env.example`](.env.example) for optional local settings and the [deployment guide](deploy/README.md) for Ubuntu, Caddy and systemd.

---

## 🟥 Testing and verification

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm check:bundle
pnpm e2e
```

The [Playwright suite](e2e/README.md) uses synthetic media. The sample MP4 was captured by a production smoke test and has a verifiable Base Sepolia timestamp.

<details>
<summary><b>Verify the sample timestamp from the command line</b></summary>

```sh
node scripts/verify-public.mjs fixtures/portrait-smoke.mp4 \
  --rpc https://sepolia.base.org \
  --contract 0x01bc7423789568b34c5b4996b7e105fcc9e7d4ac
```

</details>

---

## 🟥 Repository structure

```text
SaiNT/
├── apps/web/    React, TypeScript, Vite and Tailwind UI
├── apps/api/    Fastify API, WebSocket and SQLite ledger
├── packages/    Liveness, media, hashing, signatures and contracts
├── contracts/   Solidity registry for public timestamps
├── deploy/      Ubuntu deployment with Caddy and systemd
├── e2e/         Playwright tests and live smoke checks
├── fixtures/    Synthetic sample recording
├── scripts/     Public verifier and bundle checks
└── docs/        Architecture and screenshot assets
```

---

## 🟥 Honest limits

- A manipulated camera feed or a reflective flat surface can sometimes pass the optical check. Poor lighting and some cameras can make a genuine user fail.
- The recording page uses a tab-scoped client-side gate. Its proof covers integrity and provenance. Identity, events before capture and continuous human presence are outside its scope.
- Re-encoding can strip the proof. Soft matches are approximate, and fragment hashes exclude the MP4 initialization segment.
- Base Sepolia is a test network. Public timestamp lookup depends on the network and RPC provider.
