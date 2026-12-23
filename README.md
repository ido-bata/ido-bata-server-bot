# ido-bata-server-bot

Discord server bot. Runs locally via Bun/tsx or as a container; the production deployment is hosted on Altare App Hosting (see [`docs/altare-migration.md`](./docs/altare-migration.md)).

## Setup

Pick one of two paths. The Docker path produces a reproducible runtime that matches CI; the local path keeps iteration tight.

### Local (Bun + tsx watch)

1. Install Bun 1.3 or later.
2. Run `bun install`.
3. Provide the required environment variables — see [Environment](#environment). The exact source is left to the host (CI secret, secret manager, exported shell variables, or — only as a last resort — a local `.env` file that **is not committed**). `.env.example` documents the schema and is the source of truth; do not rely on it for real secrets.

### Container (Docker Compose)

1. Install Docker Engine 24+ and the Compose v2 plugin.
2. Copy `.env.example` to `.env` and fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`. Compose loads it via `env_file:`; the secrets never enter the image layer.
3. `docker compose up --build`. The `bot` service builds the `runtime` stage of `Containerfile`, listens on port `8080` for `/health`, and persists `data/` in a named volume (`bot-data`).
4. `docker compose logs -f bot` to follow logs. `docker compose down` to stop.

The Compose path targets `runtime` — the slim Node 22 image with the compiled `dist/index.js`. For source iteration with hot reload, fall back to the local path (`bun run dev`); the dev container target is not part of issue #27's scope.

If a bot token is ever pasted into chat, logs, a commit, or an agent result, rotate it immediately in the Discord Developer Portal and re-source the new value from your secret manager.

## Environment

| Variable | Required | Notes |
| --- | --- | --- |
| `DISCORD_TOKEN` | yes | Bot token from the Discord Developer Portal |
| `DISCORD_CLIENT_ID` | yes | Application (bot) client ID |
| `DISCORD_GUILD_ID` | yes | Development guild ID |
| `DISCORD_ENABLE_MESSAGE_CONTENT` | no | Set to `true` to enable the privileged Message Content intent (also enable it on the Developer Portal side) |
| `TIMEKEEPER_RUN_ON_READY` | no | `true` runs the timekeeper session immediately on `ClientReady` and compresses in-session minutes to 1 second for testing. Without it the timekeeper schedules for the next 21:00 JST. |
| `CONSENT_CHANNEL_ID` | no | Enables the consent registry. The bot reuses or creates its own consent message in this channel and adds scope reactions automatically. |
| `CONSENT_GUILD_ID` | no | Guild override for the consent channel. Defaults to `DISCORD_GUILD_ID`. |
| `CONSENT_MESSAGE_ID` | no | Optional existing-message override. Normally leave unset and let the bot manage its own message. |
| `CONSENT_EMOJI` | no | Optional emoji-to-scope mapping. Defaults to 📊 activity, 🟢 presence, 👤 profile, 💬 message history. |
| `CONSENT_POLICY_VERSION` | no | Current consent policy version. Defaults to `v0.2.0`. |
| `VOICE_CONNECTION_TIMEOUT_MS` | no | Maximum milliseconds to wait for a voice connection to reach the `Ready` state before giving up (and triggering a stage reconnect). Defaults to `30000`. |

Validation lives in `src/config.ts` (Zod). The bot refuses to start with a clear error if a required variable is missing or empty.

## Commands

- `bun run dev`: Start the bot in watch mode.
- `bun run start`: Start the bot once.
- `bun run lint`: Run ESLint.
- `bun run test`: Run tests.
- `bun run build`: Type-check and build to `dist/`.

`bun` is used as the package manager and script runner, but the bot itself runs on Node via `tsx`. This is intentional because Discord voice features are more reliable there.

## Discord app notes

- Enable `MESSAGE CONTENT INTENT` and `SERVER MEMBERS INTENT` in the Discord Developer Portal.
- `DISCORD_ENABLE_MESSAGE_CONTENT=true` is only needed after `MESSAGE CONTENT INTENT` is enabled in the Discord Developer Portal.
- Avoid using an invite URL with `permissions=8` unless you intentionally want full administrator access.
- For early development, invite the bot with only the permissions it currently needs.

## Features

- **Slash commands**: `/ping`, `/help`, `/privacy` (consent status/delete), `/announce` (draft → preview → post with accent color), `/timekeeper` (daily pomodoro-style stage session + `/timekeeper next` status panel), `/calendar` (iCal-backed event list), `/role` management, `/poll`, `/remind`, `/birthday`, `/anon` (consent-gated anonymous repost)
- **Discord Components V2**: read-mostly surfaces (`/help`, `/privacy`, `/announce`, Spotify now-playing, `/timekeeper next`, `/calendar list`) render as V2 cards, collapsibles, and paginated lists — see `src/lib/components/`
- **Event-driven**: reaction roles, welcome messages, starboard, scheduled announcements, GitHub webhook → Discord embeds, game-activity presence summary, Spotify now-playing cards, member/message audit logs
- **Operations**: health (`/health`, `/ready`) and Prometheus-format metrics endpoints, state snapshots (AES-256-GCM), config hot-reload, structured JSON logging with an optional Ink TUI dashboard (`BOT_TUI`)

Feature configuration lives in `src/features/<name>/config.ts`; placeholder Discord IDs must be replaced with real ones before a feature does anything.

## Reaction roles

Reaction role rules are defined in [`src/features/reaction-roles/config.ts`](./src/features/reaction-roles/config.ts).

Each rule needs:

- `messageId`: the target message to watch
- `emoji`: a unicode emoji like `🔥`, or a custom emoji ID
- `roleId`: the role to add or remove

Replace the placeholder values in that file with your real Discord IDs before testing the feature.

## Timekeeper

The daily timekeeper is configured in [`src/features/timekeeper/config.ts`](./src/features/timekeeper/config.ts).

Current behavior:

- Starts every day at `21:00` JST
- Joins the configured voice channel
- Plays one audio clip at each phase start
- Plays another audio clip one minute before each phase ends
- Sends a text message only at phase start

Before using it:

- Replace `textChannelId` and `voiceChannelId` with real Discord channel IDs
- Keep the generated wav files under `timekeeper-audio/`
- Ensure the bot can `View Channel`, `Send Messages`, `Connect`, and `Speak`
