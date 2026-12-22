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

/**
 * Tri-state outcome shared by card writes and deletes:
 * - `"ok"`: the operation is confirmed applied.
 * - `"missing"`: Discord confirmed the target message is gone (10008) —
 *   the only outcome that proves an old card cannot orphan.
 * - `"unknown"`: the outcome cannot be proven (transient API error, lost
 *   response, unreachable channel). The old card might still exist, so
 *   the caller must NOT assume it is gone and must keep retrying cleanup
 *   through the tracked reference instead of posting or dropping it.
 */
export type NowPlayingCardOutcome = "ok" | "missing" | "unknown";
export type NowPlayingCardDeleteResult = NowPlayingCardOutcome;

/**
 * Outcome of attempting to place a new card:
 * - `"sent"`: Discord confirmed the message and returned its id.
 * - `"unsent"`: proven nothing was sent (no reachable target) — safe to
 *   retry on the next presence update.
 * - `"unknown"`: the send was attempted but the outcome is unproven
 *   (thrown request, lost response). A card may exist that the bot
 *   cannot track, so resend is suppressed via `sendUnknown`.
 */
export type NowPlayingSendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "unsent" }
  | { kind: "unknown" };

type SendEmbedFn = (
  userId: string,
  payload: NowPlayingMessagePayload,
  target: NowPlayingListener,
) => Promise<NowPlayingSendResult>;

type EditEmbedFn = (
  userId: string,
  messageId: string,
  payload: NowPlayingMessagePayload,
) => Promise<NowPlayingCardOutcome>;

type DeleteEmbedFn = (userId: string, messageId: string) => Promise<NowPlayingCardDeleteResult>;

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
  | {
      kind: "removed";
      entry: StoredNowPlaying;
      reason: StopReason;
      /**
       * True when the listener is no longer tracked but the card delete
       * outcome was unknown — `entry.embedMessageId` is retained in the
       * store with `stopping` set so later passes retry the delete.
       */
      cleanupPending: boolean;
    };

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

  /**
   * Per-user serialization. `store.get → async Discord op → store.set`
   * is a TOCTOU window: two concurrent presence updates could both send
   * a card, and a stop landing mid-send could be overwritten by the
   * in-flight write. Every mutation for a user runs on that user's
   * promise chain, so presence updates, stopFor and prune cleanups are
   * totally ordered per listener. Different users proceed independently.
   */
  const chains = new Map<string, Promise<void>>();

  function enqueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = chains.get(userId) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(userId, settled);
    void settled.then(() => {
      if (chains.get(userId) === settled) {
        chains.delete(userId);
      }
    });
    return run;
  }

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

    if (
      existing &&
      store.isSameTrack(existing, track) &&
      !existing.cardPending &&
      !existing.stopping
    ) {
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
    // Only meaningful while no card reference exists: a confirmed send or
    // edit establishes `embedMessageId` and clears the suppression.
    let sendUnknown =
      existing !== undefined && existing.embedMessageId === null && existing.sendUnknown === true;
    const payload = formatNowPlayingCard(track, listener);

    if (embedMessageId) {
      if (editEmbed) {
        const outcome = await editEmbed(input.userId, embedMessageId, payload).catch(
          (): NowPlayingCardOutcome => "unknown",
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
    if (!embedMessageId && !cardPending && !sendUnknown && sendEmbed) {
      const result = await sendEmbed(input.userId, payload, listener).catch(
        (): NowPlayingSendResult => ({ kind: "unknown" }),
      );
      if (result.kind === "sent") {
        embedMessageId = result.messageId;
      } else {
        // `unsent` is proven-safe to retry next update; `unknown` may
        // have created an untrackable card, so resend stays suppressed.
        cardPending = true;
        sendUnknown = result.kind === "unknown";
      }
    }
    cardPending = cardPending || embedMessageId === null;

    const entry: StoredNowPlaying = {
      userId: input.userId,
      guildId: input.guildId ?? existing?.guildId ?? "",
      displayName: input.displayName,
      track,
      embedMessageId,
      cardPending,
      sendUnknown: embedMessageId === null && sendUnknown ? true : undefined,
      lastUpdatedAt: timestamp,
    };
    store.set(entry);

    return { kind: "started", entry };
  }

  /**
   * Remove the listener's tracking. The store reference is only dropped
   * once the card delete is CONFIRMED (`"ok"`) or the message is proven
   * missing (`"missing"`). On `"unknown"` the entry stays with
   * `stopping: true` so prune passes and later presence updates keep
   * retrying the delete — the card can never be orphaned by a lost
   * response.
   */
  async function remove(
    entry: StoredNowPlaying,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult> {
    if (entry.embedMessageId && deleteEmbed) {
      const outcome = await deleteEmbed(entry.userId, entry.embedMessageId).catch(
        (): NowPlayingCardDeleteResult => "unknown",
      );
      if (outcome === "unknown") {
        const pending: StoredNowPlaying = { ...entry, stopping: true };
        store.set(pending);
        return { kind: "removed", entry: pending, reason, cleanupPending: true };
      }
    }
    store.delete(entry.userId);
    return { kind: "removed", entry, reason, cleanupPending: false };
  }

  async function applyPresence(input: PresenceUpdateInput): Promise<NowPlayingHandlerResult> {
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

  async function pruneUser(userId: string): Promise<NowPlayingHandlerResult | null> {
    // Re-read inside the user's chain: an in-flight presence update may
    // have refreshed the entry after the candidate snapshot was taken.
    const entry = store.get(userId);
    if (!entry) {
      return null;
    }
    if (entry.stopping !== true && !store.isStale(entry, now())) {
      return null;
    }
    return remove(entry, "stale");
  }

  async function onPresenceUpdate(input: PresenceUpdateInput): Promise<NowPlayingHandlerResult> {
    return enqueue(input.userId, () => applyPresence(input));
  }

  async function pruneStale(): Promise<NowPlayingHandlerResult[]> {
    const timestamp = now();
    // Stopping entries are retried every pass regardless of age — their
    // card delete is still unconfirmed. Stale entries join the same
    // per-user serialized removal path.
    const candidates = store
      .values()
      .filter((entry) => entry.stopping === true || store.isStale(entry, timestamp))
      .map((entry) => entry.userId);
    const results = await Promise.all(
      candidates.map((userId) => enqueue(userId, () => pruneUser(userId))),
    );
    return results.filter((result): result is NowPlayingHandlerResult => result !== null);
  }

  async function stopFor(
    userId: string,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult | null> {
    return enqueue(userId, async () => {
      const existing = store.get(userId);
      if (!existing) {
        return null;
      }
      return remove(existing, reason);
    });
  }

  return { onPresenceUpdate, pruneStale, stopFor };
}
