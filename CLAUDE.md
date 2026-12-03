# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm start          # Run the bot (node index.js)
npm install        # Install dependencies
bash scripts/prep-emoji.sh   # Build emoji/<pack>/*.gif (96 px button icons) from gif/; needs ImageMagick, run locally
```

No build step, no test suite in the repo. The bot runs directly with Node.js 20. `index.js` only starts the HTTP server and logs in when run directly (`require.main === module`); requiring it from a script gives you the handlers (`onButton`, `onCapoo`, `onAutocomplete`, `syncAppEmojis`, …) without touching Discord, which is how changes were tested offline with fake interactions.

`scripts/` is git-ignored on purpose (local tools only).

## Environment

Copy `.env.example` to `.env` and set `DISCORD_TOKEN`. For cloud deployment, also set `PORT=10000`.
`CAPOO_VERSION` is only read by `scripts/sync-emojis.js` (which PNG set to upload as static server emoji). The bot itself loads every pack.

## Architecture

Everything lives in a single file: `index.js`.

### Sticker registry and packs

Every folder `gif/<pack>/` (currently `v1`, `v2`, `v3`) is a pack. For each GIF the key is the matching PNG's stem from `png/<pack>/` (lowercased, e.g. `002-capoo-relax`), or the GIF name minus its leading number if there is no PNG. Keys are unique across all packs (checked: 142 keys, no collisions), so typing `:name:` works for every pack at once. `gifsNormalized` maps keys with `-`/`_` stripped, since Discord often turns `-` into `_`.

Byte-identical GIFs within a pack (v2 has `015-capoo-hook` = `051-capoo-hang`) keep both keys for typing but show once in the drawer. Files are compared only when their sizes collide, so startup does not read the whole collection.

GIF bytes are loaded lazily (`fileOf`): a sticker is read from disk the first time it is sent and kept in RAM after that.

`gifs.json` is **not used at runtime**.

### How the bot works

All sends go through a channel webhook so the message shows the sender's name and avatar (server nickname > global display name > username; server avatar if set).

1. **Sticker drawer** — `/capoo` with no name replies with an ephemeral **Components V2** message (flag `1 << 15`, no `content`): a Text Display title, 5 rows × 5 sticker buttons (25 per page, so each 45–50 pack is 2 pages) and a nav row `◀ v1 v2 v3 ▶` (with more than 3 packs the pack buttons collapse into one "next pack" button) — 37 of the 40 components V2 allows. Button icons are **Application Emojis** (owned by the bot, 2,000 slots, not counted against the server's emoji slots). All pages are built once (`buildPages`) and each component is wrapped in `{ toJSON }` so discord.js 14.11 (which has no V2 builders) sends it as-is instead of re-running its builders/validators. `custom_id` carries all state (`s:<key>`, `<:<pack>:<page>`, `>:<pack>:<page>`, `k:<pack>`), so there is no per-user session and old drawers keep working after a redeploy. A drawer opened by an older classic (non-V2) build can't be updated to V2 (Discord answers 400), so the bot replies with a fresh drawer instead.
   - Sticker click: `deferUpdate()` and the webhook send run **in parallel** (one round trip saved); the drawer stays open.
   - Page/pack switch: a single `interaction.update()` with the prebuilt page.
   - Measured from Vietnam (03/12/2026): a flip takes ~0.85–1.0 s, ~2.07 s on ~30% of flips. The bot's share is ~0.3 s (gateway delivery 30–100 ms, handler 0–3 ms, callback POST 240–420 ms); the rest is Vietnam ↔ Discord (US) and Discord itself, including the 2 s outliers. `/status.timings` keeps the last 40 interactions (Discord→bot, discord.js, reply) for this kind of measurement.
   - **List mode** (`☰ Danh sách cả kho` button, custom_id `l`): the same message switches to 6 string selects (2 per pack, ≤25 options each, emoji + short name) holding all 141 stickers, plus `▦ Về dạng lưới`. Unlike buttons, a select's options live on the client, so opening and scrolling a menu needs no round trip (measured 30–42 ms on real Discord). Picking an option (`L:<pack>:<part>`) sends the sticker and answers with the list page again (type 7) so the menu deselects and the same sticker can be picked twice. A grid page now uses 39 of the 40 V2 components (title + 5 sticker rows + nav row + list row).
2. **`/capoo <name>`** — autocomplete over all keys (Discord caps it at 25 suggestions). `deferReply` runs in parallel with the webhook send, then the ephemeral reply is deleted.
3. **Auto-replacement on `messageCreate`** — regex matches `:name:` and `<:name:id>` (exact match after stripping `-`/`_`; substring matching used to delete normal messages like "10:30:"). Messages without `:` skip the regex. The webhook send and the deletion of the original run in parallel.

If the webhook path fails (DMs, missing permissions), the bot posts the GIF itself.

**Threads**: threads have no webhooks of their own (and discord.js 14.11 doesn't give `ThreadChannel` a `fetchWebhooks`), so `sendViaWebhook` uses the parent channel's webhook with `threadId`. Webhooks are cached per channel; on a failed send the cache entry is dropped and the send retried once.

### Activity: the scrolling sticker grid (default since `luoi-cuon-3`)

`/capoo` with no name answers `{"type":12}` (LAUNCH_ACTIVITY): Discord opens `activity/index.html` inside the client — one continuous Instagram/Zalo-style grid with the packs as sections, sticky tabs that jump instantly (`scrollIntoView({behavior:'instant'})`) and light up via IntersectionObserver, tap = send. No framework and no SDK bundle: the page does the Embedded App SDK handshake itself (`postMessage([0, {v:1, encoding:'json', client_id, frame_id, sdk_version}])`, protocol copied from `@discord/embedded-app-sdk` 2.5.0).

- **Developer Portal (set 03/12/2026 via the owner's browser):** Activities enabled (this auto-creates the PRIMARY_ENTRY_POINT "Launch" command, type 4 — the startup `PUT` of commands re-sends it, otherwise Discord rejects the overwrite), supported platforms Web + iOS + Android, root URL mapping `/` → `mass-anallise-rb7-a2cb58b1.koyeb.app`. The portal only accepts a **bare host** as the root target (with `/activity` it keeps saying "Missing Requirement: URL Mapping").
- **Routing:** through the proxy (`<app id>.discordsays.com`) the page is `/?frame_id=…` (plain `/` stays the health check), assets are `/img/<pack>/<file>` (original GIFs, `cache-control: immutable`, 1 year, `?v=<file size>` busts it) and `POST /send`. The same files are also under `/activity/…` for opening in a normal browser. The sticker list is injected into the HTML at startup (`window.__STICKERS__`, `<` escaped) so opening costs no extra round trip.
- **Sending:** the page never says who the user is. `/send` gets `{instance_id, key}`, asks Discord `GET /applications/{id}/activity-instances/{instance_id}` (cached 60 s) for the channel/guild and the users in that instance, and posts through the channel webhook as that user if there is exactly one; with several people in one instance it posts as "Capoo" (knowing who tapped would need OAuth + the client secret). DM instances are refused. 350 ms gate per instance.
- **Measured:** headless Chrome at phone size: grid built in ~3–10 ms, full-page scroll at 60 fps with no frame over 20 ms, tab jump 2–8 ms, reopen serves all 141 images from cache in ~40 ms. Over the real network from Vietnam the first open downloads ~10 MB (all images in ~10 s, visible ones first). In the live Discord client: page rendered in ~3 ms, tap → `/send` answered in 1.9 s, message visible ~1 s later.
- `CAPOO_ACTIVITY=0` brings back the button drawer (grid pages + list mode below), which is still the fallback code path.

### Interactions over HTTP (Interactions Endpoint URL)

Since `ngan-keo-4` the app's **Interactions Endpoint URL** is `https://mass-anallise-rb7-a2cb58b1.koyeb.app/interactions`, so Discord no longer sends `INTERACTION_CREATE` over the gateway: it POSTs every interaction to `/interactions`, the bot checks the Ed25519 signature (Node's built-in `crypto`, public key from `GET /applications/@me`, loaded **before** the HTTP server starts) and answers in the HTTP response itself — prebuilt JSON strings in `pageUpdateJson` / `pageReplyJson` for flips and the drawer, `{"type":6}` then a webhook send for stickers, `{"type":5}` then send + delete `@original` for `/capoo <name>`, `{"type":8}` for autocomplete. Local handling is ~1 ms. The gateway is still needed for `messageCreate`.

- On `ready`, `syncInteractionsEndpoint()` sets or clears the URL with `PATCH /applications/@me` to match `HTTP_INTERACTIONS` (env, default `1`). Discord validates the URL with a PING first; during a Koyeb rolling deploy the PING can hit the old instance, so it retries every 30 s (6 tries). `/status.httpInteractions` shows `endpoint`, `keyLoaded`, `lastError`.
- **To go back to the gateway**: set `HTTP_INTERACTIONS=0` (or change the default) and deploy; the bot clears the URL and the `interactionCreate` handlers take over again.
- Measured from Vietnam (15 flips vs 10 on the gateway): median 0.90 s vs 1.02 s, worst 1.31 s vs 2.08 s, flips over 1.5 s 0/15 vs 3/10. The bot's part dropped from 240–420 ms (callback POST) to 0–2 ms; Discord→bot over HTTP is 55–250 ms (gateway: 30–120 ms). Sticker click → visible message ~1.5 s (was 1.6–2.9 s).

### Application Emoji sync

On `ready`, `syncAppEmojis()` runs in the background: one `GET /applications/{id}/emojis`, then uploads (one at a time) only the drawer stickers whose emoji is missing, from `emoji/<pack>/<file>.gif`. Emoji name = `<pack>_<stem>` with non-word chars → `_`, max 32 chars. Pages are rebuilt every 10 uploads and at the end; until a sticker's emoji exists its button shows a short text label instead.

`emoji/` is generated locally by `scripts/prep-emoji.sh` and committed (Koyeb has no image library): fit into 96×96 keeping aspect ratio (no square padding — Discord fits emoji into the box anyway, and padding produced black bars), `-layers OptimizeTransparency` (plain `Optimize` crops the first frame smaller than the canvas, which some decoders fill with black), each file ≤ 256 KiB (Discord's limit). Re-encoding the full-size GIFs with ImageMagick made v1/v2 *larger* (they were already well optimised), so `gif/` is left untouched.

### Performance notes

- `MessageManager` cache is 0 (the bot never reads old messages). **Do not** zero the member cache: `message.member` in discord.js 14.11 reads from it, and nicknames would be lost.
- `User.prototype._patch` is wrapped to keep `global_name`, which discord.js 14.11 predates.
- `process.on('unhandledRejection')` logs instead of letting Node 20 kill the bot.

### IPv4 DNS patch

The top of `index.js` monkey-patches `dns.lookup` to always force `family: 4`. This is required to maintain a stable WebSocket connection on Koyeb's free tier, which has broken IPv6. **Do not remove this patch.**

### HTTP server

Node's built-in `http` (no Express) listens on `PORT` (default `10000`): `GET /status` returns JSON (`build`, `packs`, `emojiCount`, `appEmojis` sync progress, `loggedIn`, `guilds`, `rssMB`, `uptimeSeconds`); every other path answers `Bot is ALIVE!` for health checks. Bump the `BUILD` constant whenever the code changes, so `/status` shows whether Koyeb runs the new version.

### Discord.js version pin

`discord.js` is pinned to `14.11.0` (not latest). Newer versions use `undici` internals that cause IPv6 connection failures in the target hosting environment. Keep this pin when updating dependencies. 14.11 has no Components V2 and no Application Emoji manager, which is why the drawer uses classic action rows and raw REST calls.

## Deploy

Pushing `main` deploys to Koyeb (app `mass-anallise`, service `capoo`, region Washington). Watch `gh api repos/Mazukiri/Capoo/deployments` and check `/status` on the service URL afterwards.

## Adding new emojis

- **Sticker**: drop `<id>-<name>.gif` into `gif/<pack>/` (and the static `<id>-<name>.png` into `png/<pack>/` if it should also exist as a server emoji), run `bash scripts/prep-emoji.sh`, commit `gif/`, `png/` and `emoji/`. A new folder in `gif/` is a new pack. The bot uploads the missing Application Emoji by itself on the next start.
- **Server emoji**: `npm run sync-emojis -- --dry` then `npm run sync-emojis` uploads the PNGs of `CAPOO_VERSION` as static server emojis, diffing by name. See `scripts/README.md`. Optional — the bot also matches `:name:` typed as plain text.
