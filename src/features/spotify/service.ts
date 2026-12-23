import type { Channel, Client, Message, TextBasedChannel } from "discord.js";
import { ChannelType, DiscordAPIError, Events, SnowflakeUtil } from "discord.js";
import { ComponentType } from "discord-api-types/v10";

import { childFor, getRootLogger } from "../../lib/logger/index.js";
import type { SpotifyActivityShape } from "./activity.js";
import { isSpotifyConfigured, type SpotifyConfig } from "./config.js";
import type { NowPlayingMessagePayload } from "./formatter.js";
import {
  createSpotifyNowPlayingHandler,
  type NowPlayingCardOutcome,
  type NowPlayingHandlerResult,
  type NowPlayingLocateResult,
  type NowPlayingSendResult,
} from "./handler.js";
import { NowPlayingStore } from "./state.js";

const logger = childFor(getRootLogger(), "spotify");

const PRUNE_INTERVAL_MS = 60_000;

/**
 * Startup sweep bounds for the v0.3→v0.4 legacy-card migration. Only the
 * most recent page of channel history is scanned, and only messages the
 * bot itself authored are candidates, so the sweep can never touch user
 * content or cards outside the visible recent window.
 */
const LEGACY_SWEEP_MESSAGE_LIMIT = 100;

/**
 * Pre-V2 now-playing cards were plain messages carrying a single embed
 * titled "<name> は今これを聴いています" or "<name> は再生を停止しました".
 * V2 cards carry no embeds at all, so an embed with either title suffix
 * unambiguously identifies a legacy card.
 */
const LEGACY_CARD_TITLE = /は今これを聴いています$|は再生を停止しました$/;

/**
 * Reconciliation scan bounds for unknown-outcome sends. The scan is
 * restricted to messages NEWER than `unresolvedSendAt` minus a clock
 * skew allowance — the orphan cannot be older than its own creation —
 * and only a fully-covered, untruncated window may report `"absent"`.
 */
const LOCATE_MESSAGE_LIMIT = 100;
const LOCATE_CLOCK_SKEW_MS = 5 * 60 * 1000;

type EditableMessage = {
  edit: (content: NowPlayingMessagePayload) => Promise<unknown>;
  delete: () => Promise<unknown>;
};

type SendableChannel = {
  send: (content: NowPlayingMessagePayload) => Promise<EditableMessage>;
};

function isSendableChannel(channel: Channel | null): channel is TextBasedChannel & SendableChannel {
  if (!channel) {
    return false;
  }
  if (!channel.isTextBased()) {
    return false;
  }
  if (channel.type !== ChannelType.DM && channel.type !== ChannelType.GuildText) {
    return false;
  }
  return typeof (channel as { send?: unknown }).send === "function";
}

async function resolvePublicChannel(
  client: Client,
  channelId: string,
): Promise<(TextBasedChannel & SendableChannel) | null> {
  const channel = await client.channels.fetch(channelId);
  if (!channel || !isSendableChannel(channel)) {
    return null;
  }
  return channel;
}

async function resolveDmChannel(
  client: Client,
  userId: string,
): Promise<(TextBasedChannel & SendableChannel) | null> {
  const user = await client.users.fetch(userId);
  if (!user) {
    return null;
  }
  const dm = await user.createDM().catch(() => null);
  if (!dm || !isSendableChannel(dm)) {
    return null;
  }
  return dm;
}

export type SpotifyCardOps = {
  sendEmbed: (userId: string, payload: NowPlayingMessagePayload) => Promise<NowPlayingSendResult>;
  editEmbed: (
    userId: string,
    messageId: string,
    payload: NowPlayingMessagePayload,
  ) => Promise<NowPlayingCardOutcome>;
  deleteEmbed: (userId: string, messageId: string) => Promise<NowPlayingCardOutcome>;
  locateEmbed: (
    userId: string,
    cardToken: string,
    notBeforeMs: number | undefined,
  ) => Promise<NowPlayingLocateResult>;
};

/**
 * Discord answers "unknown message" (10008) both when fetching and when
 * editing a deleted card. That is the ONLY outcome that proves the old
 * card is gone; every other failure stays `"unknown"` so the handler
 * keeps tracking the possibly-surviving message instead of duplicating it.
 */
function isMissingMessageError(error: unknown): boolean {
  if (error instanceof DiscordAPIError) {
    return error.code === 10008;
  }
  // Structural fallback: Discord's REST layer always reports unknown
  // messages with code 10008, whether or not the error kept its class.
  return (error as { code?: unknown } | null)?.code === 10008;
}

/**
 * Channel-level card operations for the now-playing lifecycle. Exported
 * separately from the service wiring so the missing/unknown classification
 * and the legacy sweep are directly testable against fake Discord objects.
 */
export function createSpotifyCardOps(client: Client, config: SpotifyConfig): SpotifyCardOps {
  /**
   * Place a new card and classify the outcome. `"unsent"` is returned
   * only when no send was ever attempted (target unresolvable) — the
   * handler may safely retry. A thrown send or an id-less response is
   * `"unknown"`: Discord may hold a card the bot cannot track.
   */
  const sendEmbed = async (
    userId: string,
    payload: NowPlayingMessagePayload,
  ): Promise<NowPlayingSendResult> => {
    const target = await resolveEmbedTarget(client, config, userId).catch(() => null);
    if (!target) {
      return { kind: "unsent" };
    }
    try {
      const message = await target.send(payload);
      const messageId = message ? extractMessageId(message) : null;
      return messageId ? { kind: "sent", messageId } : { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  };

  const editEmbed = async (
    userId: string,
    messageId: string,
    payload: NowPlayingMessagePayload,
  ): Promise<NowPlayingCardOutcome> => {
    const target = await resolveEmbedTarget(client, config, userId);
    if (!target) {
      return "unknown";
    }
    let fetched: EditableMessage | null;
    try {
      fetched = await fetchMessage(target, messageId);
    } catch (error) {
      return isMissingMessageError(error) ? "missing" : "unknown";
    }
    if (!fetched) {
      return "missing";
    }
    try {
      await fetched.edit(payload);
      return "ok";
    } catch (error) {
      return isMissingMessageError(error) ? "missing" : "unknown";
    }
  };

  /**
   * Delete the tracked card, classifying the outcome so the handler can
   * retain the reference until the delete is confirmed or the message is
   * proven missing. An unresolvable target, a failed fetch, or a failed
   * delete are all `"unknown"` — the card may still exist, so the caller
   * must keep `embedMessageId` and retry rather than treat the message
   * as gone.
   */
  const deleteEmbed = async (userId: string, messageId: string): Promise<NowPlayingCardOutcome> => {
    const target = await resolveEmbedTarget(client, config, userId);
    if (!target) {
      return "unknown";
    }
    let fetched: EditableMessage | null;
    try {
      fetched = await fetchMessage(target, messageId);
    } catch (error) {
      return isMissingMessageError(error) ? "missing" : "unknown";
    }
    if (!fetched) {
      return "unknown";
    }
    try {
      await fetched.delete();
      return "ok";
    } catch (error) {
      return isMissingMessageError(error) ? "missing" : "unknown";
    }
  };

  /**
   * Collect every TextDisplay string inside a serialized top-level
   * component tree (containers/sections nest children one level deep in
   * practice, but the walk is generic).
   */
  const textDisplays = (component: unknown, out: string[]): void => {
    if (component === null || typeof component !== "object") {
      return;
    }
    const node = component as { type?: unknown; content?: unknown; components?: unknown };
    if (node.type === ComponentType.TextDisplay && typeof node.content === "string") {
      out.push(node.content);
    }
    if (Array.isArray(node.components)) {
      for (const child of node.components) {
        textDisplays(child, out);
      }
    }
  };

  /**
   * True when the message carries the given card correlation token in
   * some TextDisplay. The token is minted per send attempt and embedded
   * by `formatNowPlayingCard`, so a match proves the message is THIS
   * listener's card from THIS send attempt — display names, track
   * titles, and the now-playing marker are deliberately NOT consulted:
   * they cannot distinguish listeners in a shared channel and break on
   * renames.
   */
  const hasCardToken = (message: { components?: unknown }, cardToken: string): boolean => {
    const components = Array.isArray(message.components) ? message.components : [];
    const texts: string[] = [];
    for (const component of components) {
      // discord.js component instances serialize through toJSON(); raw
      // API-shaped objects (tests, cached payloads) pass through.
      const json =
        component !== null &&
        typeof component === "object" &&
        "toJSON" in component &&
        typeof (component as { toJSON?: unknown }).toJSON === "function"
          ? (component as { toJSON: () => unknown }).toJSON()
          : component;
      textDisplays(json, texts);
    }
    return texts.some((text) => text.includes(cardToken));
  };

  /**
   * Reconcile an unknown-outcome send by scanning the target channel for
   * the possibly-untracked card. `"absent"` is returned ONLY when the
   * scan provably covered the whole period since `notBeforeMs` (bounded
   * by the send-unknown timestamp minus clock skew) and was not
   * truncated — every other inconclusive outcome is `"unknown"` so the
   * caller stays suppressed instead of risking a duplicate card.
   */
  const locateEmbed = async (
    userId: string,
    cardToken: string,
    notBeforeMs: number | undefined,
  ): Promise<NowPlayingLocateResult> => {
    const target = await resolveEmbedTarget(client, config, userId).catch(() => null);
    const botId = client.user?.id;
    if (!target || !botId || cardToken.length === 0) {
      return { kind: "unknown" };
    }
    const messagesApi = (
      target as unknown as {
        messages?: { fetch: (options: Record<string, unknown>) => Promise<unknown> };
      }
    ).messages;
    if (!messagesApi) {
      return { kind: "unknown" };
    }
    let after: string | undefined;
    if (notBeforeMs !== undefined && Number.isFinite(notBeforeMs)) {
      const bound = Math.max(0, notBeforeMs - LOCATE_CLOCK_SKEW_MS);
      after = SnowflakeUtil.generate({ timestamp: bound, increment: 0n }).toString();
    }
    let fetched: { values?: () => Iterable<unknown> } | null;
    try {
      fetched = (await messagesApi.fetch({
        limit: LOCATE_MESSAGE_LIMIT,
        ...(after ? { after } : {}),
      })) as { values?: () => Iterable<unknown> } | null;
    } catch {
      return { kind: "unknown" };
    }
    if (!fetched?.values) {
      return { kind: "unknown" };
    }
    let scanned = 0;
    let matches = 0;
    let matchedId: string | null = null;
    for (const raw of fetched.values()) {
      scanned += 1;
      const message = raw as {
        id?: unknown;
        author?: { id?: unknown } | null;
        components?: unknown;
      } | null;
      if (!message || message.author?.id !== botId || typeof message.id !== "string") {
        continue;
      }
      if (hasCardToken(message, cardToken)) {
        matches += 1;
        matchedId = message.id;
      }
    }
    if (matches > 1) {
      // Ambiguous: more than one message claims this send attempt's
      // token. Adopting either could touch the wrong card, so stay
      // suppressed — the safe side.
      return { kind: "unknown" };
    }
    if (matches === 1 && matchedId !== null) {
      return { kind: "found", messageId: matchedId };
    }
    // No match: "absent" is only honest when the window is bounded by the
    // send-unknown instant AND the fetch was not truncated at the limit.
    if (after === undefined || scanned >= LOCATE_MESSAGE_LIMIT) {
      return { kind: "unknown" };
    }
    return { kind: "absent" };
  };

  return { sendEmbed, editEmbed, deleteEmbed, locateEmbed };
}

/**
 * One-shot migration sweep for the v0.4.0 release cutover: state is
 * process-local, so after a restart the bot no longer tracks pre-V2
 * embed cards and they would stay in the channel forever. In public mode
 * we delete the bot's own legacy now-playing messages found in the most
 * recent `LEGACY_SWEEP_MESSAGE_LIMIT` messages of the configured channel.
 *
 * Contract and limits:
 * - public visibility only; DM (`self`) legacy cards cannot be enumerated
 *   safely and must be removed manually if desired;
 * - only messages authored by this bot user are candidates;
 * - only embed messages whose title matches the legacy now-playing
 *   pattern are removed — V2 cards and unrelated bot messages survive;
 * - messages older than the scanned window are left untouched.
 *
 * Returns the number of deleted messages.
 */
export async function sweepLegacyNowPlayingCards(
  client: Client,
  channelId: string,
): Promise<number> {
  const channel = await resolvePublicChannel(client, channelId);
  const botId = client.user?.id;
  if (!channel || !botId) {
    return 0;
  }
  const messagesApi = (
    channel as unknown as {
      messages?: { fetch: (options: { limit: number }) => Promise<unknown> };
    }
  ).messages;
  if (!messagesApi) {
    return 0;
  }
  const fetched = (await messagesApi.fetch({
    limit: LEGACY_SWEEP_MESSAGE_LIMIT,
  })) as { values?: () => Iterable<Message> } | null;
  if (!fetched?.values) {
    return 0;
  }
  let removed = 0;
  for (const message of fetched.values()) {
    if (message.author.id !== botId) {
      continue;
    }
    const isLegacy = message.embeds.some(
      (embed) => typeof embed.title === "string" && LEGACY_CARD_TITLE.test(embed.title),
    );
    if (!isLegacy) {
      continue;
    }
    const didDelete = await message
      .delete()
      .then(() => true)
      .catch(() => false);
    if (didDelete) {
      removed += 1;
    }
  }
  return removed;
}

function createSpotifyService(client: Client, config: SpotifyConfig): { stop: () => void } {
  if (!isSpotifyConfigured(config)) {
    logger.warn(
      "Spotify now-playing is disabled. Set DISCORD_ENABLE_SPOTIFY=true and SPOTIFY_CHANNEL_ID (for public mode) to enable.",
    );
    return { stop: () => undefined };
  }

  const store = new NowPlayingStore(config.staleAfterMs);
  const ops = createSpotifyCardOps(client, config);

  const handler = createSpotifyNowPlayingHandler({
    store,
    sendEmbed: (userId, payload) => ops.sendEmbed(userId, payload),
    editEmbed: ops.editEmbed,
    deleteEmbed: ops.deleteEmbed,
    locateEmbed: ops.locateEmbed,
  });

  if (config.visibility === "public" && config.embedChannelId) {
    void sweepLegacyNowPlayingCards(client, config.embedChannelId)
      .then((removed) => {
        if (removed > 0) {
          logger.info({ removed }, "removed legacy Spotify now-playing cards");
        }
      })
      .catch((error: unknown) => {
        logger.warn({ err: error }, "legacy Spotify card sweep failed");
      });
  }

  const onPresenceUpdate = (_oldPresence: unknown, newPresence: unknown): void => {
    void handler.onPresenceUpdate(mapPresenceUpdate(newPresence)).catch((error: unknown) => {
      logger.error({ err: error }, "Spotify now-playing handler failed");
    });
  };

  client.on(Events.PresenceUpdate, onPresenceUpdate);

  const pruneInterval = setInterval(() => {
    void handler
      .pruneStale()
      .then((results: NowPlayingHandlerResult[]) => {
        if (results.length > 0) {
          logger.info({ pruned: results.length }, "pruned stale Spotify now-playing entries");
        }
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, "Spotify prune failed");
      });
  }, PRUNE_INTERVAL_MS);

  if (typeof pruneInterval.unref === "function") {
    pruneInterval.unref();
  }

  return {
    stop: () => {
      client.removeListener(Events.PresenceUpdate, onPresenceUpdate);
      clearInterval(pruneInterval);
    },
  };
}

export function registerSpotifyNowPlaying(
  client: Client,
  config: SpotifyConfig,
): { stop: () => void } {
  return createSpotifyService(client, config);
}

function mapPresenceUpdate(presence: unknown): {
  userId: string;
  guildId: string | null;
  displayName: string;
  activities: ReadonlyArray<SpotifyActivityShape | null | undefined> | null;
} {
  if (!presence || typeof presence !== "object") {
    return { userId: "", guildId: null, displayName: "", activities: null };
  }

  const record = presence as {
    userId?: string;
    guildId?: string | null;
    member?: { displayName?: string | null; user?: { username?: string | null } } | null;
    user?: { username?: string | null; globalName?: string | null } | null;
    activities?: ReadonlyArray<SpotifyActivityShape | null | undefined> | null;
  };

  const activities = record.activities ?? null;
  const displayName =
    record.member?.displayName ??
    record.user?.globalName ??
    record.user?.username ??
    record.userId ??
    "";

  return {
    userId: record.userId ?? "",
    guildId: record.guildId ?? null,
    displayName,
    activities,
  };
}

async function resolveEmbedTarget(
  client: Client,
  config: SpotifyConfig,
  userId: string,
): Promise<(TextBasedChannel & SendableChannel) | null> {
  if (config.visibility === "public") {
    if (!config.embedChannelId) {
      return null;
    }
    return resolvePublicChannel(client, config.embedChannelId);
  }
  return resolveDmChannel(client, userId);
}

async function fetchMessage(
  target: TextBasedChannel & SendableChannel,
  messageId: string,
): Promise<EditableMessage | null> {
  const messages = (target as { messages?: { fetch: (id: string) => Promise<unknown> } }).messages;
  if (!messages) {
    return null;
  }
  const message = (await messages.fetch(messageId)) as EditableMessage | null;
  return message;
}

function extractMessageId(message: EditableMessage): string | null {
  const id = (message as unknown as { id?: string }).id;
  return id ?? null;
}
