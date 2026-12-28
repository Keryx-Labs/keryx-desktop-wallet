# Keryx Wallet

A lightweight, self-custodial desktop wallet for the **Keryx** network, available for **macOS**, **Linux**, and **Windows**. It holds your KRX, and it lets you **ask the network's AI models a question directly from the wallet**: uncensored inference, paid on-chain, answered by miners.

Your keys never leave your device. The recovery phrase is encrypted at rest, and every spend is confirmed and signed locally. Balances and broadcasts go through a Keryx node; the inference chat also reads the explorer API at keryx-labs.com.

<p align="center">
  <img src="docs/screenshots/welcome.png" alt="Keryx Wallet welcome screen" width="640">
</p>

## Download

Prebuilt binaries are attached to each [GitHub Release](../../releases):

- **macOS:** `.dmg` (drag to Applications) or the `.app` bundle. A single **universal** build runs natively on both Apple Silicon and Intel Macs.
- **Windows:** `.msi` or `.exe` installer, or the standalone **portable** `.exe` (no install, just run it).
- **Linux:** `.deb` or `.AppImage`.

> **macOS note:** the release is currently **unsigned**. On first launch Gatekeeper will warn that the app is from an unidentified developer — right-click the app → **Open** → **Open** to run it. (The release workflow is wired for Apple code signing + notarization via `APPLE_*` repository secrets, so a maintainer with an Apple Developer ID can enable a signed build without code changes.)

## Ask the network: AI inference from the wallet

Keryx miners run open language models alongside proof-of-work, and any wallet can put a question to them. From Home, **Ask the network · AI inference** opens a chat:

1. **Pick a model** from the tiers of the network. From **First Contact** (DAA 189,350,000, 26 December 2026) there are nine: Gemma-4-26B-A4B, Inkling-2-Mini, Qwen4-35B-A3B, Ling-3.2-air, GLM-5.3-Flash and DeepSeek-V4.1-Flash answer in text; Kev-4B, GLiDE-9B and Cerno-27B answer **decisions** (yes / no, one option among several, or a score), returned as a probability for each option.
2. **See the price** before sending. From First Contact it is set in US dollars per token and paid in KRX at the rate published on-chain: 90 % is the reward, 10 % is burned. The wallet asks again if the final price is above the one shown. Before First Contact: a fixed reward per model, from 0.5 to 4 KRX, plus a 0.3 KRX fee that is burned.
3. **Send.** The prompt is **encrypted end to end** to the miners serving the model, and the wallet signs the `AiRequest` locally. The chain only carries ciphertext; the reward goes to a miner that answered and passed the on-chain audit.
4. **Read the answer in the chat.** From First Contact the network draws three miners to answer each request, and every answer comes back encrypted to you. The wallet opens the answers, shows the one most miners agree on ("3 / 4 miners agree") and keeps the conversation, encrypted, in the wallet only.

The chat searches the web for most questions (not for small talk, writing tasks, calculations or pasted code), through the keryx-labs.com relay: the search query leaves in clear, the request itself stays encrypted. When a model says it lacks current information, **Search the web and ask again** re-sends the question with results attached. Questions about Keryx get live network facts and the whitepaper. Nothing is sent unless a miner currently serves the chosen model. No account, no API key.

## Features

- **Ask the network:** on-chain AI inference from the wallet (see above).
- **Create or import** a wallet from a 24-word recovery phrase, with on-screen backup confirmation.
- **Several wallets** in one app, switchable from the unlock screen, each with its own alias.
- **Password unlock** with automatic lock on inactivity.
- **Dashboard** showing mature and pending balance alongside transaction history.
- **Send** with address and network validation, fee estimation, and an explicit confirmation step.
- **Receive** with a copyable address and QR code.
- **Mining status** on the address card for mining addresses: holder-reward bracket, 24h production, next rung and service standing, read from the explorer API.
- **Authorise a miner:** sign the escrow delegation a miner needs to mine to your address (Settings).
- **Public node by default**, with a **configurable node endpoint** (wRPC) so you can point the wallet at your own node.

## Requirements

- A reachable Keryx node wRPC (Borsh) endpoint started with `--utxoindex`. By default the wallet uses the Keryx Labs public node (`wss://node.keryx-labs.com:23110` for mainnet, `:23210` for testnet-10); a local node such as `ws://127.0.0.1:23110` can be set in the node settings.
- For development: Node 20+ and Rust (stable), plus the per-OS Tauri dependencies:
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`). To build a universal `.dmg`, add both Rust targets: `rustup target add aarch64-apple-darwin x86_64-apple-darwin`.
  - **Linux:** `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`.
  - **Windows:** the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (preinstalled on Windows 10/11).

## Getting started (development)

```bash
npm install
npm run tauri dev      # launches the app against your configured node
```

## Building installers

### macOS (local)

```bash
npm run tauri build -- --target universal-apple-darwin   # universal .app + .dmg (Apple Silicon + Intel)
# output: src-tauri/target/universal-apple-darwin/release/bundle/
```

Requires both Rust targets (`rustup target add aarch64-apple-darwin x86_64-apple-darwin`). To build
only for the current Mac, drop `--target` (Apple Silicon produces an aarch64 build; an Intel Mac an
x86_64 build). Pass `--bundles app` or `--bundles dmg` to build just one format.

### Linux (local)

```bash
npm run tauri build                    # all available Linux bundles
npm run tauri build -- --bundles deb   # just the .deb
# output: src-tauri/target/release/bundle/
```

### Windows + Linux + macOS (via CI)

Installers are produced by **GitHub Actions**. Push a version tag and the release workflow
builds the installers and attaches them to a **draft** GitHub Release for review:

```bash
git tag v0.1.0
git push origin v0.1.0
```

- Windows: `.msi` (WiX), `.exe` (NSIS) installer, and a standalone portable `.exe`. Linux: `.deb` and `.AppImage`. macOS: universal `.app` and `.dmg`.
- All artifacts land on a single draft Release (see `.github/workflows/release.yml`). The release stays a draft so you can review it and publish manually.
- macOS builds are **unsigned** unless the `APPLE_*` repository secrets are set (see comments in `release.yml`).

## Architecture

The wallet is a small native shell built with **Tauri v2**, a **React + TypeScript** frontend styled
with **Tailwind**, and the **Keryx wallet-core** compiled to WebAssembly (`src/sdk/`). The cryptography
is the upstream wallet library rather than a reimplementation, so key handling matches the rest of the
ecosystem. Regenerating the SDK from a newer node release is documented in `SDK_CONTRACT.md`.

## Security

- The recovery phrase is encrypted at rest (Argon2 key derivation, XChaCha20-Poly1305 encryption) and
  is never written to logs. Keys are derived in memory only. The password is held while the wallet is
  unlocked so sends and inference requests sign without prompting, and it is dropped on lock or
  auto-lock.
- A send validates the destination address and network first, then freezes the confirmed amounts:
  what you confirm is exactly what gets signed.
- A strict Content Security Policy blocks remote content and inline/eval scripts, and Tauri capabilities
  are limited to the defaults.

## License

MIT. See [`LICENSE`](LICENSE).
