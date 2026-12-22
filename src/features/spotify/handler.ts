import type { SpotifyActivityShape, SpotifyTrack } from "./activity.js";
import { parseSpotifyActivity } from "./activity.js";
import {
  formatNowPlayingCard,
  type NowPlayingListener,
  type NowPlayingMessagePayload,
  type StopReason,
} from "./formatter.js";
import type { NowPlayingStore, StoredNowPlaying } from "./state.js";

export type PresenceUpdateInput = {
  userId: string;
  guildId: string | null;
  displayName: string;
  activities: ReadonlyArray<SpotifyActivityShape | null | undefined> | null | undefined;
};

export type NowPlayingCardEditResult = "ok" | "missing" | "unknown";

type SendEmbedFn = (
  userId: string,
  payload: NowPlayingMessagePayload,
  target: NowPlayingListener,
) => Promise<string | null>;

/**
 * Edit the tracked card in place. The result distinguishes the three
 * lifecycle outcomes the caller must handle differently:
 * - `"ok"`: the card now shows the new payload.
 * - `"missing"`: the card message is confirmed gone — safe to replace.
 * - `"unknown"`: the edit may or may not have landed (transient API
 *   error, lost response, unreachable channel). The old card might still
 *   exist, so the caller must NOT post a replacement; it keeps tracking
 *   the old id and retries on the next update.
 */
type EditEmbedFn = (
  userId: string,
  messageId: string,
  payload: NowPlayingMessagePayload,
) => Promise<NowPlayingCardEditResult>;

type DeleteEmbedFn = (userId: string, messageId: string) => Promise<void>;

export type NowPlayingHandlerDependencies = {
  store: NowPlayingStore;
  sendEmbed?: SendEmbedFn;
  editEmbed?: EditEmbedFn;
  deleteEmbed?: DeleteEmbedFn;
  now?: () => number;
};

export type NowPlayingHandlerResult =
  | { kind: "none" }
  | { kind: "started"; entry: StoredNowPlaying }
  | { kind: "updated"; entry: StoredNowPlaying }
  | { kind: "removed"; entry: StoredNowPlaying; reason: StopReason };

export type SpotifyNowPlayingHandler = {
  onPresenceUpdate: (input: PresenceUpdateInput) => Promise<NowPlayingHandlerResult>;
  pruneStale: () => Promise<NowPlayingHandlerResult[]>;
  stopFor: (userId: string, reason: StopReason) => Promise<NowPlayingHandlerResult | null>;
};

export function createSpotifyNowPlayingHandler(
  deps: NowPlayingHandlerDependencies,
): SpotifyNowPlayingHandler {
  const store = deps.store;
  const sendEmbed = deps.sendEmbed;
  const editEmbed = deps.editEmbed;
  const deleteEmbed = deps.deleteEmbed;
  const now = deps.now ?? (() => Date.now());

  function listenerFor(input: PresenceUpdateInput): NowPlayingListener {
    return { userId: input.userId, displayName: input.displayName };
  }

  async function start(
    input: PresenceUpdateInput,
    track: SpotifyTrack,
    listener: NowPlayingListener,
  ): Promise<NowPlayingHandlerResult> {
    const existing = store.get(input.userId);
    const timestamp = now();

    if (existing && store.isSameTrack(existing, track) && !existing.cardPending) {
      const refreshed: StoredNowPlaying = {
        ...existing,
        displayName: input.displayName,
        lastUpdatedAt: timestamp,
      };
      store.set(refreshed);
      return { kind: "updated", entry: refreshed };
    }

    let embedMessageId: string | null = existing?.embedMessageId ?? null;
    let cardPending = false;
    const payload = formatNowPlayingCard(track, listener);

    if (embedMessageId) {
      if (editEmbed) {
        const outcome = await editEmbed(input.userId, embedMessageId, payload).catch(
          (): NowPlayingCardEditResult => "unknown",
        );
        if (outcome === "missing") {
          // Confirmed gone: the old card cannot orphan, so a replacement
          // is safe.
          embedMessageId = null;
        } else if (outcome === "unknown") {
          // The old card may still exist. Keep tracking its id — stop and
          // stale cleanup will still reach it — and retry the write on
          // the next presence update instead of posting a duplicate.
          cardPending = true;
        }
      } else {
        cardPending = true;
      }
    }
    if (!embedMessageId && !cardPending && sendEmbed) {
      embedMessageId = await sendEmbed(input.userId, payload, listener);
    }
    cardPending = cardPending || embedMessageId === null;

    const entry: StoredNowPlaying = {
      userId: input.userId,
      guildId: input.guildId ?? existing?.guildId ?? "",
      displayName: input.displayName,
      track,
      embedMessageId,
      cardPending,
      lastUpdatedAt: timestamp,
    };
    store.set(entry);

    return { kind: "started", entry };
  }

  async function remove(
    entry: StoredNowPlaying,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult> {
    store.delete(entry.userId);
    if (entry.embedMessageId && deleteEmbed) {
      await deleteEmbed(entry.userId, entry.embedMessageId).catch(() => undefined);
    }
    return { kind: "removed", entry, reason };
  }

  async function onPresenceUpdate(input: PresenceUpdateInput): Promise<NowPlayingHandlerResult> {
    const track = parseSpotifyActivity(input.activities);

    if (!track) {
      const existing = store.get(input.userId);
      if (!existing) {
        return { kind: "none" };
      }
      const refreshed: StoredNowPlaying = {
        ...existing,
        displayName: input.displayName,
      };
      return remove(refreshed, "ended");
    }

    const listener = listenerFor(input);
    return start(input, track, listener);
  }

  async function pruneStale(): Promise<NowPlayingHandlerResult[]> {
    const stale = store.pruneStale(now());
    if (deleteEmbed) {
      for (const entry of stale) {
        if (entry.embedMessageId) {
          await deleteEmbed(entry.userId, entry.embedMessageId).catch(() => undefined);
        }
      }
    }
    return stale.map((entry) => ({ kind: "removed", entry, reason: "stale" as const }));
  }

  async function stopFor(
    userId: string,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult | null> {
    const existing = store.get(userId);
    if (!existing) {
      return null;
    }
    return remove(existing, reason);
  }

  return { onPresenceUpdate, pruneStale, stopFor };
}
