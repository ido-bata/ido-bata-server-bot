# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/) — see [`docs/process.md`](./process.md) for the release-bound cadence.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses the following categories:

- **Added** — new features
- **Changed** — changes to existing functionality
- **Deprecated** — soon-to-be removed features
- **Removed** — now-removed features
- **Fixed** — bug fixes
- **Security** — vulnerability fixes

## [0.4.0] - 2026-12-22

Discord Components V2 対応リリース。主要な読み取り系コマンドを V2 カード/折りたたみ表示へ移行し、告知作成・Spotify 再生状況・タイムキーパー操作・カレンダー一覧の操作性を改善した。

### Added

- **Components V2 互換基盤** (`src/lib/components/`): typed builders、component/text 予算計測、collapsible ページ分割、menu-action dispatch、modal field 取り出しの共通層 (#134)
- **`/privacy` status と `/help` の折りたたみ式 V2 表示**: 長い同意状態・コマンド一覧を collapsible item に分割し、4000 文字予算を超える場合はページ分割 (#135)
- **`/announce` 告知カード作成**: モーダル入力 + Color Picker によるアクセントカラー指定、プレビュー → 確定投稿のドラフトフロー (#136)
- **Spotify now-playing の V2 カード化**: artwork URL 許可リスト付きセクション表示 (#137)
- **`/timekeeper next` ステータスパネル**: フェーズ進行を V2 パネル + Overflow Menu で表示し、モデレーター操作をメニュー化 (#138)
- **`/calendar list` 展開式一覧**: イベントごとの collapsible 詳細 + 前へ/次へページング (#139)

### Fixed

- **Spotify now-playing カードの孤児化**: 編集失敗時にメッセージ ID を破棄していたため、結果不明のまま残った旧カードが永久に残り得た。編集結果を `ok | missing | unknown` に分類し、`unknown` は旧 ID を追跡して次回更新で再試行、`missing` のみ新規カードへ置き換える。起動時に bot 投稿の旧 embed カードを sweep する (#148)
- **告知ドラフトのライフサイクル・権限・TTL**: confirm の claim を atomic 化して二重投稿を防止、`posting` 中の cancel/edit を拒否、送信失敗時は `preview` へ内容を保持して復帰。投稿時に member/bot の SendMessages 権限を fail-closed で再評価。TTL 切れドラフトのコンテンツを terminal 状態で redact し、stale edit modal は下書きを生成せず通知のみ返す (#149)
- **`/calendar list` の全予定到達保証**: ページ分割を「10件上限」と「Text Display 4000文字 / コンポーネント40個予算」の単一結果 `buildCalendarListPages` に統一。長文 description によるイベント欠落を解消し、単一巨大イベントは collapsible item 粒度でページ跨ぎ分割。詳細本文の打ち切りを廃止 (#150)
- **リポジトリ規約適合**: guard ルールに合わせたレイアウト・命名・wire 形式の整合（`tmp-audio` → `timekeeper-audio` 等）と `ws` 依存の override による GHSA-37g9-w4hg-h9qr 対応 (#140)

## [0.3.5] - 2026-11-22

Hotfix for a production outage: the timekeeper silently stopped firing for
multiple days because a wedged session could hang the daily scheduler
forever without logging anything.

### Fixed

- **A hung `runSession` disarmed the daily schedule permanently**: the
  reschedule only ran in `.finally`, which never fires for a promise that
  never settles, and the pre-flight Discord REST calls (`channels.fetch`,
  voice connect, engagement load) had no timeout — a zombie gateway left
  the session waiting silently and every following day unarmed. Pre-flight
  steps are now bounded, a session watchdog (session budget + 10 min
  margin) force-aborts a wedged run via a generation counter, destroys the
  tracked voice connection, persists the interrupted session, and always
  re-arms the next day. The schedule timer now also logs
  `timekeeper session timer fired` so timer-vs-session hangs are
  distinguishable.
- **Zero-delay reschedule hot loop**: a session failing during the
  pre-start window re-armed the same start slot with `delayMs = 0` and
  retried immediately forever. Post-session rescheduling now skips the
  already-attempted slot.
- **Session errors could leak the voice connection**: `runSession` now
  releases the connection in `finally` on every exit path, and
  cancellation/watchdog aborts invalidate the in-flight event loop so it
  cannot keep playing audio or editing progress messages.

### Changed

- **`scheduled-announcements` idle log spam**: the idle re-check logged
  "entering idle loop" every 60 s (~1440 lines/day), which evicted useful
  history from log retention within ~2.5 days — exactly the window needed
  to diagnose the incident above. The message now logs once on the
  transition into idle.

## [0.3.4] - 2026-11-17

### Added

- **`bot_timekeeper_next_session_at`** (`/metrics`): the scheduled start of
  the next timekeeper session as a Unix timestamp, absent while nothing is
  scheduled. Throughout the v0.3.0–v0.3.3 outage, answering "did the session
  get scheduled, or was the timer lost?" meant reading the process logs; the
  live endpoint exposed nothing about the schedule, so a missing run looked
  identical to a run that was never queued. Paired with
  `bot_timekeeper_active_sessions` (a session in flight) this makes a missed
  session checkable from outside the process. Verified against the real
  scheduler: a process started after midnight publishes the coming 21:00 JST
  slot.

## [0.3.3] - 2026-11-16

Third hotfix for the same outage: v0.3.2 bound `0.0.0.0`, but the app was
listening on the wrong port.

### Fixed

- **`HEALTH_PORT` shadowed the platform's `PORT`**: v0.3.2 made the server
  bind `0.0.0.0`, yet the deployment still returned 502 while the bot was
  demonstrably running (it wrote `calendar-cache.json`). App Hosting's
  contract is that the app listens on **the port in `PORT`**; the runbook
  also sets `HEALTH_PORT=8080`, and the old precedence preferred it, so the
  app listened on 8080 while the platform proxy dialled `PORT`. `PORT` now
  wins and `HEALTH_PORT` only applies to a bare-metal run that has no
  `PORT`. Verified with both variables set as in production: the server
  listens on `PORT` on `0.0.0.0` and answers 200 from the machine's network
  interface, while the stale 8080 is closed.

## [0.3.2] - 2026-11-16

Second hotfix for the same outage: v0.3.1 fixed the entrypoint, but the app
still came up unreachable from the platform.

### Fixed

- **The health server bound to loopback on a platform deployment**: after
  v0.3.1 the process started (it wrote `calendar-cache.json`), but
  `https://ido-bata-server-bot.go.altare.global` kept returning 502.
  `readHealthMetricsConfig` only switched to `0.0.0.0` when `CONTAINER` was
  set — and Altare starts `node dist/index.js` directly without any
  container, so the server stayed on `127.0.0.1` where the platform proxy
  cannot connect. A platform-assigned `PORT` is itself the signal that an
  external proxy will connect, so that now selects `0.0.0.0` too; a
  bare-metal run with no `PORT` keeps loopback. Verified by probing the
  bound port from the machine's network interface: loopback gives
  `ECONNREFUSED`, `0.0.0.0` gives 200.

## [0.3.1] - 2026-11-16

Hotfix for a deployment outage: the compiled entrypoint the platform starts
did not exist, so every deployment after v0.3.0 died at start.

### Fixed

- **The deployed entrypoint did not exist**: `bun run build` compiled the
  root `tsconfig.json`, whose `include` covers `tests/` — that widened the
  common root to the repository, so `tsc` emitted `dist/src/index.js` while
  the Containerfile, compose and the Altare runbook all start
  `node dist/index.js`. Every deployment died at start with
  `MODULE_NOT_FOUND`. A new `tsconfig.build.json` pins `rootDir: "src"` and
  `bun run build` (and the `build` stage) use it.
- **The compiled entrypoint imported a source file that is never emitted**:
  `src/index.ts` imported `./tui/render.jsx`. `tsx` resolves that against
  the TSX source, but `node dist/index.js` needs `render.js`, so even at the
  right path the image would have failed with `ERR_MODULE_NOT_FOUND`.
- **The CI container smoke never ran the image**: it measured the image
  size and validated compose, so both defects above passed CI. It now
  starts the built `runtime` image and asserts the startup milestones (the
  entrypoint resolves, the health server binds, the storage lease is
  acquired, the login is attempted and a rejected login exits non-zero).
  `tests/build-layout.test.ts` additionally asserts the emitted layout, the
  `main`/`CMD` agreement, and that no `src/` file imports a
  `.jsx`/`.ts` extension.
- **The health server ignored the platform-assigned port and bound to
  loopback**: `readHealthMetricsConfig` read only `HEALTH_PORT`, while
  hosting platforms assign the listening port through `PORT`, and it
  defaulted `HEALTH_HOST` to `127.0.0.1` — unreachable through a published
  container port. It now falls back to `PORT` and defaults to `0.0.0.0`
  when `CONTAINER=true`, keeping loopback for a bare-metal run.
- **A rejected Discord login left the process running-but-dead**: a bad or
  rotated token threw out of `client.login()`, `main()`'s catch only set
  `process.exitCode`, and the health server plus the lease renewal timer
  kept the event loop alive — the container answered `/health` while never
  serving Discord. The login is now routed through the shutdown runner with
  a new `FATAL` reason, so the process exits non-zero and the platform
  reports the failure.
- **Consent registry ignored `STORAGE_BACKEND`**: the composition root
  built the repository with a hard-coded `data/consent.json` path, so on
  Altare the registry lived on the app disk that a redeploy wipes instead
  of in U3. It now uses the process-wide storage driver.
- `data/locks/` (the local instance lease, which holds a per-term token) is
  gitignored.

## [Unreleased]

### Added

- **Storage port and U3 backend (#121)**: `src/lib/storage/` defines the
  `StorageDriver` port with two adapters — `LocalFileStorage` (files under
  `data/`, the previous behaviour) and `U3Storage` (S3-compatible object
  storage, the source of truth on Altare). `STORAGE_BACKEND=local|u3`
  selects the backend; the storage layout is identical in both, so a
  migration is a straight copy.
- **Instance lease**: the bot takes `locks/instance.json` (create-if-absent)
  before it connects to Discord and renews it while it runs. A live lease
  held by another instance aborts the startup, so the old host and the
  Altare deployment cannot process the same event twice.
- **Migration tooling**: `bun run storage:migrate -- export|import|verify`
  moves the persisted state between the local `data/` directory and the
  configured backend, verifying per-object size + sha256. The source is
  never deleted.
- **Operational runbook**: `docs/operations/altare-migration.md` covers the
  inventory, bucket provisioning, app configuration, cutover, backup and
  restore, and the known constraints (voice egress, app-disk cache
  semantics, Always Free limits).
- **Compare-and-swap in the storage port**: `readVersioned`,
  `compareAndSwap` and `probeConditionalWrites` give the backends a
  conditional write, which the instance lease needs to be exclusive.
- **Deletion ledger**: `privacy/deletions.json` records every privacy
  deletion as an HMAC-SHA256 digest of the subject id. A restore merges the
  ledger and re-applies the recorded erasures, so an old backup cannot
  resurrect data a user asked to forget.
- **Restore drill**: the backup procedure (export → import → verify) is
  executable with the migration tooling and rehearsed as a regression test.
- **Backup command**: `storage:migrate -- backup --target-bucket <name>`
  copies the configured bucket into a second bucket and verifies *that*
  bucket in the same run, so a daily backup is repeatable and can never be
  verified against the wrong bucket. The export source is selectable
  (`--source local` for the old host's `data/` directory).
- **Fail-closed deletion ledger**: the append is a compare-and-swap, a
  corrupt ledger is reported (and aborts a restore) instead of reading as
  empty, a restore without `DELETION_LEDGER_KEY` is refused, and the
  verification compares the post-erasure state so a correct final state
  is not reported as a checksum mismatch.

### Changed

- Every persisted artefact now goes through the storage port instead of a
  direct `node:fs` path: consent registry, timekeeper attendance and
  session log, `/anon` audit records and the custodian operation log,
  state-snapshot bundles, birthday registry, polls, reminders, scheduled
  announcements, per-guild configuration, calendar configuration and cache,
  and hot-reload configuration. The on-disk format is unchanged.
- **Instance lease hardening** (independent review): every lease mutation
  is a compare-and-swap, releasing expires the term instead of deleting
  the object, the backend is probed for conditional-write support (the bot
  refuses to start without it), a lost lease shuts the bot down with exit
  code 1, and the lease backend is configured independently
  (`LEASE_STORAGE_BACKEND`) so the old host and the new deployment contend
  for the same lease during a cutover.

## [0.2.0] — 2026-09-21

### Added

- **Structured logger + TUI log sink (#8)**: pino-based root logger with bounded ring buffer, in-process subscriber seam for downstream consumers. `LOG_LEVEL` and `LOG_RING_SIZE` env vars. Pino redact paths for tokens/passwords. New `src/lib/logger/` module; all `src/` console.* replaced.
- **Consent Registry (#93)**: Discord-reaction-driven opt-in. `ConsentService.authorize()` is the SoT for authorization; reaction handler wires Discord `MessageReactionAdd` / `MessageReactionRemove` to grant/revoke; reconciler runs on `ClientReady`. Atomic JSON repository at `data/consent.json` (gitignored). Four scopes: `activity-history`, `presence-history`, `profile`, `message-history`.
- **Consent message bootstrap (#102)**: `CONSENT_CHANNEL_ID` alone enables the consent UI. On ready, the bot reuses its own managed consent message or posts one automatically, keeps the template/policy current, adds the configured scope reactions itself, and reconciles against real Discord reaction users. `CONSENT_MESSAGE_ID` remains an optional override.
- **Privacy integration (#94)**: every user-keyed persistent consumer gated through `ConsentService.authorize()`. `/privacy status` (ephemeral: active/revoked scope breakdown + per-consumer storage categories) and `/privacy delete` (cascade delete with partial-fail = failure semantics). `applyDefaultMemberPermissions` wired into slash deploy so `slashPermissionRules` actually reach Discord. `applyRetentionPlan` triggered on revoke for state-snapshot. Timekeeper in-session check-ins remain non-consent (memory only); persistence gated.
- **Runtime TUI dashboard (#95)**: Ink 7 + React 19.2 dashboard with 7 panels (header, discord, features, consent, timekeeper, runtime, events). `BOT_TUI=auto|on|off` env gate; `auto` follows TTY detection. `RuntimeStatusStore` is the read model; subscribers get frozen snapshots. Pino subscriber feeds the events ring buffer. Ctrl+C forwarded to existing shutdown handler. Non-TTY falls back to JSON Lines via pino.
- **ADR templates**: docs/adr/0000 (template), 0001 (agent dispatching model), 0002 (weekly sprint + merge auth boundary) — carried over from `main`.
- **Operational persistent features** (carried from prior work, never landed on main until now):
  multi-guild (per-guild config + listener registry), GitHub Webhook receiver (release / PR / issues → Discord embed), iCal calendar ingest + `/calendar list`, game-activity whitelist, Spotify now-playing embed, member-audit, message-audit, role-slash with audit forwarding, starboard, scheduled-announcements, slash-permissions (deploy wire-up), config-hot-reload, welcome messages, state-snapshot (AES-256-GCM bundles), health-metrics (Prometheus-format).

### Changed

- Node runtime bumped to 22 (engines.node `>=22 <23`, `.nvmrc=22`, CI `actions/setup-node@v4`).
- Dependency surface: added `pino@^10`, `split2@^1`, `ink@^7.1.1`, `react@^19.2`, `@types/react@^19.2`, `node-ical`, `@discordjs/voice`, `opusscript`, `ffmpeg-static`. Dev: `pino-pretty@^13`.
- Bot version bumped 0.1.0 → 0.2.0.

### Security

- Fail-closed semantics: any `ConsentService.authorize()` failure (storage corruption, Discord API error) returns deny — never a silent allow.
- Pino redaction paths cover `*.discordToken`, `*.token`, `*.password`.
- State-snapshot bundles encrypted AES-256-GCM with `STATE_SNAPSHOT_ENCRYPTION_KEY`; revoke triggers `applyRetentionPlan` to expire affected snapshots.

## [0.2.1] — 2026-09-22

### Added

- Slash command foundation: guild-scoped registration via `REST.put(Routes.applicationGuildCommands(...))`, an `InteractionCreate` listener, and minimal examples `/ping` (returns WS ping) and `/help` (lists registered commands). New module at `src/features/slash-commands/` with a `HandlerDependencies`-style DI seam and a `deploy:commands` script (`src/scripts/deploy-commands.ts`).
- Personal reminder feature (`src/features/reminder/`): `/remind me <duration> "message"` slash command schedules a DM with caps at 7 days duration and 10 active reminders per user; scheduler scans every 30s and reloads from `data/reminders.json` on boot (gitignored) with malformed-file tolerance, matching the timekeeper-history pattern.
- Project-local AI agent dispatchers (`CLAUDE.md` / `AGENTS.md`) pointing to a `docs/` knowledge base (architecture, process, recovery, security, quality).
- Dependabot weekly update PRs (`npm` ecosystem, Asia/Tokyo Monday 09:00).
- Lightweight security workflow (`bun audit --production` + CodeQL on push / PR).
- GitHub issue forms (feature / bug) and a pull request template.
- Sprint / release / agile workflow doc with `release-<major>-<minor>-<patch>` branch model and Issue-only ticket branches.
- Birthday auto-role feature: `/birthday set|remove` slash command, JST 0:00 daily scheduler that grants and removes the `@Birthday` role, optional announcement in a configured text channel, and JSON-persisted registry at `data/birthdays.json`.
- ADR-0002: weekly sprint cadence (1 week) and explicit merge-authorization boundary. Structured recovery-checkpoint schema documented in `docs/recovery.md`. Branch-start contract (mandatory remote-head + immediate Draft PR) and stacked-ticket Done-on-trunk-landing rules added to `docs/process.md`.

### Changed

- Default branch renamed `master` → `main`.
- `.env.example` upgraded to a schema reference (real values are now expected to come from the host's secret manager).
- `README.md` and `CONTRIBUTING.md` no longer instruct to copy `.env.example` into a local `.env`.
- Sprint cadence moved from "2 weeks, adjust as the team learns" to **1 week** (Monday start, Friday end-of-day ship) per the multi-agent project-init policy. Hotfixes still go via `release-x-y-z → main`.
- `docs/process.md` now distinguishes PR readiness from merge authorization: agents may open / update / rebase / re-validate, but may not merge, squash-merge, rebase-merge, enable auto-merge, or execute native stacked-PR landing without an explicit user instruction naming the PR (or a clearly bounded PR set) and the merge action.
- `docs/process.md` now codifies that a stacked ticket is Done only after its changes land on the target release trunk, and that a release branch with a meaningful integrated difference against `main` must carry a Draft release PR.
- `docs/process.md` now documents the public-`main` protection baseline (PR-only, no force-push, ≥1 review, `enforce_admins`, `required_linear_history`, `required_conversation_resolution`, required CI / audit / CodeQL checks, plus a release-source ruleset) and treats any gap as a blocker.
- `biome.json` schema URL bumped from `2.5.7` to `2.5.12` to match the installed Biome CLI; further bumped to `2.5.14` and pinned to `lineEnding: lf` so the formatter matches the committed LF blob on every platform.
- `.gitattributes` pins `* text=auto eol=lf` so `core.autocrlf=true` on Windows stops silently converting tracked text files to CRLF in the working tree.

### Fixed

- `tests/timekeeper-session-clock.test.ts` import sorting + formatting.
- `tests/timekeeper-timeline.test.ts` formatting.
- **Consent logger crash (`src/consent/logger.ts`)**: pino's internal `LOG` helper reads `this[Symbol(pino.msgPrefix)]` and `this[Symbol(pino.write)]`; forwarding a level method without binding `this` (the original `fn(first, second, ...rest)` shape) crashed every consent-scoped log call with `TypeError: Cannot read properties of undefined (reading 'Symbol(pino.msgPrefix)')`. Switched to `fn.call(logger, first, second, ...rest)` so the wrapper preserves the underlying pino logger identity. New `tests/consent/logger.test.ts` pins the contract (info / warn / error / child().info()) and would fail loudly if the regression returns.
- **Pre-existing test failures unblocked the release gate**: `tests/privacy/birthday-gate.test.ts` and `tests/privacy/slash-privacy.test.ts` now chdir back to the test runner's cwd before `rmSync`, since Windows refuses to remove a directory that is still the cwd; `tests/observability/no-console.test.ts` splits `relative()` paths on both POSIX and Windows separators so the `src/scripts/**` allow-list matches regardless of host OS; `tests/state-snapshot.test.ts` uses relative source paths so `restoreSnapshot` honors the caller-supplied `outputDir` (the previous absolute-path setup silently misrouted on POSIX and threw on Windows); `src/lib/storage/__tests__/atomic-json.test.ts` skips the chmod-0o000 readability assertion on Windows, where POSIX permission-bit semantics do not apply to the file owner.

## [0.2.2] — 2026-11-13

### Added

- **Anonymous chat posting `/anon` (#108, ADR-0003)**: post to any ordinary postable guild channel or thread as the bot without exposing the caller's public Discord identity. Effective-permission checks re-fetch channel / guild / member / bot-member / thread-parent state on every invocation and fail closed on unknown or revoked permissions; private-thread membership and `ManageThreads` are honored; mentions are suppressed via `allowedMentions: { parse: [] }`; per-user cooldown and deny lists are enforced; all replies are ephemeral and failures return generic messages.
- **Optional audit mode (`ANON_AUDIT_PUBLIC_KEY`)**: when configured, each post attempt persists an RSA-OAEP-SHA256-sealed record (`{ userId, guildId, channelId, postedAt }` mapping) to `data/anon-audit/` before the public send, using immutable per-record files published via fsync + no-replace hard-link + directory fsync. Only the public key is deployed; the private key stays offline with a custodian. Unset = fully ephemeral mode with no persistence; configured-but-broken = fail closed (`auditState: "error"` refuses all posts). Selective deletion is an offline custodian operation (`bun run anon:audit:delete`); `/privacy delete` honestly reports it cannot selectively delete ciphertext-only records. Retention sweeps stale records and `.tmp` orphans.
- **Operational runbook**: ADR-0003 §3 and `docs/privacy.md` §8.2 document the offline key ceremony, custodian deletion procedure, consent-revocation semantics (stops future writes, not retroactive), and the `auditState: "error"` recovery path.

### Security

- **Dependency advisories (#111)**: bumped `zod` and pinned `undici` past known security advisories; `bun audit --production` is green again.
- **Error-log sanitization**: `safeErrorFields` emits only whitelisted values — known-safe error class names, whitelisted Node errno / undici string codes or bounded numeric Discord codes, and HTTP status 100–599. `error.message`, stacks, payloads, snowflakes, and arbitrary strings can never reach logs, metrics, TUI, or the error-forwarder.

## [0.2.3] — 2026-11-13

### Fixed

- **Slash command routing (#115 / PR #116)**: `src/features/role-slash/handler.ts` and `src/features/slash-commands/handler.ts` replied `unknown command` to any chat-input command outside their own registries. Because discord.js fans out every `InteractionCreate` to all listeners, commands owned by other features (`/anon`, `/role`, `/poll`, `/timekeeper`, `/remind`, `/birthday`, `/calendar`) could receive a competing `unknown command` response — observed in production on `/anon` under v0.2.2. Both dispatchers now return silently for commands they do not own, so each interaction is answered exactly once by its owning handler; unknown *subcommands* within an owned command still return `unknown subcommand`. New `tests/interaction-routing.test.ts` registers all production interaction listeners and asserts exactly-one response across `/anon`, `/role`, `/ping`, `/privacy`, `/timekeeper`, `/poll`, `/help`, and `/birthday`, with zero recorded calls for unowned or non-chat-input interactions.

## [0.3.0] — 2026-11-13

### Added

- **Mandatory anonymous-chat audit (#118, ADR-0003)**: `/anon` audit persistence is no longer optional. Without `ANON_AUDIT_PUBLIC_KEY`, or on any audit init/persist failure, the service refuses every post (`auditState: "disabled" | "active" | "error"`) — the ephemeral no-log posting mode is removed. Each post now writes an encrypted `attempt` record BEFORE the Discord send and a `posted` record carrying the real `messageId` afterwards, correlated by a random `attemptId`. Send failure leaves a safe orphan attempt record; a post-send audit failure deletes the message best-effort, flips `auditState` to `"error"` before awaiting the delete, re-checks state at the send boundary for in-flight posts, and refuses all further posts until restart.
- **Versioned audit envelopes (v2)**: plaintext metadata carries `v`, `kid` (key rotation), `kind`, `gid`, `cid`, `ct`; user id, attempt id, and message id remain inside the RSA-OAEP-SHA256 ciphertext only.
- **Custodian tooling**: `bun run anon:audit:lookup` decrypts records offline by `--message` / `--user` / `--attempt` / `--unmatched` (orphan-attempt anomaly report), accepts multiple `--key-file` for rotation overlap, and fails closed on corrupt/undecryptable/malformed records. Both lookup and `anon:audit:delete` write mandatory fsynced `start`/`end` entries to `operations.jsonl` — lookup cannot decrypt without a durable start record or print plaintext without a durable end record; delete cannot remove records without a durable start record. Entries contain counts only, never query values or ciphertext.
- **Live audit-state propagation**: the service exposes `onAuditStateChange`; a runtime `active → error` degradation is pushed into the status store so the TUI reflects it immediately.

### Changed

- **ADR-0003 revised**: audit is mandatory; documents the two-phase record model, key custody / decrypt-approval / rotation runbook, and the explicit limit that Bot-host administrators cannot be fully excluded from anonymity.
- `docs/privacy.md` and the privacy consumer inventory updated for mandatory audit, custodian lookup/deletion, and consent interplay (no `message-history` grant → `/anon` unavailable).

## [0.1.0] — initial integration

First integrated release of the timekeeper + reaction-roles Discord bot.

### Added

- Zod-validated env → `BotConfig` (`src/config.ts`).
- Discord `Client` construction with the required intents (`src/bot/create-discord-client.ts`).
- Reaction-role feature: rule-based add / remove via `MessageReactionAdd` / `MessageReactionRemove` listeners (`src/features/reaction-roles/`).
- Timekeeper feature: 5-phase JST pomodoro, `tmp-audio/` WAV timeline, stage-channel speaker workaround, compressed-minute clock for in-session testing, Wikipedia-powered fortune summary, persisted attendance (`src/features/timekeeper/`).
- Stage-channel audio smoke script (`bun run smoke:stage`).

### Engineering

- TypeScript strict mode, ESM, NodeNext, ESLint, Biome, Knip, Vitest.
- Concurrency-aware CI on every push to `main` and every PR.
