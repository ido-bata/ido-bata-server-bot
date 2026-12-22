import "dotenv/config";

import { join } from "node:path";
import type { Client, TextChannel } from "discord.js";
import { ChannelType, Events } from "discord.js";
import { readConfig } from "./config.js";
import type { ConsentConfig } from "./consent/config.js";
import { createConsentLogger } from "./consent/logger.js";
import { createDiscordReactionFetcher, ensureConsentMessage } from "./consent/message-bootstrap.js";
import { createReactionHandler } from "./consent/reaction-handler.js";
import { reconcileConsentsOnReady } from "./consent/reconciliation.js";
import { createJsonConsentRepo } from "./consent/repo-json.js";
import type { ConsentScope } from "./consent/scopes.js";
import type { ConsentService } from "./consent/service.js";
import { createConsentService } from "./consent/service.js";
import type { ReactionTarget } from "./consent/types.js";
import { createDiscordClient } from "./discord-client.js";
import { registerAnnounceHandlers } from "./features/announce/handler.js";
import { createAnnounceAccessChecker } from "./features/announce/permissions.js";
import { readAnonymousChatConfig } from "./features/anonymous-chat/config.js";
import { createDiscordAnonAdapters } from "./features/anonymous-chat/discord.js";
import { createAnonymousChatService } from "./features/anonymous-chat/service.js";
import { birthdayRoleConfig } from "./features/birthday-role/config.js";
import { buildBirthdayPayloads } from "./features/birthday-role/deploy.js";
import { registerBirthdayRoleHandlers } from "./features/birthday-role/service.js";
import { registerConfigHotReload } from "./features/config-hot-reload/register.js";
import { registerErrorForwarder } from "./features/error-forwarder/service.js";
import { gameActivityConfig } from "./features/game-activity/config.js";
import {
  type GameActivityMessageTarget,
  registerGameActivity,
} from "./features/game-activity/handler.js";
import { registerGitHubWebhook } from "./features/github-webhook/index.js";
import { registerHealthMetrics } from "./features/health-metrics/index.js";
import { registerIcalCalendar } from "./features/ical-calendar/index.js";
import { memberAuditConfig } from "./features/member-audit/config.js";
import { registerMemberAuditHandlers } from "./features/member-audit/handler.js";
import { messageAuditConfig } from "./features/message-audit/config.js";
import { registerMessageAuditHandlers } from "./features/message-audit/handler.js";
import { bootstrapMultiGuild } from "./features/multi-guild/bootstrap.js";
import { migrateLegacyEnvToGuildConfigs } from "./features/multi-guild/migration.js";
import {
  buildPollCommandPayload,
  registerPollHandlers,
  toPollConsentAuthorization,
} from "./features/poll/handler.js";
import { registerReactionRoleHandlers } from "./features/reaction-roles/handler.js";
import { registerReminder, toReminderConsentGate } from "./features/reminder/service.js";
import { buildRoleSlashPayloads } from "./features/role-slash/deploy.js";
import { registerRoleSlashHandlers } from "./features/role-slash/handler.js";
import { createRoleSlashCommandRegistry } from "./features/role-slash/registry.js";
import { registerScheduledAnnouncements } from "./features/scheduled-announcements/service.js";
import { registerShutdownHandler } from "./features/shutdown.js";
import { buildSlashCommandPayloads } from "./features/slash-commands/deploy.js";
import { registerSlashCommandHandlers } from "./features/slash-commands/handler.js";
import { createSlashCommandRegistry } from "./features/slash-commands/registry.js";
import { isSpotifyConfigured, readSpotifyConfig } from "./features/spotify/config.js";
import { registerSpotifyNowPlaying } from "./features/spotify/service.js";
import { registerStarboardHandlers } from "./features/starboard/handler.js";
import { readSnapshotConfig } from "./features/state-snapshot/config.js";
import {
  createSnapshotRuntime,
  registerStateSnapshotScheduler,
  runSnapshotOnce,
  type SnapshotRuntime,
} from "./features/state-snapshot/service.js";
import { registerTimekeeper } from "./features/timekeeper/service.js";
import {
  buildTimekeeperCommandPayload,
  deployGuildCommands,
} from "./features/timekeeper-commands/deploy.js";
import { registerTimekeeperCommandHandlers } from "./features/timekeeper-commands/handler.js";
import { registerWelcomeHandlers } from "./features/welcome/handler.js";
import { menuActionItemDispatcher } from "./lib/components/menu-action.js";
import {
  childFor,
  createRootLogger,
  getRootLogger,
  subscribe as subscribeLogger,
} from "./lib/logger/index.js";
import { getLeaseDriver } from "./lib/storage/index.js";
import {
  acquireInstanceLease,
  DEFAULT_LEASE_TTL_MS,
  type InstanceLease,
  LeaseConflictError,
  LeaseUnsupportedError,
} from "./lib/storage/lease.js";
import type { StorageDriver } from "./lib/storage/types.js";
import { createRuntimeStatusStore } from "./runtime/status-store.js";
import { mountTui, resolveTuiMode } from "./tui/render.js";

/** Extra time past the lease TTL the acquire loop waits for the old term to expire. */
const LEASE_ACQUIRE_MARGIN_MS = 30_000;
/** Delay between lease-acquire attempts while another instance holds the term. */
const LEASE_CONFLICT_RETRY_DELAY_MS = 5_000;

async function main(): Promise<void> {
  const config = readConfig(process.env);
  // Resolve the TUI mode BEFORE creating the root logger so the stdout
  // tee destination is wired correctly: stdout gets JSON Lines when the
  // TUI is off (Docker / headless), and stays silent (TUI owns the
  // terminal) when it's on.
  const tuiMode = resolveTuiMode(process.env);
  // Initialize the structured logger as the very first side effect so that
  // every subsequent feature registration (and any error thrown during it)
  // emits structured records into the ring buffer / subscribers instead of
  // raw console output. Must happen AFTER `readConfig` so LOG_LEVEL and
  // LOG_RING_SIZE are honored, but BEFORE any feature import side effect.
  createRootLogger(process.env, { writeToStdout: tuiMode === "off" });
  const rootLogger = childFor(getRootLogger(), "composition-root");

  // Runtime status store. The TUI is a read-only consumer of this store;
  // feature handlers / event listeners below write into it.
  // The storage lease is acquired before the bot connects; the shutdown
  // hook releases it. Declared here so the hook can run even when the
  // acquisition failed.
  let lease: InstanceLease | null = null;

  const statusStore = createRuntimeStatusStore();
  statusStore.setEventsCap(config.logRingSize);
  statusStore.set({
    app: {
      ...statusStore.snapshot.app,
      version: process.env.npm_package_version ?? "0.0.0",
    },
    runtime: {
      ...statusStore.snapshot.runtime,
      rssBytes: process.memoryUsage().rss,
    },
  });
  // Push every structured log event into the store's ring buffer so the
  // TUI events panel can tail them.
  subscribeLogger((rec) => {
    statusStore.appendEvent(rec);
  });

  // Mount the TUI early so operator can see boot progress. Returns null
  // when BOT_TUI=off / non-TTY — logger keeps writing JSON Lines in that
  // case.
  const tuiInstance = mountTui(statusStore);

  const client = createDiscordClient({
    enableMessageContentIntent: config.enableMessageContentIntent,
    enableGuildMembersIntent: config.enableGuildMembersIntent,
    enablePresenceIntent: config.enablePresenceIntent,
  });
  const slashRegistry = createSlashCommandRegistry();
  const roleSlashRegistry = createRoleSlashCommandRegistry();

  const botStartedAt = Date.now();

  // Wire Discord lifecycle into the status store so the TUI discord
  // panel reflects connection state, guild count, and gateway ping.
  const refreshDiscord = (): void => {
    const ping = client.ws.ping;
    statusStore.set({
      discord: {
        state: client.isReady() ? "ready" : "connecting",
        user: client.user?.tag ?? null,
        guildCount: client.guilds.cache.size,
        pingMs: Number.isFinite(ping) ? ping : null,
      },
    });
  };
  client.on(Events.ClientReady, refreshDiscord);
  client.on(Events.ShardReady, refreshDiscord);
  client.on(Events.ShardDisconnect, () => {
    statusStore.set({ discord: { ...statusStore.snapshot.discord, state: "disconnected" } });
  });
  client.on(Events.ShardReconnecting, () => {
    statusStore.set({ discord: { ...statusStore.snapshot.discord, state: "connecting" } });
  });

  // Tick RSS / uptime every second so the runtime panel stays fresh even
  // when no log events fire. The timer is cleared on shutdown.
  const metricsTimer = setInterval(() => {
    statusStore.set({
      app: {
        ...statusStore.snapshot.app,
        uptimeMs: Date.now() - botStartedAt,
        capturedAt: Date.now(),
      },
      runtime: {
        ...statusStore.snapshot.runtime,
        rssBytes: process.memoryUsage().rss,
      },
    });
  }, 1000);
  metricsTimer.unref?.();

  client.once(Events.ClientReady, (readyClient) => {
    rootLogger.info({ tag: readyClient.user.tag }, "discord client ready");

    // Aggregate every guild-scoped slash-command payload into a single
    // bulk PUT. Each per-feature deployer independently calls
    // `Routes.applicationGuildCommands`, which is a full-overwrite
    // endpoint, so issuing them in parallel left only the last writer's
    // commands registered (PR review VJn3 / VK2P). The aggregated
    // `deployGuildCommands` issues exactly one PUT with every payload.
    const payloads = [
      ...buildSlashCommandPayloads(slashRegistry),
      ...buildPollCommandPayload(),
      ...buildRoleSlashPayloads(roleSlashRegistry),
      buildTimekeeperCommandPayload(),
    ];
    if (birthdayService) {
      payloads.push(...buildBirthdayPayloads(birthdayService.registry));
    }
    void deployGuildCommands({
      token: config.discordToken,
      clientId: config.discordClientId,
      guildId: config.discordGuildId,
      payloads,
    }).catch((error: unknown) => {
      rootLogger.error(
        { err: error, registered: payloads.length },
        "failed to deploy guild slash commands on ready",
      );
    });

    // If an audit channel is configured, attempt to log a startup notice so
    // operators know the bot is online. Best-effort — failure here must not
    // crash the bot.
    if (config.roleAuditChannelId) {
      void readyClient.channels
        .fetch(config.roleAuditChannelId)
        .then(async (channel) => {
          if (channel?.isTextBased() && "send" in channel) {
            await (channel as TextChannel).send(
              "role slash commands registered (/role assign, /role remove).",
            );
          }
        })
        .catch((error: unknown) => {
          rootLogger.warn({ err: error }, "failed to post role-slash startup notice");
        });
    }
  });

  registerErrorForwarder(client);
  statusStore.set({
    features: {
      ...statusStore.snapshot.features,
      "error-forwarder": { state: "enabled" },
    },
  });
  // The privacy subsystem owns a ConsentService reference so it can wire
  // the consent gate into the various consumers below. Created up front
  // so every consumer registration can pass the same instance in.
  let privacyConsentService: ConsentService | null = null;
  if (config.consent.enabled) {
    const consentLogger = createConsentLogger();
    const consentTargets: ReactionTarget[] = [];
    privacyConsentService = buildConsentService({
      config: config.consent,
      client,
    });
    const reactionHandler = createReactionHandler({
      fetcher: createDiscordReactionFetcher(client),
      service: privacyConsentService,
      targets: consentTargets,
      emojiToScope: new Map<string, (typeof config.consent.emojiToScope)[string]>(
        Object.entries(config.consent.emojiToScope),
      ),
      log: consentLogger,
    });
    client.on(Events.MessageReactionAdd, (reaction, user) => {
      const guildId = reaction.message.guildId ?? config.consent.guildId;
      const emojiKey = reaction.emoji.id ?? reaction.emoji.name ?? "";
      if (!guildId || !emojiKey) {
        return;
      }
      void reactionHandler.onAdd(
        reaction.message.id,
        reaction.message.channelId,
        guildId,
        user.id,
        emojiKey,
        Boolean(user.bot),
      );
    });
    client.on(Events.MessageReactionRemove, (reaction, user) => {
      const guildId = reaction.message.guildId ?? config.consent.guildId;
      const emojiKey = reaction.emoji.id ?? reaction.emoji.name ?? "";
      if (!guildId || !emojiKey) {
        return;
      }
      void reactionHandler.onRemove(
        reaction.message.id,
        reaction.message.channelId,
        guildId,
        user.id,
        emojiKey,
        Boolean(user.bot),
      );
    });
    client.once(Events.ClientReady, async (readyClient) => {
      try {
        const resolvedConsentConfig = await ensureConsentMessage({
          client: readyClient,
          config: config.consent,
          logger: consentLogger,
        });
        consentTargets.splice(
          0,
          consentTargets.length,
          ...buildReactionTargets(resolvedConsentConfig),
        );
        await reconcileConsentsOnReady({
          client: readyClient,
          service: privacyConsentService!,
          config: resolvedConsentConfig,
          logger: consentLogger,
        });
        statusStore.set({
          features: {
            ...statusStore.snapshot.features,
            consent: {
              state: "enabled",
              meta: {
                messageId: resolvedConsentConfig.messageId,
                policyVersion: resolvedConsentConfig.policyVersion,
              },
            },
          },
        });
      } catch (error) {
        rootLogger.error({ err: error }, "failed to bootstrap consent message");
        statusStore.set({
          features: {
            ...statusStore.snapshot.features,
            consent: { state: "degraded", meta: { reason: "bootstrap-failed" } },
          },
        });
      }
    });
  }
  // `registerShutdownHandler` owns the SIGINT/SIGTERM listeners — anything
  // that needs explicit teardown on signal goes through its `onAfterTeardown`
  // hook (see `src/features/shutdown/handler.ts`). The configStore file
  // watcher is wired there so there is exactly one shutdown path.
  const configStore = registerConfigHotReload({
    filePath: join(process.cwd(), "data", "config.json"),
  });
  const shutdownRunner = registerShutdownHandler(
    client,
    {
      onAfterTeardown: async () => {
        clearInterval(metricsTimer);
        configStore.stop();
        await lease?.release();
        if (tuiInstance) {
          // Drain pending renders before the process exits so the
          // operator sees the final state instead of a truncated frame.
          // unmount() must be called first — otherwise waitUntilExit
          // never resolves (the Ink app is the only thing that can
          // close itself) and the container waits for the stop-timeout
          // SIGKILL instead of a clean exit.
          tuiInstance.unmount();
          await tuiInstance.waitUntilExit().catch(() => undefined);
          statusStore.clearListeners();
          return;
        }
        statusStore.clearListeners();
      },
    },
    (message: string) => rootLogger.info(message),
  );
  registerReactionRoleHandlers(client);
  registerMemberAuditHandlers(client, {
    config: memberAuditConfig,
    sendMessage: async (channelId, content) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !("send" in channel) || typeof channel.send !== "function") {
        throw new Error(`member-audit: channel ${channelId} is not a text channel`);
      }
      await channel.send(content);
    },
  });
  // State snapshots are opt-in. They run when the bot is ready if
  // STATE_SNAPSHOT_ENCRYPTION_KEY is set; otherwise the scheduler no-ops.
  // Created BEFORE `registerSlashCommandHandlers` because the privacy
  // command deps forward `runSnapshotOnce` for the `/privacy delete`
  // post-clear snapshot capture (see VJoA fix).
  let snapshotRuntime: SnapshotRuntime | null = null;
  if (process.env.STATE_SNAPSHOT_ENCRYPTION_KEY) {
    snapshotRuntime = createSnapshotRuntime(readSnapshotConfig(), {
      encryptionKey: process.env.STATE_SNAPSHOT_ENCRYPTION_KEY,
      runOnReady: process.env.STATE_SNAPSHOT_RUN_ON_READY === "true",
    });
    registerStateSnapshotScheduler(client, snapshotRuntime, {
      consentService: privacyConsentService ?? undefined,
    });
  }
  // `/anon` anonymous chat. The service is always constructed; audit
  // persistence is MANDATORY (Issue #118) — without ANON_AUDIT_PUBLIC_KEY
  // the service reports `auditState: "disabled"` and refuses every post.
  // Audit writes are consent-gated on `message-history` when the
  // consent subsystem is deployed.
  const { config: anonConfig, warning: anonConfigWarning } = readAnonymousChatConfig(process.env);
  if (anonConfigWarning) {
    rootLogger.warn({ component: "anonymous-chat" }, anonConfigWarning);
  }
  const anonConsentService = privacyConsentService;
  // Publish the anon audit state into the status store / TUI. The
  // service invokes this on EVERY transition — including a runtime
  // `active → error` degradation when a posted-record write fails —
  // so the panel never shows a stale "active" (Issue #118).
  const publishAnonAuditState = (audit: "disabled" | "active" | "error") => {
    statusStore.set({
      features: {
        ...statusStore.snapshot.features,
        "anonymous-chat": {
          state: "enabled",
          meta: { audit },
        },
      },
    });
  };
  const anonService = createAnonymousChatService({
    config: anonConfig,
    ...createDiscordAnonAdapters(client),
    authorizeAudit: anonConsentService
      ? async (userId) => (await anonConsentService.authorize(userId, "message-history")).ok
      : undefined,
    onAuditStateChange: publishAnonAuditState,
    logger: {
      warn: (obj, msg) => rootLogger.warn({ component: "anonymous-chat", ...obj }, msg),
      error: (obj, msg) => rootLogger.error({ component: "anonymous-chat", ...obj }, msg),
    },
  });
  publishAnonAuditState(anonService.auditState);
  // Components V2 Menu Action Item (component_type 26) interactions are
  // dropped by discord.js before `interactionCreate` fires; this wires the
  // typed boundary that routes them to feature-owned `custom_id` prefixes.
  menuActionItemDispatcher(client, {
    onError: (error, interaction) =>
      rootLogger.error(
        { component: "components-v2", customId: interaction.customId, err: error },
        "menu action item handler failed",
      ),
  });
  const announceAccessCheck = createAnnounceAccessChecker(client);
  registerSlashCommandHandlers(client, {
    commandDeps: {
      privacy:
        privacyConsentService || snapshotRuntime
          ? {
              consentService: privacyConsentService ?? undefined,
              takeFreshSnapshot: snapshotRuntime
                ? async () => {
                    const created = await runSnapshotOnce(snapshotRuntime);
                    return created.path;
                  }
                : undefined,
            }
          : undefined,
      anon: { service: anonService },
      announce: { checkAccess: announceAccessCheck },
    },
  });
  statusStore.set({
    features: {
      ...statusStore.snapshot.features,
      "slash-commands": { state: "enabled" },
    },
  });
  registerAnnounceHandlers(client, { checkAccess: announceAccessCheck });
  registerScheduledAnnouncements(client);
  registerMessageAuditHandlers(client, {
    config: messageAuditConfig,
    sendMessage: async (channelId, content) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !("send" in channel) || typeof channel.send !== "function") {
        throw new Error(`message-audit: channel ${channelId} is not a text channel`);
      }
      await channel.send(content);
    },
  });
  registerStarboardHandlers(client);
  registerRoleSlashHandlers(client, {
    roleAuditChannelId: config.roleAuditChannelId,
  });
  registerTimekeeper(client, {
    botConfig: config,
    consentService: privacyConsentService ?? undefined,
  });
  statusStore.set({
    features: {
      ...statusStore.snapshot.features,
      timekeeper: { state: "enabled" },
    },
  });
  registerTimekeeperCommandHandlers(client);
  const healthMetrics = await registerHealthMetrics(client);
  statusStore.set({
    features: {
      ...statusStore.snapshot.features,
      "health-metrics": { state: "enabled", meta: { port: process.env.HEALTH_METRICS_PORT } },
    },
  });
  registerPollHandlers(client, {
    consent: privacyConsentService ? toPollConsentAuthorization(privacyConsentService) : undefined,
  });
  registerWelcomeHandlers(client);
  registerReminder(client, {
    consent: privacyConsentService ? toReminderConsentGate(privacyConsentService) : undefined,
  });

  // Register the birthday-role handlers before any `Events.ClientReady`
  // listener so the aggregated deploy path below has access to the
  // birthday command registry. The bulk PUT path replaces the old
  // per-feature `deployBirthdayCommands` call (PR review VJn3).
  const birthdayService = registerBirthdayRoleHandlers(client, {
    config: { ...birthdayRoleConfig, guildId: config.discordGuildId },
    consentService: privacyConsentService ?? undefined,
  });

  const spotifyConfig = readSpotifyConfig(process.env);
  if (isSpotifyConfigured(spotifyConfig)) {
    if (!config.enablePresenceIntent) {
      rootLogger.warn(
        "spotify now-playing is configured but DISCORD_ENABLE_PRESENCE=true is required to receive PresenceUpdate events.",
      );
    } else {
      registerSpotifyNowPlaying(client, spotifyConfig);
    }
  }

  registerGameActivity(client, gameActivityConfig, {
    expectedGuildId: config.discordGuildId,
    resolveChannel: async (channelId) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel || channel.type === ChannelType.GuildCategory) {
        return null;
      }
      if (!channel.isTextBased() || !("send" in channel) || !("messages" in channel)) {
        return null;
      }
      return {
        send: async (payload) => {
          const message = await channel.send(payload);
          return {
            id: message.id,
            edit: (editPayload) => message.edit(editPayload),
          };
        },
        fetchMessage: async (messageId) => {
          try {
            const message = await channel.messages.fetch(messageId);
            return {
              id: message.id,
              edit: (editPayload) => message.edit(editPayload),
            };
          } catch {
            return null;
          }
        },
        deleteMessage: async (messageId) => {
          try {
            const message = await channel.messages.fetch(messageId);
            await message.delete();
            return true;
          } catch {
            return false;
          }
        },
      } satisfies GameActivityMessageTarget;
    },
  });

  const icalService = await registerIcalCalendar(client, {
    onReady: (service) => {
      service.startScheduler();
      void service.fetchAndCacheAll().catch((error: unknown) => {
        rootLogger.error({ err: error }, "ical-calendar initial fetch failed");
      });
    },
  });
  statusStore.set({
    features: {
      ...statusStore.snapshot.features,
      "ical-calendar": { state: "enabled" },
    },
  });

  process.on("beforeExit", () => {
    icalService.stopScheduler();
  });

  if (process.env.GITHUB_WEBHOOK_SECRET) {
    try {
      await registerGitHubWebhook(client);
      statusStore.set({
        features: {
          ...statusStore.snapshot.features,
          "github-webhook": { state: "enabled" },
        },
      });
    } catch (error) {
      rootLogger.error({ err: error }, "failed to start GitHub webhook server");
      statusStore.set({
        features: {
          ...statusStore.snapshot.features,
          "github-webhook": { state: "degraded", meta: { reason: "start-failed" } },
        },
      });
    }
  } else {
    rootLogger.info("GitHub webhook server is disabled (set GITHUB_WEBHOOK_SECRET to enable).");
  }

  // Multi-guild bootstrap is opt-in: set MULTI_GUILD_ENABLE=true to migrate
  // legacy env-based config into per-guild JSON files and mount guild
  // listeners via the registry. Existing single-guild features continue to
  // work without this flag — the registry/feature integration is staged
  // across subsequent PRs.
  if (process.env.MULTI_GUILD_ENABLE === "true") {
    const { store } = bootstrapMultiGuild();
    const migration = await migrateLegacyEnvToGuildConfigs(process.env, store);
    for (const warning of migration.warnings) {
      rootLogger.warn({ warning }, "multi-guild migration warning");
    }
    if (migration.added.length > 0) {
      rootLogger.info({ added: migration.added }, "multi-guild migration: added guild configs");
    }
    statusStore.set({
      features: {
        ...statusStore.snapshot.features,
        "multi-guild": { state: "enabled" },
      },
    });
  }

  // Single-instance guard (ADR-0004): the lease lives in a storage backend
  // that both hosts share, so a second bot — the old host during a
  // migration cutover, or a duplicated Altare deployment — refuses to
  // start instead of processing the same events twice.
  // A refused start must actually terminate: returning from main() leaves
  // the health server (and the event loop) alive, so the platform would
  // see a live-but-unserving instance. Routing through the shutdown
  // runner tears down and exits non-zero; `/ready` reports 503 meanwhile.
  const refuseToStart = async (error: unknown, message: string): Promise<void> => {
    healthMetrics.registry.setStorageLeaseHeld(false);
    rootLogger.error({ err: error }, message);
    await shutdownRunner.run("LEASE_REFUSED");
  };
  let leaseDriver: StorageDriver;
  try {
    leaseDriver = getLeaseDriver();
  } catch (error) {
    await refuseToStart(error, "storage lease backend configuration failed; refusing to start");
    return;
  }
  let conditionalWrites: boolean;
  try {
    conditionalWrites = await leaseDriver.probeConditionalWrites();
  } catch (error) {
    await refuseToStart(error, "storage lease backend probe failed; refusing to start");
    return;
  }
  if (!conditionalWrites && process.env.LEASE_ALLOW_UNCONDITIONAL !== "true") {
    // The lease's exclusivity depends on conditional writes. Without them
    // two instances could both believe they own the lease, so the bot
    // refuses to start (fail closed) instead of pretending to be safe.
    await refuseToStart(
      new Error(`lease backend '${leaseDriver.kind}' does not support conditional writes`),
      "the storage backend does not support conditional writes; the instance lease cannot be exclusive. " +
        "Set LEASE_ALLOW_UNCONDITIONAL=true only after verifying the backend's behaviour manually.",
    );
    return;
  }
  if (!conditionalWrites) {
    rootLogger.warn(
      { backend: leaseDriver.kind },
      "conditional writes are unavailable; the lease falls back to read-back verification (LEASE_ALLOW_UNCONDITIONAL=true)",
    );
  }

  // A redeploy starts the new instance while the old one's lease term is
  // still valid (its release races the platform's SIGTERM), so a conflict
  // is retried until the term can expire — bounded by the lease TTL plus
  // margin. A genuinely running second instance still loses: it exits
  // after the deadline instead of ever sharing the runtime.
  const leaseRetryDeadlineMs = Date.now() + DEFAULT_LEASE_TTL_MS + LEASE_ACQUIRE_MARGIN_MS;
  for (;;) {
    try {
      lease = await acquireInstanceLease({
        driver: leaseDriver,
        // Losing the lease means another instance owns the runtime: stop
        // instead of processing events unowned.
        onLost: (error) => {
          healthMetrics.registry.setStorageLeaseHeld(false);
          rootLogger.error({ err: error }, "storage lease lost; shutting the bot down");
          void shutdownRunner.run("LEASE_LOST");
        },
      });
      break;
    } catch (error) {
      if (error instanceof LeaseConflictError) {
        if (Date.now() >= leaseRetryDeadlineMs) {
          // Fail closed: a second instance must never process the same
          // events as the running one.
          await refuseToStart(
            error,
            "another bot instance holds the storage lease; refusing to start",
          );
          return;
        }
        rootLogger.warn(
          { err: error, holderId: error.holderId, expiresAt: error.expiresAt },
          "storage lease held by another instance; retrying until it expires",
        );
        await new Promise((resolve) => setTimeout(resolve, LEASE_CONFLICT_RETRY_DELAY_MS));
        continue;
      }
      if (error instanceof LeaseUnsupportedError) {
        await refuseToStart(
          error,
          "the storage backend cannot hold an exclusive lease; refusing to start",
        );
        return;
      }
      // Any other failure (backend unreachable, corrupt lease object, …)
      // must also terminate the process: falling through to main()'s catch
      // would leave the health server alive and the instance looking
      // live-but-unserving.
      await refuseToStart(error, "storage lease acquisition failed; refusing to start");
      return;
    }
  }
  healthMetrics.registry.setStorageLeaseHeld(true);
  rootLogger.info({ epoch: lease.epoch, holderId: lease.holderId }, "storage lease acquired");

  try {
    await client.login(config.discordToken);
  } catch (error) {
    // A rejected login (bad/rotated token, disabled intent) leaves the
    // health server and the lease renewal timer alive, so returning here
    // would look like a healthy container that never serves Discord.
    // Route through the shutdown runner so the process exits non-zero and
    // the platform reports the failure instead of restarting into a
    // silently dead state.
    rootLogger.error({ err: error }, "failed to log in to Discord; shutting down");
    await shutdownRunner.run("FATAL");
  }
}

main().catch((error: unknown) => {
  childFor(getRootLogger(), "composition-root").error(
    { err: error },
    "failed to start Discord bot",
  );
  // Non-zero exit is the only signal the platform understands; leaving the
  // event loop alive would show a running-but-unserving instance.
  process.exit(1);
});

/**
 * Build a `ConsentService` from the runtime consent config. Centralized so
 * the composition root in `main()` and the privacy-clear test fixtures stay
 * in lock-step.
 */
function buildConsentService(options: { config: ConsentConfig; client: Client }): ConsentService {
  const emojiToScope = new Map<string, ConsentScope>(Object.entries(options.config.emojiToScope));
  return createConsentService({
    // Use the process-wide storage driver rather than a hard-coded
    // `data/consent.json` path: on Altare the app disk is a cache that a
    // redeploy wipes, so the registry must live in the configured backend
    // (`STORAGE_BACKEND=u3`) exactly like the runbook and ADR-0004 state.
    repo: createJsonConsentRepo(),
    fetcher: createDiscordReactionFetcher(options.client),
    logger: createConsentLogger(),
    policyVersion: options.config.policyVersion,
    emojiToScope,
  });
}

/**
 * Expand a resolved consent config into one ReactionTarget per declared
 * emoji. The consent message is single-message, so each (guildId, channelId,
 * messageId, emoji) tuple is the address of a single grant.
 */
function buildReactionTargets(config: ConsentConfig): ReactionTarget[] {
  const base = {
    guildId: config.guildId,
    channelId: config.channelId,
    messageId: config.messageId,
  };
  return Object.keys(config.emojiToScope).map((emoji) => ({ ...base, emoji }));
}
