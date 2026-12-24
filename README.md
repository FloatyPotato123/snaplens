# SnapLens

Scan Marvel Snap deck screenshots into copyable export codes, search cards with Scryfall-style queries, and build or share 12-card decks — in the browser or directly inside Discord.

**Web app:** [floatypotato123.github.io/snaplens](https://floatypotato123.github.io/snaplens/)

## Features

- **In-browser scanner:** Drop, paste (`⌘V`), or upload any PC, mobile, or tracker deck screenshot. Everything runs locally on your device using WebGPU (with a WebAssembly SIMD fallback) — no LLMs or vision APIs.
- **Scryfall-style card search & deck builder:** Filter cards by Cost, Power, Series, abilities, boolean logic, or regex (e.g. `c <= 2 is:ongoing -destroy`), hover/inspect full card text with highlighted search terms, and click cards to build or tweak a 12-card deck.
- **Deck code import & shareable links:** Paste an in-game deck export or short code to load a deck, name and revisit recent decks locally, or share a `?deck=` link.
- **Quick card swaps:** Click any slot's swap button to compare the scanned crop, pick from top matcher alternatives, or search any card.
- **Discord app:**
  - Right-click (or long-press on mobile) any deck screenshot → **Apps → SnapLens → Get Deck Code** for a private deck breakdown with an option to post to the channel.
  - Run `/deck` with an image attachment to scan and share a deck directly in chat.
- **Always up to date:** New Marvel Snap cards and OTA stats are ingested automatically every day via GitHub Actions.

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
