# SnapLens

Convert Marvel Snap deck screenshots into copyable in-game deck codes — in the browser or directly inside Discord.

**Web app:** [floatypotato123.github.io/snaplens](https://floatypotato123.github.io/snaplens/)

## Features

- **In-browser scanner:** Paste or upload any PC, mobile, or tracker deck screenshot. Everything runs locally on your device using WebGPU (with a WebAssembly SIMD fallback).
- **Shareable deck links:** Copy the official short Marvel Snap deck code or share a `?deck=` link to view and tweak the list.
- **Quick card swaps:** Click any card to swap or correct a slot, and revisit recent scans locally.
- **Discord app:**
  - Right-click (or long-press on mobile) any deck screenshot → **Apps → SnapLens → Get Deck Code** for a private deck breakdown with an option to post to the channel.
  - Run `/deck` with an image attachment to scan and share a deck directly in chat.
- **Always up to date:** New Marvel Snap cards are ingested automatically every day via GitHub Actions.

## How It Works

1. **Grid detection:** Locates the 12 card slots across standard PC, mobile, and tracker layouts.
2. **Logo matching:** Matches card title logos (rather than artwork, so variants and foil finishes don't break detection) using coarse-to-fine template matching on WebGPU or WebAssembly SIMD.
3. **Assignment & encoding:** Resolves the 12 slots into a unique deck and encodes it into an official Marvel Snap deck code.

## Local Development

```bash
node serve.js
```

Open `http://localhost:8080`.

Other commands:
- `npm test` — run the accuracy benchmark suite (requires macOS `sips` for test image decoding)
- `npm run build:wasm` — recompile the WebAssembly SIMD matcher

## Self-Hosting the Discord App

The Discord interactions endpoint is built for Vercel serverless functions and shares the same recognition engine as the web app.

1. Deploy the repository to Vercel and set `DISCORD_PUBLIC_KEY` (and optionally `DISCORD_BOT_TOKEN` for clean server posts) in your project's environment variables.
2. Point your Discord app's **Interactions Endpoint URL** to `https://<your-deployment>/api/discord`.
3. Register the commands once:
   ```bash
   DISCORD_APPLICATION_ID=<id> DISCORD_BOT_TOKEN=<token> node scripts/register_discord_commands.js
   ```
